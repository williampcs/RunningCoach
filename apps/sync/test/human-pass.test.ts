/**
 * App 裡代替 Turnstile 的通行證（規格 12.49）：試用的代理簽、同步服務只拿公鑰驗；用一次、每天有總數、
 * 壞掉的不寫進任何東西；來源與網段的份額照算；沒有通行證的照舊看 Turnstile.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { generateHumanPassKeys, importHumanPassSigner, importHumanPassVerifiers, signHumanPass, type HumanPassSigner } from "@running-coach/core/human-pass";
import { SqlRateLimiter } from "@running-coach/core/rate-limit";
import { openNodeSqlite, type NodeSqliteDriver } from "@running-coach/sqlite-node";

import { createSyncHandler, maintain, type HumanPassConfig, type SyncDeps } from "../src/handler";
import { SyncStore } from "../src/store";
import { turnstileHostnames } from "../src/turnstile";
import { DUMMY_TOKEN, fakeTurnstileFetch, TEST_SECRET_PASS } from "../src/turnstile-testing";

const HOUR = 3600_000;
const TOKEN = "t".repeat(43);

let now: Date;
let driver: NodeSqliteDriver;
let store: SyncStore;
let limiter: SqlRateLimiter;
let signer: HumanPassSigner;
let humanPass: HumanPassConfig;
let turnstileCalls: Record<string, string>[];

beforeEach(async () => {
  now = new Date("2026-11-30T03:00:00Z");
  driver = openNodeSqlite(":memory:");
  store = new SyncStore(driver, () => now);
  await store.init();
  limiter = new SqlRateLimiter(driver, () => now.getTime());
  await limiter.init();
  const keys = await generateHumanPassKeys();
  signer = await importHumanPassSigner(keys.signingKey);
  humanPass = { verifiers: await importHumanPassVerifiers(keys.publicKey), env: "staging" };
  turnstileCalls = [];
});

const handlerWith =
  (extra: Partial<SyncDeps> = {}) =>
  (request: Request) =>
    createSyncHandler({
      store,
      allowedOrigins: ["https://app.example", "capacitor://localhost"],
      rateLimiter: limiter,
      turnstile: { secret: TEST_SECRET_PASS, fetch: fakeTurnstileFetch(turnstileCalls) },
      humanPass,
      ...extra,
    })(request);

const space = (n: number) => n.toString(16).padStart(32, "0");

async function call(method: string, path: string, opts: { ip?: string; headers?: Record<string, string>; body?: unknown; handler?: (r: Request) => Promise<Response> } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}`, "cf-connecting-ip": opts.ip ?? "198.51.100.1", ...opts.headers };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await (opts.handler ?? handlerWith())(new Request(`http://sync.test${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }));
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, any>, headers: res.headers };
}

const create = (n: number, headers: Record<string, string>, ip?: string, handler?: (r: Request) => Promise<Response>) =>
  call("PUT", `/v1/spaces/${space(n)}?create=1`, { headers, ip, handler });
const openPair = (headers: Record<string, string>, handler?: (r: Request) => Promise<Response>) =>
  call("POST", "/v1/pair", { headers, body: { pub: "PUB", commitment: "C" }, handler });

const newPass = async (act: "create-space" | "pair" = "create-space", env = "staging") =>
  ({ "x-human-pass": (await signHumanPass(signer, { env, act, nowS: now.getTime() / 1000 })).pass });

const nonceRows = async () => (await driver.all("SELECT nonce FROM sig_nonces")).map((r) => String(r.nonce));
const passCount = async () => (await driver.all("SELECT key FROM rate_limits WHERE key LIKE 'sync:human-pass%'")).length;

describe("通行證（App 裡代替 Turnstile）", () => {
  it("有效的通行證可以建立空間，不問 Turnstile；同一張用第二次被拒", async () => {
    const pass = await newPass();
    expect(await create(1, pass)).toMatchObject({ status: 200, body: { created: true } });
    expect(turnstileCalls).toHaveLength(0);
    expect(await create(2, pass)).toMatchObject({ status: 403, body: { state: "human_pass_used" } });
    expect(await store.spaceToken(space(2))).toBeNull();
    // 記下的只有 hp: 加亂數
    const rows = await nonceRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/^hp:[A-Za-z0-9_-]{22}$/);
  });

  it("兩個請求同時用同一張，只有一個成功", async () => {
    const pass = await newPass();
    const results = await Promise.all([create(1, pass), create(2, pass), create(3, pass)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 403 && r.body.state === "human_pass_used")).toHaveLength(2);
  });

  it("開配對碼要配對的通行證；建立空間的那張不能拿來開配對碼", async () => {
    expect(await openPair(await newPass("create-space"))).toMatchObject({ status: 403, body: { state: "human_pass_invalid" } });
    expect(await openPair(await newPass("pair"))).toMatchObject({ status: 200 });
    expect(await create(1, await newPass("pair"))).toMatchObject({ status: 403, body: { state: "human_pass_invalid" } });
  });

  it("不合格的通行證不寫進任何東西，錯誤不說是哪一項", async () => {
    const good = (await newPass())["x-human-pass"];
    const other = await importHumanPassSigner((await generateHumanPassKeys()).signingKey);
    const bad = [
      "garbage",
      good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA"),
      (await newPass("create-space", "production"))["x-human-pass"],
      (await signHumanPass(other, { env: "staging", act: "create-space", nowS: now.getTime() / 1000 })).pass,
      (await signHumanPass(signer, { env: "staging", act: "create-space", nowS: now.getTime() / 1000 - 400 })).pass,
      "x".repeat(2000),
    ];
    for (const [i, value] of bad.entries()) {
      const res = await create(10 + i, { "x-human-pass": value }, `198.51.${110 + i}.1`);
      expect(res).toMatchObject({ status: 403, body: { state: "human_pass_invalid" } });
      expect(JSON.stringify(res.body)).not.toMatch(/kid|exp|signature|簽章|過期/);
    }
    expect(await nonceRows()).toHaveLength(0);
    expect(await passCount()).toBe(0);
  });

  it("帶了通行證就只看通行證：不對時不改看 Turnstile", async () => {
    const res = await create(1, { "x-human-pass": "garbage", "x-turnstile": DUMMY_TOKEN });
    expect(res).toMatchObject({ status: 403, body: { state: "human_pass_invalid" } });
    expect(turnstileCalls).toHaveLength(0);
    // 沒有通行證時照舊看 Turnstile
    expect(await create(2, { "x-turnstile": DUMMY_TOKEN })).toMatchObject({ status: 200 });
    expect(turnstileCalls).toHaveLength(1);
    expect(await create(3, {})).toMatchObject({ status: 403, body: { state: "human_check", reason: "missing" } });
  });

  it("沒有設定公鑰時，所有通行證都拒絕", async () => {
    const none = handlerWith({ humanPass: undefined });
    expect(await create(1, await newPass(), undefined, none)).toMatchObject({ status: 403, body: { state: "human_pass_invalid" } });
    const empty = handlerWith({ humanPass: { verifiers: new Map(), env: "staging" } });
    expect(await create(2, await newPass(), undefined, empty)).toMatchObject({ status: 403, body: { state: "human_pass_invalid" } });
    expect(await nonceRows()).toHaveLength(0);
  });

  it("整個服務每天有總數：超過時 503，網頁版的 Turnstile 照常", async () => {
    const handler = handlerWith({ humanPass: { ...humanPass, daily: 2 } });
    for (let i = 0; i < 2; i++) expect((await create(i, await newPass(), `198.51.10${i}.1`, handler)).status).toBe(200);
    expect(await create(5, await newPass(), "198.51.105.1", handler)).toMatchObject({ status: 503, body: { state: "human_check_unavailable" } });
    expect(await create(6, { "x-turnstile": DUMMY_TOKEN }, "198.51.106.1", handler)).toMatchObject({ status: 200 });
  });

  it("來源的窄的層照算：同一個位址每小時 5 個", async () => {
    for (let i = 0; i < 5; i++) expect((await create(i, await newPass(), "198.51.100.9")).status).toBe(200);
    expect(await create(9, await newPass(), "198.51.100.9")).toMatchObject({ status: 429, body: { state: "rate_limited" } });
  });

  it("來源的寬的層照算：同一個 /24 每小時 20 個", async () => {
    for (let i = 0; i < 20; i++) expect((await create(i, await newPass(), `198.51.100.${i + 1}`)).status).toBe(200);
    expect(await create(30, await newPass(), "198.51.100.200")).toMatchObject({ status: 429 });
    expect((await create(31, await newPass(), "198.51.101.1")).status).toBe(200);
  });

  it("沒有開人機驗證時（本機、模擬服務）不看通行證", async () => {
    const off = handlerWith({ turnstile: undefined });
    expect(await create(1, { "x-human-pass": "garbage" }, undefined, off)).toMatchObject({ status: 200 });
  });

  it("CORS 允許通行證的標頭", async () => {
    const res = await (handlerWith())(new Request("http://sync.test/v1/pair", { method: "OPTIONS", headers: { origin: "capacitor://localhost" } }));
    expect(res.headers.get("access-control-allow-headers")).toContain("x-human-pass");
  });

  it("每小時的整理刪掉過期的", async () => {
    await create(1, await newPass());
    expect(await nonceRows()).toHaveLength(1);
    now = new Date(now.getTime() + HOUR);
    await maintain(store);
    expect(await nonceRows()).toHaveLength(0);
  });
});

describe("Turnstile 接受的主機名稱", () => {
  it("只取 https 的來源（本機的 http 例外）；capacitor:// 與 * 不算", () => {
    expect(
      turnstileHostnames(["https://App.Example", "capacitor://localhost", "*", "http://localhost:5173", "http://127.0.0.1:4173", "http://evil.example", "ionic://localhost", "not a url"]),
    ).toEqual(["app.example", "localhost", "127.0.0.1"]);
  });
});
