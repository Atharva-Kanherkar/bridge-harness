import { useEffect, useRef } from "react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Gauge, RefreshCw, X } from "lucide-react";
import type { UsageProvider, UsageSnapshot } from "../../usage";
import type { MeterRegistry } from "../../types";
import { HarnessMark } from "../harnessMarks";
import { MeterReadings, providerSnapshots, useMeterClock } from "./MeterReadings";
import { Button } from "@/components/ui/button";

export function MeterPopover({ usage, registry, refreshing, onRefresh, onClose, onOpenBridge }: {
  usage: Partial<Record<UsageProvider, UsageSnapshot>>;
  registry: MeterRegistry | null;
  refreshing: boolean;
  onRefresh: () => void;
  onClose: () => void;
  onOpenBridge?: () => void;
}) {
  const nowMs = useMeterClock();
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => { dialogRef.current?.focus(); }, []);
  const live = providerSnapshots(usage);
  const liveProviders = new Set(live.map(entry => entry.provider));
  const awaiting = (registry?.providers ?? []).filter(entry => entry.supported && !liveProviders.has(entry.id as UsageProvider));
  const worst = live.flatMap(({ snapshot }) => snapshot.windows).reduce<number | null>((max, window) => (max == null ? window.usedPercent : Math.max(max, window.usedPercent)), null);
  return <div ref={dialogRef} role="dialog" aria-label="Usage meter" tabIndex={-1} className="u-glass-popover flex h-dvh w-full flex-col overflow-hidden rounded-launcher outline-none">
    <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
      <Gauge size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <h2 className="font-display text-sm font-semibold text-foreground">Meter</h2>
      <span className="truncate text-caption tabular-nums text-muted-foreground">{worst == null ? "no limits" : `${Math.round(worst)}% worst`}</span>
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {onOpenBridge && <Button variant="ghost" onClick={onOpenBridge}>Open Bridge</Button>}
        <Button variant="ghost" size="icon" onClick={onRefresh} disabled={refreshing} loading={refreshing} aria-label="Refresh meter">
          <RefreshCw size={13} aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close meter">
          <X size={13} aria-hidden="true" />
        </Button>
      </span>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-2">
      {registry == null && live.length === 0 && <SkeletonRows label="Loading meter" rows={2} framed={false} density="flush" />}
      <MeterReadings usage={usage} nowMs={nowMs} />
      {awaiting.map(entry => <section key={entry.id} aria-label={`${entry.label} usage`} className="flex items-center gap-2 border-b border-border py-3 last:border-0">
        <HarnessMark harness={entry.id} size={12} />
        <span className="font-medium text-foreground">{entry.label}</span>
        <span className="ml-auto text-caption text-muted-foreground">Awaiting live usage</span>
      </section>)}
    </div>
  </div>;
}
