// The chat's usage dot: a ring beside the composer coloured by the tightest
// live quota window across every provider, opening a card that reads exactly
// like the native menu-bar meter. Both surfaces consume the same versioned
// `ProviderUsageOverviews` snapshot, so a number here is the number up there.
// Quota semantics (real zero, stale, unavailable) come from the backend; this
// file draws them and never infers a value.
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { createPortal } from "react-dom";
import { RefreshCw, X } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { cn } from "@/lib/utils";
import { bridgeApi } from "../api";
import { agentUnavailableKind } from "../agentAvailability";
import { agentAvailabilitySentence, friendlyError } from "../errors";
import type { MenuBarSettings, ProviderUsageOverviews, UsageOverviewSnapshot, UsageQuotaWindow } from "../protocol/generated/protocol";
import type { AdapterDescriptor } from "../types";
import { formatReset, type UsageProvider } from "../usage";
import { usageHarness } from "../providerLogin";
import { HarnessMark, harnessChartDot } from "./harnessMarks";
import { harnessLabel } from "../utils";
import { useMeterClock } from "./meter/MeterReadings";
import { UsageResetRow } from "./UsageResetRow";
import { Button } from "@/components/ui/button";

export const PROVIDER_ORDER: UsageProvider[] = ["codex", "claude", "cursor", "opencode", "antigravity"];

/** An observation older than this is history, not a live limit — the same
 *  ten-minute horizon the menu bar and `overviewUsage` apply. */
const FRESH_SECONDS = 600;

export type UsageTier = "unknown" | "ok" | "warning" | "critical";

export function usageTier(percent: number | null): UsageTier {
  if (percent == null) return "unknown";
  if (percent >= 90) return "critical";
  if (percent >= 70) return "warning";
  return "ok";
}

const TIER_RING_CLASS: Record<UsageTier, string> = {
  unknown: "text-muted-foreground",
  ok: "text-success",
  warning: "text-warning",
  critical: "text-destructive",
};

/** What the ring's colour means, in words, so the accessible name never
 *  depends on hue alone. */
const TIER_LABEL: Record<UsageTier, string> = {
  unknown: "unknown",
  ok: "healthy",
  warning: "elevated",
  critical: "critical",
};

const clamp = (value: number) => Math.min(100, Math.max(0, value));

/** A provider's snapshot is live when it read successfully within the fresh
 *  horizon; an error or an old observation makes every window historical. */
export function snapshotFresh(snapshot: UsageOverviewSnapshot, nowSeconds: number): boolean {
  if (snapshot.error) return false;
  if (snapshot.observedAt == null) return false;
  return nowSeconds >= snapshot.observedAt && nowSeconds - snapshot.observedAt < FRESH_SECONDS;
}

/** The current percentage of a window, or null when it is stale, unavailable,
 *  or has already reset. A reset proves expiry, never a fresh zero. */
export function liveUsedPercent(window: UsageQuotaWindow, nowSeconds: number): number | null {
  if (window.usedPercent.status !== "current" || window.usedPercent.value == null) return null;
  if (window.resetsAt != null && window.resetsAt <= nowSeconds) return null;
  return clamp(window.usedPercent.value);
}

/** The single number the ring colours itself by: the highest live usage of
 *  any window on any provider. Providers without a live reading stay out of
 *  the computation rather than counting as 0% used. */
export function worstLiveUsage(overviews: ProviderUsageOverviews | null, nowSeconds: number): { provider: UsageProvider; accountLabel: string | null; window: UsageQuotaWindow; used: number } | null {
  let worst: { provider: UsageProvider; accountLabel: string | null; window: UsageQuotaWindow; used: number } | null = null;
  for (const snapshot of overviews?.providers ?? []) {
    if (!snapshotFresh(snapshot, nowSeconds)) continue;
    for (const window of snapshot.windows) {
      const used = liveUsedPercent(window, nowSeconds);
      if (used == null) continue;
      if (worst == null || used > worst.used) worst = { provider: snapshot.provider as UsageProvider, accountLabel: snapshot.accountLabel ?? null, window, used };
    }
  }
  return worst;
}

/** Providers in card order, each followed by its extra accounts in the
 *  order Settings lists them. The user's own login always leads its group,
 *  and a repeated row (same provider and account) is shown once. */
export function orderedSnapshots(overviews: ProviderUsageOverviews | null): UsageOverviewSnapshot[] {
  const seen = new Set<string>();
  const rows = (overviews?.providers ?? []).filter(snapshot => {
    const key = snapshotKey(snapshot);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return PROVIDER_ORDER.flatMap(provider => {
    const group = rows.filter(snapshot => snapshot.provider === provider);
    return [...group.filter(snapshot => !snapshot.accountId), ...group.filter(snapshot => !!snapshot.accountId)];
  });
}

/** One row's identity: the provider, plus the account for an extra login. */
export function snapshotKey(snapshot: Pick<UsageOverviewSnapshot, "provider" | "accountId">): string {
  return snapshot.accountId ? `${snapshot.provider}:account:${snapshot.accountId}` : snapshot.provider;
}

/** The name a row goes by: the agent, then the account's own name. */
export function snapshotTitle(snapshot: Pick<UsageOverviewSnapshot, "provider" | "accountId" | "accountLabel">): string {
  const agent = harnessLabel(snapshot.provider as UsageProvider);
  return snapshot.accountId ? `${agent} · ${snapshot.accountLabel || snapshot.accountId}` : agent;
}

/** The compact trigger: one ring sized to sit beside the composer's send
 *  button. Track always; arc only when there is a live reading to draw. */
export function UsageRing({ percent, tier }: { percent: number | null; tier: UsageTier }) {
  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const drawn = percent == null ? 0 : clamp(percent);
  return <svg width="20" height="20" viewBox="0 0 20 20" className="shrink-0 -rotate-90" aria-hidden="true">
    <circle cx="10" cy="10" r={radius} fill="none" strokeWidth="2.25" stroke="currentColor" className="text-foreground/10" />
    {percent != null && <circle cx="10" cy="10" r={radius} fill="none" strokeWidth="2.25" strokeLinecap="round" stroke="currentColor" strokeDasharray={circumference} strokeDashoffset={circumference * (1 - drawn / 100)} className={cn(TIER_RING_CLASS[tier], "transition-[stroke-dashoffset,color] duration-700 ease-out motion-reduce:transition-none")} />}
  </svg>;
}

function percentLabel(value: number): string {
  if (value > 0 && value < 0.01) return "<0.01%";
  if (value > 99.99 && value < 100) return ">99.99%";
  if ((value > 0 && value < 1) || (value > 99 && value < 100)) return `${value.toFixed(2)}%`;
  return `${Math.round(value)}%`;
}

/** The menu bar's bar, in Tailwind: a rounded track, the provider's fill, and
 *  fixed guide marks at 50 and 75 percent punched through the fill so they
 *  read at any value. Null fill means unavailable, never an observed zero. */
export function QuotaBar({ provider, fill }: { provider: UsageProvider; fill: number | null }) {
  return <div className="relative mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
    {fill != null && fill > 0 && <span className={cn("absolute inset-y-0 left-0 rounded-full motion-safe:animate-meter-fill origin-left", harnessChartDot(provider))} style={{ width: `${clamp(fill)}%` }} />}
    {[50, 75].map(mark => <span key={mark} data-quota-marker={mark} className="absolute inset-y-0 w-[5px] -translate-x-1/2 bg-popover" style={{ left: `${mark}%` }}>
      <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-foreground/60" />
    </span>)}
  </div>;
}

function qualifier(window: UsageQuotaWindow, fresh: boolean, nowSeconds: number): string | null {
  const { status, source, value } = window.usedPercent;
  if (status === "unavailable" || value == null) return "Unavailable";
  if (status === "stale" || !fresh) return "Stale";
  if (window.resetsAt != null && window.resetsAt <= nowSeconds) return "Stale";
  return source === "estimated" ? "Estimated" : null;
}

function WindowRow({ provider, window, fresh, nowSeconds }: { provider: UsageProvider; window: UsageQuotaWindow; fresh: boolean; nowSeconds: number }) {
  const live = fresh ? liveUsedPercent(window, nowSeconds) : null;
  const recorded = window.usedPercent.value != null && window.usedPercent.status !== "unavailable" ? clamp(window.usedPercent.value) : null;
  const note = qualifier(window, fresh, nowSeconds);
  const reset = window.resetsAt != null ? formatReset(window.resetsAt - nowSeconds) : undefined;
  return <div className="py-1.5" data-quota-window={window.id}>
    <div className="flex items-baseline justify-between gap-2 text-caption">
      <span className="truncate font-medium text-foreground">{window.label}</span>
      <span className="shrink-0 tabular-nums text-muted-foreground">
        {live != null ? <>{percentLabel(live)} used <span className="text-muted-foreground/60">· {percentLabel(100 - live)} left</span></>
          : recorded != null ? <>{percentLabel(recorded)} used <span className="text-muted-foreground/60">· {note}</span></>
          : note}
      </span>
    </div>
    <QuotaBar provider={provider} fill={live ?? recorded} />
    {(reset || (live != null && note)) && <div className="mt-1 flex flex-wrap gap-x-3 text-caption text-muted-foreground">
      {reset && <span className="tabular-nums">{reset}</span>}
      {live != null && note && <span>{note}</span>}
    </div>}
  </div>;
}

/** An agent that cannot start needs repair before sign-in. Other signed-out
 *  agents, including Cursor and OpenCode awaiting connected models, keep
 *  Sign in. The descriptor's kind decides, never the sentence's English. */
function adapterState(adapter?: AdapterDescriptor): "unavailable" | "signed_out" | "normal" {
  if (!adapter) return "normal";
  if (cannotStart(adapter)) return "unavailable";
  if (adapter.authState === "signed_out") return "signed_out";
  if (!adapter.available) return "unavailable";
  return "normal";
}

/** It cannot start whatever the person signs in to. A reason is required:
 *  with none, there is nothing to repair and Sign in stays. */
function cannotStart(adapter: AdapterDescriptor): boolean {
  return !!adapter.unavailableReason && agentUnavailableKind(adapter) === "cannot_start";
}

/** Why the agent cannot run, in its adapter's words when it gave some. */
function unavailableText(provider: UsageProvider, adapter?: AdapterDescriptor): string {
  const label = harnessLabel(provider);
  return adapter?.unavailableReason
    ? friendlyError(adapter.unavailableReason, `${label} is unavailable. Check it in Settings → Coding agents.`)
    : `${label} is unavailable. Check it in Settings → Coding agents.`;
}

/** Each provider's limits switch in the menu bar settings. Bridge reads only
 *  the providers whose switch is on, for this card and the menu bar alike. */
const LIMITS_SWITCH = {
  codex: "codexEnabled",
  claude: "claudeEnabled",
  cursor: "cursorEnabled",
  opencode: "opencodeEnabled",
  antigravity: "antigravityEnabled",
} as const satisfies Record<UsageProvider, keyof MenuBarSettings>;

/** What turning a provider's limits on starts, said before the person does. */
export const LIMITS_SOURCE: Record<UsageProvider, string> = {
  codex: "Turn them on to read them through Codex.",
  claude: "Turn them on to read them through Claude Code.",
  cursor: "Turn them on to read them with your Cursor desktop sign-in.",
  opencode: "Turn them on to read them with your OpenCode Go key.",
  antigravity: "Turn them on to run the official agy usage, at most every 15 minutes.",
};

/** Whether `provider`'s limits are switched off. Unknown settings never
 *  claim off, so a failed settings read leaves the card as it was. */
export function limitsOff(settings: MenuBarSettings | null | undefined, provider: UsageProvider): boolean {
  return settings != null && !settings[LIMITS_SWITCH[provider]];
}

/** A provider whose limits are off says so, with the switch in the card:
 *  an empty row that only said "No quota reported yet" hid why. */
function LimitsOff({ provider, busy, onTurnOn }: { provider: UsageProvider; busy: boolean; onTurnOn?: (provider: UsageProvider) => void }) {
  return <div className="mt-1 flex items-start gap-2">
    <p className="min-w-0 flex-1 text-caption leading-relaxed text-muted-foreground">Limits are off. {LIMITS_SOURCE[provider]}</p>
    {onTurnOn && <Button variant="outline" size="2xs" onClick={() => onTurnOn(provider)} disabled={busy} loading={busy}>Turn on</Button>}
  </div>;
}

/** A provider's read failure, with Refresh beside it so the fix the message
 *  asks for never means leaving the card. */
function ProviderError({ message, refreshing, onRefresh }: { message: string; refreshing: boolean; onRefresh?: () => void }) {
  return <div className="mt-1 flex items-start gap-2">
    <p className="min-w-0 flex-1 text-caption leading-relaxed text-muted-foreground">{message}</p>
    {onRefresh && <Button variant="outline" size="2xs" onClick={onRefresh} disabled={refreshing} loading={refreshing}>
      <RefreshCw size={11} aria-hidden="true" />Refresh
    </Button>}
  </div>;
}

function ProviderSection({ snapshot, adapter, nowSeconds, refreshing, onSignIn, onRefresh, off = false, turningOn = false, onTurnOn }: { snapshot: UsageOverviewSnapshot; adapter?: AdapterDescriptor; nowSeconds: number; refreshing: boolean; onSignIn?: (provider: UsageProvider) => void; onRefresh?: () => void; off?: boolean; turningOn?: boolean; onTurnOn?: (provider: UsageProvider) => void }) {
  const provider = snapshot.provider as UsageProvider;
  const fresh = snapshotFresh(snapshot, nowSeconds);
  // The adapter speaks for the user's own login only; an extra account's
  // health is its own read, reported through `error`.
  const isAccount = !!snapshot.accountId;
  const state = isAccount ? "normal" : adapterState(adapter);
  const error = (state === "unavailable" && adapter && cannotStart(adapter) ? agentAvailabilitySentence(adapter.unavailableReason ?? "") : undefined) ?? snapshot.error;
  // The switch covers the own login only; an agent that cannot run needs
  // repair first, so its unavailable text stays.
  const switchedOff = off && !isAccount && state !== "unavailable";
  const meta = [snapshot.account, snapshot.plan].filter((value): value is string => !!value).join(" · ");
  const title = snapshotTitle(snapshot);
  return <section aria-label={`${title} usage`} data-account={snapshot.accountId ?? undefined} className="border-b border-border py-2.5 last:border-0">
    <div className="flex min-w-0 items-center gap-1.5 text-ui">
      <HarnessMark harness={usageHarness(provider)} size={12} />
      <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
      <span className="ml-auto min-w-0 truncate text-caption text-muted-foreground">
        {state === "unavailable" ? "Unavailable"
          : state === "signed_out" ? <Button variant="outline" size="2xs" onClick={() => onSignIn?.(provider)}>Sign in</Button>
          : meta}
      </span>
    </div>
    {!switchedOff && snapshot.windows.map(window => <WindowRow key={window.id} provider={provider} window={window} fresh={fresh} nowSeconds={nowSeconds} />)}
    {switchedOff ? <LimitsOff provider={provider} busy={turningOn} onTurnOn={onTurnOn} />
      : error ? <ProviderError message={friendlyError(error, "Couldn't read this account's usage.")} refreshing={refreshing} onRefresh={onRefresh} />
      : !snapshot.windows.length && <p className="mt-1 text-caption leading-relaxed text-muted-foreground">{state === "unavailable" ? unavailableText(provider, adapter) : "No quota reported yet."}</p>}
    {!isAccount && <UsageResetRow snapshot={snapshot} onUpdated={onRefresh} compact />}
  </section>;
}

export interface UsageDotProps {
  overviews: ProviderUsageOverviews | null;
  adapters?: AdapterDescriptor[];
  refreshing?: boolean;
  onRefresh?: () => void;
  onOpenUsage?: () => void;
  onSignIn?: (provider: UsageProvider) => void;
  /** Rides the composer: the card portals onto `[data-composer-frame]` and
   *  hangs above it. Otherwise it drops below the trigger. */
  compact?: boolean;
  /** The last load or refresh failure, shown in the card until a snapshot
   *  arrives. Without it a failed first read would spin forever. */
  error?: string | null;
  /** Test seam; production reads the ticking meter clock. */
  nowMs?: number;
  /** Sits in the sidebar's bottom rail: the card portals onto the document
   *  and opens upward from the trigger, clear of the sidebar's clipping. */
  rail?: boolean;
  /** The menu bar settings, for each provider's limits switch. */
  limitSettings?: MenuBarSettings | null;
  /** The provider whose limits are being turned on. */
  turningOn?: UsageProvider | null;
  onTurnOn?: (provider: UsageProvider) => void;
}

export const UsageDot = memo(function UsageDot({ overviews, adapters, refreshing = false, onRefresh, onOpenUsage, onSignIn, compact = false, error = null, nowMs, rail = false, limitSettings, turningOn = null, onTurnOn }: UsageDotProps) {
  const [open, setOpen] = useState(false);
  const clock = useMeterClock();
  // The timer ages idle readings. A newly pushed snapshot can arrive between
  // ticks, so judge it against the current wall clock rather than the old tick.
  // oxlint-disable-next-line react/purity -- a tick alone would call a just-pushed snapshot future-dated
  const now = (nowMs ?? Math.max(clock, Date.now())) / 1000;
  const [frame, setFrame] = useState<HTMLElement | null>(null);
  const [availableHeight, setAvailableHeight] = useState<number>();
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Compact rides the composer, so its card belongs to the pill's own box:
  // portalling onto `[data-composer-frame]` anchors it to the composer's edge
  // rather than to a button that scrolls with the controls row.
  // The frame is found in the DOM, so only after this component has mounted.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the portal target is looked up in the mounted DOM
    if (!compact) { setFrame(null); return; }
    setFrame(rootRef.current?.closest<HTMLElement>("[data-composer-frame]") ?? null);
  }, [compact]);

  // A tall composer leaves less room than a viewport fraction allows; keep the
  // card below the toolbar and above its anchor.
  useEffect(() => {
    if (!compact || !open) return;
    const anchor = frame ?? rootRef.current;
    if (!anchor) return;
    const main = anchor.closest("main");
    const measure = () => {
      let top = Math.max(0, main?.getBoundingClientRect().top ?? 0);
      for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (/(auto|scroll|hidden|clip)/.test(style.overflowY || style.overflow)) top = Math.max(top, parent.getBoundingClientRect().top);
      }
      setAvailableHeight(Math.max(0, Math.min(window.innerHeight * 0.8, anchor.getBoundingClientRect().top - top - 12)));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(anchor);
    if (main) observer?.observe(main);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [compact, frame, open]);

  // The rail card is fixed to the viewport: anchored at the trigger's left
  // edge, opening upward, never taller than the room above the trigger.
  const [railAnchor, setRailAnchor] = useState<{ left: number; bottom: number; maxHeight: number }>();
  useEffect(() => {
    if (!rail || !open) return;
    const measure = () => {
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect) return;
      setRailAnchor({ left: Math.max(8, rect.left), bottom: window.innerHeight - rect.top + 6, maxHeight: Math.max(0, Math.min(window.innerHeight * 0.8, rect.top - 12)) });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [rail, open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape); };
  }, [open]);

  const worst = worstLiveUsage(overviews, now);
  const tier = usageTier(worst?.used ?? null);
  const worstName = worst == null ? "" : worst.accountLabel ? `${harnessLabel(worst.provider)} · ${worst.accountLabel}` : harnessLabel(worst.provider);
  const stateLabel = worst == null ? "no live usage yet" : `${TIER_LABEL[tier]}, ${percentLabel(worst.used)} of ${worstName} ${worst.window.label} used`;
  const snapshots = orderedSnapshots(overviews);
  const adapterFor = (provider: string) => adapters?.find(item => item.id === usageHarness(provider as UsageProvider));

  const panel = (
    <div
      ref={panelRef}
      id="usage-dot-panel"
      role="dialog"
      aria-label="Usage"
      style={rail && railAnchor ? { left: railAnchor.left, bottom: railAnchor.bottom } : undefined}
      className={cn(
        rail ? "fixed z-50" : "absolute z-50",
        // The same 360pt card as the menu-bar meter, hung from the composer's
        // right edge and just clear of it: its own shape, never a seam.
        rail ? "w-[min(100vw-1.5rem,22.5rem)]" : compact ? "bottom-full right-0 mb-1.5 w-[min(100vw-1.5rem,22.5rem)]" : "right-0 top-full pt-2 w-[min(100vw-1.5rem,22.5rem)]",
        "transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none",
        open ? "visible translate-y-0 pointer-events-auto opacity-100" : "invisible translate-y-1 pointer-events-none opacity-0",
      )}
    >
      <div style={rail && railAnchor ? { maxHeight: railAnchor.maxHeight } : compact && availableHeight !== undefined ? { maxHeight: availableHeight } : undefined} className="u-glass-popover flex max-h-[70dvh] w-full flex-col overflow-hidden rounded-float-card">
        <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
          <h2 className="font-display text-sm font-semibold text-foreground">Usage</h2>
          <span className="truncate text-caption tabular-nums text-muted-foreground">{worst == null ? "no live limits" : `${percentLabel(worst.used)} · ${worstName} ${worst.window.label}`}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {onOpenUsage && <Button variant="quiet" size="xs" onClick={() => { setOpen(false); onOpenUsage(); }}><APP_GLYPHS.usage size={11} aria-hidden="true" />Open Usage</Button>}
            {onRefresh && <Button variant="quiet" size="icon-xs" onClick={onRefresh} disabled={refreshing} loading={refreshing} aria-label="Refresh usage"><RefreshCw size={13} aria-hidden="true" /></Button>}
            <Button variant="quiet" size="icon-xs" onClick={() => setOpen(false)} aria-label="Close usage"><X size={13} aria-hidden="true" /></Button>
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-1">
          {error && <p role="alert" className="my-2 rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2 text-caption leading-relaxed text-destructive">{error}</p>}
          {overviews == null && !error && <SkeletonRows label="Loading usage" rows={2} framed={false} density="flush" />}
          {snapshots.map(snapshot => <ProviderSection key={snapshotKey(snapshot)} snapshot={snapshot} adapter={adapterFor(snapshot.provider)} nowSeconds={now} refreshing={refreshing} onSignIn={onSignIn} onRefresh={onRefresh}
            off={limitsOff(limitSettings, snapshot.provider as UsageProvider)} turningOn={turningOn === snapshot.provider} onTurnOn={onTurnOn} />)}
          {overviews != null && snapshots.length === 0 && <p className="py-5 text-center text-caption text-muted-foreground">No providers report usage yet.</p>}
        </div>
      </div>
    </div>
  );

  return <div ref={rootRef} className="relative">
    <Button
      variant={rail || compact ? "quiet" : "outline"}
      size="icon-sm"
      shape={rail ? "default" : "round"}
      aria-label={`${open ? "Close" : "Open"} usage — ${stateLabel}`}
      aria-expanded={open}
      aria-controls="usage-dot-panel"
      tooltip={open ? undefined : `Usage — ${stateLabel}`}
      onClick={() => setOpen(value => !value)}
    >
      <UsageRing percent={worst?.used ?? null} tier={tier} />
    </Button>
    {rail ? (typeof document === "undefined" ? panel : createPortal(panel, document.body)) : compact && frame ? createPortal(panel, frame) : panel}
  </div>;
});

/** Subscribes to the shared provider overviews the menu bar renders, so the
 *  chat dot and the status item never disagree. One subscription per mounted
 *  dot; only one composer is mounted at a time. */
export function useProviderUsageOverviews(): { overviews: ProviderUsageOverviews | null; refreshing: boolean; refresh: () => void; error: string | null } {
  const [overviews, setOverviews] = useState<ProviderUsageOverviews | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Every source — initial read, pushed event, interactive refresh — passes
  // through one watermark, so a late event generated before a refresh can
  // never roll the dot back to older quota data.
  const latest = useRef(-Infinity);
  const active = useRef(true);
  const accept = useCallback((value: ProviderUsageOverviews | null) => {
    if (!active.current || !value || value.generatedAt < latest.current) return;
    latest.current = value.generatedAt;
    setOverviews(value);
    setError(null);
  }, []);
  useEffect(() => {
    active.current = true;
    let off: (() => void) | undefined;
    void bridgeApi.getProviderUsageOverviews().then(accept).catch(value => { if (active.current) setError(friendlyError(value, "Couldn't load your usage.")); });
    void bridgeApi.onProviderUsageOverviews(accept).then(fn => { if (active.current) off = fn; else fn(); });
    return () => { active.current = false; off?.(); };
  }, [accept]);
  const refresh = useCallback(() => {
    setRefreshing(true);
    bridgeApi.refreshProviderUsageOverviews()
      .then(accept)
      .catch(value => { if (active.current) setError(friendlyError(value, "Couldn't refresh your usage.")); })
      .finally(() => { if (active.current) setRefreshing(false); });
  }, [accept]);
  return { overviews, refreshing, refresh, error };
}

/** The menu bar's per-provider limits switches, kept current, and a way to
 *  turn one on from the card. `onTurnedOn` runs after the switch is saved. */
export function useLimitSwitches(onTurnedOn: () => void): { settings: MenuBarSettings | null; turningOn: UsageProvider | null; turnOn: (provider: UsageProvider) => void; error: string | null } {
  const [settings, setSettings] = useState<MenuBarSettings | null>(null);
  const [turningOn, setTurningOn] = useState<UsageProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    let off: (() => void) | undefined;
    // A failed read leaves settings unknown, and unknown never claims off.
    const load = () => void bridgeApi.getMenuBarSettings().then(value => { if (active.current) setSettings(value); }).catch(() => undefined);
    load();
    void bridgeApi.onMenuBarSettingsChanged(load).then(fn => { if (active.current) off = fn; else fn(); }).catch(() => undefined);
    return () => { active.current = false; off?.(); };
  }, []);
  const turnOn = useCallback((provider: UsageProvider) => {
    setTurningOn(provider);
    setError(null);
    // Saved over the latest settings, never over a copy this card read earlier.
    bridgeApi.getMenuBarSettings()
      .then(current => bridgeApi.saveMenuBarSettings({ ...current, [LIMITS_SWITCH[provider]]: true }))
      .then(saved => { if (!active.current) return; setSettings(saved); onTurnedOn(); })
      .catch(value => { if (active.current) setError(friendlyError(value, `Couldn't turn on ${harnessLabel(provider)} limits.`)); })
      .finally(() => { if (active.current) setTurningOn(null); });
  }, [onTurnedOn]);
  return { settings, turningOn, turnOn, error };
}

/** The dot as the composer mounts it: live data, refresh wired, worker and
 *  chat composers alike. */
export function ChatUsageDot({ adapters, onOpenUsage, onSignIn, compact = true, rail = false }: { adapters?: AdapterDescriptor[]; onOpenUsage?: () => void; onSignIn?: (provider: UsageProvider) => void; compact?: boolean; rail?: boolean }) {
  const { overviews, refreshing, refresh, error } = useProviderUsageOverviews();
  const switches = useLimitSwitches(refresh);
  return <UsageDot overviews={overviews} adapters={adapters} refreshing={refreshing} onRefresh={refresh} onOpenUsage={onOpenUsage} onSignIn={onSignIn} compact={compact && !rail} rail={rail} error={error ?? switches.error}
    limitSettings={switches.settings} turningOn={switches.turningOn} onTurnOn={switches.turnOn} />;
}
