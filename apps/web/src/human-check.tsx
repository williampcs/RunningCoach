/**
 * 人機驗證（Cloudflare Turnstile，規格 12.10）：開始同步（建立同步空間）與開配對碼之前顯示，多數情況幾秒內自動通過.
 * site key 在建置時由 VITE_TURNSTILE_SITE_KEY 給（GitHub 的 Variables）；沒有時不顯示，直接進行（本機、模擬服務、E2E）.
 * 通過後拿到的 token 只能用一次，交給同步服務驗證.
 *
 * App 裡（規格 12.49）：Turnstile 綁我們的網域，在 App 裡多半跑不起來，所以不先試它：有試用帳號時向試用的代理要一張
 * 這一步的通行證（只放在記憶體、用一次）；沒有時說明怎麼做.
 */
import { useEffect, useRef, useState } from "react";

import { errorText, useApp } from "./app-context";
import { inNativeApp } from "./platform";
import { hasTrialAccount, requestHumanPass } from "./trial";

const SITE_KEY = (import.meta.env.VITE_TURNSTILE_SITE_KEY ?? "").trim();
const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** 這個建置有沒有人機驗證 */
export const HUMAN_CHECK_ON = SITE_KEY !== "";

/** 驗證的用途：同步服務會確認 token 是給這一步的 */
export type HumanAction = "create-space" | "pair";

/** 通過人機驗證的證明：送給同步服務的標頭（網頁版是 Turnstile 的 token，App 裡是通行證）. 用一次就丟 */
export type HumanProof = Record<string, string>;

interface TurnstileApi {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<TurnstileApi> | null = null;

/** 載入 Turnstile 的腳本（只載一次）；載不到時下次再試 */
function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("no turnstile")));
    script.onerror = () => reject(new Error("load failed"));
    document.head.appendChild(script);
  }).catch((e: unknown) => {
    loading = null;
    throw e;
  });
  return loading;
}

/**
 * 人機驗證；通過時呼叫 onProof（一次），帶著要送給同步服務的標頭. 網頁版顯示 Turnstile 的方塊，App 裡改用通行證
 */
export function HumanCheck({ action, onProof }: { action: HumanAction; onProof: (proof: HumanProof) => void }) {
  return inNativeApp() ? <AppHumanPass action={action} onProof={onProof} /> : <TurnstileCheck action={action} onToken={(token) => onProof({ "x-turnstile": token })} />;
}

/**
 * App 裡：有試用帳號時，當下向代理要一張這一步的通行證（使用者看不到多一步）；沒有試用帳號時說明怎麼做
 */
function AppHumanPass({ action, onProof }: { action: HumanAction; onProof: (proof: HumanProof) => void }) {
  const { settings, openSettings } = useApp();
  const done = useRef(onProof);
  done.current = onProof;
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const hasTrial = hasTrialAccount(settings);

  useEffect(() => {
    if (!hasTrial) return;
    let alive = true;
    setError(null);
    requestHumanPass(settings, action)
      .then((pass) => alive && done.current({ "x-human-pass": pass }))
      .catch((e: unknown) => alive && setError(errorText(e)));
    return () => {
      alive = false;
    };
    // 憑證換了才重要；其他設定改變不用重新要
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action, attempt, hasTrial, settings.proxy.token]);

  if (!hasTrial) {
    return (
      <div className="human-check" data-testid="app-human-explain">
        <p className="small">
          {action === "pair"
            ? "在 App 裡用配對碼加入要先用邀請碼啟用免費試用；也可以改用復原碼還原（不用這一步）。"
            : "在 App 裡開始同步要先用邀請碼啟用免費試用；或在網頁版開始同步，再到 App 用復原碼還原。"}
        </p>
        <div className="row">
          <button className="text" onClick={() => openSettings("ai")}>
            輸入邀請碼
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="human-check">
      {error ? (
        <div className="notice error">
          <span>{error}</span>
          <button className="text" onClick={() => setAttempt((n) => n + 1)}>
            重試
          </button>
        </div>
      ) : (
        <p className="small muted">確認中…</p>
      )}
    </div>
  );
}

/**
 * 顯示 Turnstile 的方塊；通過時呼叫 onToken（一次）. 失敗、過期時顯示說明與「重試」；取消由外面的按鈕處理
 */
function TurnstileCheck({ action, onToken }: { action: HumanAction; onToken: (token: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const done = useRef(onToken);
  done.current = onToken;
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    let widget: string | null = null;
    let api: TurnstileApi | null = null;
    setError(null);
    loadTurnstile()
      .then((loaded) => {
        if (!alive || !box.current) return;
        api = loaded;
        widget = loaded.render(box.current, {
          sitekey: SITE_KEY,
          action,
          theme: "auto",
          language: "zh-tw",
          size: "flexible",
          callback: (token: string) => alive && done.current(token),
          "error-callback": () => {
            if (alive) setError("人機驗證沒有完成。請按「重試」；一直不行的話，換個網路或稍後再試。");
            // 交給我們顯示說明，不讓 Turnstile 自己一直重試
            return true;
          },
          "expired-callback": () => alive && setError("人機驗證過期了，請按「重試」。"),
        });
      })
      .catch(() => alive && setError("無法載入人機驗證（可能被瀏覽器的擋廣告功能擋住，或網路不穩）。請按「重試」。"));
    return () => {
      alive = false;
      if (api && widget !== null) {
        try {
          api.remove(widget);
        } catch {
          // 已經移除
        }
      }
    };
  }, [action, attempt]);

  return (
    <div className="human-check">
      <p className="small muted">先確認你不是機器人，通常幾秒內會自動完成。</p>
      <div ref={box} className="human-check-box" />
      {error && (
        <div className="notice error">
          <span>{error}</span>
          <button className="text" onClick={() => setAttempt((n) => n + 1)}>
            重試
          </button>
        </div>
      )}
    </div>
  );
}
