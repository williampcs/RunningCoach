import { useEffect, useRef, useState } from "react";

import QRCode from "qrcode";

import {
  deriveKeys,
  fromBase64url,
  newPairKey,
  newPairNonce,
  newRootKey,
  openRoot,
  pairCommitment,
  pairFingerprint,
  pairSecrets,
  parseRecoveryCode,
  recoveryCode,
  sealRoot,
  SyncApiError,
  SyncCooldownError,
  SyncEngine,
  SyncRekeyUnknownError,
  toBase64url,
  type PairSecrets,
  type RekeyProgress,
  type SyncDevice,
  type SyncDevices,
} from "@running-coach/core";

import { errorText, useApp } from "../app-context";
import { InfoTip } from "../ui";
import { HUMAN_CHECK_ON, HumanCheck, type HumanProof } from "../human-check";
import { defaultDeviceLabel, deleteDeviceIdentity, loadDeviceIdentity } from "../device-identity";
import { checkPassword, lockEnabled } from "../settings";
import { clearRemoved, deviceName, deviceTime, removedHere } from "./DeviceAlerts";
import { PrivacyLink } from "./PrivacyLink";
import { EXPIRY_TEXT, expiredSince, MANY_RECORDS, rekeyDaysLeft, rekeyKeyStore } from "../device-sync";

interface Slot {
  newPub: string;
  commitment: string;
  oldPub: string | null;
  nonce: string | null;
  box: string | null;
}

const POLL_MS = 2_000;
const PAIR_TTL_MS = 10 * 60_000;
/** 舊裝置送出公開金鑰後，等新裝置回應多久 */
const HELLO_WAIT_MS = 60_000;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function timeText(iso: string | null): string {
  if (!iso) return "還沒同步過";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("zh-TW", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/**
 * 新裝置：顯示 QR code 與配對碼，等舊裝置的公開金鑰；收到後才公開亂數（規格 12.10 的配對），
 * 顯示確認數字讓使用者在舊裝置輸入，再等舊裝置傳來加密的同步金鑰
 */
function JoinFlow({ onDone, onCancel }: { onDone: (root: Uint8Array) => Promise<void>; onCancel: () => void }) {
  const { deviceSync } = useApp();
  const api = deviceSync.api!;
  const [slot, setSlot] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [box, setBox] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 人機驗證（有設定時）通過後的證明（Turnstile 的 token 或 App 的通行證）：拿到才建立配對碼 */
  const [human, setHuman] = useState<HumanProof | null>(null);
  const secrets = useRef<PairSecrets | null>(null);
  const waitingHuman = HUMAN_CHECK_ON && !human;

  useEffect(() => {
    if (waitingHuman) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    (async () => {
      const key = await newPairKey();
      const nonce = newPairNonce();
      const commitment = await pairCommitment(nonce);
      const { slot: code } = await api.request<{ slot: string }>(
        "POST",
        "/v1/pair",
        { pub: key.pub, commitment },
        undefined,
        human ?? undefined,
      );
      if (!alive) return;
      setSlot(code);
      const link = `${location.origin}${location.pathname}#pair=${code}.${await pairFingerprint(key.pub, commitment)}`;
      const svg = await QRCode.toString(link, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
      if (alive) setQr(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      let oldPub: string | null = null;
      const poll = async () => {
        if (!alive) return;
        if (Date.now() - started > PAIR_TTL_MS) {
          setError("配對碼已經過期，請重新開始。");
          return;
        }
        try {
          const s = await api.request<Slot>("GET", `/v1/pair/${code}`);
          // 只用第一次收到的公開金鑰；之後被換掉就整個作廢
          if (oldPub !== null && s.oldPub !== oldPub) throw new Error("配對的資料被改過，請重新開始。");
          if (s.oldPub && !secrets.current) {
            oldPub = s.oldPub;
            secrets.current = await pairSecrets(key, s.oldPub, key.pub, s.oldPub, nonce);
            await api.request("POST", `/v1/pair/${code}/nonce`, { nonce });
            if (alive) setConfirm(secrets.current.confirm);
          }
          if (s.box && secrets.current) {
            if (alive) setBox(s.box);
            return;
          }
        } catch (e) {
          if (alive) setError(errorText(e));
          return;
        }
        timer = setTimeout(() => void poll(), POLL_MS);
      };
      void poll();
    })().catch((e) => alive && setError(errorText(e)));
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [api, waitingHuman, human]);

  async function accept() {
    try {
      const root = await openRoot(secrets.current!, box!);
      await api.request("DELETE", `/v1/pair/${slot}`).catch(() => undefined);
      await onDone(root);
    } catch (e) {
      setError(`無法解開另一台傳來的金鑰（${errorText(e)}）。請重新開始。`);
    }
  }

  async function cancel() {
    if (slot) await api.request("DELETE", `/v1/pair/${slot}`).catch(() => undefined);
    onCancel();
  }

  if (waitingHuman) {
    return (
      <div className="pairing">
        <HumanCheck action="pair" onProof={setHuman} />
        <div className="row">
          <button className="text" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="pairing">
      <ol className="small">
        <li>在已經開啟同步的那台：手機可以直接用相機掃下面的 QR code；電腦的話到「設定 → 多裝置同步 → 新增裝置」輸入配對碼。</li>
        <li>這裡會顯示一組六位數字，在那台輸入。那台顯示「已傳送」之後，再在這台按「加入」。</li>
      </ol>
      {qr && !confirm && <img className="pair-qr" src={qr} alt={`配對用的 QR code，配對碼 ${slot}`} />}
      {slot && !confirm && (
        <p>
          配對碼：<strong className="pair-code">{slot.slice(0, 4)}-{slot.slice(4)}</strong>
          <span className="muted small">（10 分鐘內有效）</span>
        </p>
      )}
      {!slot && !error && <p className="muted small">建立配對碼…</p>}
      {confirm && (
        <div className="notice info">
          <span>
            確認數字：<strong className="pair-confirm">{confirm}</strong>
          </span>
          <span className="small">在另一台輸入這組數字。另一台顯示「已傳送」之後才按「加入」；另一台說數字不對的話，按取消。</span>
        </div>
      )}
      {error && <div className="notice error">{error}</div>}
      <div className="row">
        <button className="primary" disabled={!box || !confirm || Boolean(error)} onClick={() => void accept()}>
          {box ? "另一台已傳送，加入" : confirm ? "等另一台輸入數字…" : "等另一台…"}
        </button>
        <button className="text" onClick={() => void cancel()}>取消</button>
      </div>
    </div>
  );
}

/** 配對碼與 QR code 帶的指紋（手動輸入時沒有指紋） */
function parsePairCode(text: string): { slot: string; fingerprint: string | null } {
  const [code = "", fingerprint] = text.trim().split(".");
  return { slot: code.toUpperCase().replace(/[^0-9A-Z]/g, ""), fingerprint: fingerprint ?? null };
}

/**
 * 顯示中的復原碼與配對碼的輸入畫面：多久後自動收起（規格 12.26 的後續）. 切到別的 App 時視窗沒有隱藏，
 * 不會觸發 visibilitychange，所以加上時間的限制；E2E 可以用 window.__zone2mateAutoHideSeconds 縮短
 */
const AUTO_HIDE_SECONDS = 60;
const autoHideSeconds = () => {
  const override = (globalThis as { __zone2mateAutoHideSeconds?: unknown }).__zone2mateAutoHideSeconds;
  return typeof override === "number" && override > 0 ? override : AUTO_HIDE_SECONDS;
};

/** 倒數；active 時從頭開始，到 0 時呼叫 onExpire。restart 讓使用者「再顯示一分鐘」 */
function useAutoHide(active: boolean, onExpire: () => void): { left: number; restart: () => void } {
  const [deadline, setDeadline] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const expire = useRef(onExpire);
  expire.current = onExpire;
  useEffect(() => {
    setDeadline(active ? Date.now() + autoHideSeconds() * 1000 : null);
  }, [active]);
  useEffect(() => {
    if (deadline === null) return;
    const tick = () => {
      const t = Date.now();
      setNow(t);
      if (t >= deadline) {
        setDeadline(null);
        expire.current();
      }
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [deadline]);
  return {
    left: deadline === null ? 0 : Math.max(0, Math.ceil((deadline - now) / 1000)),
    restart: () => setDeadline(Date.now() + autoHideSeconds() * 1000),
  };
}

/** 「N 秒後收起」與「再顯示一分鐘」（不用再確認） */
function AutoHideNote({ left, restart }: { left: number; restart: () => void }) {
  return (
    <p className="small muted auto-hide" role="timer" aria-live="off">
      <span className="auto-hide-left">{left} 秒後收起</span>{" "}
      <button type="button" className="link" onClick={restart}>
        再顯示一分鐘
      </button>
    </p>
  );
}

/** 舊裝置：輸入或從連結帶入配對碼，輸入新裝置上顯示的數字，相符才把加密的同步金鑰傳給新裝置 */
function AddDeviceFlow({ initialCode, onClose }: { initialCode: string; onClose: () => void }) {
  const { deviceSync, settings } = useApp();
  const api = deviceSync.api!;
  const fromLink = Boolean(initialCode);
  const [code, setCode] = useState(initialCode);
  const [ready, setReady] = useState(false);
  const [typed, setTyped] = useState("");
  const [tries, setTries] = useState(0);
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const secrets = useRef<PairSecrets | null>(null);
  const { slot, fingerprint } = parsePairCode(code);
  // 輸入配對碼的畫面一段時間後收起；配對進行中（等新裝置、輸入數字、已傳送）不收起
  const autoHide = useAutoHide(!busy && !ready && !sent, onClose);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      // 新裝置的公開金鑰與承諾只讀這一次
      const first = await api.request<Slot>("GET", `/v1/pair/${slot}`);
      if (fingerprint && (await pairFingerprint(first.newPub, first.commitment)) !== fingerprint) {
        throw new Error("配對的資料和 QR code 不符，可能被改過。已停止配對。");
      }
      const mine = await newPairKey();
      await api.request("POST", `/v1/pair/${slot}/hello`, { pub: mine.pub });
      // 等新裝置公開亂數，確認和一開始的承諾相符
      const until = Date.now() + HELLO_WAIT_MS;
      let nonce: string | null = null;
      while (!nonce) {
        if (Date.now() > until) throw new Error("新裝置沒有回應。請確認那台還開著配對畫面，再重新開始。");
        await wait(POLL_MS);
        const s = await api.request<Slot>("GET", `/v1/pair/${slot}`);
        if (s.newPub !== first.newPub || s.commitment !== first.commitment || s.oldPub !== mine.pub) {
          throw new Error("配對的資料被改過。已停止配對。");
        }
        nonce = s.nonce;
      }
      if ((await pairCommitment(nonce)) !== first.commitment) throw new Error("配對的資料被改過。已停止配對。");
      secrets.current = await pairSecrets(mine, first.newPub, first.newPub, mine.pub, nonce);
      setReady(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    const digits = typed.replace(/\D/g, "");
    if (`${digits.slice(0, 3)} ${digits.slice(3)}` !== secrets.current!.confirm) {
      const next = tries + 1;
      setTries(next);
      setError(
        next >= 3
          ? "數字還是不一樣，已停止配對。如果你確定輸入的是新裝置上的數字，可能有人在中間攔截，請不要繼續。"
          : "數字不一樣。請再看一次新裝置上的數字；如果確定沒有看錯，按取消，可能有人在中間攔截。",
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.request("POST", `/v1/pair/${slot}/box`, { box: await sealRoot(secrets.current!, fromBase64url(settings.sync.key)) });
      setSent(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const stopped = tries >= 3;
  return (
    <div className="pairing">
      {!ready && (
        <>
          {fromLink ? (
            <div className="notice warn">
              <span>
                你打開了一個配對連結。<strong>只有在你自己的另一台裝置正顯示這個 QR code 時才繼續</strong>
                ：別人傳給你的連結，繼續的話會讓對方取得你所有的同步資料。
              </span>
            </div>
          ) : (
            <label>
              新裝置上顯示的配對碼
              <input value={code} placeholder="例：K7P2-9QX4" autoCapitalize="characters" onChange={(e) => setCode(e.target.value)} />
            </label>
          )}
          <div className="row">
            <button className="primary" disabled={busy || slot.length !== 8} onClick={() => void start()}>
              {busy ? "等新裝置回應…" : fromLink ? "是我的裝置，繼續" : "下一步"}
            </button>
            <button className="text" onClick={onClose}>取消</button>
          </div>
          {!busy && <AutoHideNote {...autoHide} />}
        </>
      )}
      {ready && !sent && (
        <>
          <label>
            新裝置上顯示的六位數字
            <input
              value={typed}
              inputMode="numeric"
              autoComplete="off"
              placeholder="例：482 913"
              disabled={stopped}
              onChange={(e) => setTyped(e.target.value)}
            />
          </label>
          <div className="row">
            <button className="primary" disabled={busy || stopped || typed.replace(/\D/g, "").length !== 6} onClick={() => void send()}>
              傳送
            </button>
            <button className="text" onClick={onClose}>取消</button>
          </div>
        </>
      )}
      {sent && (
        <div className="notice ok">
          <span>已傳送。在新裝置上按「加入」，它就會取回所有資料。</span>
          <button className="link" onClick={onClose}>
            完成
          </button>
        </div>
      )}
      {error && <div className="notice error">{error}</div>}
    </div>
  );
}

type ConfirmPurpose = "code" | "add" | "remove" | "rekey";

const CONFIRM_TEXT: Record<ConfirmPurpose, { password: string; wrong: string; noLock: string; go: string; then: string }> = {
  code: {
    password: "再輸入一次密碼鎖的密碼，才顯示復原碼",
    wrong: "不顯示復原碼",
    noLock: "這台沒有設定密碼鎖，拿到這台的人都能看到復原碼。",
    go: "我了解，顯示",
    then: "顯示復原碼",
  },
  add: {
    password: "再輸入一次密碼鎖的密碼，才開始配對",
    wrong: "不能新增裝置",
    noLock: "這台沒有設定密碼鎖，拿到這台的人都能把同步加到他的裝置。",
    go: "我了解，繼續",
    then: "新增裝置",
  },
  remove: {
    password: "再輸入一次密碼鎖的密碼，才移除",
    wrong: "不移除",
    noLock: "這台沒有設定密碼鎖，拿到這台的人都能移除你的其他裝置。",
    go: "移除並換金鑰",
    then: "移除裝置",
  },
  rekey: {
    password: "再輸入一次密碼鎖的密碼，才換金鑰",
    wrong: "不換金鑰",
    noLock: "這台沒有設定密碼鎖，拿到這台的人都能換掉同步金鑰。",
    go: "換金鑰",
    then: "換金鑰",
  },
};

/**
 * 顯示復原碼、新增裝置、移除裝置、換金鑰前再確認身分（規格 12.26、12.27）：開了密碼鎖要再輸入一次密碼；
 * 沒開的先說明風險、建議開密碼鎖，按確認才繼續
 */
function ConfirmIdentity({
  purpose,
  risk: customRisk,
  onConfirmed,
  onCancel,
}: {
  purpose: ConfirmPurpose;
  risk?: string;
  onConfirmed: () => void;
  onCancel: () => void;
}) {
  const locked = lockEnabled();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = CONFIRM_TEXT[purpose];
  const risk =
    customRisk ??
    (purpose === "code"
      ? "看得到復原碼的人可以在他的裝置還原，之後一直同步到你的資料。"
      : "把同步加到另一台後，那台會一直同步到你的資料。只有在你自己的另一台裝置正顯示配對碼時才繼續。");

  async function check() {
    setBusy(true);
    setError(null);
    try {
      if (await checkPassword(password)) onConfirmed();
      else setError(`密碼不正確，${text.wrong}。`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pairing confirm-identity">
      <p className="small">{risk}</p>
      {locked ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (password && !busy) void check();
          }}
        >
          <label>
            {text.password}
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <div className="actions">
            <button className="primary" type="submit" disabled={busy || !password}>
              {busy ? "確認中…" : "確認"}
            </button>
            <button type="button" className="text" onClick={onCancel}>
              取消
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="notice warn">
            <span>
              {text.noLock}
              建議先設定「密碼鎖」，之後{text.then}前要輸入密碼。
            </span>
          </div>
          <div className="actions">
            <button className="primary" onClick={onConfirmed}>
              {text.go}
            </button>
            <button className="text" onClick={onCancel}>
              取消
            </button>
          </div>
        </>
      )}
      {error && <div className="notice error">{error}</div>}
    </div>
  );
}

/** 冷卻期還剩多久，例：「3 小時 20 分」 */
function waitText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} 小時${minutes % 60 ? ` ${minutes % 60} 分` : ""}` : `${minutes} 分`;
}

/** 還在冷卻期時的剩餘時間（毫秒）；沒有限制時是 0 */
function cooldownLeft(devices: SyncDevices | null): number {
  return devices ? Math.max(0, devices.cooldownUntil - devices.serverTime) : 0;
}

/** 雲端的備份的保存期限 */
function ExpiryNote() {
  return <p className="small muted expiry-note">{EXPIRY_TEXT}</p>;
}

const SHARE_LABEL = "把 API key 與 Intervals.icu 的連線也帶到其他裝置";

/** 帶不帶 key 的說明（ⓘ） */
function ShareKeysInfo() {
  return (
    <InfoTip label="帶到其他裝置的說明">
      <ul>
        <li>和其他同步的資料一樣，在這台加密後才送出；同步服務只存加密後的內容，我們解不開。</li>
        <li>保護只跟最弱的那台一樣：在開了密碼鎖的這台填的 key，到了沒開密碼鎖的裝置上是明文。每台都開密碼鎖比較安全。</li>
        <li>一台改了 key，另一台同步後跟著換；換了 AI 服務或服務網址、或兩台都改過時，會先問你要用哪一份。資料流向每台自己確認。</li>
        <li>取消勾選會刪掉雲端的那一份，每台留著自己現在的。所有裝置都照同一個設定。</li>
        <li>免費試用每台各一個，不跟著帶。</li>
      </ul>
    </InfoTip>
  );
}

/** 同步設定裡：這個同步空間要不要帶 key（規格 12.47） */
function ShareKeysToggle() {
  const { secretSync, toast } = useApp();
  // 按下去馬上顯示新的狀態（存好之前）
  const [changing, setChanging] = useState<boolean | null>(null);
  if (secretSync.share === null) return null;
  async function change(on: boolean) {
    setChanging(on);
    try {
      await secretSync.setShare(on);
      toast(on ? "API key 與 Intervals.icu 的連線會帶到其他裝置。" : "已刪掉雲端的 key，之後不再帶到其他裝置。");
    } catch (e) {
      toast(`沒有改成：${errorText(e)}`);
    } finally {
      setChanging(null);
    }
  }
  const on = changing ?? secretSync.share;
  return (
    <>
      <p className="row share-keys">
        <label className="check">
          <input type="checkbox" checked={on} disabled={changing !== null} onChange={(e) => void change(e.target.checked)} />
          {SHARE_LABEL}
        </label>
        <ShareKeysInfo />
      </p>
      {!on && <p className="small muted share-keys-hint">沒有勾：換手機或加入新裝置時，API key 與 Intervals.icu 要在那台重新填。</p>}
      {on && changing === null && !secretSync.shareAgreed && !secretSync.shareAsk && (
        <p className="row share-keys-hint">
          <span className="small muted">這台的 key 沒有帶上去（別台的照樣拿得到）。</span>
          <button className="text" onClick={() => void secretSync.answerShare(true)}>
            這台也帶
          </button>
        </p>
      )}
    </>
  );
}

/**
 * 裝置清單（規格 12.27）：每台的名稱、加入與最後同步的時間、「這台」；改名、移除、換金鑰.
 * 最後同步的時間是伺服器記的，不靠各台自己寫
 */
function DeviceList({
  devices,
  busy,
  onRemove,
  onRekey,
}: {
  devices: SyncDevices;
  busy: boolean;
  onRemove: (device: SyncDevice) => void;
  onRekey: () => void;
}) {
  const { deviceSync } = useApp();
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const wait = cooldownLeft(devices);
  const fresh = new Set(deviceSync.newDevices.map((d) => d.id));

  async function rename(device: SyncDevice) {
    setError(null);
    try {
      deviceSync.setDevices(
        await deviceSync.engine!.renameDevice(device.id, { name: name.trim() || defaultDeviceLabel().name, platform: device.label?.platform ?? "" }),
      );
      setEditing(null);
    } catch (e) {
      setError(errorText(e));
    }
  }

  return (
    <div className="device-list section">
      <h3>已同步的裝置</h3>
      <ul>
        {devices.devices.map((d) => (
          <li key={d.id} className={fresh.has(d.id) ? "device fresh" : "device"} data-device={d.id}>
            {editing === d.id ? (
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  void rename(d);
                }}
              >
                <input aria-label="裝置名稱" value={name} maxLength={40} autoFocus onChange={(e) => setName(e.target.value)} />
                <button className="primary" type="submit">
                  儲存
                </button>
                <button type="button" className="text" onClick={() => setEditing(null)}>
                  取消
                </button>
              </form>
            ) : (
              <div className="device-head">
                <strong className="device-name">{deviceName(d)}</strong>
                {d.self && <span className="badge achieved">這台</span>}
                {fresh.has(d.id) && <span className="badge warn">新加入</span>}
              </div>
            )}
            <div className="small muted">
              {d.legacy ? "升級前就在同步" : `加入 ${deviceTime(d.joinedAt)}`} · 最後同步 {deviceTime(d.lastSeenAt)}
            </div>
            {!d.label && <div className="small muted">這台的資料解不開（可能被改過）。換金鑰時會一起移除。</div>}
            {editing !== d.id && (
              <div className="actions">
                {d.label && (
                  <button
                    className="text"
                    onClick={() => {
                      setName(d.label?.name ?? "");
                      setEditing(d.id);
                    }}
                  >
                    改名
                  </button>
                )}
                {!d.self && (
                  <button className="text danger" disabled={busy || wait > 0} onClick={() => onRemove(d)}>
                    移除
                  </button>
                )}
                {fresh.has(d.id) && (
                  <button className="text" onClick={() => deviceSync.acknowledge([d.id])}>
                    是我的
                  </button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      <ExpiryNote />
      {error && <div className="notice error">{error}</div>}
      {wait > 0 && (
        <p className="small notice info cooldown-note">
          這台加入還不到 24 小時，{waitText(wait)}後才能移除別台或換金鑰。這是為了防止拿到復原碼的人加入後馬上把你的裝置移除：你原本的裝置可以先移除它，它卻不能先移除你。
        </p>
      )}
      <div className="actions">
        <button className="text" disabled={busy || wait > 0} onClick={onRekey}>
          只換金鑰
        </button>
        <InfoTip label="移除與換金鑰">
          移除某台時，那台馬上不能再同步；接著換一把新的同步金鑰與復原碼（資料多時要好幾天，每天自動接著做）：留下的裝置換好後自動換過去，不用重新配對；被移除的那台之後連不上，下次打開時清掉它的同步金鑰、API key 與 Intervals.icu 的連線（訓練資料留在那台，由那台的人決定清除或匯出）。懷疑復原碼外流時按「只換金鑰」。已經被下載的資料收不回來。
        </InfoTip>
      </div>
    </div>
  );
}

/**
 * 換金鑰的狀態（規格 12.10）：剛移除的那台已經不能同步；進行中的進度；今天的額度用完時今天完成幾筆、大約再幾天、明天打開時自動接著做
 */
function RekeyStatus({ onCancel }: { onCancel: () => void }) {
  const { rekey } = useApp();
  const { pending, busy, progress, removed, otherInProgress, takeover } = rekey;
  if (otherInProgress && !busy && !pending) {
    return (
      <div className="notice info rekey-status" role="status">
        <p>另一台正在換金鑰，這台先不開始。</p>
        <p className="small muted">要改由這台重新開始，另一台換到一半的會取消，那時給的新復原碼也會失效。</p>
        <div className="actions">
          <button onClick={() => void rekey.replaceOther()}>改由這台換</button>
        </div>
      </div>
    );
  }
  if (!busy && !pending && !removed && !takeover) return null;
  const removedText = removed ? `已經移除「${deviceName(removed)}」，那台已經進不來。` : pending?.removed.length ? "已經移除，那台已經進不來。" : null;
  const counts = pending ?? takeover;
  const waiting = counts && !busy && counts.resumeAt > Date.now();
  const days = counts ? rekeyDaysLeft(counts) : null;
  // 給了新的復原碼、還沒確認存好（還沒移除）
  const notStarted = pending && !busy && pending.codeGiven && pending.removed.length === 0;
  const locked = pending && pending.removed.length > 0;
  return (
    <div className="notice info rekey-status" role="status">
      {removedText && <p>{removedText}</p>}
      {busy && <p>{progress ? rekeyProgressText(progress) : "換金鑰中…"}</p>}
      {notStarted && <p>移除還沒開始：新的復原碼還沒確認存好。</p>}
      {!notStarted && waiting && (
        <p>
          剩下的資料會在背景搬完：今天完成 {counts.done}／{counts.total} 筆{days ? `，大約再 ${days} 天` : ""}，明天打開時會自動接著做。
        </p>
      )}
      {!notStarted && counts && !busy && !waiting && <p>換金鑰還沒完成（已完成 {counts.done}／{counts.total} 筆）。</p>}
      {takeover && !busy && <p className="small muted">這台用新的復原碼接手換金鑰；換好之前不能加入新的裝置。</p>}
      {pending && !busy && (
        <>
          <p className="small muted">
            {locked
              ? "資料都還在，這幾天照常同步，只是換好之前不能加入新的裝置。已經移除了裝置，這次換金鑰只能完成。"
              : "資料都還在，這幾天照常同步，只是換好之前不能加入新的裝置。"}
          </p>
          <div className="actions">
            {!waiting && !notStarted && (
              <button onClick={() => void rekey.resume()}>
                接著換金鑰
              </button>
            )}
            {!locked && (
              <button className="text" onClick={onCancel}>
                放棄換金鑰
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** 換金鑰的進度 */
function rekeyProgressText(p: RekeyProgress): string {
  if (p.step === "fetch") return "換金鑰中：取回雲端的資料…";
  if (p.step === "copy") return `正在用新的金鑰重新加密資料：${p.done}／${p.total} 筆…`;
  if (p.step === "wait") return `換金鑰中：資料比較多，同步服務請我們等一下（約 ${p.seconds < 90 ? `${p.seconds} 秒` : `${Math.ceil(p.seconds / 60)} 分鐘`}），之後會自動接著做…`;
  if (p.step === "rekey") return "換金鑰中：送出換金鑰…";
  return "換金鑰中：改用新的金鑰…";
}

function rekeyError(e: unknown, what: string): string {
  // 換金鑰送出了但結果不確定：不是失敗，照說明等一下再看
  if (e instanceof SyncRekeyUnknownError) return e.message;
  if (e instanceof SyncCooldownError) return `這台加入還不到 24 小時，還不能${what}（${e.until ? `${deviceTime(e.until)} 之後可以` : "請稍後再試"}）。`;
  if (e instanceof SyncApiError && (e.state === "devices_changed" || e.state === "rekey_conflict")) return `${what}失敗：裝置清單剛剛變了（有裝置加入，或另一台也在換金鑰）。請看一下下面最新的清單，再試一次。`;
  return `${what}失敗：${errorText(e)}`;
}

/** 設定頁的多裝置同步（規格 12.10） */
export function DeviceSyncCard({ onLock }: { onLock: () => void }) {
  const { settings, updateSettings, deviceSync, rekey: rekeying, testMode, pairFromLink, clearPairFromLink, coach, devicesFocus, secretSync } = useApp();
  const [mode, setMode] = useState<
    "idle" | "verify" | "start" | "join" | "confirmAdd" | "add" | "restore" | "confirmCode" | "showCode" | "confirmRemove" | "confirmRekey" | "newCode" | "removeCode"
  >("idle");
  /** 要移除的那台（規格 12.27） */
  const [target, setTarget] = useState<SyncDevice | null>(null);
  const [linkCode, setLinkCode] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const [newRoot, setNewRoot] = useState<Uint8Array | null>(null);
  const [saved, setSaved] = useState(false);
  /** 開始同步時：API key 與 Intervals.icu 的連線也帶到其他裝置（規格 12.47；先預設不勾，使用者自己選） */
  const [shareKeys, setShareKeys] = useState(false);
  const [restoreText, setRestoreText] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error" | "warn"; text: string } | null>(null);
  const card = useRef<HTMLElement>(null);

  // 從配對連結打開（或在開著的分頁貼上連結）：直接進入「新增裝置」（一樣先確認身分）
  useEffect(() => {
    if (!pairFromLink) return;
    setLinkCode(pairFromLink);
    setMode("confirmAdd");
    clearPairFromLink();
    card.current?.scrollIntoView({ block: "start" });
  }, [pairFromLink, clearPairFromLink]);

  // 新裝置加入的提醒點了「查看與移除」：捲到這裡
  useEffect(() => {
    if (devicesFocus > 0) card.current?.scrollIntoView({ block: "start" });
  }, [devicesFocus]);

  // 顯示中的復原碼：切到別的分頁、App 到背景就收起，下次要再確認（關閉設定面板時這張卡整個移除）
  useEffect(() => {
    if (mode !== "showCode") return;
    const hide = () => {
      if (document.visibilityState !== "hidden") return;
      setMode("idle");
      setCode(null);
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", hide);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", hide);
    };
  }, [mode]);

  // 顯示中的復原碼一段時間後也收起（切到別的 App 時視窗沒有隱藏，上面的不會觸發）
  const codeAutoHide = useAutoHide(mode === "showCode", () => {
    setMode("idle");
    setCode(null);
  });

  const saveKey = (root: Uint8Array | null) => updateSettings({ ...settings, sync: { ...settings.sync, key: root ? toBase64url(root) : "" } });

  /** 開始同步（建立新的同步空間）. 有人機驗證時先顯示，通過後帶著 token 再進來 */
  async function begin(humanToken?: HumanProof) {
    setMessage(null);
    if (HUMAN_CHECK_ON && !humanToken) {
      setMode("verify");
      return;
    }
    setBusy(true);
    try {
      const root = newRootKey();
      // 裝置模式：新的空間一開始就只接受登記過的裝置，並登記這台
      const device = deviceSync.devicesMode
        ? { identity: await loadDeviceIdentity(), label: () => defaultDeviceLabel(), onRootChanged: async () => undefined, rekeyKey: rekeyKeyStore }
        : null;
      await new SyncEngine(coach.db, deviceSync.api!, root, undefined, device).ensureSpace(humanToken);
      setNewRoot(root);
      setCode(await recoveryCode(root));
      setMode("start");
    } catch (e) {
      // 人機驗證的 token 只能用一次：失敗時回到開始，下次重新驗證
      if (humanToken) setMode("idle");
      setMessage({ kind: "error", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  async function restore() {
    setBusy(true);
    setMessage(null);
    try {
      const root = await parseRecoveryCode(restoreText);
      if (!root) throw new Error("復原碼不對：請檢查有沒有少字或打錯。");
      const keys = await deriveKeys(root);
      // 先確認雲端有這組資料，不要用打錯的碼建立一個空的同步空間
      // （已經是裝置模式的空間回「要用登記過的裝置」也表示存在，這台下次同步時登記）
      await deviceSync.api!.request("GET", `/v1/spaces/${keys.space}/changes?since=0&limit=1`, undefined, keys.token).catch((e: unknown) => {
        if (e instanceof SyncApiError && e.state === "devices_required") return;
        if (e instanceof SyncApiError && e.status === 410) throw new Error("這組復原碼已經換掉了（另一台換過金鑰）。請用新的復原碼，或用配對加入。");
        throw new Error(e instanceof SyncApiError && e.status === 404 ? "雲端找不到這組復原碼的資料（可能已經刪除，或所有裝置 12 個月都沒有同步而過期）。" : errorText(e));
      });
      await saveKey(root);
      setMode("idle");
      setMessage({ kind: "ok", text: "已還原，正在取回資料…" });
    } catch (e) {
      setMessage({ kind: "error", text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  async function stopHere(ask = true) {
    if (ask && !confirm("停止這台的同步？這台的資料保留，雲端與其他裝置不受影響；之後可以用配對或復原碼再加入。")) return;
    // 裝置模式：從裝置清單移除自己，這台的裝置金鑰也刪掉（下次加入是新的裝置）
    if (deviceSync.devicesMode) {
      try {
        await deviceSync.engine?.leave();
      } catch (e) {
        setMessage({ kind: "error", text: errorText(e) });
        return;
      }
      await deleteDeviceIdentity();
    } else await deviceSync.engine?.forget();
    await saveKey(null);
    setMode("idle");
    setMessage({ kind: "ok", text: "這台已停止同步。" });
  }

  /** 雲端的備份不在了（過期或在別台刪除）：用這台重新開始（新的金鑰與復原碼），這台的資料會送上去 */
  async function restartHere() {
    await deviceSync.engine?.forget();
    await saveKey(null);
    await begin();
  }

  async function deleteRemote() {
    if (!confirm("刪除雲端的同步資料？每台裝置上的資料都保留，但其他裝置之後會同步失敗，要在那些裝置停止同步。這個動作無法復原。")) return;
    setBusy(true);
    try {
      await deviceSync.engine?.deleteRemote();
      if (deviceSync.devicesMode) await deleteDeviceIdentity();
      await saveKey(null);
      setMode("idle");
      setMessage({ kind: "ok", text: "雲端的同步資料已刪除。其他裝置請到設定頁停止同步。" });
    } catch (e) {
      setMessage({ kind: "error", text: rekeyError(e, "刪除雲端的資料") });
    } finally {
      setBusy(false);
    }
  }

  /**
   * 移除某台並換金鑰，或只換金鑰（規格 12.27）. 移除馬上生效；換金鑰資料多時可以跨好幾天（規格 12.10），
   * 換好時（可能是之後自動接著做完的）顯示新的復原碼
   */
  async function rekey(remove: SyncDevice | null) {
    setMode("idle");
    setMessage(null);
    // 使用者確認時看到的清單：換金鑰時的清單和它不同就停止，請使用者重新確認
    const expected = deviceSync.devices?.devices.map((d) => d.id);
    if (remove) {
      // 移除之前先給新的復原碼：存好之後才移除（這台換到一半不見了，用它還原的裝置可以接手完成）
      const root = await rekeying.prepare(remove, expected);
      if (!root) {
        setTarget(null);
        return;
      }
      setCode(await recoveryCode(root));
      setSaved(false);
      setMode("removeCode");
      return;
    }
    await rekeying.start(null, expected);
  }

  /** 新的復原碼存好了：移除並接著換金鑰 */
  async function removeAfterCode(remove: SyncDevice) {
    setMode("idle");
    setCode(null);
    setTarget(null);
    await rekeying.start(
      remove,
      deviceSync.devices?.devices.map((d) => d.id),
    );
    // 移除的那台在免費試用裡有自己的憑證：同步的移除管不到，提醒到試用的裝置清單也移除（換金鑰完成的說明一起寫）
    if (settings.llmMode === "proxy" && settings.proxy.token.trim()) {
      setMessage((current) => ({
        kind: "warn",
        text: `${current?.kind === "ok" ? current.text : ""}那台如果也用免費試用，請到「AI 教練」的裝置清單也移除它。`,
      }));
    }
  }

  // 換金鑰完成、新的復原碼移除時已經給過；或這台用新的復原碼接手做完
  useEffect(() => {
    if (rekeying.finishedQuietly) {
      rekeying.clearFinished();
      const done = "換金鑰完成。新的復原碼就是移除時存好的那一組，舊的已經失效。";
      // 免費試用的提醒（removeAfterCode 設的）保留在後面
      setMessage((current) => (current?.kind === "warn" ? { kind: "warn", text: `${done}${current.text}` } : { kind: "ok", text: done }));
    }
    if (rekeying.takeoverDone) {
      rekeying.clearTakeoverDone();
      setMessage({ kind: "ok", text: "換金鑰完成：這台接手做完了，留下的裝置下次同步會自動換過去。" });
    }
  }, [rekeying]);

  // 換金鑰完成（剛剛按的，或之後自動接著做完的）：顯示新的復原碼
  useEffect(() => {
    const root = rekeying.finished;
    if (!root) return;
    rekeying.clearFinished();
    void recoveryCode(root).then((text) => {
      setCode(text);
      setSaved(false);
      setMode("newCode");
    });
  }, [rekeying]);

  // 換金鑰失敗：照原因說明
  useEffect(() => {
    if (!rekeying.error) return;
    setMessage({ kind: "error", text: rekeyError(rekeying.error, rekeying.removed ? "移除" : "換金鑰") });
    rekeying.clearError();
  }, [rekeying]);

  async function cancelRekey() {
    if (
      !confirm(
        "放棄這次的換金鑰？已經移除的裝置維持移除；舊的同步金鑰與復原碼繼續用。要再換金鑰時從頭開始；換好之前不能加入新的裝置。",
      )
    )
      return;
    await rekeying.cancel();
  }

  async function showCode() {
    setCode(await recoveryCode(fromBase64url(settings.sync.key)));
    setMode("showCode");
  }

  let body;
  if (testMode.enabled) {
    body = <p className="muted small">測試模式使用另一個資料庫，不同步。</p>;
  } else if (!deviceSync.available) {
    body = <p className="muted small">同步服務還沒設定好。部署之後，這裡就可以開始同步。</p>;
  } else if (mode === "start" && newRoot) {
    body = (
      <div className="pairing">
        <p>
          這是你的<strong>復原碼</strong>。所有裝置都不見時，只能靠它取回同步的資料；連我們也沒有辦法幫你找回。請截圖、印出來，或存進密碼管理器。
        </p>
        <code className="recovery-code">{code}</code>
        <ExpiryNote />
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          我已經把復原碼存好了
        </label>
        <p className="row share-keys">
          <label className="check">
            <input type="checkbox" checked={shareKeys} onChange={(e) => setShareKeys(e.target.checked)} />
            {SHARE_LABEL}
          </label>
          <ShareKeysInfo />
        </p>
        <div className="row">
          <button
            className="primary"
            disabled={!saved}
            onClick={() =>
              void secretSync
                .setShare(shareKeys)
                .then(() => saveKey(newRoot))
                .then(() => {
                  // 被移除的這台用自己的資料重新開始：不再顯示「已移除」
                  clearRemoved();
                  setMode("idle");
                  setNewRoot(null);
                  setMessage({ kind: "ok", text: "已開啟同步。要加入另一台時，在那台按「加入已經在同步的裝置」。" });
                })
            }
          >
            開始同步
          </button>
        </div>
      </div>
    );
  } else if (mode === "join") {
    body = (
      <JoinFlow
        onDone={async (root) => {
          await saveKey(root);
          setMode("idle");
          setMessage({ kind: "ok", text: "已加入，正在取回資料…" });
        }}
        onCancel={() => setMode("idle")}
      />
    );
  } else if (mode === "restore") {
    body = (
      <div className="pairing">
        <label>
          復原碼
          <textarea rows={3} value={restoreText} placeholder="例：ABCD-EFGH-…" onChange={(e) => setRestoreText(e.target.value)} />
        </label>
        <div className="row">
          <button className="primary" disabled={busy || !restoreText.trim()} onClick={() => void restore()}>
            {busy ? "確認中…" : "還原"}
          </button>
          <button className="text" onClick={() => setMode("idle")}>取消</button>
        </div>
      </div>
    );
  } else if (mode === "verify") {
    body = (
      <div className="pairing">
        {busy ? <p className="muted small">開始同步中…</p> : <HumanCheck action="create-space" onProof={(proof) => void begin(proof)} />}
        <div className="row">
          <button className="text" disabled={busy} onClick={() => setMode("idle")}>
            取消
          </button>
        </div>
      </div>
    );
  } else if (deviceSync.enabled && deviceSync.gone) {
    body = (
      <>
        <div className="notice warn sync-gone">
          {expiredSince(deviceSync.lastAt) ? (
            <span>
              <strong>雲端的備份過期了。</strong>所有裝置 12 個月都沒有同步，雲端的備份已經刪除。這台的資料都還在，只是不再同步；舊的復原碼也不能用了。
            </span>
          ) : (
            <span>
              <strong>雲端的備份已經不在了</strong>（可能在另一台刪除了）。這台的資料都還在，只是不再同步；舊的復原碼也不能用了。
            </span>
          )}
        </div>
        <p className="small">
          要繼續同步的話，用這台的資料重新建立：會產生新的雲端備份與復原碼，這台的資料送上去之後，其他裝置要重新配對加入（加入前先在那台停止同步）。
        </p>
        <div className="row wrap">
          <button className="primary" disabled={busy} onClick={() => void restartHere()}>
            用這台的資料重新建立
          </button>
          <button onClick={() => void stopHere(false)}>停止這台的同步</button>
        </div>
      </>
    );
  } else if (!deviceSync.enabled) {
    body = (
      <>
        {linkCode && (mode === "add" || mode === "confirmAdd") && (
          <div className="notice warn">這台還沒開啟同步，無法把同步加到另一台。請用已經在同步的那台掃 QR code。</div>
        )}
        {removedHere() && (
          <div className="notice warn removed-note">
            <span>
              這台已經被你的另一台從同步移除，這台的資料還在。如果不是你移除的，你的復原碼可能已經外流：按「用這台的資料重新開始同步」會產生新的同步空間與新的復原碼（舊的都不能用了），你的其他裝置再重新加入。
            </span>
          </div>
        )}
        <p className="row">
          <span>在電腦、手機之間同步選手資料、賽事、課表、自評與對話。</span>
          <InfoTip label="同步哪些資料">
            <ul>
              <li>同步選手資料、賽事、課表、每日自評、和教練的對話，以及跑步的體感與分析。跑步紀錄本身每台各自從 Intervals.icu 抓。</li>
              <li>API key 與 Intervals.icu 的連線：開始同步時可以選要不要也帶到其他裝置，一樣加密後才送出。免費試用每台各一個，不跟著帶。</li>
              <li>
                資料在這台加密後才送出，同步服務只存加密後的內容，看不到也解不開；解開用的金鑰只在你的裝置上。這台已有的資料會和雲端的合併。同步服務存了什麼見
                <PrivacyLink />。
              </li>
              <li>{EXPIRY_TEXT}</li>
            </ul>
          </InfoTip>
        </p>
        <div className="actions">
          <button className="primary" disabled={busy} onClick={() => void begin()}>
            {removedHere() ? "用這台的資料重新開始同步" : "這是第一台：開始同步"}
          </button>
          <button onClick={() => setMode("join")}>加入已經在同步的裝置</button>
          <button className="text" onClick={() => setMode("restore")}>
            用復原碼還原
          </button>
        </div>
      </>
    );
  } else {
    const last = deviceSync.last;
    body = (
      <>
        <p className="row">
          <span className="badge achieved">已開啟</span>
          <span>上次同步 {timeText(deviceSync.lastAt)}</span>
          {last && (
            <InfoTip label="這次同步了什麼">
              共同步 {last.total} 筆；這次收到 {last.received}、送出 {last.sent}
              {last.pending ? `；${last.pending} 筆等這台同步到對應的跑步` : ""}。
            </InfoTip>
          )}
        </p>
        {deviceSync.error && <div className="notice error">同步失敗：{deviceSync.error}</div>}
        {!lockEnabled() && mode !== "confirmAdd" && mode !== "confirmCode" && mode !== "confirmRemove" && mode !== "confirmRekey" && (
          <div className="notice warn inline">
            <span>沒有密碼鎖時，同步金鑰和 API key 以明文存在這個瀏覽器。</span>
            <button className="text" onClick={onLock}>
              設定密碼鎖
            </button>
          </div>
        )}
        {mode === "removeCode" && target ? (
          <div className="pairing new-code remove-code">
            <div className="notice info">
              <span>
                移除「{deviceName(target)}」之前，先存好<strong>新的復原碼</strong>。移除之後舊的復原碼就不能加入新的裝置；這台換金鑰換到一半如果不見了，用這組新的復原碼還原的裝置會接手做完。
              </span>
            </div>
            <code className="recovery-code">{code}</code>
            <label className="check">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
              我已經把新的復原碼存好了
            </label>
            <div className="row">
              <button className="primary" disabled={!saved} onClick={() => void removeAfterCode(target)}>
                存好了，移除
              </button>
              <button
                className="text"
                onClick={() => {
                  setMode("idle");
                  setCode(null);
                  setTarget(null);
                  void rekeying.cancel();
                }}
              >
                取消
              </button>
            </div>
          </div>
        ) : mode === "newCode" ? (
          <div className="pairing new-code">
            <div className="notice ok">
              <span>
                已換金鑰。這是<strong>新的復原碼</strong>，舊的已經失效。留下的裝置下次同步會自動換過去，不用重新配對。請把新的存好（截圖、印出來或存進密碼管理器），取代舊的。
              </span>
            </div>
            <code className="recovery-code">{code}</code>
            <label className="check">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
              我已經把新的復原碼存好了
            </label>
            <div className="row">
              <button
                className="primary"
                disabled={!saved}
                onClick={() => {
                  setMode("idle");
                  setCode(null);
                }}
              >
                完成
              </button>
            </div>
          </div>
        ) : mode === "confirmRemove" && target ? (
          <ConfirmIdentity
            purpose="remove"
            risk={`移除「${deviceName(target)}」：它之後連不上同步，下次打開時清掉它的同步金鑰、API key 與 Intervals.icu 的連線（訓練資料留在那台）。同時會換一把新的同步金鑰與復原碼，舊的復原碼失效；留下的裝置自動換過去，不用重新配對。${
              (deviceSync.last?.total ?? 0) > MANY_RECORDS ? `你有 ${deviceSync.last!.total} 筆資料：資料比較多時要好幾天才會在背景搬完；移除會馬上生效。` : ""
            }它已經下載的資料收不回來；它也已經有同步過的 API key 與 Intervals.icu 的連線：裝置弄丟或被偷時，到 AI 服務的後台撤銷、換一把新的 key，到 Intervals.icu 中斷連結或重新產生 key。`}
            onConfirmed={() => void rekey(target)}
            onCancel={() => {
              setMode("idle");
              setTarget(null);
            }}
          />
        ) : mode === "confirmRekey" ? (
          <ConfirmIdentity
            purpose="rekey"
            risk="換一把新的同步金鑰與復原碼：舊的復原碼失效，拿著舊復原碼的人之後連不上；所有裝置都留著，下次同步自動換過去，不用重新配對。已經被同步走的資料收不回來。"
            onConfirmed={() => void rekey(null)}
            onCancel={() => setMode("idle")}
          />
        ) : mode === "confirmAdd" || mode === "confirmCode" ? (
          <ConfirmIdentity
            purpose={mode === "confirmAdd" ? "add" : "code"}
            onConfirmed={() => (mode === "confirmAdd" ? setMode("add") : void showCode())}
            onCancel={() => {
              setMode("idle");
              setLinkCode("");
            }}
          />
        ) : mode === "add" ? (
          <AddDeviceFlow
            key={linkCode}
            initialCode={linkCode}
            onClose={() => {
              setMode("idle");
              setLinkCode("");
            }}
          />
        ) : mode === "showCode" ? (
          <div className="pairing">
            <p className="small">
              復原碼只在新裝置還原時需要（所有裝置都不見、或沒有另一台可以配對時）。請存在安全的地方，不要傳給別人；離開這個畫面或一分鐘後就會收起。
            </p>
            <code className="recovery-code">{code}</code>
            <AutoHideNote {...codeAutoHide} />
            <ExpiryNote />
            {deviceSync.devicesMode ? (
              <p className="muted small">懷疑復原碼外流：按裝置清單下面的「只換金鑰」，舊的復原碼就失效，其他裝置自動換過去（已經被同步走的資料收不回來）。</p>
            ) : (
              <p className="muted small">
                懷疑復原碼外流：目前的做法是按「刪除雲端的資料」，再用這台「這是第一台：開始同步」產生新的金鑰與復原碼，其他裝置停止同步後重新配對加入；舊的復原碼就不能用了（已經被同步走的資料收不回來）。
              </p>
            )}
            <div className="row">
              <button
                onClick={() => {
                  setMode("idle");
                  setCode(null);
                }}
              >
                收起
              </button>
            </div>
          </div>
        ) : (
          <>
            {busy && <p className="muted small">處理中…</p>}
            <RekeyStatus onCancel={() => void cancelRekey()} />
            {!(deviceSync.devicesMode && deviceSync.devices) && <ExpiryNote />}
            {deviceSync.devicesMode && deviceSync.devices && (
              <DeviceList
                devices={deviceSync.devices}
                busy={busy || deviceSync.busy || rekeying.busy}
                onRemove={(d) => {
                  setMessage(null);
                  setTarget(d);
                  setMode("confirmRemove");
                }}
                onRekey={() => {
                  setMessage(null);
                  setTarget(null);
                  setMode("confirmRekey");
                }}
              />
            )}
            <ShareKeysToggle />
            <div className="actions">
              <button disabled={deviceSync.busy} onClick={() => void deviceSync.run()}>
                {deviceSync.busy ? "同步中…" : "立即同步裝置"}
              </button>
              <button
                onClick={() => {
                  setMessage(null);
                  setMode("confirmAdd");
                }}
              >
                新增裝置
              </button>
              <button
                onClick={() => {
                  setMessage(null);
                  setMode("confirmCode");
                }}
              >
                顯示復原碼
              </button>
            </div>
            <div className="actions">
              <button className="text" onClick={() => void stopHere()}>
                停止這台的同步
              </button>
              <button className="text danger" disabled={busy} onClick={() => void deleteRemote()}>
                刪除雲端的資料
              </button>
            </div>
          </>
        )}
      </>
    );
  }

  return (
    <section className="card" ref={card}>
      {body}
      {message && <div className={`notice ${message.kind}`}>{message.text}</div>}
    </section>
  );
}
