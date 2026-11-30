/** Cloudflare Workers 進入點 — 用量存在 D1. */
import { HUMAN_PASS_ENV, importHumanPassSigner, type HumanPassSigner } from "@running-coach/core/human-pass";
import type { Row, SqlDriver, SqlValue } from "@running-coach/core";
import { SqlRateLimiter } from "@running-coach/core/rate-limit";

import { createProxy, purgeOld } from "./handler";
import { loadPolicy } from "./policy";
import { AccountStore } from "./store";

interface Env {
  DB: D1Database;
  ANTHROPIC_API_KEY: string;
  ADMIN_TOKEN?: string;
  /** 以逗號分隔的網頁來源 */
  ALLOWED_ORIGINS?: string;
  /** 覆寫預設政策的 JSON */
  PROXY_POLICY?: string;
  /** 來源 IP 的代碼用的金鑰（Worker 的 secret，部署時寫入） */
  RATE_LIMIT_HASH_KEY?: string;
  /** App 裡代替人機驗證的通行證（規格 12.49）：簽章的私鑰（Worker 的 secret）與這個環境的名稱（var） */
  HUMAN_PASS_SIGNING_KEY?: string;
  HUMAN_PASS_ENV?: string;
}

function d1Driver(db: D1Database): SqlDriver {
  return {
    async exec(sql) {
      const statements = sql
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      await db.batch(statements.map((s) => db.prepare(s)));
    },
    async run(sql, params: SqlValue[] = []) {
      const result = await db.prepare(sql).bind(...params).run();
      return { lastInsertRowid: result.meta.last_row_id, changes: result.meta.changes };
    },
    async all(sql, params: SqlValue[] = []) {
      return (await db.prepare(sql).bind(...params).all<Row>()).results;
    },
  };
}

/** 通行證的私鑰：同一組字串只讀一次；格式不對時不發（記一行警告） */
let passSigner: { source: string; signer: Promise<HumanPassSigner | null> } | undefined;
async function humanPassOf(env: Env): Promise<{ signer: HumanPassSigner; env: string } | undefined> {
  const source = env.HUMAN_PASS_SIGNING_KEY?.trim() ?? "";
  const name = env.HUMAN_PASS_ENV?.trim() ?? "";
  if (!source || !HUMAN_PASS_ENV.test(name)) return undefined;
  if (passSigner?.source !== source) {
    passSigner = {
      source,
      signer: importHumanPassSigner(source).catch(() => {
        console.warn("WARNING human pass signing key is malformed");
        return null;
      }),
    };
  }
  const signer = await passSigner.signer;
  return signer ? { signer, env: name } : undefined;
}

// 每個執行個體只建立一次資料表
let ready: Promise<{ store: AccountStore; limiter: SqlRateLimiter }> | undefined;

function storeOf(env: Env): Promise<{ store: AccountStore; limiter: SqlRateLimiter }> {
  ready ??= (async () => {
    const driver = d1Driver(env.DB);
    const store = new AccountStore(driver);
    await store.init();
    // 每分鐘次數的計數也在同一個 D1：所有執行個體共用
    const limiter = new SqlRateLimiter(driver);
    await limiter.init();
    return { store, limiter };
  })();
  return ready;
}

export default {
  /** 每天一次（wrangler.toml 的 crons）：刪掉過了保存期限的用量紀錄 */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const { store, limiter } = await storeOf(env);
        const removed = await purgeOld(store, loadPolicy(env.PROXY_POLICY));
        const rates = await limiter.purge();
        console.log(`purged daily=${removed.daily} monthly=${removed.monthly} rates=${rates}`);
      })(),
    );
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { store, limiter } = await storeOf(env);
    const handle = createProxy({
      store,
      rateLimiter: limiter,
      policy: loadPolicy(env.PROXY_POLICY),
      upstream: { baseUrl: "https://api.anthropic.com", apiKey: env.ANTHROPIC_API_KEY },
      adminToken: env.ADMIN_TOKEN,
      allowedOrigins: (env.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      waitUntil: (promise) => ctx.waitUntil(promise),
      log: (line) => console.log(line),
      hashKey: env.RATE_LIMIT_HASH_KEY,
      humanPass: await humanPassOf(env),
    });
    return handle(request);
  },
};
