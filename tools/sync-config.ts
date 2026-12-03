/**
 * 部署同步服務前填入 apps/sync/wrangler.toml（規格 12.10、12.19）：由 .github/workflows/sync.yml（正式）與
 * staging.yml（staging）在部署前執行；帳號相關的值都從 GitHub 的 Variables 來，不寫進 repo.
 *
 *   WORKER_NAME     Worker 的名稱（選填，預設照 wrangler.toml：running-coach-sync）
 *   DATABASE_NAME   D1 資料庫的名稱（選填，預設照 wrangler.toml）
 *   DATABASE_ID     D1 資料庫的 id（必填）
 *   WEB_URLS        允許連線的網頁網址，以空白或逗號分隔（必填，至少一個；只取來源）
 *   INTERVALS_CLIENT_ID  用 Intervals.icu 登入的 client_id（選填，規格 12.37；client_secret 由 workflow 另外用 wrangler secret 寫入）
 *   DAILY_WRITE_BUDGET   整個服務每天估算最多寫入幾列（選填，規格 12.10；沒有時用程式裡的預設）
 *   TURNSTILE_SITE_KEY   網頁版的人機驗證 site key（選填，規格 12.10）：有的話 Worker 才驗證（secret key 由 workflow 另外用 wrangler secret 寫入）
 *   HUMAN_PASS_ENV       App 裡的通行證用的環境名稱（選填，規格 12.49；staging）：公鑰由 workflow 另外用 wrangler secret 寫入
 *   APP_ORIGIN           也允許 iOS App 的來源（選填，規格 12.49；staging）：只接受完全相同的 capacitor://localhost，其他的值都失敗
 *
 * 允許的來源設錯，那個網址的同步就會失敗：網址不是 https、沒有任何網址、wrangler.toml 的格式和預期不同時
 * 直接失敗、不部署，正式的同步服務維持上一次的設定.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface SyncDeployConfig {
  workerName?: string;
  databaseName?: string;
  databaseId: string;
  webUrls: string;
  intervalsClientId?: string;
  dailyWriteBudget?: string;
  /** 網頁版有 Turnstile 的 site key：Worker 驗證人機驗證的 token */
  turnstile?: boolean;
  /** App 裡的通行證的環境名稱（規格 12.49；同步服務與代理共用這個欄位） */
  humanPassEnv?: string;
  /** 也允許 iOS App 的來源（規格 12.49）：只能是 APP_ORIGIN；同步服務與代理共用這個欄位 */
  appOrigin?: string;
}

/**
 * iOS App（Capacitor）的來源（規格 12.49）. 不是 https，所以不能放進 WEB_URLS；另外用 APP_ORIGIN 開，
 * 只接受完全相同的這一個（不接受萬用字元、ionic://、http://localhost、null 等），安全 session 的條件（9.4「iOS App 的連線」）
 */
export const APP_ORIGIN = "capacitor://localhost";

/** APP_ORIGIN 的設定轉成要加進允許清單的來源：沒設定是空的；設了別的值就失敗、不部署 */
export function appOrigins(value: string | undefined): string[] {
  const v = value?.trim() ?? "";
  if (!v) return [];
  if (v !== APP_ORIGIN) throw new Error(`APP_ORIGIN 只能是 ${APP_ORIGIN}（或不設定）：${v}`);
  return [APP_ORIGIN];
}

/** 部署的允許來源：網頁的網址（https）加上有開的 App 來源 */
export function deployOrigins(config: Pick<SyncDeployConfig, "webUrls" | "appOrigin">): string[] {
  return [...allowedOrigins(config.webUrls), ...appOrigins(config.appOrigin)];
}

/** 網址轉成去掉重複的來源（https://host）；有任何一個不是 https 的網址就失敗 */
export function allowedOrigins(webUrls: string): string[] {
  const origins: string[] = [];
  for (const value of webUrls.split(/[\s,]+/).filter(Boolean)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`不是網址：${value}`);
    }
    if (url.protocol !== "https:") throw new Error(`網頁的網址要是 https：${value}`);
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  if (origins.length === 0) throw new Error("沒有任何允許的網頁網址：沒有網頁可以連線同步服務，不部署");
  return origins;
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** 把設定填進 wrangler.toml 的內容；每個要填的欄位都要剛好出現一次 */
export function fillWranglerToml(toml: string, config: SyncDeployConfig): string {
  if (!/^[0-9a-f-]+$/i.test(config.databaseId)) throw new Error("D1 資料庫的 id 格式不對（應該是 xxxxxxxx-xxxx-… 的形式）");
  for (const name of [config.workerName, config.databaseName]) {
    if (name && !NAME.test(name)) throw new Error(`名稱只能有小寫英文、數字與 -：${name}`);
  }
  const origins = deployOrigins(config).join(",");
  if (config.intervalsClientId && !/^[A-Za-z0-9._-]{1,200}$/.test(config.intervalsClientId)) throw new Error("Intervals.icu 的 client_id 格式不對");
  if (config.dailyWriteBudget && !/^[1-9][0-9]{2,6}$/.test(config.dailyWriteBudget)) throw new Error("DAILY_WRITE_BUDGET 要是 100 到 9999999 的整數");
  if (config.humanPassEnv && !/^[a-z]{1,20}$/.test(config.humanPassEnv)) throw new Error("HUMAN_PASS_ENV 只能是小寫英文字母（例：staging）");
  const replace = (text: string, pattern: RegExp, line: string | undefined): string => {
    if (line === undefined) return text;
    const matches = text.match(new RegExp(pattern.source, "gm"));
    if (matches?.length !== 1) throw new Error(`wrangler.toml 裡的 ${pattern.source} 應該剛好一行，找到 ${matches?.length ?? 0} 行`);
    return text.replace(new RegExp(pattern.source, "m"), line);
  };
  let out = toml;
  out = replace(out, /^name = ".*"$/, config.workerName && `name = "${config.workerName}"`);
  out = replace(out, /^database_name = ".*"$/, config.databaseName && `database_name = "${config.databaseName}"`);
  out = replace(out, /^database_id = ""$/, `database_id = "${config.databaseId}"`);
  out = replace(out, /^ALLOWED_ORIGINS = ""$/, `ALLOWED_ORIGINS = "${origins}"`);
  out = replace(out, /^INTERVALS_CLIENT_ID = ""$/, config.intervalsClientId && `INTERVALS_CLIENT_ID = "${config.intervalsClientId}"`);
  out = replace(out, /^DAILY_WRITE_BUDGET = ""$/, config.dailyWriteBudget && `DAILY_WRITE_BUDGET = "${config.dailyWriteBudget}"`);
  out = replace(out, /^TURNSTILE = ""$/, config.turnstile ? `TURNSTILE = "on"` : undefined);
  out = replace(out, /^HUMAN_PASS_ENV = ""$/, config.humanPassEnv && `HUMAN_PASS_ENV = "${config.humanPassEnv}"`);
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const path = fileURLToPath(new URL("../apps/sync/wrangler.toml", import.meta.url));
  const env = process.env;
  try {
    const config: SyncDeployConfig = {
      workerName: env.WORKER_NAME || undefined,
      databaseName: env.DATABASE_NAME || undefined,
      databaseId: env.DATABASE_ID ?? "",
      webUrls: env.WEB_URLS ?? "",
      intervalsClientId: env.INTERVALS_CLIENT_ID?.trim() || undefined,
      dailyWriteBudget: env.DAILY_WRITE_BUDGET?.trim() || undefined,
      turnstile: Boolean(env.TURNSTILE_SITE_KEY?.trim()),
      humanPassEnv: env.HUMAN_PASS_ENV?.trim() || undefined,
      appOrigin: env.APP_ORIGIN?.trim() || undefined,
    };
    writeFileSync(path, fillWranglerToml(readFileSync(path, "utf8"), config));
    // 只印公開的網址；D1 的 id 不印（Actions 的紀錄在公開的 repo 看得到）
    console.log(`Worker：${config.workerName ?? "（照 wrangler.toml）"}`);
    console.log(`允許的來源：${deployOrigins(config).join(" ")}`);
    // client_id 是公開的（網頁的授權網址裡也有），只印有沒有設定
    console.log(`Intervals.icu 登入：${config.intervalsClientId ? "有設定 client_id" : "沒有設定"}`);
    console.log(`每天的寫入上限：${config.dailyWriteBudget ?? "預設"}`);
    console.log(`人機驗證：${config.turnstile ? "開啟（要有 Worker 的 TURNSTILE_SECRET_KEY）" : "沒有設定"}`);
  } catch (e) {
    console.error(`::error::${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
