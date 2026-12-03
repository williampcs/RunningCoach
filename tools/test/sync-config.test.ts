import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { allowedOrigins, appOrigins, fillWranglerToml } from "../sync-config";

const TOML = readFileSync(new URL("../../apps/sync/wrangler.toml", import.meta.url), "utf8");
const ID = "00000000-1111-2222-3333-444444444444";

describe("allowedOrigins", () => {
  it("keeps only the origins, without duplicates", () => {
    expect(allowedOrigins("https://app.zone2mate.com/ https://running-coach-bgb.pages.dev,https://app.zone2mate.com")).toEqual([
      "https://app.zone2mate.com",
      "https://running-coach-bgb.pages.dev",
    ]);
  });

  it("ignores an unset extra address", () => {
    // OLD_WEB_URL 沒設定時是空字串
    expect(allowedOrigins("https://app.zone2mate.com ")).toEqual(["https://app.zone2mate.com"]);
  });

  it("refuses to deploy without any address", () => {
    expect(() => allowedOrigins("  ")).toThrow(/沒有任何允許的網頁網址/);
  });

  it("refuses anything that is not https", () => {
    expect(() => allowedOrigins("http://app.zone2mate.com")).toThrow(/https/);
    expect(() => allowedOrigins("app.zone2mate.com")).toThrow(/不是網址/);
  });
});

describe("appOrigins（規格 12.49）", () => {
  it("沒設定時不加任何來源", () => {
    expect(appOrigins(undefined)).toEqual([]);
    expect(appOrigins("  ")).toEqual([]);
  });

  it("只接受完全相同的 capacitor://localhost", () => {
    expect(appOrigins("capacitor://localhost")).toEqual(["capacitor://localhost"]);
    expect(appOrigins(" capacitor://localhost ")).toEqual(["capacitor://localhost"]);
    for (const value of ["capacitor://localhost/", "Capacitor://localhost", "capacitor://*", "ionic://localhost", "http://localhost", "null", "*", "capacitor://localhost,https://evil.example"]) {
      expect(() => appOrigins(value), value).toThrow("APP_ORIGIN 只能是");
    }
  });

  it("開了時加在網頁的網址後面；網頁的網址照樣要有", () => {
    const out = fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://staging.zone2mate.com", appOrigin: "capacitor://localhost" });
    expect(out).toContain('ALLOWED_ORIGINS = "https://staging.zone2mate.com,capacitor://localhost"');
    expect(() => fillWranglerToml(TOML, { databaseId: ID, webUrls: "", appOrigin: "capacitor://localhost" })).toThrow(/沒有任何允許的網頁網址/);
  });
});

describe("fillWranglerToml", () => {
  it("fills in production without renaming the worker", () => {
    const out = fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com https://running-coach-bgb.pages.dev" });
    expect(out).toContain('name = "running-coach-sync"\n');
    expect(out).toContain('database_name = "running-coach-sync"\n');
    expect(out).toContain(`database_id = "${ID}"`);
    expect(out).toContain('ALLOWED_ORIGINS = "https://app.zone2mate.com,https://running-coach-bgb.pages.dev"');
  });

  it("fills in staging with its own worker and database", () => {
    const out = fillWranglerToml(TOML, {
      workerName: "running-coach-sync-staging",
      databaseName: "running-coach-sync-staging",
      databaseId: ID,
      webUrls: "https://staging.zone2mate.com",
    });
    expect(out).toContain('name = "running-coach-sync-staging"\n');
    expect(out).toContain('database_name = "running-coach-sync-staging"\n');
    expect(out).toContain('ALLOWED_ORIGINS = "https://staging.zone2mate.com"');
    // 其他設定不變（不保留請求日誌）
    expect(out).toContain("[observability]\nenabled = false");
  });

  it("fills in the Intervals.icu client_id only when set (規格 12.37)", () => {
    const without = fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com" });
    expect(without).toContain('INTERVALS_CLIENT_ID = ""');
    const withId = fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com", intervalsClientId: "123" });
    expect(withId).toContain('INTERVALS_CLIENT_ID = "123"');
    expect(withId).not.toContain("client_secret =");
    expect(() => fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com", intervalsClientId: 'x"; evil' })).toThrow(/client_id/);
  });

  it("fills in the daily write budget and turns on the human check only when set (規格 12.10)", () => {
    const without = fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com" });
    expect(without).toContain('DAILY_WRITE_BUDGET = ""');
    expect(without).toContain('TURNSTILE = ""');
    const filled = fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com", dailyWriteBudget: "10000", turnstile: true });
    expect(filled).toContain('DAILY_WRITE_BUDGET = "10000"');
    expect(filled).toContain('TURNSTILE = "on"');
    expect(() => fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com", dailyWriteBudget: "lots" })).toThrow(/DAILY_WRITE_BUDGET/);
  });

  it("fills in the human pass environment only when set (規格 12.49)", () => {
    expect(fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com" })).toContain('HUMAN_PASS_ENV = ""');
    expect(fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com", humanPassEnv: "staging" })).toContain('HUMAN_PASS_ENV = "staging"');
    expect(() => fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com", humanPassEnv: 'x"; evil' })).toThrow(/HUMAN_PASS_ENV/);
  });

  it("refuses a malformed database id or name", () => {
    expect(() => fillWranglerToml(TOML, { databaseId: "", webUrls: "https://app.zone2mate.com" })).toThrow(/id/);
    expect(() => fillWranglerToml(TOML, { databaseId: 'x"; evil', webUrls: "https://app.zone2mate.com" })).toThrow(/id/);
    expect(() => fillWranglerToml(TOML, { workerName: "Bad Name", databaseId: ID, webUrls: "https://app.zone2mate.com" })).toThrow(/名稱/);
  });

  it("fails when wrangler.toml was already filled in", () => {
    const once = fillWranglerToml(TOML, { databaseId: ID, webUrls: "https://app.zone2mate.com" });
    expect(() => fillWranglerToml(once, { databaseId: ID, webUrls: "https://app.zone2mate.com" })).toThrow(/剛好一行/);
  });
});
