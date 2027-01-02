import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronDown, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { APP_GLYPHS } from "../apps/registry";
import { canBenchmark } from "../bench";
import { cleanModelLabel } from "../modelLabels";
import { accountLabel, normalizeAccount, type AccountChoice } from "../providerAccounts";
import type { AdapterDescriptor, Harness } from "../types";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";
import { harnessLabel } from "../utils";
import { effortIndex, effortLevelsFrom, effortName, isTopEffort } from "./effort/effortLevels";
import { ThinkingSection } from "./effort/ThinkingSection";
import { HarnessMark, useHarnessLevelTone } from "./harnessMarks";
import { levelToneProps } from "@/components/ui/level-slider";
import { ModelListPanel, type ModelChoice } from "./ModelListPanel";

export type ChatModelControlProps = {
  adapters: AdapterDescriptor[];
  harness: Harness;
  model: string | null;
  disabled?: boolean;
  disabledReason?: string;
  /** `account` is the extra sign-in picked, or null for the user's own login.
   *  Only surfaces that pass `accounts` ever receive a non-null one. */
  onChange: (harness: Harness, model: string | null, account: string | null) => void;
  /** Extra Claude Code and Codex sign-ins, each offered as its own group
   *  beside the harness (T3 Code's provider instances). */
  accounts?: readonly AccountChoice[];
  /** The account the chat signs in with; null or the harness id is the
   *  user's own login. */
  account?: string | null;
  compact?: boolean;
  roleLabel?: string;
  /** Overrides the pill's width cap. Defaults to the composer's width; the
   *  session toolbar's tighter row passes a narrower cap. */
  maxWidthClassName?: string;
  /** Which way the picker opens. The composer sits at the bottom of the view,
   *  so it opens upward — the default. A caller in the session toolbar (the
   *  top row of a container that clips its overflow) must pass `"down"`, or
   *  the panel lands above the viewport and never becomes visible. */
  placement?: "up" | "down";
  /** Active reasoning effort for the session, shown on the picker's slider. */
  effort?: string | null;
  /** Restricts the offered levels, e.g. to what a specialist worker can carry. */
  allowedEfforts?: readonly string[];
  /** Changes the reasoning effort. When omitted the slider still shows
   *  the current effort but is inert — the state lives with the caller, so a
   *  surface that has not wired a setter yet reads rather than writes. */
  onEffortChange?: (effort: string) => void;
  /** The chat's speed tier: an id from the model's `speedTiers`, `standard`,
   *  or null for the provider's default. */
  speed?: string | null;
  /** Changes the speed. Without it the speed control is not shown: only a
   *  running chat has a speed to change. */
  onSpeedChange?: (speed: string) => void;
  /** Re-probes provider-owned catalogues and repaints from fresh descriptors. */
  onRefresh?: () => Promise<void> | void;
  /** The host is still resolving which model this chat will use (new-chat
   *  defaults, or a project switch). Until that settles, the pill says so
   *  instead of naming the fallback it happened to compute first. */
  loading?: boolean;
  /** A label for `model` from an earlier catalog read, so the pill can name the
   *  model before provider discovery has landed. */
  knownLabel?: string | null;
  /** What a new chat here would start on. Shown as a way back; without it the
   *  picker offers none. */
  defaults?: { model: { harness: Harness; model?: string | null; account?: string | null }; effort?: string | null };
  /** Opens where providers are installed and signed in. */
  onSetUp?: () => void;
  /** Whether a pick restarts a running session, which the list then says. */
  restartNote?: boolean;
  /** Opens a benchmark of the model on show. Offered only for a harness
   *  Bridge can isolate. */
  onBenchmark?: (harness: Harness, model: string, effort: string | null) => void;
};

const NO_ACCOUNTS: readonly AccountChoice[] = [];

/** The picker's sizes, in CSS pixels. */
const PICKER_WIDTH = 320;
const THINKING_HEIGHT = 109;
const BENCHMARK_HEIGHT = 41;
const LIST_HEIGHT = 296;
/** The search box and two rows: the list never gets shorter. */
const MIN_LIST_HEIGHT = 116;
/** The picker with its shortest list. With less room than this it looks for
 *  more on its other side. */
const MIN_ROOM = THINKING_HEIGHT + BENCHMARK_HEIGHT + MIN_LIST_HEIGHT;
const VIEWPORT_MARGIN = 12;
/** How long an unresolved model stays silent before the pill admits it is
 *  loading. Short enough to explain a slow read, long enough that a local one
 *  never flashes a spinner. */
const MODEL_LOADING_DELAY_MS = 600;

export function ChatModelControl({ adapters, harness, model, disabled, disabledReason, onChange, accounts = NO_ACCOUNTS, account, compact, roleLabel = "Chat", maxWidthClassName = "max-w-[220px]", placement = "up", effort, allowedEfforts, onEffortChange, speed, onSpeedChange, onRefresh, loading, knownLabel, defaults, onSetUp, restartNote = true, onBenchmark }: ChatModelControlProps) {
  const currentAccount = normalizeAccount(harness, account);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // Optimistic selection: the row the user just picked highlights and drives
  // the effort ladder at once, while the host is still switching. Cleared when
  // the props catch up or when the host's disable window ends.
  const [pending, setPending] = useState<ModelChoice | null>(null);
  // The level the user last chose here, until the host confirms it. `sent`
  // is false while the host is still switching models — the level waits and
  // goes out the instant the switch settles, provided the pick landed. The
  // shown value is this one, so a round-trip never flashes the stale prop.
  const [queued, setQueued] = useState<{ value: string; sent: boolean } | null>(null);
  // True while a request the picker itself made — a model pick or a level —
  // is outstanding at the host. A live session's handler sets busy, which
  // flips `disabled` for the length of the request; that flip must not count
  // as "a turn started" and close the popover, must keep the effort control
  // live, and must block a second pick that would race the first on the
  // session lock. It is state of its own rather than "is there a pending
  // pick" because the props can confirm the new model while the host is still
  // busy — the highlight is settled then, the request is not. A disable from
  // anywhere else closes the popover and drops anything of ours in flight,
  // since the host is busy with something else now.
  const [inFlight, setInFlight] = useState(false);
  const wasDisabled = useRef(!!disabled);
  /** The busy edge just handed the queued level over, in this same pass. */
  const handedOver = useRef(false);
  // The host's busy edge drives a small state machine that also hands a queued
  // effort to the host, so the transition and that call stay in one effect.
  useEffect(() => {
    const was = wasDisabled.current;
    wasDisabled.current = !!disabled;
    handedOver.current = false;
    if (disabled && !was) {
      // oxlint-disable-next-line react/set-state-in-effect -- the busy edge is seen only after commit, beside the onEffortChange it may send
      if (!inFlight) { setOpen(false); setPending(null); setQueued(null); }
      return;
    }
    if (!disabled && was) {
      setInFlight(false);
      // The request settled. Only a pick the host adopted may carry the queue;
      // a failed switch must not apply the level to the model just left.
      const landed = !pending || (pending.harness === harness && pending.model === model && pending.account === currentAccount);
      setPending(null);
      if (!queued) return;
      if (!queued.sent) {
        if (landed && onEffortChange) {
          handedOver.current = true;
          setInFlight(true);
          setQueued({ value: queued.value, sent: true });
          onEffortChange(queued.value);
        } else {
          setQueued(null);
        }
      } else if (effort !== queued.value) {
        // The host settled without adopting the level: show what it has.
        setQueued(null);
      }
    }
  }, [disabled, inFlight, pending, queued, harness, model, currentAccount, effort, onEffortChange]);
  // The props caught up with the optimistic state. A host that applied the
  // change without ever going busy (the Welcome draft) has nothing of ours
  // outstanding any more; one still busy is confirming early, and stays in
  // flight until it settles.
  // These run after the busy-edge effect above, in the same pass, so a queued
  // effort is handed over before the optimistic state is dropped. Moving them
  // into render would clear it first and the effort would never be sent.
  useEffect(() => {
    if (!pending || pending.harness !== harness || pending.model !== model || pending.account !== currentAccount) return;
    // oxlint-disable-next-line react/set-state-in-effect -- ordered after the busy-edge effect on purpose
    setPending(null);
    if (disabled || handedOver.current) return;
    // No busy window means no edge to send a waiting level on: send it here.
    if (queued && !queued.sent && onEffortChange) {
      setQueued({ value: queued.value, sent: true });
      onEffortChange(queued.value);
    } else setInFlight(false);
  }, [harness, model, currentAccount, pending, disabled, queued, onEffortChange]);
  useEffect(() => {
    if (!queued?.sent || effort !== queued.value) return;
    // oxlint-disable-next-line react/set-state-in-effect -- ordered after the busy-edge effect on purpose
    setQueued(null);
    if (!disabled) setInFlight(false);
  }, [effort, queued, disabled]);
  // Closing while nothing is in flight forgets the optimistic state. Closing
  // mid-request keeps it: the pick already went to the host, and a level chosen
  // meanwhile still goes out when the switch settles.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- ordered after the busy-edge effect on purpose
    if (!open && !disabled) { setPending(null); setQueued(null); }
  }, [open, disabled]);
  // The picker opens right at the pill, over the composer, so the pointer has
  // little way to go. In a composer their right edges line up, which keeps it
  // clear of panels beside the chat; elsewhere their left edges do. It stays
  // inside the window and inside every pane that would clip it. It hangs from the
  // edge it lines up with, since the pill changes width as the level does.
  const wrapper = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<{ side: "up" | "down"; room: number; edge: { left: number } | { left: "auto"; right: number } } | null>(null);
  useResetOnChange([open], () => { if (!open) { setFit(null); setQuery(""); } });
  useLayoutEffect(() => {
    if (!open) return;
    const pill = wrapper.current;
    if (!pill) return;
    const inComposer = !!pill.closest("[data-composer-frame]");
    const measure = () => {
      const rect = pill.getBoundingClientRect();
      // No box (jsdom, detached) means nothing to fit to: keep the defaults.
      if (rect.width === 0 && rect.height === 0) { setFit(null); return; }
      let top = 0;
      let bottom = window.innerHeight;
      for (let parent = pill.parentElement; parent; parent = parent.parentElement) {
        const overflow = getComputedStyle(parent);
        if (/(auto|scroll|hidden|clip)/.test(overflow.overflowY || overflow.overflow)) {
          const bounds = parent.getBoundingClientRect();
          top = Math.max(top, bounds.top);
          bottom = Math.min(bottom, bounds.bottom);
        }
      }
      const above = Math.max(0, rect.top - top - VIEWPORT_MARGIN);
      const below = Math.max(0, bottom - rect.bottom - VIEWPORT_MARGIN);
      const [room, other] = placement === "up" ? [above, below] : [below, above];
      const flipped = room < MIN_ROOM && other > room;
      const side = flipped ? (placement === "up" ? "down" : "up") : placement;
      const width = Math.min(PICKER_WIDTH, window.innerWidth - 2 * VIEWPORT_MARGIN);
      const wanted = inComposer ? rect.right - width : rect.left;
      const left = Math.max(VIEWPORT_MARGIN, Math.min(wanted, window.innerWidth - width - VIEWPORT_MARGIN));
      setFit({ side, room: flipped ? other : room, edge: inComposer ? { left: "auto", right: rect.right - left - width } : { left: left - rect.left } });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(pill);
    for (let parent = pill.parentElement; parent; parent = parent.parentElement) observer?.observe(parent);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, placement]);
  const side = fit?.side ?? placement;
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  // Closing hands focus back to the composer the picker belongs to, so typing
  // carries on. Only when focus was inside the picker: a close the user did
  // not drive from here must not steal it. Outside a composer (the aside's
  // header) focus goes back to the pill that opened it.
  const closePicker = () => {
    const restore = !!dialogRef.current?.contains(document.activeElement);
    setOpen(false);
    if (!restore) return;
    const anchor = wrapper.current;
    const composer = anchor?.closest("[data-composer-frame]")?.querySelector<HTMLTextAreaElement>("textarea:not([disabled])");
    (composer ?? anchor?.querySelector<HTMLButtonElement>("button:not([disabled])"))?.focus();
  };
  // The backend descriptor is the authority. A provider is a chat runtime when
  // it advertises messages or a model catalog; adding a new adapter must not
  // require another frontend provider-name allowlist.
  const chatAdapters = adapters.filter(adapter => adapter.capabilities.includes("messages") || adapter.models.length > 0);
  // What the picker treats as selected: the optimistic pick while the host
  // switches, else the host's own model.
  const activeHarness = pending?.harness ?? harness;
  const levelTone = useHarnessLevelTone(activeHarness);
  const activeModel = pending ? pending.model : model;
  const activeAccount = pending ? pending.account : currentAccount;
  const activeAccountLabel = accountLabel(accounts, activeHarness, activeAccount);
  const current = chatAdapters.find(adapter => adapter.id === activeHarness);
  const currentModel = current?.models.find(option => option.id === (activeModel ?? current.defaultModel));
  // A label remembered from an earlier catalog read names the model before
  // discovery lands; the live catalog always wins once it has the entry.
  const known = knownLabel ? cleanModelLabel(knownLabel) : null;
  const modelLabel = cleanModelLabel(currentModel?.label ?? known ?? activeModel ?? "Default");
  // Some catalogs bake the provider into the model label ("OpenCode Go ·
  // MiMo V2.5"), and prefixing the harness again read as a stutter:
  // "OpenCode · OpenCode Go · MiMo V2.5". When the model label already opens
  // with the harness label, it carries the whole pill by itself.
  const baseHarnessName = harnessLabel(activeHarness);
  const harnessName = activeAccountLabel ? `${baseHarnessName} · ${activeAccountLabel}` : baseHarnessName;
  const modelWithHarness = modelLabel.toLowerCase().startsWith(baseHarnessName.toLowerCase())
    ? modelLabel
    : `${baseHarnessName} · ${modelLabel}`;
  // The account leads, so a narrow pill truncates the model rather than
  // hiding which subscription the chat bills.
  const compactLabel = activeAccountLabel ? `${activeAccountLabel} · ${modelWithHarness}` : modelWithHarness;
  // The pill leaves the harness word out: the mark beside it names the
  // harness, and the accessible name and the tooltip still spell it.
  const pillLabel = activeAccountLabel ? `${activeAccountLabel} · ${modelLabel}` : modelLabel;
  const effortLevels = effortLevelsFrom(currentModel?.supportedEffortLevels?.filter(value => !allowedEfforts || allowedEfforts.includes(value)));
  // A surface that wires neither the value nor a setter does not do effort at
  // all; one that wires either shows the current level, editable or not.
  const effortSurface = effort != null || !!onEffortChange;
  const showEffort = effortLevels.length > 0 && effortSurface;
  // While the host switches to the picked model the ladder is the new model's;
  // the session's level carries over only if that ladder has it, which is the
  // backend's rule too. A level chosen here wins over both until confirmed.
  const effortValue = queued?.value ?? (pending ? (effortLevels.some(level => level.value === effort) ? effort : null) : effort);
  const changeEffort = (value: string) => {
    if (!onEffortChange) return;
    if (disabled) { setQueued({ value, sent: false }); return; }
    setInFlight(true);
    setQueued({ value, sent: true });
    onEffortChange(value);
  };
  // The picker's own request is outstanding and the host is busy with it.
  // Rows ignore a second pick meanwhile — it would race the first on the
  // session lock — and the effort control stays live so both can be set in
  // one open. Only a disable from elsewhere makes the control inert.
  const switchInFlight = !!disabled && inFlight;
  const effortDisabled = !!disabled && !inFlight;
  const hasThinking = effortSurface || !!onSpeedChange;
  // Escape closes the picker and never what is behind it. Captured on window so
  // it wins against modal hosts with their own window-level Escape (the aside
  // closes itself on Escape). A menu the picker portalled out (speed) closes
  // itself first.
  const onEscape = useLatest(closePicker);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="menu"]') && !dialogRef.current?.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      onEscape.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onEscape]);
  // A press anywhere else closes the picker and still does what it was aimed at,
  // so focus is left to the press. Listened for on the document because a
  // `fixed` backdrop only fills the nearest ancestor that has a backdrop filter
  // or a transform. A press inside an iframe never reaches this document; it shows up as
  // the window losing focus to that frame.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || wrapper.current?.contains(target) || target.closest('[role="menu"]')) return;
      setOpen(false);
    };
    const onBlur = () => { if (document.activeElement instanceof HTMLIFrameElement) setOpen(false); };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);
  // Opening lands on the slider, and so does a pick, whose level comes next.
  // Without levels to set it is the search box.
  const focusFirst = () => (sliderRef.current ?? searchRef.current)?.focus({ preventScroll: true });
  useLayoutEffect(() => { if (open) focusFirst(); }, [open]);
  useLayoutEffect(() => { if (pending) focusFirst(); }, [pending]);
  // The pill names the level the thinking control has lit, so the two never
  // disagree. No level (the provider's own default) or one off the model's
  // ladder names nothing rather than a guess.
  const pillEffort = showEffort && effortIndex(effortLevels, effortValue) >= 0 ? effortName(effortValue!) : null;
  const pillTitle = pillEffort ? `${compactLabel} · ${pillEffort}` : compactLabel;
  // Faster service tiers the selected model lists. Only a surface that can
  // change the speed shows them; a model without any shows nothing.
  const speedTiers = onSpeedChange ? currentModel?.speedTiers ?? [] : [];
  const fastTier = pending ? undefined : speedTiers.find(tier => tier.id === speed);
  const pickModel = (next: ModelChoice) => {
    if (switchInFlight) return;
    setInFlight(true);
    if (hasThinking) setPending(next);
    onChange(next.harness, next.model, next.account);
    setQuery("");
    if (!hasThinking) closePicker();
  };
  const home: ModelChoice | null = defaults ? { harness: defaults.model.harness, model: defaults.model.model ?? null, account: normalizeAccount(defaults.model.harness, defaults.model.account) } : null;
  const homeModel = home ? chatAdapters.find(adapter => adapter.id === home.harness) : undefined;
  const homeLadder = homeModel?.models.find(option => option.id === (home?.model ?? homeModel.defaultModel))?.supportedEffortLevels ?? [];
  const homeEffort = defaults?.effort && onEffortChange && homeLadder.includes(defaults.effort) ? defaults.effort : null;
  const onHomeModel = !!home && home.harness === activeHarness && home.model === activeModel && home.account === activeAccount;
  const resetToDefaults = () => {
    if (!home) return;
    if (onHomeModel) { if (homeEffort) changeEffort(homeEffort); return; }
    if (switchInFlight) return;
    pickModel(home);
    // Waits for the switch, like any level chosen while one is under way.
    if (homeEffort) setQueued({ value: homeEffort, sent: false });
  };
  const atDefaults = onHomeModel && (!homeEffort || homeEffort === effortValue);
  // Nothing names this model yet: the host is still resolving the chat's
  // defaults and no catalog entry or remembered label exists. Say so, after a
  // short grace period so a fast local read never flashes a spinner.
  const awaitingModel = !!loading && !currentModel && !known;
  const [showAwaiting, setShowAwaiting] = useState(false);
  useResetOnChange([awaitingModel], () => { if (!awaitingModel) setShowAwaiting(false); });
  useEffect(() => {
    if (!awaitingModel) return;
    const timer = setTimeout(() => setShowAwaiting(true), MODEL_LOADING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [awaitingModel]);

  // Tab stays inside the picker. Enter on the slider keeps the level, which is
  // already applied, and closes. Typing beside it starts a model search.
  const onPickerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const dialog = event.currentTarget;
    const target = event.target as HTMLElement;
    // Keys pressed in a menu the picker portalled out are its own.
    if (!dialog.contains(target) || event.nativeEvent.isComposing) return;
    if (event.key === "Tab") {
      event.preventDefault();
      moveAcrossStops(dialog, target, event.shiftKey ? -1 : 1);
      return;
    }
    if (!target.closest('[data-picker-zone="thinking"]')) return;
    if (event.key === "Enter" && target === sliderRef.current) {
      event.preventDefault();
      closePicker();
    } else if (event.key.length === 1 && event.key !== " " && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      setQuery(event.key);
      searchRef.current?.focus();
    }
  };
  const benchable = onBenchmark && current?.available && canBenchmark(activeHarness) ? activeModel ?? current.defaultModel : null;
  const listRoom = fit ? fit.room - (hasThinking ? THINKING_HEIGHT : 0) - (benchable ? BENCHMARK_HEIGHT : 0) : LIST_HEIGHT;
  const listHeight = Math.max(MIN_LIST_HEIGHT, Math.min(LIST_HEIGHT, listRoom));

  return <div ref={wrapper} className={cn("relative min-w-0", maxWidthClassName)}>
    <Button variant="ghost" className="max-w-full" disabled={disabled} onClick={() => setOpen(!open)} tooltip={open ? undefined : showAwaiting ? "Loading models" : disabled ? disabledReason ?? "Model selection is temporarily unavailable" : pillTitle} aria-expanded={open} aria-haspopup="dialog" aria-busy={showAwaiting || undefined} aria-label={showAwaiting ? `${roleLabel} model: loading` : `${roleLabel} model: ${harnessName} ${modelLabel}${pillEffort ? `, ${pillEffort} thinking` : ""}${fastTier ? `, ${fastTier.label} speed` : ""}`}>
      {showAwaiting
        ? <><Skeleton className="size-3.5 shrink-0 rounded-full" /><Skeleton className="h-2.5 w-20" /></>
        // The effort sits outside the truncating label, so a narrow pill
        // shortens the model name and still says how hard it thinks.
        : <><HarnessMark harness={activeHarness} size={14} /><span className="flex min-w-0 items-baseline"><span className="whitespace-nowrap overflow-hidden text-ellipsis">{pillLabel}</span>{pillEffort && <span data-pill-effort="" {...levelToneProps(levelTone)} className={cn("shrink-0 whitespace-pre transition-colors @max-sm/composer:hidden", isTopEffort(effortLevels, effortValue) ? "text-level-hot" : "text-muted-foreground")}>{` ${pillEffort}`}</span>}</span>
          {fastTier && <Zap data-pill-speed="" aria-hidden="true" className="fill-current text-muted-foreground" />}</>}
      <ChevronDown size={compact ? 14 : 12} className={cn("shrink-0 text-muted-foreground transition-transform @max-sm/composer:hidden", open && "rotate-180", disabled && "opacity-40")} aria-hidden="true" />
    </Button>
    {open && <div
      ref={dialogRef} role="dialog" aria-label="Choose a model" onKeyDown={onPickerKeyDown}
      className={cn("u-glass-popover absolute left-0 z-40 w-[320px] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-float", side === "down" ? "top-full mt-1.5" : "bottom-full mb-1.5")}
      style={fit?.edge}
    >
      <ModelListPanel
        adapters={chatAdapters} accounts={accounts} roleLabel={roleLabel}
        active={{ harness: activeHarness, model: activeModel, account: activeAccount }}
        query={query} onQueryChange={setQuery} onPick={pickModel} onRefresh={onRefresh} onSetUp={onSetUp}
        restartNote={restartNote} busy={switchInFlight} loading={showAwaiting} height={listHeight} searchRef={searchRef}
      />
      {hasThinking && <ThinkingSection
        harness={activeHarness} loading={showAwaiting}
        levels={showEffort ? effortLevels : []} value={effortValue} onChange={onEffortChange ? changeEffort : undefined} disabled={effortDisabled}
        speedTiers={speedTiers} speed={pending ? null : speed} onSpeedChange={onSpeedChange} speedDisabled={!!disabled}
        onReset={defaults ? (atDefaults ? null : resetToDefaults) : undefined}
        sliderRef={sliderRef}
      />}
      {onBenchmark && benchable && <div data-picker-zone="benchmark" className="border-t border-border px-1.5 py-1.5">
        <Button variant="ghost" size="compact" onClick={() => { closePicker(); onBenchmark(activeHarness, benchable, showEffort ? effortValue ?? null : null); }}><APP_GLYPHS.bench strokeWidth={1.7} aria-hidden="true" />Benchmark this model</Button>
      </div>}
    </div>}
  </div>;
}

/** Moves focus to the next (or previous) tab stop inside the picker, wrapping
 *  at either end. Rows and rail marks carry a roving tabindex, so
 *  each column is one stop. From an element that
 *  is not itself a stop (a row reached with the arrows), it continues from
 *  that element's place in the document. */
function moveAcrossStops(dialog: HTMLElement, from: HTMLElement, step: 1 | -1) {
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
