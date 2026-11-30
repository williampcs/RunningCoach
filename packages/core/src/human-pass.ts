/**
 * 人機驗證的通行證（規格 12.49「App 裡用試用帳號代替人機驗證」）. App 裡 Turnstile 跑不起來時，
 * 有試用帳號的人向試用的代理要一張通行證，同步服務接受它代替 Turnstile 那一步.
 *
 * - 代理用私鑰（ECDSA P-256，只放在代理）簽，同步服務只拿公鑰驗：同步服務那邊外洩也簽不出通行證
 * - 格式固定：`hp1.<內容>.<簽章>`（都是 base64url），沒有演算法的欄位；簽的是 `hp1.<內容>` 的位元組
 * - 內容只有 aud、env、act、iat、exp、jti、kid：不帶帳號、憑證、裝置、同步空間的任何資訊
 * - 驗證只做檢查、不寫任何東西；用一次（jti）與每天的總數由同步服務在全部通過之後才記
 */
import { fromBase64url, toBase64url, type Key } from "./device-sync/crypto";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 同步服務讀通行證的標頭 */
export const HUMAN_PASS_HEADER = "x-human-pass";
export const HUMAN_PASS_PREFIX = "hp1";
/** 有效時間（秒） */
export const HUMAN_PASS_TTL_S = 300;
/** iat 最多可以比同步服務的時鐘快幾秒 */
export const HUMAN_PASS_SKEW_S = 60;
/** 整張通行證的長度上限 */
export const HUMAN_PASS_MAX_LENGTH = 1024;

export type HumanPassAction = "create-space" | "pair";
export const HUMAN_PASS_ACTIONS: readonly HumanPassAction[] = ["create-space", "pair"];

/** 環境的名稱（staging、production）：小寫英文字母 */
export const HUMAN_PASS_ENV = /^[a-z]{1,20}$/;

export interface HumanPassClaims {
  aud: "sync";
  env: string;
  act: HumanPassAction;
  iat: number;
  exp: number;
  jti: string;
  kid: string;
}

const FIELDS = ["aud", "env", "act", "iat", "exp", "jti", "kid"] as const;
const B64URL = /^[A-Za-z0-9_-]+$/;
/** jti：16 bytes 的 base64url（22 個字） */
const JTI = /^[A-Za-z0-9_-]{22}$/;
/** kid：公鑰 SHA-256 的前 8 bytes（11 個字） */
const KID = /^[A-Za-z0-9_-]{11}$/;
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

/** 嚴格的 base64url：只有這些字元、沒有補齊，而且重新編碼要一模一樣（不接受多餘的位元） */
function strictBase64url(text: string): Uint8Array | null {
  if (!B64URL.test(text) || text.length % 4 === 1) return null;
  try {
    const bytes = fromBase64url(text);
    return toBase64url(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}

/** 公鑰（未壓縮的 P-256 點，65 bytes）的代碼 */
export async function humanPassKid(rawPublicKey: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", rawPublicKey as Uint8Array<ArrayBuffer>));
  return toBase64url(digest.slice(0, 8));
}

export interface HumanPassSigner {
  key: Key;
  kid: string;
}

/** 代理：讀私鑰（PKCS#8 的 base64url，Worker 的 secret HUMAN_PASS_SIGNING_KEY）. 格式不對時丟錯 */
export async function importHumanPassSigner(pkcs8: string): Promise<HumanPassSigner> {
  const bytes = strictBase64url(pkcs8.trim());
  if (!bytes) throw new Error("human pass signing key: not base64url");
  // 先以可匯出的方式讀進來取公鑰（算 kid），簽章用的另外讀成不可匯出
  const extractable = await crypto.subtle.importKey("pkcs8", bytes as Uint8Array<ArrayBuffer>, ECDSA, true, ["sign"]);
  const jwk = (await crypto.subtle.exportKey("jwk", extractable)) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw new Error("human pass signing key: no public point");
  const raw = new Uint8Array([4, ...fromBase64url(jwk.x), ...fromBase64url(jwk.y)]);
  const key = await crypto.subtle.importKey("pkcs8", bytes as Uint8Array<ArrayBuffer>, ECDSA, false, ["sign"]);
  return { key, kid: await humanPassKid(raw) };
}

/** 同步服務：讀公鑰（逗號分隔，每把是未壓縮點的 base64url，Worker 的 secret HUMAN_PASS_PUBLIC_KEYS）. 格式不對的那把丟錯 */
export async function importHumanPassVerifiers(list: string): Promise<Map<string, Key>> {
  const keys = new Map<string, Key>();
  for (const item of list.split(",").map((s) => s.trim()).filter(Boolean)) {
    const raw = strictBase64url(item);
    if (!raw || raw.length !== 65 || raw[0] !== 4) throw new Error("human pass public key: not an uncompressed P-256 point");
    const key = await crypto.subtle.importKey("raw", raw as Uint8Array<ArrayBuffer>, ECDSA, false, ["verify"]);
    keys.set(await humanPassKid(raw), key);
  }
  return keys;
}

/** 代理：簽一張這一步的通行證 */
export async function signHumanPass(
  signer: HumanPassSigner,
  opts: { env: string; act: HumanPassAction; nowS: number; jti?: string; ttlS?: number },
): Promise<{ pass: string; exp: number }> {
  if (!HUMAN_PASS_ENV.test(opts.env)) throw new Error("human pass env");
  const iat = Math.floor(opts.nowS);
  const exp = iat + (opts.ttlS ?? HUMAN_PASS_TTL_S);
  const claims: HumanPassClaims = {
    aud: "sync",
    env: opts.env,
    act: opts.act,
    iat,
    exp,
    jti: opts.jti ?? toBase64url(crypto.getRandomValues(new Uint8Array(16))),
    kid: signer.kid,
  };
  const signed = `${HUMAN_PASS_PREFIX}.${toBase64url(encoder.encode(JSON.stringify(claims)))}`;
  const signature = new Uint8Array(await crypto.subtle.sign(SIGN, signer.key, encoder.encode(signed)));
  return { pass: `${signed}.${toBase64url(signature)}`, exp };
}

/** 驗證的結果：不說是哪一項沒過（invalid），只給同步服務記用過與到期用的 jti、exp */
export type HumanPassResult = { ok: true; jti: string; exp: number } | { ok: false };

/** 內容的 JSON：只接受這 7 個欄位，型別都要對 */
function parseClaims(bytes: Uint8Array): HumanPassClaims | null {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== FIELDS.length || !FIELDS.every((f) => Object.hasOwn(record, f))) return null;
  const { aud, env, act, iat, exp, jti, kid } = record;
  if (aud !== "sync") return null;
  if (typeof env !== "string" || !HUMAN_PASS_ENV.test(env)) return null;
  if (typeof act !== "string" || !(HUMAN_PASS_ACTIONS as readonly string[]).includes(act)) return null;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return null;
  if (typeof jti !== "string" || !JTI.test(jti) || strictBase64url(jti)?.length !== 16) return null;
  if (typeof kid !== "string" || !KID.test(kid)) return null;
  return record as unknown as HumanPassClaims;
}

/**
 * 同步服務：檢查格式、kid、簽章、用途、環境與期限. 只做檢查、不寫任何東西；全部通過才回 ok
 */
export async function verifyHumanPass(
  keys: Map<string, Key>,
  pass: string,
  expect: { env: string; act: HumanPassAction; nowS: number },
): Promise<HumanPassResult> {
  const fail = { ok: false } as const;
  if (keys.size === 0 || pass.length > HUMAN_PASS_MAX_LENGTH) return fail;
  const parts = pass.split(".");
  if (parts.length !== 3 || parts[0] !== HUMAN_PASS_PREFIX) return fail;
  const payload = strictBase64url(parts[1]!);
  const signature = strictBase64url(parts[2]!);
  if (!payload || !signature || signature.length !== 64) return fail;
  const claims = parseClaims(payload);
  if (!claims) return fail;
  const key = keys.get(claims.kid);
  if (!key) return fail;
  let valid = false;
  try {
    valid = await crypto.subtle.verify(SIGN, key, signature as Uint8Array<ArrayBuffer>, encoder.encode(`${parts[0]}.${parts[1]}`));
  } catch {
    valid = false;
  }
  if (!valid) return fail;
  if (claims.env !== expect.env || claims.act !== expect.act) return fail;
  const now = Math.floor(expect.nowS);
  if (claims.iat > now + HUMAN_PASS_SKEW_S || claims.exp <= now || claims.exp <= claims.iat || claims.exp - claims.iat > HUMAN_PASS_TTL_S) return fail;
  return { ok: true, jti: claims.jti, exp: claims.exp };
}

/** 產生一組金鑰（tools/human-pass-keygen.ts 用；只在使用者自己的電腦跑） */
export async function generateHumanPassKeys(): Promise<{ signingKey: string; publicKey: string; kid: string }> {
  const pair = (await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"])) as { privateKey: Key; publicKey: Key };
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { signingKey: toBase64url(pkcs8), publicKey: toBase64url(raw), kid: await humanPassKid(raw) };
}
