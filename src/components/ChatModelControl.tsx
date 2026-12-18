import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Skeleton, SkeletonRows } from "@/components/ui/skeleton";
import { Check, ChevronDown, RefreshCw, Search, Star } from "lucide-react";
import type { AdapterDescriptor, Harness, ModelOption } from "../types";
import { harnessLabel } from "../utils";
import { friendlyError } from "../errors";
import { accountLabel, normalizeAccount, type AccountChoice } from "../providerAccounts";
import { HarnessMark } from "./harnessMarks";
import { isModelFavorite, useModelFavorites, type ModelFavorite } from "../modelFavorites";
import { effortIndex, effortLabel, effortLevelsFrom, effortMeaning } from "./effort/effortLevels";
import { EffortControl } from "./effort/EffortControl";
import { SpeedControl } from "./effort/SpeedControl";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";

const LABEL_NOISE_SUFFIX = /(?:\s*(?:\(unlimited\)|\[\s*\]))+\s*$/i;

function unavailableNote(adapter: AdapterDescriptor): string {
  return adapter.unavailableReason ? friendlyError(adapter.unavailableReason, "unavailable") : "unavailable";
}

export function cleanModelLabel(label: string): string {
  const cleaned = label.replace(LABEL_NOISE_SUFFIX, "").trim();
  return cleaned || label.trim();
}

export function modelDisplayName(adapters: AdapterDescriptor[], harness: Harness, model?: string | null): string {
  const adapter = adapters.find(item => item.id === harness);
  const label = adapter?.models.find(option => option.id === model)?.label ?? model ?? "Automatic";
  return cleanModelLabel(label);
}

export type ChatModelControlProps = {
  adapters: AdapterDescriptor[];
  harness: Harness;
  model: string | null;
  disabled?: boolean;
  disabledReason?: string;
  onChange: (harness: Harness, model: string | null, account: string | null) => void;
  accounts?: readonly AccountChoice[];
  account?: string | null;
  compact?: boolean;
  roleLabel?: string;
  maxWidthClassName?: string;
  placement?: "up" | "down";
  effort?: string | null;
  allowedEfforts?: readonly string[];
  onEffortChange?: (effort: string) => void;
  speed?: string | null;
  onSpeedChange?: (speed: string) => void;
  onRefresh?: () => Promise<void> | void;
  loading?: boolean;
  knownLabel?: string | null;
  accessControl?: ReactNode;
};

const NO_ACCOUNTS: readonly AccountChoice[] = [];

const MAX_POPOVER_HEIGHT = 520;
const MIN_POPOVER_HEIGHT = 400;
const VIEWPORT_MARGIN = 12;
const MODEL_LOADING_DELAY_MS = 600;

export function ChatModelControl({ adapters, harness, model, disabled, disabledReason, onChange, accounts = NO_ACCOUNTS, account, compact, roleLabel = "Chat", maxWidthClassName = "max-w-[220px]", placement = "up", effort, allowedEfforts, onEffortChange, speed, onSpeedChange, onRefresh, loading, knownLabel, accessControl }: ChatModelControlProps) {
  const currentAccount = normalizeAccount(harness, account);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ harness: Harness; model: string | null; account: string | null } | null>(null);
  const [queued, setQueued] = useState<{ value: string; sent: boolean } | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const wasDisabled = useRef(!!disabled);
  useEffect(() => {
    const was = wasDisabled.current;
    wasDisabled.current = !!disabled;
    if (disabled && !was) {
      // oxlint-disable-next-line react/set-state-in-effect -- the busy edge is seen only after commit, beside the onEffortChange it may send
      if (!inFlight) { setOpen(false); setPending(null); setQueued(null); }
      return;
    }
    if (!disabled && was) {
      setInFlight(false);
      const landed = !pending || (pending.harness === harness && pending.model === model && pending.account === currentAccount);
      setPending(null);
      if (!queued) return;
      if (!queued.sent) {
        if (landed && onEffortChange) {
          setInFlight(true);
          setQueued({ value: queued.value, sent: true });
          onEffortChange(queued.value);
        } else {
          setQueued(null);
        }
      } else if (effort !== queued.value) {
        setQueued(null);
      }
    }
  }, [disabled, inFlight, pending, queued, harness, model, currentAccount, effort, onEffortChange]);
  useEffect(() => {
    if (!pending || pending.harness !== harness || pending.model !== model || pending.account !== currentAccount) return;
    // oxlint-disable-next-line react/set-state-in-effect -- ordered after the busy-edge effect on purpose
    setPending(null);
    if (!disabled) setInFlight(false);
  }, [harness, model, currentAccount, pending, disabled]);
  useEffect(() => {
    if (!queued?.sent || effort !== queued.value) return;
    // oxlint-disable-next-line react/set-state-in-effect -- ordered after the busy-edge effect on purpose
    setQueued(null);
    if (!disabled) setInFlight(false);
  }, [effort, queued, disabled]);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- ordered after the busy-edge effect on purpose
    if (!open && !disabled) { setPending(null); setQueued(null); }
  }, [open, disabled]);
  const wrapper = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<{ side: "up" | "down"; maxHeight: number; leftOffset: number } | null>(null);
  useResetOnChange([open], () => { if (!open) setFit(null); });
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = wrapper.current;
    if (!anchor) return;
    const measure = () => {
      const rect = anchor.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) { setFit(null); return; }
      let top = 0;
      let bottom = window.innerHeight;
      for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
        const overflow = getComputedStyle(parent);
        if (/(auto|scroll|hidden|clip)/.test(overflow.overflowY || overflow.overflow)) {
          const bounds = parent.getBoundingClientRect();
          top = Math.max(top, bounds.top);
          bottom = Math.min(bottom, bounds.bottom);
        }
      }
      const above = Math.max(0, rect.top - top - VIEWPORT_MARGIN);
      const below = Math.max(0, bottom - rect.bottom - VIEWPORT_MARGIN);
      let side = placement;
      const room = side === "up" ? above : below;
      const other = side === "up" ? below : above;
      if (room < MIN_POPOVER_HEIGHT && other > room) side = side === "up" ? "down" : "up";
      const panelWidth = Math.min(380, Math.max(0, window.innerWidth - 2 * VIEWPORT_MARGIN));
      const clampedLeft = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, window.innerWidth - panelWidth - VIEWPORT_MARGIN));
      setFit({ side, maxHeight: Math.min(MAX_POPOVER_HEIGHT, side === "up" ? above : below), leftOffset: clampedLeft - rect.left });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(anchor);
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) observer?.observe(parent);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, placement]);
  const side = fit?.side ?? placement;
  const tight = !!fit && fit.maxHeight < MIN_POPOVER_HEIGHT;
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const closePicker = () => {
    const restore = !!dialogRef.current?.contains(document.activeElement);
    setOpen(false);
    if (!restore) return;
    const anchor = wrapper.current;
    const composer = anchor?.closest("[data-composer-frame]")?.querySelector<HTMLTextAreaElement>("textarea:not([disabled])");
    (composer ?? anchor?.querySelector<HTMLButtonElement>("button:not([disabled])"))?.focus();
  };
  const closeRef = useLatest(closePicker);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="menu"]') && !dialogRef.current?.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, closeRef]);
  const chatAdapters = adapters.filter(adapter => adapter.capabilities.includes("messages") || adapter.models.length > 0);
  const activeHarness = pending?.harness ?? harness;
  const activeModel = pending ? pending.model : model;
  const activeAccount = pending ? pending.account : currentAccount;
  const activeAccountLabel = accountLabel(accounts, activeHarness, activeAccount);
  const current = chatAdapters.find(adapter => adapter.id === activeHarness);
  const currentModel = current?.models.find(option => option.id === (activeModel ?? current.defaultModel));
  const known = knownLabel ? cleanModelLabel(knownLabel) : null;
  const modelLabel = cleanModelLabel(currentModel?.label ?? known ?? activeModel ?? "Default");
  const baseHarnessName = harnessLabel(activeHarness);
  const harnessName = activeAccountLabel ? `${baseHarnessName} · ${activeAccountLabel}` : baseHarnessName;
  const modelWithHarness = modelLabel.toLowerCase().startsWith(baseHarnessName.toLowerCase())
    ? modelLabel
    : `${baseHarnessName} · ${modelLabel}`;
  const compactLabel = activeAccountLabel ? `${activeAccountLabel} · ${modelWithHarness}` : modelWithHarness;
  const harnessWord = modelWithHarness === modelLabel ? null : `${baseHarnessName} · `;
  const pillLabel = <>
    {activeAccountLabel && `${activeAccountLabel} · `}
    {harnessWord && <span className="@max-md/composer:hidden">{harnessWord}</span>}
    {modelLabel}
  </>;
  const effortLevels = effortLevelsFrom(currentModel?.supportedEffortLevels?.filter(value => !allowedEfforts || allowedEfforts.includes(value)));
  const effortSurface = effort != null || !!onEffortChange;
  const showEffort = effortLevels.length > 0 && effortSurface;
  const [favorites, toggleFavorite] = useModelFavorites();
  const effortValue = queued?.value ?? (pending ? (effortLevels.some(level => level.value === effort) ? effort : null) : effort);
  const changeEffort = (value: string) => {
    if (!onEffortChange) return;
    if (disabled) { setQueued({ value, sent: false }); return; }
    setInFlight(true);
    setQueued({ value, sent: true });
    onEffortChange(value);
  };
  const switchInFlight = !!disabled && inFlight;
  const effortDisabled = !!disabled && !inFlight;
  const effortProps = { levels: effortLevels, value: effortValue, onChange: onEffortChange ? changeEffort : undefined, disabled: effortDisabled };
  const pillEffort = showEffort && effortIndex(effortLevels, effortValue) >= 0 ? effortLabel(effortValue!) : null;
  const pillTitle = pillEffort ? `${compactLabel} · ${pillEffort}` : compactLabel;
  const speedTiers = onSpeedChange ? currentModel?.speedTiers ?? [] : [];
  const speedControl = speedTiers.length > 0
    ? <SpeedControl tiers={speedTiers} value={pending ? null : speed} onChange={onSpeedChange} disabled={!!disabled} />
    : null;
  const pickModel = (nextHarness: Harness, nextModel: string | null, nextAccount: string | null) => {
    if (switchInFlight) return;
    setInFlight(true);
    if (effortSurface) setPending({ harness: nextHarness, model: nextModel, account: nextAccount });
    onChange(nextHarness, nextModel, nextAccount);
    if (!effortSurface) closePicker();
  };
  const q = query.trim().toLowerCase();
  const matchesQuery = (label: string) => !q || cleanModelLabel(label).toLowerCase().includes(q);
  const awaitingModel = !!loading && !currentModel && !known;
  const [showAwaiting, setShowAwaiting] = useState(false);
  useResetOnChange([awaitingModel], () => { if (!awaitingModel) setShowAwaiting(false); });
  useEffect(() => {
    if (!awaitingModel) return;
    const timer = setTimeout(() => setShowAwaiting(true), MODEL_LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [awaitingModel]);

  const groups = chatAdapters
    .flatMap(adapter => [
      { adapter, account: null as string | null, label: adapter.label },
      ...accounts.filter(choice => choice.harness === adapter.id).map(choice => ({ adapter, account: choice.id as string | null, label: `${adapter.label} · ${choice.label}` })),
    ])
    .map(({ adapter, account: groupAccount, label }) => {
      const catalog: ModelOption[] = adapter.models.length ? adapter.models : [{ id: "", label: "Default", tier: "fast", defaultForTier: true }];
      const groupMatches = matchesQuery(label);
      return { adapter, groupAccount, label, models: catalog.filter(option => groupMatches || matchesQuery(option.label)) };
    })
    .filter(group => group.models.length > 0);
  const favoriteRows = favorites.flatMap(favorite => {
    const adapter = chatAdapters.find(item => item.id === favorite.harness);
    const option = adapter?.models.find(item => item.id === favorite.model);
    if (!adapter || !option) return [];
    const choice = favorite.account ? accounts.find(item => item.harness === adapter.id && item.id === favorite.account) : null;
    if (favorite.account && !choice) return [];
    const label = choice ? `${adapter.label} · ${choice.label}` : adapter.label;
    if (!matchesQuery(label) && !matchesQuery(option.label)) return [];
    return [{ adapter, groupAccount: favorite.account, option, accountName: choice?.label ?? null }];
  });
  const showFavorites = !showAwaiting && favoriteRows.length > 0;

  const [section, setSection] = useState<string | null>(null);
  const railSection = section ?? activeHarness;
  const railItems = [
    { section: FAVORITES_SECTION, label: "Favorites", title: "Favorites", dim: false, icon: <Star size={15} aria-hidden="true" className={cn("text-muted-foreground", favoriteRows.length > 0 && "fill-current")} /> },
    ...chatAdapters.map(adapter => ({
      section: adapter.id,
      label: adapter.label,
      title: adapter.available ? adapter.label : `${adapter.label} · ${unavailableNote(adapter)}`,
      dim: !!q && !groups.some(group => group.adapter.id === adapter.id),
      icon: <HarnessMark harness={adapter.id} size={16} className={adapter.available ? undefined : "opacity-40"} />,
    })),
  ];
  const railTabStop = railItems.some(item => item.section === railSection) ? railSection : railItems[0]?.section;
  const listRef = useRef<HTMLDivElement>(null);
  const ownScroll = useRef<number | null>(null);
  const scrollListTo = (target: string, account?: string | null) => {
    const list = listRef.current;
    if (!list) return;
    const sections = [...list.querySelectorAll<HTMLElement>("[data-section]")];
    const element = sections.find(item => item.dataset.section === target && (account === undefined || item.dataset.account === (account ?? "")))
      ?? sections.find(item => item.dataset.section === target);
    if (!element) return;
    const origin = sections[0]?.offsetTop ?? 0;
    let top = element.offsetTop - origin;
    const row = account !== undefined ? element.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.parentElement : null;
    if (row && row.offsetTop + row.offsetHeight > top + list.clientHeight) top = row.offsetTop + row.offsetHeight - list.clientHeight + 8;
    list.scrollTop = Math.max(0, top);
    ownScroll.current = list.scrollTop;
  };
  const [jump, setJump] = useState<{ section: string; seq: number } | null>(null);
  const jumpTo = (target: string) => {
    setSection(target);
    setJump(previous => ({ section: target, seq: (previous?.seq ?? 0) + 1 }));
  };
  useLayoutEffect(() => {
    if (jump) scrollListTo(jump.section);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump]);
  useResetOnChange([open], () => { if (!open) { setSection(null); setJump(null); } });
  useLayoutEffect(() => {
    if (!open) return;
    scrollListTo(activeHarness, activeAccount);
    searchRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const lastQuery = useRef(q);
  useLayoutEffect(() => {
    if (lastQuery.current === q) return;
    lastQuery.current = q;
    const list = listRef.current;
    if (!list) return;
    // oxlint-disable-next-line react/set-state-in-effect -- the highlighted section comes from the rendered list
    if (!q) { setSection(null); scrollListTo(activeHarness, activeAccount); return; }
    list.scrollTop = 0;
    ownScroll.current = 0;
    const first = list.querySelector<HTMLElement>("[data-section]")?.dataset.section;
    if (first) setSection(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  const syncRail = () => {
    const list = listRef.current;
    if (!list) return;
    const sections = [...list.querySelectorAll<HTMLElement>("[data-section]")];
    if (!sections.length) return;
    const origin = sections[0].offsetTop;
    let current = sections[0];
    if (list.scrollTop > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight - 2) current = sections[sections.length - 1];
    else for (const item of sections) if (item.offsetTop - origin <= list.scrollTop + 12) current = item;
    const next = current.dataset.section;
    if (next && next !== railSection) setSection(next);
  };
  const onListScroll = () => {
    const list = listRef.current;
    if (!list) return;
    if (ownScroll.current !== null && Math.abs(list.scrollTop - ownScroll.current) < 2) return;
    ownScroll.current = null;
    syncRail();
  };
  const lastShowFavorites = useRef(showFavorites);
  useLayoutEffect(() => {
    if (lastShowFavorites.current === showFavorites) return;
    lastShowFavorites.current = showFavorites;
    if (open) syncRail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showFavorites]);

  const onPickerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const dialog = event.currentTarget;
    const target = event.target as HTMLElement;
    if (!dialog.contains(target) || event.nativeEvent.isComposing) return;
    if (event.key === "Tab") {
      event.preventDefault();
      moveAcrossColumns(dialog, target, event.shiftKey ? -1 : 1);
      return;
    }
    const zone = target.closest<HTMLElement>("[data-picker-zone]")?.dataset.pickerZone;
    if (zone === "rail") {
      const items = [...dialog.querySelectorAll<HTMLButtonElement>("[data-rail]")];
      const index = items.indexOf(target as HTMLButtonElement);
      if (index < 0) return;
      const next = event.key === "ArrowRight" || event.key === "ArrowDown" ? (index + 1) % items.length
        : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index - 1 + items.length) % items.length
        : event.key === "Home" ? 0
        : event.key === "End" ? items.length - 1
        : null;
      if (next !== null) {
        event.preventDefault();
        items[next].focus();
        jumpTo(items[next].dataset.rail!);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const picked = target.dataset.rail!;
        jumpTo(picked);
        const row = [...dialog.querySelectorAll<HTMLButtonElement>("[data-model-row]")].find(item => !item.disabled && item.closest<HTMLElement>("[data-section]")?.dataset.section === picked);
        (row ?? searchRef.current)?.focus();
        return;
      }
    }
    if (zone === "models") {
      const rows = [...dialog.querySelectorAll<HTMLButtonElement>("[data-model-row]")].filter(row => !row.disabled);
      if (target === searchRef.current) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          (rows.find(row => row.getAttribute("aria-selected") === "true" && !row.dataset.favoriteRow) ?? rows[0])?.focus();
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (q) rows[0]?.click();
        }
        return;
      }
      const index = rows.indexOf(target as HTMLButtonElement);
      const next = index < 0 ? undefined
        : event.key === "ArrowDown" ? rows[Math.min(rows.length - 1, index + 1)]
        : event.key === "ArrowUp" ? index === 0 ? searchRef.current : rows[index - 1]
        : event.key === "Home" ? rows[0]
        : event.key === "End" ? rows[rows.length - 1]
        : undefined;
      if (next) { event.preventDefault(); next.focus(); return; }
      if (index >= 0 && event.key === "Enter") { event.preventDefault(); target.click(); return; }
    }
    if (zone === "thinking" && event.key === "Enter") {
      event.preventDefault();
      const level = target.getAttribute("role") === "radio" && target.getAttribute("aria-checked") !== "true" ? target.dataset.effort : undefined;
      if (level && !effortDisabled) changeEffort(level);
      closePicker();
    }
  };

  const switchNote = <p className="shrink-0 px-3.5 pb-3 pt-1 text-caption leading-4 text-faint">Switching restarts the provider session. History stays.</p>;

  const renderRow = (adapter: AdapterDescriptor, groupAccount: string | null, option: ModelOption, extra: { favoritesRow?: boolean; accountName?: string | null } = {}) => {
    const selected = adapter.id === activeHarness && groupAccount === activeAccount && (option.id ? option.id === activeModel : !activeModel);
    const selectable = adapter.available && option.available !== false && option.compatible !== false;
    const label = cleanModelLabel(option.label);
    const favorite: ModelFavorite | null = option.id ? { harness: adapter.id, model: option.id, account: groupAccount } : null;
    const starred = !!favorite && isModelFavorite(favorites, favorite);
    return <div key={`${extra.favoritesRow ? "favorite" : "row"}:${adapter.id}:${groupAccount ?? ""}:${option.id || "default"}`} className="group/row relative">
      <RowButton
        role="option" aria-selected={selected} disabled={!selectable} tabIndex={-1}
        data-model-row="" data-favorite-row={extra.favoritesRow ? "" : undefined}
        onClick={() => pickModel(adapter.id as Harness, option.id || null, groupAccount)}
        tone="selection"
      ><span className={cn("flex min-w-0 flex-1 items-center gap-2.5", favorite && "pr-7", selected && "font-medium")}>
        <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center">{selected && <Check size={13} strokeWidth={2.2} />}</span>
        {extra.favoritesRow && <HarnessMark harness={adapter.id} size={13} className={adapter.available ? undefined : "opacity-40"} />}
        <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap">{label}</span>
        {extra.accountName && <span className="min-w-0 shrink truncate text-caption font-normal text-faint">{extra.accountName}</span>}
        {option.lifecycle === "preview" && <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 font-mono text-caption font-medium text-muted-foreground">preview</span>}
      </span></RowButton>
      {favorite && <span className={cn("absolute right-1.5 top-1/2 -translate-y-1/2", !starred && "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100")}><Button
        variant="text" size="icon-2xs" tabIndex={-1}
        aria-label={starred ? `Remove ${label} from favorites` : `Add ${label} to favorites`}
        tooltip={starred ? "Remove from favorites" : "Add to favorites"}
        onClick={() => toggleFavorite(favorite)}
        aria-pressed={starred}
      >
        <Star aria-hidden="true" className={starred ? "fill-current" : undefined} />
      </Button></span>}
    </div>;
  };

  return <div ref={wrapper} className={cn("relative min-w-0", maxWidthClassName)}>
    <Button variant={compact ? "quiet" : "ghost"} size={compact ? "sm" : "xs"} className="max-w-full" disabled={disabled} onClick={() => setOpen(value => !value)} tooltip={open ? undefined : showAwaiting ? "Loading models" : disabled ? disabledReason ?? "Model selection is temporarily unavailable" : pillTitle} aria-expanded={open} aria-haspopup="dialog" aria-busy={showAwaiting || undefined} aria-label={showAwaiting ? `${roleLabel} model: loading` : `${roleLabel} model: ${harnessName} ${modelLabel}${pillEffort ? `, ${pillEffort} thinking` : ""}`}>
      {showAwaiting
        ? <><Skeleton className="size-3.5 shrink-0 rounded-full" /><Skeleton className="h-2.5 w-20" /></>
        : <><HarnessMark harness={activeHarness} size={14} /><span className="flex min-w-0 items-baseline"><span className="whitespace-nowrap overflow-hidden text-ellipsis">{pillLabel}</span>{pillEffort && <span data-pill-effort="" className="shrink-0 whitespace-pre @max-sm/composer:hidden">{` · ${pillEffort}`}</span>}</span></>}
      <ChevronDown size={compact ? 14 : 12} className={cn("shrink-0 text-muted-foreground transition-transform", open && "rotate-180", disabled && "opacity-40")} aria-hidden="true" />
    </Button>
    {open && <>
      <div className="fixed inset-0 z-30" onClick={closePicker} />
      <div
        ref={dialogRef}
        role="dialog" aria-label="Choose a model"
        className={cn("u-glass-popover absolute left-0 z-40 flex max-h-[520px] w-[380px] max-w-[calc(100vw-1.5rem)] flex-col overflow-y-auto overflow-x-hidden overscroll-contain rounded-float border border-border bg-popover", side === "down" ? "top-full mt-2" : "bottom-full mb-2")}
        style={fit ? { maxHeight: fit.maxHeight, left: fit.leftOffset } : undefined}
        onKeyDown={onPickerKeyDown}
      >
        <div role="toolbar" aria-label="Harnesses" aria-orientation="horizontal" data-picker-zone="rail" className="order-2 flex h-11 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border px-3">
          {railItems.map(item => {
            const lit = item.section === railSection;
            return <Tip key={item.section} label={item.title} side="bottom"><Button
              variant="quiet" size="icon-sm" data-rail={item.section}
              tabIndex={item.section === railTabStop ? 0 : -1}
              aria-label={item.label} aria-current={lit || undefined}
              onClick={() => jumpTo(item.section)}
            >
              {lit && <span aria-hidden="true" className="absolute -bottom-1.5 h-0.5 w-4 rounded-full bg-foreground" />}
              <span className={cn("grid place-items-center", item.dim && "opacity-40")}>{item.icon}</span>
            </Button></Tip>;
          })}
        </div>
        <div data-picker-zone="models" className="contents">
          <div className="order-1 flex h-11 shrink-0 items-center gap-2.5 border-b border-border pl-3.5 pr-2.5">
            <Search size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <Input
              unstyled
              className="min-w-0 flex-1"
              ref={searchRef}
              type="text"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="Search models…"
              aria-label="Search models"
            />
            {onRefresh && <Button variant="quiet" size="icon-xs" disabled={refreshing} loading={refreshing} aria-label="Refresh model catalogues" tooltip="Refresh model catalogues" onClick={() => {
              setRefreshing(true);
              setRefreshError(null);
              Promise.resolve().then(onRefresh).catch(() => setRefreshError("Could not refresh models. Try again.")).finally(() => setRefreshing(false));
            }}>
              <RefreshCw aria-hidden="true" />
            </Button>}
          </div>
          {refreshError && <p role="alert" className="order-2 px-3 py-2 text-xs text-destructive">{refreshError}</p>}
          <div ref={listRef} onScroll={onListScroll} role="listbox" aria-label={`${roleLabel} models`} aria-busy={switchInFlight || showAwaiting || undefined} className={cn("relative order-3 min-h-36 flex-1 overflow-y-auto px-2 pb-2", switchInFlight && "cursor-progress")}>
                {showAwaiting
                  ? <SkeletonRows label="Loading models" rows={4} meta={false} framed={false} density="menu" />
                  : <>
                    {showFavorites && <div role="group" aria-label="Favorites" data-section={FAVORITES_SECTION}>
                      <div className={GROUP_HEADER}>
                        <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center"><Star size={12} className="fill-current text-muted-foreground opacity-70" /></span>
                        <span className="text-caption font-medium text-muted-foreground">Favorites</span>
                      </div>
                      {favoriteRows.map(row => renderRow(row.adapter, row.groupAccount, row.option, { favoritesRow: true, accountName: row.accountName }))}
                    </div>}
                    {!showFavorites && railSection === FAVORITES_SECTION && <p data-section={FAVORITES_SECTION} className="px-2 pb-2 pt-2 text-meta leading-5 text-muted-foreground">
                      {q ? "No favorites match this search." : "No favorites yet. Star a model to keep it here."}
                    </p>}
                    {groups.map(({ adapter, groupAccount, label, models }, index) => (
                      <div key={`${adapter.id}:${groupAccount ?? ""}`} role="group" aria-label={label} data-section={adapter.id} data-account={groupAccount ?? ""}>
                        <div className={cn(GROUP_HEADER, (index > 0 || showFavorites) && "mt-1")}>
                          <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center"><HarnessMark harness={adapter.id} size={12} className={cn("opacity-70", !adapter.available && "opacity-30")} /></span>
                          <span className="min-w-0 flex-1 truncate text-caption font-medium text-muted-foreground">{label}</span>
                          {adapter.capabilities.includes("reasoning") && <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 font-mono text-caption font-medium text-muted-foreground">thinking</span>}
                          {!adapter.available && <span className="shrink-0 text-caption text-muted-foreground">unavailable</span>}
                        </div>
                        {!adapter.available && adapter.unavailableReason && <p className="break-words px-2 pb-1 text-caption text-muted-foreground" data-testid={`model-picker-reason-${adapter.id}`}>{unavailableNote(adapter)}</p>}
                        {models.map(option => renderRow(adapter, groupAccount, option))}
                      </div>
                    ))}
                  </>}
          </div>
          {!effortSurface && !tight && <div className="order-4">{switchNote}</div>}
        </div>
        {effortSurface && <div data-picker-zone="thinking" className="order-4 flex shrink-0 flex-col border-t border-border">
          <div className="flex flex-col gap-1.5 px-3 pb-1 pt-2.5">
            <div className="flex items-baseline gap-3 px-0.5">
              <span className="shrink-0 text-ui font-medium text-foreground">Thinking</span>
              {!showAwaiting && showEffort && <span className="ml-auto min-w-0 truncate text-caption text-muted-foreground">{effortIndex(effortLevels, effortValue) >= 0 ? effortMeaning(effortValue!) : "The provider's own default."}</span>}
            </div>
            {showAwaiting ? null : showEffort
              ? <div data-testid="effort-control"><EffortControl {...effortProps} /></div>
              : <p className="px-0.5 text-meta leading-5 text-muted-foreground">No thinking control for this model.</p>}
          </div>
          {tight ? <div className="h-2" /> : switchNote}
        </div>}
        {(speedControl || accessControl) && <div data-picker-zone="footer" className="order-5 flex min-h-11 shrink-0 flex-wrap items-center gap-3 border-t border-border px-3 py-2">
          {speedControl}
          {accessControl && <div className="ml-auto flex shrink-0 items-center">{accessControl}</div>}
        </div>}
      </div>
    </>}
  </div>;
}

const FAVORITES_SECTION = "@favorites";

const GROUP_HEADER = "sticky top-0 z-10 flex h-8 items-center gap-2.5 bg-popover pl-1.5 pr-2";

function moveAcrossColumns(dialog: HTMLElement, from: HTMLElement, step: 1 | -1) {
  const stops = [...dialog.querySelectorAll<HTMLElement>("button, input, [tabindex]")]
    .filter(element => element.tabIndex >= 0 && !(element as HTMLButtonElement).disabled && !element.closest('[aria-hidden="true"]'));
  if (!stops.length) return;
  let index = stops.indexOf(from);
  if (index < 0) {
    const following = stops.findIndex(stop => !!(from.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING));
    const boundary = following < 0 ? stops.length : following;
    index = step > 0 ? boundary - 1 : boundary;
  }
  stops[(index + step + stops.length) % stops.length].focus();
}
