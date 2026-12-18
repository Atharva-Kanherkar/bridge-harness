import { useEffect, useRef, useState } from "react";
import { bridgeApi } from "./api";
import { webCanPostBanners } from "./webNotify";
import { useLatest } from "./useLatest";

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const canPostBanners = () => (inTauri() ? undefined : webCanPostBanners());

export const PRESENCE_RENEW_MS = 10_000;

export const CLIENT_ID = typeof crypto !== "undefined" && "randomUUID" in crypto
  ? crypto.randomUUID()
  : `client-${Math.random().toString(36).slice(2)}`;

export function useBannerOwner(focused: boolean, clientId = CLIENT_ID, renewMs = PRESENCE_RENEW_MS): boolean {
  const [owner, setOwner] = useState(true);
  const focusedRef = useLatest(focused);
  const reportRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    let active = true;
    let latest = 0;
    const report = () => {
      const ticket = ++latest;
      bridgeApi.reportPresence(clientId, { focused: focusedRef.current, canPostBanners: canPostBanners() }).then(
        result => { if (active && ticket === latest) setOwner(result.bannerOwner); },
        () => { if (active && ticket === latest) setOwner(true); },
      );
    };
    reportRef.current = report;
    report();
    const timer = window.setInterval(report, renewMs);
    const leave = () => { void bridgeApi.reportPresence(clientId, { focused: false, gone: true }).catch(() => undefined); };
    window.addEventListener("pagehide", leave);
    return () => {
      active = false;
      reportRef.current = () => undefined;
      window.clearInterval(timer);
      window.removeEventListener("pagehide", leave);
    };
  }, [clientId, renewMs, focusedRef]);

  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; return; }
    reportRef.current();
  }, [focused]);

  return owner;
}
