// 最終ランキング画面のテスト（見えないブラウザで、会場の表示画面を実際に動かす）
// 実行: npm run test:screen
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startServer, createRoom, Player, sleep, until } = require("../helpers");
const { launchBrowser } = require("./browser");

let server;
let browser;
before(async () => {
  server = await startServer();
  browser = await launchBrowser();
});
after(async () => {
  if (browser) await browser.close();
  if (server) await server.stop();
});

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// いま枠の中に見えている下位の順位と、上位の枠の中身
const readRanking = (page) =>
  page.evaluate(`(() => {
    const roll = document.getElementById("ranking-roll");
    const box = roll.getBoundingClientRect();
    const visible = [...document.querySelectorAll("#ranking-roll-list li.is-shown")]
      .filter((li) => {
        const r = li.getBoundingClientRect();
        return r.top < box.bottom - 5 && r.bottom > box.top + 5;
      })
      .map((li) => parseInt(li.querySelector(".roll-rank").textContent, 10));
    const top = [...document.querySelectorAll("#ranking-list .rank-name")].map((el) => el.textContent);
    return { rolling: !roll.hidden, visible, top };
  })()`);

// 表示画面を開き、実際のボタンとEnterで、1問のクイズを最終ランキングまで進める
async function playToRanking(count) {
  const { roomId, cookie } = await createRoom(server, { questions: 1 });
  await Promise.all(
    range(1, count).map((i) => Player.join(server, roomId, { nickname: `参加者${i}` }))
  );

  const page = await browser.newPage();
  await page.open(`${server.url}/operator-display`, cookie);
  await page.waitUntil("latestQuizStatus?.isController && latestQuizStatus.totalQuestions === 1");
  for (const id of ["pre-quiz-start-btn", "title-start-btn", "rule-next-btn"]) {
    await page.evaluate(`document.getElementById("${id}").click()`);
  }
  await page.waitUntil("quizPhase === 'question' && currentQuestionId", "最初の問題");
  await page.pressEnter(); // 問題文
  await page.pressEnter(); // 選択肢とタイマー
  await page.waitUntil("quizPhase === 'waitingResult' || quizPhase === 'timeup'", "時間切れ");
  await page.pressEnter(); // 投票数
  await page.waitUntil("quizPhase === 'votes'", "投票数の表示");
  await page.pressEnter(); // 正解
  await page.waitUntil("quizPhase === 'results'", "正解の表示");
  await page.pressEnter(); // 最終ランキング
  await page.waitUntil("quizPhase === 'ended'", "最終ランキング");
  return { page, roomId };
}

for (const count of [10, 43, 100]) {
  test(`${count}人：空白にならず、最下位から6位まで全員が流れる`, async () => {
    const { page, roomId } = await playToRanking(count);
    const seen = new Set();
    let samples = 0;
    for (;;) {
      const now = await readRanking(page);
      if (!now.rolling) break;
      if (samples === 0) {
        assert.ok(now.visible.includes(count), `最初に最下位（${count}位）が見えていない`);
      }
      assert.ok(now.visible.length > 0, "画面に誰も見えていない時間がある");
      now.visible.forEach((rank) => seen.add(rank));
      samples++;
      await sleep(80);
    }
    assert.deepEqual([...seen].sort((a, b) => a - b), range(6, count));

    // 流れ終わったら、5位から1位までEnterで1人ずつ発表する
    const hidden = "？？？";
    assert.deepEqual((await readRanking(page)).top, Array(5).fill(hidden));
    for (let rank = 5; rank >= 1; rank--) {
      await page.pressEnter();
      const { top } = await readRanking(page);
      assert.equal(top.filter((name) => name === hidden).length, rank - 1);
      assert.notEqual(top[rank - 1], hidden);
    }
    await until(
      () => server.opLogs(roomId).includes("[表示画面] 1位を発表"),
      "1位の発表の運用ログ"
    );
    assert.ok(
      server
        .opLogs(roomId)
        .includes(`[表示画面] ロール開始: ${count}位〜6位の${count - 5}人 / 最下位の行は見えています`)
    );
    await page.close();
  });
}

test("5人以下：流れる人がいないので、すぐ上位の発表になる", async () => {
  const { page } = await playToRanking(5);
  const { rolling, top } = await readRanking(page);
  assert.equal(rolling, false);
  assert.equal(top.length, 5);
  await page.close();
});

test("流れ始めてすぐのEnterでは飛ばず、3秒たてば飛ばせる", async () => {
  const { page } = await playToRanking(43);
  await page.pressEnter();
  assert.equal((await readRanking(page)).rolling, true, "直後のEnterで飛んでしまった");
  await sleep(3300);
  await page.pressEnter();
  const { rolling, top } = await readRanking(page);
  assert.equal(rolling, false, "3秒たってもEnterで飛ばせない");
  assert.deepEqual(top, Array(5).fill("？？？"));
  await page.close();
});
