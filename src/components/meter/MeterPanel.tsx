import { useCallback, useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { extractUsageSnapshot, type UsageProvider, type UsageSnapshot } from "../../usage";
import type { MeterRegistry } from "../../types";
import { MeterPopover } from "./MeterPopover";
import { followThemeAcrossWindows, useThemePreference } from "../../theme";

const VISIBLE_REFRESH_MS = 60_000;

export function MeterPanel() {
  useThemePreference();
  useEffect(followThemeAcrossWindows, []);
  const [usage, setUsage] = useState<Partial<Record<UsageProvider, UsageSnapshot>>>({});
  const [registry, setRegistry] = useState<MeterRegistry | null>(null);
  const [refreshing, setRefreshing] = useState(true);

  const ask = useCallback(() => {
    void bridgeApi.refreshMeter()
      .catch(() => undefined)
      .finally(() => window.setTimeout(() => setRefreshing(false), 900));
  }, []);
  const refresh = useCallback(() => {
    setRefreshing(true);
    ask();
  }, [ask]);

  useEffect(() => {
    let active = true;
    void bridgeApi.getMeterSnapshot().then(value => { if (active) setRegistry(value); }).catch(() => undefined);
    let off: (() => void) | undefined;
    void bridgeApi.onAccountUsage(payload => {
      const snapshot = extractUsageSnapshot({ rateLimits: payload.rateLimits });
      setUsage(current => {
        if (!snapshot) {
          if (!(payload.provider in current)) return current;
          const next = { ...current };
          delete next[payload.provider as UsageProvider];
          return next;
        }
        return { ...current, [payload.provider]: snapshot };
      });
    }).then(fn => { if (!active) { fn(); return; } off = fn; });
    return () => { active = false; off?.(); };
  }, []);

  useEffect(() => {
    ask();
    const tick = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, VISIBLE_REFRESH_MS);
    return () => window.clearInterval(tick);
  }, [ask, refresh]);

  useEffect(() => {
    let off: (() => void) | undefined;
    let active = true;
    void bridgeApi.onMeterTray(action => {
      if (active && action === "refresh") refresh();
    }).then(fn => { if (!active) { fn(); return; } off = fn; });
    return () => { active = false; off?.(); };
  }, [refresh]);

  return <MeterPopover
    usage={usage}
    registry={registry}
    refreshing={refreshing}
    onRefresh={refresh}
    onClose={() => { void bridgeApi.hideMeterPanel(); }}
    onOpenBridge={() => {
      void bridgeApi.hideMeterPanel();
      void bridgeApi.revealMainWindow();
    }}
  />;
}
