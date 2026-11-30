/**
 * 試用的代理發通行證（規格 12.49）：有效的試用帳號才拿得到；每個帳號每月、整個代理每月有上限，同時的請求也不超發；
 * 通行證裡沒有帳號；日誌不寫帳號與通行證；刪帳號時張數一起刪.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { generateHumanPassKeys, importHumanPassSigner, importHumanPassVerifiers, verifyHumanPass, type HumanPassSigner } from "@running-coach/core/human-pass";
import { openNodeSqlite, type NodeSqliteDriver } from "@running-coach/sqlite-node";

import { createProxy, purgeOld, type ProxyDeps } from "../src/handler";
import { DEFAULT_POLICY, loadPolicy, type Policy } from "../src/policy";
import { AccountStore } from "../src/store";

const ADMIN = "admin-secret";

let driver: NodeSqliteDriver;
let store: AccountStore;
let logs: string[];
let nowValue: Date;
let signer: HumanPassSigner;
let publicKey: string;

beforeEach(async () => {
  driver = openNodeSqlite(":memory:");
  store = new AccountStore(driver);
  await store.init();
  logs = [];
  nowValue = new Date("2026-11-10T04:00:00Z");
  const keys = await generateHumanPassKeys();
  signer = await importHumanPassSigner(keys.signingKey);
  publicKey = keys.publicKey;
});

afterEach(() => driver.close());

type Proxy = (r: Request) => Promise<Response>;

function makeProxy(policy: Partial<Policy> = {}, overrides: Partial<ProxyDeps> = {}): Proxy {
  return createProxy({
    store,
    policy: { ...DEFAULT_POLICY, ...policy },
    upstream: { baseUrl: "https://upstream.test", apiKey: "sk-operator" },
    adminToken: ADMIN,
    allowedOrigins: ["https://app.example"],
    fetch: (async () => new Response("{}")) as typeof fetch,
    now: () => nowValue,
    log: (line) => logs.push(line),
    humanPass: { signer, env: "staging" },
    ...overrides,
  });
}

async function admin(proxy: Proxy, method: string, path: string, body?: object) {
  const response = await proxy(new Request(`http://proxy${path}`, { method, headers: { authorization: `Bearer ${ADMIN}` }, body: body ? JSON.stringify(body) : undefined }));
  return { status: response.status, body: (await response.json()) as any };
}

let ipCounter = 0;
async function account(proxy: Proxy) {
  const invites = (await admin(proxy, "POST", "/admin/invites", {})).body.invites as { code: string }[];
  const response = await proxy(
    new Request("http://proxy/v1/redeem", { method: "POST", headers: { "cf-connecting-ip": `203.0.113.${++ipCounter}` }, body: JSON.stringify({ code: invites[0]!.code }) }),
  );
  expect(response.status).toBe(201);
  return (await response.json()) as { account_id: string; token: string };
}

async function askPass(proxy: Proxy, token: string | null, action: unknown = "create-space", ip?: string) {
  const headers: Record<string, string> = { "cf-connecting-ip": ip ?? `198.51.100.${++ipCounter % 250}` };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await proxy(new Request("http://proxy/v1/human-pass", { method: "POST", headers, body: JSON.stringify({ action }) }));
  return { status: response.status, body: (await response.json()) as any, headers: response.headers };
}

/** 測試裡每分鐘的次數不是重點：每次往後一分鐘 */
const nextMinute = () => {
  nowValue = new Date(nowValue.getTime() + 61_000);
};

describe("通行證（試用的代理）", () => {
  it("有效的帳號拿得到；通行證同步服務驗得過、裡面沒有帳號", async () => {
    const proxy = makeProxy();
    const { token, account_id } = await account(proxy);
    const res = await askPass(proxy, token, "create-space");
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.body.remaining).toBe(2);
    const verifiers = await importHumanPassVerifiers(publicKey);
    expect(await verifyHumanPass(verifiers, res.body.pass, { env: "staging", act: "create-space", nowS: nowValue.getTime() / 1000 })).toMatchObject({ ok: true });
    const content = Buffer.from(res.body.pass.split(".")[1], "base64url").toString();
    expect(content).not.toContain(account_id);
    expect(content).not.toContain(token);
    // 日誌只有種類
    expect(logs.filter((l) => l.startsWith("human pass"))).toEqual(["human pass issued: create-space"]);
    expect(logs.join("\n")).not.toContain(res.body.pass);
    expect(logs.filter((l) => l.startsWith("human pass")).join("\n")).not.toContain(account_id);
  });

  it("沒有憑證、錯的憑證、錯的 action 都不發", async () => {
    const proxy = makeProxy();
    const { token } = await account(proxy);
    expect((await askPass(proxy, null)).status).toBe(401);
    expect((await askPass(proxy, "x".repeat(40))).status).toBe(401);
    expect((await askPass(proxy, token, "delete")).status).toBe(400);
    expect((await driver.all("SELECT * FROM human_pass_counts")).length).toBe(0);
  });

  it("每個帳號每月：建立空間 3 張、配對 10 張；下個月恢復", async () => {
    const proxy = makeProxy();
    const { token } = await account(proxy);
    for (let i = 0; i < 3; i++) {
      expect((await askPass(proxy, token, "create-space")).status).toBe(201);
      nextMinute();
    }
    const over = await askPass(proxy, token, "create-space");
    expect(over).toMatchObject({ status: 429, body: { error: { type: "human_pass_limit" } } });
    expect(over.body.error.resets_at).toBe("2026-12-01T00:00:00+08:00");
    // 配對的另外算
    expect((await askPass(proxy, token, "pair")).status).toBe(201);
    nowValue = new Date("2026-12-01T00:00:00+08:00");
    expect((await askPass(proxy, token, "create-space")).status).toBe(201);
  });

  it("同時的請求也不超發（每個帳號與整個代理）", async () => {
    const proxy = makeProxy({ humanPassesPerMinute: 100 });
    const { token, account_id } = await account(proxy);
    const results = await Promise.all(Array.from({ length: 8 }, () => askPass(proxy, token, "create-space")));
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    expect((await store.humanPassCounts(account_id, "2026-11"))["create-space"]).toBe(3);

    const totalCapped = makeProxy({ humanPassesPerMinute: 100, humanPassesTotalMonthly: 5 });
    const others = await Promise.all([account(totalCapped), account(totalCapped), account(totalCapped)]);
    const all = await Promise.all(others.flatMap((o) => Array.from({ length: 4 }, () => askPass(totalCapped, o.token, "pair"))));
    // 前面已經發了 3 張建立空間的，總數 5：只剩 2 張
    expect(all.filter((r) => r.status === 201)).toHaveLength(2);
    expect(all.filter((r) => r.status === 429 && r.body.error.type === "human_pass_limit")).toHaveLength(10);
  });

  it("每個帳號每分鐘 3 次", async () => {
    const proxy = makeProxy({ humanPassesPerMonth: { createSpace: 50, pair: 50 } });
    const { token } = await account(proxy);
    for (let i = 0; i < 3; i++) expect((await askPass(proxy, token, "pair")).status).toBe(201);
    expect(await askPass(proxy, token, "pair")).toMatchObject({ status: 429, body: { error: { type: "rate_limit_error" } } });
    nextMinute();
    expect((await askPass(proxy, token, "pair")).status).toBe(201);
  });

  it("停用、刪除、移除那台之後拿不到；刪除時張數一起刪", async () => {
    const proxy = makeProxy();
    const { token, account_id } = await account(proxy);
    expect((await askPass(proxy, token)).status).toBe(201);
    await admin(proxy, "PATCH", `/admin/accounts/${account_id}`, { status: "suspended" });
    expect((await askPass(proxy, token)).status).toBe(403);
    await admin(proxy, "PATCH", `/admin/accounts/${account_id}`, { status: "active" });
    nextMinute();
    expect((await askPass(proxy, token)).status).toBe(201);
    // 認證之後才停用：有條件的 UPDATE 也擋得住
    await store.updateAccount(account_id, { status: "suspended" });
    expect(await store.claimHumanPass(account_id, "2026-11", "create-space", 3, 100)).toEqual({ ok: false, reason: "inactive" });
    // 被拒的那次不算進整個代理的總數
    expect(Number((await driver.all("SELECT passes FROM human_pass_totals WHERE period='2026-11'"))[0]?.passes)).toBe(2);
    await admin(proxy, "DELETE", `/admin/accounts/${account_id}`);
    expect((await driver.all("SELECT * FROM human_pass_counts WHERE account_id=?", [account_id])).length).toBe(0);
    expect((await askPass(proxy, token)).status).toBe(401);

    const second = await account(proxy);
    const devices = (await (await proxy(new Request("http://proxy/v1/devices", { headers: { authorization: `Bearer ${second.token}` } }))).json()) as any;
    const tokenId = devices.devices[0].id;
    await proxy(new Request(`http://proxy/v1/devices/${tokenId}`, { method: "DELETE", headers: { authorization: `Bearer ${second.token}` } }));
    expect((await askPass(proxy, second.token)).status).toBe(401);
  });

  it("沒有設定私鑰時回 503", async () => {
    const proxy = makeProxy({}, { humanPass: undefined });
    const { token } = await account(proxy);
    expect(await askPass(proxy, token)).toMatchObject({ status: 503, body: { error: { type: "human_pass_unavailable" } } });
  });

  it("過了保存期限的月份會清掉", async () => {
    const proxy = makeProxy();
    const { token } = await account(proxy);
    await askPass(proxy, token);
    nowValue = new Date("2028-01-15T04:00:00Z");
    await purgeOld(store, DEFAULT_POLICY, nowValue);
    expect((await driver.all("SELECT * FROM human_pass_counts")).length).toBe(0);
    expect((await driver.all("SELECT * FROM human_pass_totals")).length).toBe(0);
  });

  it("政策的數字要是整數", () => {
    expect(() => loadPolicy(JSON.stringify({ humanPassesPerMonth: { createSpace: 1.5, pair: 2 } }))).toThrow();
    expect(() => loadPolicy(JSON.stringify({ humanPassesTotalMonthly: -1 }))).toThrow();
    expect(loadPolicy(JSON.stringify({ humanPassesPerMonth: { createSpace: 1, pair: 2 } })).humanPassesPerMonth).toEqual({ createSpace: 1, pair: 2 });
  });
});
