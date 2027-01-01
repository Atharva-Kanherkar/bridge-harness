import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import { usePrefersReducedMotion } from "@/motion";
import { useLatest } from "@/useLatest";
import { createLevelMotion, nearestStop, stopPosition, THUMB_WIDTH, withinTrack, type LevelTrack } from "@/components/ui/level-motion";

/** A logo's color as `--level` and `--level-hot` on each appearance, in hex. */
export type LogoTone = { light: string; lightHot: string; dark: string; darkHot: string };
/** A tone `index.css` defines, or one read from a logo. */
export type LevelTone = "claude" | "opencode" | "antigravity" | "neutral" | LogoTone;

/** What an element wears for `text-level` and `text-level-hot` to take the tone. */
export function levelToneProps(tone: LevelTone): { "data-level-tone": string; style?: CSSProperties } {
  if (typeof tone === "string") return { "data-level-tone": tone };
  return { "data-level-tone": "logo", style: { "--logo-light": tone.light, "--logo-light-hot": tone.lightHot, "--logo-dark": tone.dark, "--logo-dark-hot": tone.darkHot } as CSSProperties };
}

/** `holding`: the pointer is keeping the thumb on the gated level. `armed`: one
 *  arrow press toward it, waiting for the second. */
export type LevelPreview = { value: string | null; phase: "idle" | "holding" | "armed" };

/** How long the thumb is held on the gated level before it turns on. */
export const LEVEL_HOLD_MS = 1100;
/** Used where there is no layout to measure. */
const FALLBACK_WIDTH = 272;

/**
 * A slider over a short, named ladder: the names sit over their stops and dots
 * fill the track up to and around the thumb. With `gated`, the last level turns
 * on only by holding the thumb on it, or by pressing the right arrow twice, so
 * it is never set by a slip.
 *
 * Use `Slider` for a plain numeric range and `Segmented` for two to four
 * choices of equal weight.
 */
export const LevelSlider = forwardRef<HTMLDivElement, {
  label: string;
  levels: readonly { value: string; label: string }[];
  /** Null is the provider's own default: no stop is chosen. */
  value: string | null;
  /** Called when the thumb is let go or a key is pressed. Absent means read-only. */
  onChange?: (value: string) => void;
  /** What a caption should name while the thumb is held; null once it is let go. */
  onPreview?: (preview: LevelPreview | null) => void;
  disabled?: boolean;
  gated?: boolean;
  tone?: LevelTone;
}>(function LevelSlider({ label, levels, value, onChange, onPreview, disabled = false, gated = false, tone = "neutral" }, ref) {
  const root = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => root.current!);
  const thumb = useRef<HTMLDivElement>(null);
  const dots = useRef<HTMLCanvasElement>(null);
  const motion = useRef<ReturnType<typeof createLevelMotion> | null>(null);
  const calm = usePrefersReducedMotion();
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  const [draft, setDraft] = useState<number | null>(null);
  const [phase, setPhase] = useState<LevelPreview["phase"]>("idle");
  const [held, setHeld] = useState(false);

  const gate = gated && levels.length > 1 ? levels.length - 1 : null;
  const lastPlain = (gate ?? levels.length) - 1;
  const track = useMemo<LevelTrack>(() => ({ width, stops: levels.length }), [width, levels.length]);
  const chosen = levels.findIndex(level => level.value === value);
  const index = draft ?? chosen;
  const named = phase === "idle" ? index : gate;
  const hot = lastPlain > 0 && index >= lastPlain;
  const inert = disabled || !onChange;

  const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The drag under way: where the slider starts on screen, how far from its
   *  centre the thumb was picked up, and whether it has yet to leave the gated
   *  level it was picked up from. */
  const drag = useRef<{ left: number; grip: number; fromGate: boolean } | null>(null);
  const release = useCallback(() => {
    clearTimeout(holdTimer.current);
    holdTimer.current = undefined;
    drag.current = null;
    setDraft(null);
    setHeld(false);
    setPhase("idle");
  }, []);

  // A drag that outlives its ladder (the host switched models) or its
  // permission to change anything is dropped, not applied to the new one.
  const ladder = levels.map(level => level.value).join(" ");
  const [heldOn, setHeldOn] = useState({ ladder, inert });
  if (heldOn.ladder !== ladder || heldOn.inert !== inert) {
    setHeldOn({ ladder, inert });
    setDraft(null);
    setHeld(false);
    setPhase("idle");
  }
  useEffect(() => () => {
    clearTimeout(holdTimer.current);
    holdTimer.current = undefined;
    drag.current = null;
  }, [ladder, inert]);

  const preview = useLatest(onPreview);
  const previewValue = draft === null && phase === "idle" ? undefined : levels[index]?.value ?? null;
  useEffect(() => {
    preview.current?.(previewValue === undefined ? null : { value: previewValue, phase });
  }, [preview, previewValue, phase]);
  useEffect(() => () => preview.current?.(null), [preview]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth || FALLBACK_WIDTH);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!thumb.current || !dots.current) return;
    const running = createLevelMotion({ thumb: thumb.current, dots: dots.current }, calm);
    motion.current = running;
    return () => { running.stop(); motion.current = null; };
  }, [calm]);
  useLayoutEffect(() => {
    motion.current?.paint({ width, lit: held || index >= 0 });
    if (!held) motion.current?.glide(stopPosition(track, index));
  }, [track, width, index, held, hot, tone, calm]);

  const commit = (next: number) => {
    const level = levels[next];
    if (level && level.value !== value) onChange?.(level.value);
  };

  const moveTo = (x: number) => {
    const from = drag.current;
    if (!from) return;
    const stop = nearestStop(track, x);
    if (stop === gate && from.fromGate) return;
    from.fromGate = false;
    if (stop !== gate) {
      clearTimeout(holdTimer.current);
      holdTimer.current = undefined;
      setPhase("idle");
      setDraft(stop);
      return;
    }
    setDraft(lastPlain);
    setPhase("holding");
    holdTimer.current ??= setTimeout(() => {
      release();
      commit(stop);
    }, LEVEL_HOLD_MS);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (inert || event.metaKey || event.ctrlKey || event.altKey) return;
    const step = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1 : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    if (step === 1 && gate !== null && index === lastPlain) {
      // Two separate presses: a held-down key stops at the last plain level.
      if (event.repeat) return;
      if (phase !== "armed") { setPhase("armed"); return; }
      setPhase("idle");
      commit(gate);
      return;
    }
    if (phase === "armed") {
      setPhase("idle");
      if (step === -1) return;
    }
    if (step === 1 && index >= lastPlain) return;
    commit(event.key === "Home" ? 0 : event.key === "End" ? lastPlain : Math.max(0, index + step));
  };

  return <div
    ref={root}
    role="slider"
    data-slot="level-slider"
    {...levelToneProps(tone)}
    tabIndex={disabled ? -1 : 0}
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={levels.length - 1}
    aria-valuenow={Math.max(0, index)}
    aria-valuetext={levels[index]?.label ?? "Default"}
    aria-disabled={disabled || undefined}
    aria-readonly={onChange ? undefined : true}
    className={cn(
      "group/level w-full touch-none select-none outline-none",
      !inert && (held ? "cursor-grabbing" : "cursor-grab"),
      disabled && "opacity-50",
    )}
    onKeyDown={onKeyDown}
    onBlur={() => { if (phase === "armed") setPhase("idle"); }}
    onPointerDown={event => {
      if (inert || event.button !== 0) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const { left } = event.currentTarget.getBoundingClientRect();
      const x = event.clientX - left;
      const resting = stopPosition(track, index);
      const grip = Math.abs(x - resting) <= THUMB_WIDTH / 2 ? x - resting : 0;
      drag.current = { left, grip, fromGate: gate !== null && index === gate };
      setHeld(true);
      setPhase("idle");
      motion.current?.glide(withinTrack(track, x - grip));
      moveTo(x - grip);
    }}
    onPointerMove={event => {
      if (!drag.current) return;
      const x = event.clientX - drag.current.left - drag.current.grip;
      motion.current?.follow(withinTrack(track, x));
      moveTo(x);
    }}
    onPointerUp={() => {
      if (!drag.current) return;
      const next = draft;
      release();
      if (next !== null) commit(next);
    }}
    onPointerCancel={release}
  >
    <div aria-hidden="true" className="relative mb-1 h-[17px] text-caption">
      {levels.map((level, stop) => <span
        key={level.value}
        className={cn("absolute top-0 -translate-x-1/2 whitespace-nowrap transition-colors", stop === named ? "font-medium text-foreground" : "text-muted-foreground")}
        style={{ left: stopPosition(track, stop) }}
      >{level.label}</span>)}
    </div>
    <div className="relative h-8 overflow-hidden rounded-full bg-foreground/10 group-focus-visible/level:ring-2 group-focus-visible/level:ring-ring group-focus-visible/level:ring-offset-2 group-focus-visible/level:ring-offset-popover">
      <canvas ref={dots} aria-hidden="true" className={cn("absolute inset-y-0 left-0 h-full", hot ? "text-level-hot" : "text-level")} style={{ width }} />
      <div ref={thumb} data-level-thumb="" className={cn("absolute left-0 top-1 flex h-6 w-[38px] items-center justify-center rounded-full bg-level-knob shadow-sm will-change-transform", index < 0 && !held && "opacity-60")}>
        <span className={cn("size-1.5 rounded-full", hot ? "bg-level-hot" : "bg-level")} />
      </div>
    </div>
  </div>;
});
