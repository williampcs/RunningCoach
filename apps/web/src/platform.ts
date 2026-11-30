/**
 * 網頁版跑在哪裡（規格 12.49）：瀏覽器，或 iOS App（Capacitor 包起來的 WebView，來源是 capacitor://localhost）.
 * 判斷只寫在這裡；核心不 import Capacitor.
 */
declare global {
  interface Window {
    Capacitor?: { isNativePlatform?: () => boolean };
  }
}

export function inNativeApp(): boolean {
  if (typeof window === "undefined") return false;
  if (window.location.protocol === "capacitor:") return true;
  try {
    return window.Capacitor?.isNativePlatform?.() === true;
  } catch {
    return false;
  }
}
