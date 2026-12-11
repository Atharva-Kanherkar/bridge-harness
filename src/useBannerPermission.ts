import { useCallback, useEffect, useState } from "react";
import { NOTIFY_EVENT, PERMISSION_EVENT, PERMISSION_REQUEST_EVENT, TEST_BANNER, parseBannerPermission, type BannerPermission } from "./nativeNotify";

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function tellShell(event: string, payload: unknown): Promise<void> {
  const { emit } = await import("@tauri-apps/api/event");
  await emit(event, payload);
}

/**
 * Whether macOS shows Bridge's banners, as the desktop shell reports it, and
 * the three things the Settings page can do about it. `null` until the shell
 * answers, which only the macOS shell does. Asked again whenever the window
 * regains focus: the person may be back from System Settings.
 */
export function useBannerPermission() {
  const [permission, setPermission] = useState<BannerPermission | null>(null);
  useEffect(() => {
    if (!inTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const refresh = () => { void tellShell(PERMISSION_REQUEST_EVENT, { ask: false }).catch(() => undefined); };
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen(PERMISSION_EVENT, event => {
        const parsed = parseBannerPermission(event.payload);
        if (parsed && !cancelled) setPermission(parsed);
      }))
      .then(dispose => {
        if (cancelled) { dispose(); return; }
        unlisten = dispose;
        refresh();
      })
      .catch(() => undefined);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      unlisten?.();
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const ask = useCallback(() => { void tellShell(PERMISSION_REQUEST_EVENT, { ask: true }).catch(() => undefined); }, []);
  const openSettings = useCallback(() => { void tellShell(PERMISSION_REQUEST_EVENT, { openSettings: true }).catch(() => undefined); }, []);
  const sendTest = useCallback(() => { void tellShell(NOTIFY_EVENT, TEST_BANNER).catch(() => undefined); }, []);
  return { permission, ask, openSettings, sendTest };
}
