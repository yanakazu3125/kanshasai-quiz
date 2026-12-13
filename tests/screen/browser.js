// 画面テスト用：PCに入っている Edge / Chrome を、ウィンドウを出さずに操作する
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { until } = require("../helpers");

function findBrowser() {
  const roots = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA];
  const apps = ["Microsoft\\Edge\\Application\\msedge.exe", "Google\\Chrome\\Application\\chrome.exe"];
  const candidates = [
    process.env.TEST_BROWSER,
    ...apps.flatMap((app) => roots.filter(Boolean).map((root) => path.join(root, app))),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
  ];
  const found = candidates.find((file) => file && fs.existsSync(file));
  if (!found) {
    throw new Error("Edge / Chrome が見つかりません（環境変数 TEST_BROWSER で場所を指定できます）");
  }
  return found;
}

async function launchBrowser() {
  // 普段使っているブラウザの設定やログインには触れないよう、使い捨ての設定で起動する
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "quiz-screen-test-"));
  const child = spawn(
    findBrowser(),
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--mute-audio",
      // テスト中は外部のサイト（QRコード作成など）へ接続しない
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1",
      "about:blank",
    ],
    { stdio: "ignore" }
  );
  const exited = new Promise((resolve) => child.once("exit", resolve));

  const cleanup = async () => {
    child.kill();
    await exited;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };

  let port;
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    port = await until(
      () => fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").split("\n")[0].trim(),
      "ブラウザの起動",
      20000
    );
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    newPage: () => openPage(port),
    close: cleanup,
  };
}

async function openPage(port) {
  const target = await (
    await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })
  ).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let lastId = 0;
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (!pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const page = {
    // 会場の画面と同じ大きさ（フルHD）で、ログイン済みの状態で開く
    async open(url, cookie) {
      const [name, ...value] = cookie.split("=");
      await send("Emulation.setDeviceMetricsOverride", {
        width: 1920,
        height: 1080,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await send("Network.setCookie", { name, value: value.join("="), url });
      await send("Page.navigate", { url });
    },
    async evaluate(expression) {
      const { result, exceptionDetails } = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (exceptionDetails) {
        throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      }
      return result.value;
    },
    waitUntil: (expression, label = expression, timeoutMs = 10000) =>
      until(() => page.evaluate(expression).catch(() => false), label, timeoutMs),
    async pressEnter() {
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
      await send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    },
    async close() {
      ws.close();
      await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {});
    },
  };
  return page;
}

module.exports = { launchBrowser };
