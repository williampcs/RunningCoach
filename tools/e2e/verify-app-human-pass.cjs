// App 裡用試用帳號代替人機驗證（規格 12.49）：模擬 App（window.Capacitor.isNativePlatform() 是 true），
// 同步服務開著人機驗證（Turnstile 的測試 secret）並接受試用的代理簽的通行證.
// A. App、手機淺色：沒有試用帳號時「開始同步」看到說明（不載 Turnstile）→ 用邀請碼啟用免費試用 → 開始同步（通行證，使用者看不到多一步）
// B. App、手機深色：用另一張邀請碼 →「加入已經在同步的裝置」拿到配對碼（配對的通行證）→ A 傳給 B → 加入
// C. 瀏覽器（不是 App）：照舊顯示 Turnstile
// 伺服器：同一張通行證用第二次被拒、沒有通行證也沒有 token 被拒、通行證裡沒有帳號.
//
// 這個腳本自己開模擬上游（8800 埠，MOCK_TURNSTILE=1、MOCK_HUMAN_PASS_PUBLIC_KEYS）、代理（8801 埠）
// 並建置一份帶 Turnstile 測試 site key、開著 trial 的網頁版（4191 埠）. 金鑰每次跑都新產生，不寫進檔案.
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { webcrypto } = require("crypto");

const E2E = require("./env.cjs");
const { chromium } = E2E;

const ROOT = path.join(__dirname, "../..");
const WEB = path.join(ROOT, "apps/web");
const PORT = 4191;
const MOCK_PORT = 8800;
const PROXY_PORT = 8801;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const PROXY_URL = `http://127.0.0.1:${PROXY_PORT}`;
const URL = `http://localhost:${PORT}/`;
const TEST_SITE_KEY = "1x00000000000000000000AA";
const ADMIN = "e2e-admin";
const DB = path.join(E2E.OUT, "app-pass-proxy.db");

let step = "start";

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

async function newKeys() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    signingKey: b64url(new Uint8Array(await webcrypto.subtle.exportKey("pkcs8", pair.privateKey))),
    publicKey: b64url(new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey))),
  };
}

function stop(child) {
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill();
  }
}

async function waitFor(url) {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      // 還沒開好
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} 沒有開起來`);
}

function startMock(keys, children) {
  const child = spawn("npx", ["tsx", "tools/mock-upstream.ts"], {
    cwd: ROOT,
    stdio: "ignore",
    detached: true,
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT), MOCK_TURNSTILE: "1", MOCK_HUMAN_PASS_PUBLIC_KEYS: keys.publicKey, MOCK_HUMAN_PASS_ENV: "staging" },
  });
  children.push(child);
  return waitFor(`${MOCK}/sync/v1/pair/AAAAAAAA`);
}

function startProxy(keys, children) {
  fs.rmSync(DB, { force: true });
  const child = spawn("npx", ["tsx", "apps/proxy/src/node.ts"], {
    cwd: ROOT,
    stdio: "ignore",
    detached: true,
    env: {
      ...process.env,
      PORT: String(PROXY_PORT),
      ADMIN_TOKEN: ADMIN,
      ANTHROPIC_API_KEY: "operator-key-e2e",
      UPSTREAM_BASE_URL: MOCK,
      ALLOWED_ORIGINS: `http://localhost:${PORT}`,
      PROXY_DB_PATH: DB,
      HUMAN_PASS_SIGNING_KEY: keys.signingKey,
      HUMAN_PASS_ENV: "staging",
    },
  });
  children.push(child);
  return waitFor(`${PROXY_URL}/healthz`);
}

function build() {
  const outDir = path.join(E2E.OUT, "dist-app-pass");
  execFileSync("npx", ["vite", "build", "--outDir", outDir, "--emptyOutDir"], {
    cwd: WEB,
    stdio: "ignore",
    env: {
      ...process.env,
      VITE_INTERVALS_BASE_URL: `${MOCK}/intervals`,
      VITE_SYNC_URL: `${MOCK}/sync`,
      VITE_WEATHER_BASE_URL: `${MOCK}/weather`,
      VITE_TURNSTILE_SITE_KEY: TEST_SITE_KEY,
      VITE_FEATURES: "trial",
      VITE_PROXY_URL: PROXY_URL,
    },
  });
  return outDir;
}

async function serve(outDir, children) {
  const child = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort", "--outDir", outDir], { cwd: WEB, stdio: "ignore", detached: true });
  // 先記下，沒開起來時也關得掉
  children.push(child);
  await waitFor(URL);
}

async function inviteCodes(n) {
  const res = await fetch(`${PROXY_URL}/admin/invites`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ count: n }) });
  return (await res.json()).invites.map((i) => i.code);
}

const FAKE_TURNSTILE = `
window.turnstile = {
  render(el, opts) {
    const box = document.createElement("div");
    box.className = "fake-turnstile";
    box.textContent = "Cloudflare 驗證中…";
    el.appendChild(box);
    setTimeout(() => { box.textContent = "成功！"; opts.callback && opts.callback("XXXX.DUMMY.TOKEN.XXXX"); }, 400);
    return "1";
  },
  remove() {},
};
`;

(async () => {
  const problems = [];
  const check = {};
  const children = [];
  let keys;
  try {
    step = "build";
    keys = await newKeys();
    await startMock(keys, children);
    await startProxy(keys, children);
    await serve(build(), children);
  } catch (e) {
    console.error(`FAILED at [${step}]:`, e.message);
    for (const c of children) stop(c);
    process.exit(1);
  }
  const browser = await chromium.launch();
  const turnstileLoads = { app: 0, web: 0 };
  const passRequests = [];

  const device = async (name, { app = true, scheme = "light" } = {}) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: scheme, timezoneId: "Asia/Taipei" });
    await context.addInitScript((isApp) => {
      if (isApp) window.Capacitor = { isNativePlatform: () => true };
      if (!localStorage.getItem("running-coach.wizard.v1")) localStorage.setItem("running-coach.wizard.v1", JSON.stringify({ done: true }));
    }, app);
    await context.route("https://challenges.cloudflare.com/**", (route) => {
      const url = route.request().url();
      if (url.startsWith("https://challenges.cloudflare.com/turnstile/v0/api.js")) {
        turnstileLoads[app ? "app" : "web"]++;
        return route.fulfill({ status: 200, contentType: "text/javascript", body: FAKE_TURNSTILE });
      }
      problems.push(`[${name}] 沒預期的請求：${url}`);
      return route.abort();
    });
    const page = await context.newPage();
    page.on("request", (r) => {
      if (r.url().endsWith("/v1/human-pass")) passRequests.push({ name, action: JSON.parse(r.postData() ?? "{}").action });
    });
    page.on("console", (m) => {
      if (/\b(401|403|415)\b/.test(m.text()) && /Failed to load resource/.test(m.text())) return;
      if (m.type() === "error" || m.text().includes("Content Security Policy")) problems.push(`[${name} ${step}] ${m.text()}`);
    });
    page.on("pageerror", (e) => problems.push(`[${name} ${step}] pageerror: ${e.message}`));
    page.on("dialog", (d) => void d.accept());
    const card = page.locator('#side-panel .subpage[data-section="sync"] section.card');
    const toSync = () => E2E.settings(page, "多裝置同步");
    return { name, page, card, context, toSync };
  };
  const setup = async (d) => {
    await d.page.goto(URL);
    await d.page.locator("nav.tabbar button").first().waitFor();
    await E2E.settings(d.page, "訓練紀錄");
    await d.page.getByLabel("API key", { exact: true }).fill("mock-intervals-key");
    await d.page.getByRole("button", { name: "儲存設定" }).click();
    await d.page.getByText("設定已儲存在這個瀏覽器。").waitFor();
  };
  const activateTrial = async (d, code) => {
    await E2E.settings(d.page, "AI 教練");
    await d.page.getByRole("radio", { name: "免費試用（邀請碼）" }).check();
    await d.page.getByRole("textbox", { name: "邀請碼" }).fill(code);
    await d.page.getByRole("button", { name: "啟用" }).click();
    await d.page.getByText("已啟用免費試用").waitFor({ timeout: 10000 });
    await d.page.getByLabel("我了解並同意以上的資料流向").check();
    await d.page.getByLabel("我已閱讀使用須知").check();
    await d.page.getByRole("button", { name: "儲存" }).click();
    await d.page.getByText("設定已儲存在這個瀏覽器。").last().waitFor({ timeout: 10000 });
  };

  try {
    const [codeA, codeB, codeApi] = await inviteCodes(3);

    step = "伺服器：通行證用一次、沒有通行證被拒";
    const redeemed = await (await fetch(`${PROXY_URL}/v1/redeem`, { method: "POST", body: JSON.stringify({ code: codeApi }) })).json();
    const passRes = await fetch(`${PROXY_URL}/v1/human-pass`, { method: "POST", headers: { authorization: `Bearer ${redeemed.token}` }, body: JSON.stringify({ action: "create-space" }) });
    const { pass } = await passRes.json();
    check.passIssued = passRes.status === 201 && typeof pass === "string";
    const passContent = Buffer.from(pass.split(".")[1], "base64url").toString();
    check.passHasNoAccount = !passContent.includes(redeemed.account_id) && !passContent.includes(redeemed.token);
    const putSpace = (n, headers) =>
      fetch(`${MOCK}/sync/v1/spaces/${String(n).padStart(32, "0")}?create=1`, { method: "PUT", headers: { authorization: `Bearer ${"t".repeat(43)}`, ...headers } });
    check.serverAcceptsPass = (await putSpace(1, { "x-human-pass": pass })).status === 200;
    const reused = await putSpace(2, { "x-human-pass": pass });
    check.serverRejectsReuse = reused.status === 403 && (await reused.json()).state === "human_pass_used";
    const nothing = await putSpace(3, {});
    check.serverRejectsNothing = nothing.status === 403 && (await nothing.json()).state === "human_check";
    const forged = await putSpace(4, { "x-human-pass": pass.slice(0, -3) + "AAA" });
    check.serverRejectsForged = forged.status === 403;

    // --- A：App，沒有試用帳號 → 說明；啟用後開始同步 ---
    step = "A 沒有試用帳號";
    const A = await device("A");
    await setup(A);
    await A.toSync();
    await A.card.getByRole("button", { name: "這是第一台：開始同步" }).click();
    await A.card.locator('[data-testid="app-human-explain"]').waitFor({ timeout: 5000 });
    const explain = await A.card.locator('[data-testid="app-human-explain"]').innerText();
    check.aExplains = explain.includes("先用邀請碼啟用免費試用") && explain.includes("用復原碼還原");
    check.aNoTurnstileWidget = (await A.card.locator(".fake-turnstile").count()) === 0;
    await A.page.screenshot({ path: `${E2E.OUT}/app-pass-A-explain.png` });
    await A.card.getByRole("button", { name: "取消" }).click();

    step = "A 啟用試用、開始同步";
    await activateTrial(A, codeA);
    await A.toSync();
    await A.card.getByRole("button", { name: "這是第一台：開始同步" }).click();
    await A.card.locator(".recovery-code").waitFor({ timeout: 10000 });
    check.aCreatedWithPass = passRequests.some((r) => r.name === "A" && r.action === "create-space");
    await A.card.getByLabel("我已經把復原碼存好了").check();
    await A.card.getByRole("button", { name: "開始同步" }).click();
    await A.card.getByText(/上次同步 \d/).waitFor({ timeout: 15000 });
    check.aSyncing = true;
    await A.page.screenshot({ path: `${E2E.OUT}/app-pass-A-syncing.png` });

    // --- B：App，用另一張邀請碼，加入 ---
    step = "B 加入";
    const B = await device("B", { scheme: "dark" });
    await setup(B);
    await B.toSync();
    await B.card.getByRole("button", { name: "加入已經在同步的裝置" }).click();
    const bExplain = B.card.locator('[data-testid="app-human-explain"]');
    await bExplain.waitFor({ timeout: 5000 });
    check.bPairExplains = (await bExplain.innerText()).includes("改用復原碼還原") && (await B.card.locator(".pair-code").count()) === 0;
    await B.card.getByRole("button", { name: "取消" }).click();
    await activateTrial(B, codeB);
    await B.toSync();
    await B.card.getByRole("button", { name: "加入已經在同步的裝置" }).click();
    await B.card.locator(".pair-code").waitFor({ timeout: 10000 });
    check.bPairWithPass = passRequests.some((r) => r.name === "B" && r.action === "pair");
    check.noHorizontalScroll = await B.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    await B.page.screenshot({ path: `${E2E.OUT}/app-pass-B-pair-code-dark.png` });
    const code = (await B.card.locator(".pair-code").innerText()).trim();
    await A.card.getByRole("button", { name: "新增裝置" }).click();
    await A.card.getByRole("button", { name: "我了解，繼續" }).click();
    await A.card.getByLabel("新裝置上顯示的配對碼").fill(code);
    await A.card.getByRole("button", { name: "下一步" }).click();
    const numbers = (await B.card.locator(".pair-confirm").innerText({ timeout: 15000 })).trim();
    await A.card.getByLabel("新裝置上顯示的六位數字").fill(numbers);
    await A.card.getByRole("button", { name: "傳送" }).click();
    await A.card.getByText("已傳送").waitFor();
    await B.card.getByRole("button", { name: "另一台已傳送，加入" }).click({ timeout: 10000 });
    await B.card.getByText(/上次同步 \d/).waitFor({ timeout: 15000 });
    check.bJoined = true;
    check.appNeverLoadedTurnstile = turnstileLoads.app === 0;

    // --- C：瀏覽器照舊用 Turnstile ---
    step = "C 瀏覽器";
    const C = await device("C", { app: false });
    await setup(C);
    await C.toSync();
    await C.card.getByRole("button", { name: "這是第一台：開始同步" }).click();
    await C.card.locator(".fake-turnstile").waitFor({ timeout: 5000 });
    await C.card.locator(".recovery-code").waitFor({ timeout: 10000 });
    check.webUsesTurnstile = turnstileLoads.web > 0 && !passRequests.some((r) => r.name === "C");
  } catch (e) {
    problems.push(`FAILED at [${step}]: ${e.message.split("\n")[0]}`);
    for (const ctx of browser.contexts()) for (const p of ctx.pages()) {
      const errors = await p.locator(".notice.error").allInnerTexts().catch(() => []);
      if (errors.length) problems.push(`畫面上的錯誤：${errors.join(" / ")}`);
    }
  } finally {
    await browser.close();
    for (const c of children) stop(c);
  }
  for (const [k, v] of Object.entries(check)) console.log(`${v ? "OK  " : "FAIL"} ${k}`);
  for (const p of problems) console.log(`PROBLEM ${p}`);
  const ok = Object.values(check).length > 0 && Object.values(check).every(Boolean) && problems.length === 0;
  console.log(ok ? "ALL OK" : "SOME CHECKS FAILED");
  process.exit(ok ? 0 : 1);
})();
