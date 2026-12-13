// クイズ進行の自動テスト（画面は開かない）。実行: npm test
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, createRoom, Player, Host, until, sleep } = require("./helpers");

let server;
before(async () => {
  server = await startServer();
});
after(async () => {
  if (server) await server.stop();
});

const joinMany = (roomId, count) =>
  Promise.all(
    Array.from({ length: count }, (_, i) =>
      Player.join(server, roomId, { nickname: `参加者${i + 1}` })
    )
  );

test("開始から終了まで進み、正解数が正しく集計される", async () => {
  const { roomId } = await createRoom(server, { questions: 2 });
  const host = await Host.join(server, roomId);
  const [both, once, none] = await joinMany(roomId, 3);

  const q1 = await host.start();
  assert.equal(q1.text, "テスト問題1");
  await host.open();
  assert.equal(await both.answer(q1.id, "A"), true);
  assert.equal(await once.answer(q1.id, "A"), true);
  assert.equal(await none.answer(q1.id, "B"), true);
  const r1 = await host.close();
  assert.equal(r1.totalVotes, 3);
  assert.deepEqual(r1.optionVotes, { A: 2, B: 1, C: 0, D: 0 });
  assert.equal(r1.correctOptionId, "A");

  const q2 = await host.next();
  assert.equal(q2.text, "テスト問題2");
  await host.open();
  assert.equal(await both.answer(q2.id, "A"), true);
  assert.equal(await once.answer(q2.id, "C"), true);
  await host.close();

  const ended = await host.finish();
  assert.deepEqual(
    ended.finalRanking.map((r) => [r.rank, r.nickname, r.score]),
    [
      [1, "参加者1", 2],
      [2, "参加者2", 1],
      [3, "参加者3", 0],
    ]
  );
  assert.equal((await both.waitFor("quizEnded")).finalScore, 2);
  assert.equal((await once.waitFor("quizEnded")).finalScore, 1);
  assert.equal((await none.waitFor("quizEnded")).finalScore, 0);
});

test("受付の前と時間切れの後の回答、2回目の回答は受け付けない", async () => {
  const { roomId } = await createRoom(server, { questions: 1 });
  const host = await Host.join(server, roomId);
  const [player, late] = await joinMany(roomId, 2);

  const q = await host.start();
  assert.equal(await player.answer(q.id, "A"), false, "選択肢が出る前");
  await host.open();
  assert.equal(await player.answer(q.id, "B"), true, "受付中");
  assert.equal(await player.answer(q.id, "A"), false, "2回目");
  const results = await host.close();
  assert.equal(await late.answer(q.id, "A"), false, "時間切れの後");
  assert.deepEqual(results.optionVotes, { A: 0, B: 1, C: 0, D: 0 });
});

test("同じ正解数なら、回答の早い人が上位になる", async () => {
  const { roomId } = await createRoom(server, { questions: 1, timer: 4 });
  const host = await Host.join(server, roomId);
  // 登録順で決まっていないことを確かめるため、遅く答える人を先に登録する
  const slow = await Player.join(server, roomId, { nickname: "遅い人" });
  const wrong = await Player.join(server, roomId, { nickname: "早いが不正解の人" });
  const fast = await Player.join(server, roomId, { nickname: "早い人" });

  const q = await host.start();
  await host.open();
  assert.equal(await fast.answer(q.id, "A"), true);
  assert.equal(await wrong.answer(q.id, "B"), true);
  await sleep(2000);
  assert.equal(await slow.answer(q.id, "A"), true);
  await host.close();

  const { finalRanking } = await host.finish();
  assert.deepEqual(
    finalRanking.map((r) => r.nickname),
    ["早い人", "遅い人", "早いが不正解の人"]
  );
});

test("スマホをつなぎ直しても、名前と正解数が残り、同じ問題には2回答えられない", async () => {
  const { roomId } = await createRoom(server, { questions: 2 });
  const host = await Host.join(server, roomId);
  const participantKey = "test-participant-key-1";
  let player = await Player.join(server, roomId, { nickname: "つなぎ直す人", participantKey });

  const q1 = await host.start();
  await host.open();
  assert.equal(await player.answer(q1.id, "A"), true);
  player.disconnect();
  player = await Player.join(server, roomId, { participantKey });
  assert.equal(player.state.nickname, "つなぎ直す人");
  assert.equal((await player.waitFor("question")).answeredOptionId, "A");
  assert.equal(await player.answer(q1.id, "B"), false);
  await host.close();

  await host.next();
  player.disconnect();
  player = await Player.join(server, roomId, { participantKey });
  assert.equal(player.state.score, 1);
  await host.open();
  await host.close();
  const { finalRanking } = await host.finish();
  assert.deepEqual(
    finalRanking.map((r) => [r.nickname, r.score]),
    [["つなぎ直す人", 1]]
  );
});

for (const count of [43, 100]) {
  test(`${count}人が参加しても、全員がランキングに載る`, async () => {
    const { roomId } = await createRoom(server, { questions: 1, timer: 3, revealCount: 3 });
    const host = await Host.join(server, roomId);
    const players = await joinMany(roomId, count);
    // ニックネームを登録していない人は載らない
    await Player.join(server, roomId);

    const q = await host.start();
    await host.open();
    const accepted = await Promise.all(players.map((p, i) => p.answer(q.id, i % 2 ? "B" : "A")));
    assert.equal(accepted.filter(Boolean).length, count);
    const results = await host.close();
    assert.equal(results.totalVotes, count);

    const { finalRanking, rankingRevealCount } = await host.finish();
    assert.equal(rankingRevealCount, 3);
    assert.deepEqual(
      finalRanking.map((r) => r.rank),
      Array.from({ length: count }, (_, i) => i + 1)
    );
    assert.equal(new Set(finalRanking.map((r) => r.nickname)).size, count);
    assert.equal(finalRanking.filter((r) => r.score === 1).length, Math.ceil(count / 2));
    assert.ok(finalRanking.every((r, i) => i === 0 || finalRanking[i - 1].score >= r.score));
  });
}

test("もう一度始めると、正解数は0に戻る", async () => {
  const { roomId } = await createRoom(server, { questions: 1 });
  const host = await Host.join(server, roomId);
  const [player] = await joinMany(roomId, 1);

  const first = await host.start();
  await host.open();
  assert.equal(await player.answer(first.id, "A"), true);
  await host.close();
  assert.equal((await host.finish()).finalRanking[0].score, 1);

  await host.start();
  await host.open();
  await host.close();
  assert.equal((await host.finish()).finalRanking[0].score, 0);
});

test("別のルームの参加者や進行が混ざらない", async () => {
  const roomA = await createRoom(server, { questions: 1 });
  const roomB = await createRoom(server, { questions: 1 });
  const hostA = await Host.join(server, roomA.roomId);
  const hostB = await Host.join(server, roomB.roomId);
  await Player.join(server, roomA.roomId, { nickname: "Aの人" });
  const playerB = await Player.join(server, roomB.roomId, { nickname: "Bの人" });

  await hostA.start();
  await hostA.open();
  await hostA.close();
  const { finalRanking } = await hostA.finish();
  assert.deepEqual(
    finalRanking.map((r) => r.nickname),
    ["Aの人"]
  );
  assert.equal(playerB.received.has("question"), false);
  assert.equal(hostB.received.has("quizEnded"), false);
});

test("運用ログで、当日の流れと全員の順位を追える", async () => {
  const { roomId } = await createRoom(server, { questions: 1, revealCount: 1 });
  const host = await Host.join(server, roomId);
  // 名前に改行が入っていても、ログは1行のまま
  const player = await Player.join(server, roomId, { nickname: "改行\nの人" });
  await Player.join(server, roomId, { nickname: "もう一人" });

  const q = await host.start();
  await host.open();
  assert.equal(await player.answer(q.id, "A"), true);
  await host.close();
  await host.finish();
  host.emit("displayLog", { event: "存在しない種類" });
  player.emit("displayLog", { event: "rankRevealed", rank: 9 }); // 参加者からは記録しない
  host.emit("displayLog", { event: "rollSkipped", seconds: 4.52, total: 38, shown: 12 });
  host.emit("displayLog", { event: "rankRevealed", rank: 1 });

  const logs = await until(() => {
    const lines = server.opLogs(roomId);
    return lines.includes("[表示画面] 1位を発表") && lines;
  }, "運用ログ");
  assert.deepEqual(
    logs.map((line) => line.replace(/ \d+秒$/, " N秒")),
    [
      "[表示画面] 接続しました",
      "クイズ開始: 全1問",
      "第1問 結果表示: 回答1人 / 正解1人",
      "クイズ終了: ランキング2人（1人ずつ発表1人 / 流れて表示1人）",
      "最終順位 1位 改行 の人 1問正解 N秒",
      "最終順位 2位 もう一人 0問正解 N秒",
      "[表示画面] Enterでロールを飛ばしました: 開始4.5秒後、38人中12人まで表示",
      "[表示画面] 1位を発表",
    ]
  );
});

test("ログインしていないと、問題の一覧や管理画面を開けない", async () => {
  for (const path of ["/api/questions", "/operator-admin", "/operator-display", "/super-admin"]) {
    const res = await fetch(server.url + path);
    assert.equal(res.status, 401, path);
  }
});
