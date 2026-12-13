// テストの共通部品：テスト用サーバーの起動、ルーム作成、参加者・表示画面の接続
const { spawn } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");
const path = require("node:path");
const net = require("node:net");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
// ブラウザが使うものと同じ Socket.IO クライアント（socket.io に同梱されている）
const io = require("../node_modules/socket.io/client-dist/socket.io.js");
const Operator = require("../models/Operator");
const Question = require("../models/Question");

const ROOT = path.join(__dirname, "..");

// テスト専用のデータベース。テストの前後に丸ごと消すので、.env の接続先は絶対に使わない。
// 環境変数などで変更できるようにしないこと（本番のデータを消さないため）
const TEST_DB_URI = "mongodb://127.0.0.1:27017/kanshasai-quiz-test";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function until(check, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`時間切れ: ${label}`);
    await sleep(20);
  }
}

// テスト用サーバーを、空のテスト用データベースにつないで起動する
async function startServer() {
  await mongoose.connect(TEST_DB_URI, { serverSelectionTimeoutMS: 5000, autoIndex: false });
  await mongoose.connection.dropDatabase();

  const port = await getFreePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    // ここで渡した値は .env より優先される
    env: {
      ...process.env,
      MONGODB_URI: TEST_DB_URI,
      PORT: String(port),
      SESSION_SECRET: "test-only",
      CLOUDINARY_CLOUD_NAME: "test-disabled",
      CLOUDINARY_API_KEY: "test-disabled",
      CLOUDINARY_API_SECRET: "test-disabled",
    },
  });

  let output = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (output += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (output += text));

  const server = {
    url: `http://127.0.0.1:${port}`,
    sockets: [],
    // そのルームの運用ログ（「運用ログ」「ルームID」を除いた本文）
    opLogs: (roomId) => {
      const prefix = `[運用ログ] [${roomId}] `;
      return output
        .split(/\r?\n/)
        .filter((line) => line.startsWith(prefix))
        .map((line) => line.slice(prefix.length));
    },
    async stop() {
      server.sockets.forEach((socket) => socket.disconnect());
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await exited;
      }
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    },
  };

  try {
    await until(() => {
      if (child.exitCode !== null) throw new Error(`サーバーが起動できませんでした:\n${output}`);
      return output.includes("MongoDBに接続しました");
    }, "サーバーの起動", 20000);
    if (!output.includes(`MONGODB_URI head: ${TEST_DB_URI}`)) {
      throw new Error("サーバーがテスト用データベース以外につながっているため中止しました");
    }
  } catch (error) {
    await server.stop();
    throw error;
  }
  return server;
}

// 運用者・問題を用意したルームを作り、運用者としてログインする
let roomCount = 0;
async function createRoom(server, { questions = 2, timer = 1, revealCount } = {}) {
  roomCount++;
  const roomId = `test-room-${roomCount}`;
  const username = `test-operator-${roomCount}`;
  const password = "test-only-password";
  await Operator.create({
    username,
    password: await bcrypt.hash(password, 4),
    roomId,
    ...(revealCount ? { rankingRevealCount: revealCount } : {}),
  });
  await Question.create(
    Array.from({ length: questions }, (_, i) => ({
      roomId,
      text: `テスト問題${i + 1}`,
      options: ["A", "B", "C", "D"].map((id) => ({ id, text: `選択肢${id}` })),
      correctOptionId: "A",
    }))
  );

  const login = await fetch(`${server.url}/api/auth/operator/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!login.ok) throw new Error(`運用者ログインに失敗: ${login.status}`);
  const cookie = login.headers.get("set-cookie").split(";")[0];

  const setTimer = await fetch(`${server.url}/api/timer-duration`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({ duration: timer }),
  });
  if (!setTimer.ok) throw new Error(`タイマーの設定に失敗: ${setTimer.status}`);
  return { roomId, cookie, questions };
}

// サーバーとの接続1つ分。届いたイベントをためておき、waitFor で順に取り出す
class Connection {
  constructor(server, roomId, auth = {}) {
    this.received = new Map();
    this.socket = io(server.url, {
      forceNew: true,
      transports: ["websocket"],
      query: { roomId },
      auth: { roomId, ...auth },
    });
    this.socket.onAny((event, data) => {
      if (!this.received.has(event)) this.received.set(event, []);
      this.received.get(event).push(data);
    });
    server.sockets.push(this.socket);
  }

  // 条件に合うイベントを待って返す（それより前に届いた同じ種類のイベントは捨てる）
  waitFor(event, matches = () => true, timeoutMs = 10000) {
    return until(
      () => {
        const queue = this.received.get(event) || [];
        const index = queue.findIndex((data) => matches(data));
        if (index < 0) return null;
        return { data: queue.splice(0, index + 1).pop() };
      },
      `イベント ${event}`,
      timeoutMs
    ).then((found) => found.data);
  }

  emit(...args) {
    this.socket.emit(...args);
  }

  disconnect() {
    this.socket.disconnect();
  }
}

// 参加者のスマホ
class Player extends Connection {
  static async join(server, roomId, { nickname, participantKey } = {}) {
    const player = new Player(server, roomId, participantKey ? { participantKey } : {});
    player.state = await player.waitFor("participantState");
    if (nickname) {
      player.emit("setNickname", { nickname });
      await player.waitFor("setNicknameSuccess");
    }
    return player;
  }

  // 回答して、サーバーが受け付けたかを返す
  async answer(questionId, optionId) {
    this.emit("answer", { questionId: String(questionId), selectedOptionId: optionId });
    const feedback = await this.waitFor("answerFeedback");
    return feedback.message === "回答を送信しました。";
  }
}

// 会場の表示画面（コントローラー）
class Host extends Connection {
  static async join(server, roomId) {
    const host = new Host(server, roomId);
    host.emit("controllerConnect");
    await host.waitFor("quizStatus", (s) => s.isController && s.totalQuestions > 0);
    return host;
  }

  command(type, extra = {}) {
    this.emit("hostCommand", { type, ...extra });
  }

  async start(extra) {
    this.command("startQuiz", extra);
    return this.waitFor("question");
  }

  // 問題文と選択肢を出して、回答の受付を始める
  async open() {
    this.command("revealQuestionText");
    this.command("startTimer");
    await this.waitFor("optionsRevealed");
  }

  // 時間切れまで待って、結果を出す
  async close() {
    await this.waitFor("countdown", (seconds) => seconds === 0);
    this.command("showResults");
    return this.waitFor("showQuestionResults");
  }

  async next() {
    this.command("nextQuestion");
    return this.waitFor("question");
  }

  async finish() {
    this.command("nextQuestion");
    return this.waitFor("quizEnded");
  }
}

module.exports = { startServer, createRoom, Player, Host, until, sleep };
