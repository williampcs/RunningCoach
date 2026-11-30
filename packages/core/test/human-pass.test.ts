/** 人機驗證的通行證（規格 12.49）：代理簽、同步服務驗；壞掉的、過期的、別的用途或環境的都不行. */
import { describe, expect, it } from "vitest";

import { toBase64url } from "../src/device-sync/crypto";
import {
  generateHumanPassKeys,
  HUMAN_PASS_MAX_LENGTH,
  importHumanPassSigner,
  importHumanPassVerifiers,
  signHumanPass,
  verifyHumanPass,
  type HumanPassSigner,
} from "../src/human-pass";

const NOW = 1_800_000_000;
const encoder = new TextEncoder();

async function setup() {
  const keys = await generateHumanPassKeys();
  const signer = await importHumanPassSigner(keys.signingKey);
  const verifiers = await importHumanPassVerifiers(keys.publicKey);
  return { keys, signer, verifiers };
}

/** 用同一把私鑰簽任意內容（測試多餘的欄位、型別不對等：簽章是對的，內容不合格） */
async function signRaw(signer: HumanPassSigner, claims: unknown): Promise<string> {
  const signed = `hp1.${toBase64url(encoder.encode(JSON.stringify(claims)))}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.key, encoder.encode(signed)));
  return `${signed}.${toBase64url(sig)}`;
}

const base = (signer: HumanPassSigner) => ({ aud: "sync", env: "staging", act: "create-space", iat: NOW, exp: NOW + 300, jti: toBase64url(new Uint8Array(16).fill(7)), kid: signer.kid });
const expect0 = { env: "staging", act: "create-space" as const, nowS: NOW + 10 };

describe("human pass", () => {
  it("accepts a fresh pass for the same action and environment, without anything about the account", async () => {
    const { signer, verifiers, keys } = await setup();
    const { pass, exp } = await signHumanPass(signer, { env: "staging", act: "create-space", nowS: NOW });
    expect(exp).toBe(NOW + 300);
    const result = await verifyHumanPass(verifiers, pass, expect0);
    expect(result).toMatchObject({ ok: true, exp: NOW + 300 });
    const claims = JSON.parse(Buffer.from(pass.split(".")[1]!, "base64url").toString());
    expect(Object.keys(claims).sort()).toEqual(["act", "aud", "env", "exp", "iat", "jti", "kid"]);
    expect(claims.kid).toBe(keys.kid);
  });

  it("rejects wrong action, environment and audience", async () => {
    const { signer, verifiers } = await setup();
    const { pass } = await signHumanPass(signer, { env: "staging", act: "pair", nowS: NOW });
    expect((await verifyHumanPass(verifiers, pass, expect0)).ok).toBe(false);
    const prod = await signHumanPass(signer, { env: "production", act: "create-space", nowS: NOW });
    expect((await verifyHumanPass(verifiers, prod.pass, expect0)).ok).toBe(false);
    const aud = await signRaw(signer, { ...base(signer), aud: "proxy" });
    expect((await verifyHumanPass(verifiers, aud, expect0)).ok).toBe(false);
  });

  it("rejects expired, not yet valid and too long lived passes", async () => {
    const { signer, verifiers } = await setup();
    const { pass } = await signHumanPass(signer, { env: "staging", act: "create-space", nowS: NOW });
    expect((await verifyHumanPass(verifiers, pass, { ...expect0, nowS: NOW + 300 })).ok).toBe(false);
    expect((await verifyHumanPass(verifiers, pass, { ...expect0, nowS: NOW + 299 })).ok).toBe(true);
    // iat 在 60 秒以上的未來
    expect((await verifyHumanPass(verifiers, pass, { ...expect0, nowS: NOW - 61 })).ok).toBe(false);
    expect((await verifyHumanPass(verifiers, pass, { ...expect0, nowS: NOW - 60 })).ok).toBe(true);
    const long = await signRaw(signer, { ...base(signer), exp: NOW + 301 });
    expect((await verifyHumanPass(verifiers, long, expect0)).ok).toBe(false);
    const backwards = await signRaw(signer, { ...base(signer), exp: NOW });
    expect((await verifyHumanPass(verifiers, backwards, { ...expect0, nowS: NOW - 5 })).ok).toBe(false);
  });

  it("rejects a pass signed by another key or with an unknown kid", async () => {
    const a = await setup();
    const b = await setup();
    const { pass } = await signHumanPass(b.signer, { env: "staging", act: "create-space", nowS: NOW });
    expect((await verifyHumanPass(a.verifiers, pass, expect0)).ok).toBe(false);
    // 別的私鑰簽、kid 冒用 a 的
    const forged = await signRaw(b.signer, { ...base(b.signer), kid: a.signer.kid });
    expect((await verifyHumanPass(a.verifiers, forged, expect0)).ok).toBe(false);
    // 兩把都在清單裡時（換金鑰），各自的都可以
    const both = await importHumanPassVerifiers(`${a.keys.publicKey}, ${b.keys.publicKey}`);
    expect((await verifyHumanPass(both, pass, expect0)).ok).toBe(true);
    // 沒有公鑰：一律不行
    expect((await verifyHumanPass(new Map(), pass, expect0)).ok).toBe(false);
  });

  it("rejects tampered content and malformed passes", async () => {
    const { signer, verifiers } = await setup();
    const { pass } = await signHumanPass(signer, { env: "staging", act: "create-space", nowS: NOW });
    const [p, c, s] = pass.split(".") as [string, string, string];
    const tampered = toBase64url(encoder.encode(JSON.stringify({ ...JSON.parse(Buffer.from(c, "base64url").toString()), exp: NOW + 200 })));
    const bad = [
      `${p}.${tampered}.${s}`,
      `hp2.${c}.${s}`,
      `${p}.${c}`,
      `${p}.${c}.${s}.x`,
      `${p}.${c}.${s}=`,
      `${p}.${c}+.${s}`,
      `${p}.${c}.${s.slice(0, -4)}`,
      `${p}.${c}.${toBase64url(new Uint8Array(72))}`,
      "",
      "x".repeat(HUMAN_PASS_MAX_LENGTH + 1),
    ];
    for (const value of bad) expect((await verifyHumanPass(verifiers, value, expect0)).ok, value.slice(0, 40)).toBe(false);
  });

  it("accepts only the seven fields with the right types", async () => {
    const { signer, verifiers } = await setup();
    const ok = await signRaw(signer, base(signer));
    expect((await verifyHumanPass(verifiers, ok, expect0)).ok).toBe(true);
    const { kid: _kid, ...noKid } = base(signer);
    const variants: unknown[] = [
      { ...base(signer), extra: 1 },
      { ...base(signer), account: "acct_1" },
      noKid,
      { ...base(signer), iat: NOW + 0.5 },
      { ...base(signer), exp: String(NOW + 300) },
      { ...base(signer), jti: "short" },
      { ...base(signer), jti: toBase64url(new Uint8Array(17)) },
      { ...base(signer), act: "delete" },
      { ...base(signer), env: "Staging" },
      [base(signer)],
      "hello",
    ];
    for (const v of variants) expect((await verifyHumanPass(verifiers, await signRaw(signer, v), expect0)).ok, JSON.stringify(v)).toBe(false);
  });

  it("rejects malformed keys", async () => {
    await expect(importHumanPassSigner("not a key!")).rejects.toThrow();
    await expect(importHumanPassVerifiers("abc")).rejects.toThrow();
    expect((await importHumanPassVerifiers("")).size).toBe(0);
  });
});
