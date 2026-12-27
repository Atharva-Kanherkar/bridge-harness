import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { cn } from "@/lib/utils";
import { usePrefersReducedMotion } from "@/motion";
import { useLatest } from "@/useLatest";
import { createLevelMotion, KNOB_RADIUS, nearestStop, reachesSocket, SPARKS, stopPosition, type LevelTrack } from "@/components/ui/level-motion";

export type LevelTone = "claude" | "codex" | "antigravity" | "neutral";

/** `holding`: the pointer is keeping the knob in the socket. `armed`: one
 *  arrow press past the last stop, waiting for the second. */
export type LevelPreview = { value: string | null; phase: "idle" | "holding" | "armed" };

/** How long the knob is held in the socket before the last level turns on. */
export const LEVEL_HOLD_MS = 1100;
/** Used where there is no layout to measure. */
const FALLBACK_WIDTH = 272;

/**
 * A slider over a short, named ladder. The last level lights the track up. With
 * `gated`, the last level is not a stop: it sits in a socket at the end and
 * turns on by pulling the knob in and holding it there, or by pressing the
 * right arrow twice, so it is never set by a slip.
 *
 * Use `Slider` for a plain numeric range and `Segmented` for two to four
 * choices of equal weight.
 */
export const LevelSlider = forwardRef<HTMLDivElement, {
  label: string;
  levels: readonly { value: string; label: string }[];
  /** Null is the provider's own default: no stop is chosen. */
  value: string | null;
  /** Called when the knob is let go or a key is pressed. Absent means read-only. */
  onChange?: (value: string) => void;
  /** What a caption should name while the knob is held; null once it is let go. */
  onPreview?: (preview: LevelPreview | null) => void;
  disabled?: boolean;
  gated?: boolean;
  tone?: LevelTone;
}>(function LevelSlider({ label, levels, value, onChange, onPreview, disabled = false, gated = false, tone = "neutral" }, ref) {
  const root = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => root.current!);
  const track = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const knob = useRef<SVGCircleElement>(null);
  const neck = useRef<SVGPathElement>(null);
  const glyph = useRef<SVGGElement>(null);
  const sparks = useRef<SVGGElement>(null);
  const stars = useRef<HTMLCanvasElement>(null);
  const motion = useRef<ReturnType<typeof createLevelMotion> | null>(null);
  const calm = usePrefersReducedMotion();
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  const [draft, setDraft] = useState<number | null>(null);
  const [phase, setPhase] = useState<LevelPreview["phase"]>("idle");
  const [pointer, setPointer] = useState<number | null>(null);

  const socket = gated && levels.length > 1;
  const stops = socket ? levels.length - 1 : levels.length;
  const geometry = useMemo<LevelTrack>(() => ({ width, stops, socket }), [width, stops, socket]);
  const chosen = levels.findIndex(level => level.value === value);
  const index = draft ?? chosen;
  const unlocked = socket && index === stops;
  const hot = stops > 1 && index >= stops - 1;
  const inert = disabled || !onChange;

  const holdTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragging = useRef(false);
  /** The knob was picked up from the socket and has not left it yet. */
  const pickedFromSocket = useRef(false);
  const release = useCallback(() => {
    clearTimeout(holdTimer.current);
    holdTimer.current = undefined;
    dragging.current = false;
    pickedFromSocket.current = false;
    setDraft(null);
    setPointer(null);
    setPhase("idle");
  }, []);

  // A drag that outlives its ladder (the host switched models) or its
  // permission to change anything is dropped, not applied to the new one.
  const ladder = levels.map(level => level.value).join(" ");
  const [heldOn, setHeldOn] = useState({ ladder, inert });
  if (heldOn.ladder !== ladder || heldOn.inert !== inert) {
    setHeldOn({ ladder, inert });
    setDraft(null);
    setPointer(null);
    setPhase("idle");
  }
  useEffect(() => () => {
    clearTimeout(holdTimer.current);
    holdTimer.current = undefined;
    dragging.current = false;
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
    if (!track.current || !fill.current || !knob.current || !neck.current || !glyph.current || !sparks.current || !stars.current) return;
    const running = createLevelMotion({
      track: track.current, fill: fill.current, knob: knob.current, neck: neck.current,
      glyph: glyph.current, sparks: sparks.current, stars: stars.current,
    }, calm);
    motion.current = running;
    return () => { running.stop(); motion.current = null; };
  }, [calm]);
  useLayoutEffect(() => {
    motion.current?.aim({ ...geometry, index, unlocked, hot, pulling: phase !== "idle", pointer });
  }, [geometry, index, unlocked, hot, phase, pointer, calm]);
  // Sparks mark an arrival, so opening on the top level stays quiet.
  const arrival = unlocked ? 2 : hot ? 1 : 0;
  const lastArrival = useRef({ arrival, ladder });
  useEffect(() => {
    const before = lastArrival.current;
    lastArrival.current = { arrival, ladder };
    if (before.ladder === ladder && arrival > before.arrival) motion.current?.burst();
  }, [arrival, ladder]);

  const commit = (next: number) => {
    const level = levels[next];
    if (level && level.value !== value) onChange?.(level.value);
  };

  const drag = (event: PointerEvent<HTMLDivElement>) => {
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
    const inSocket = reachesSocket(geometry, x);
    if (inSocket && pickedFromSocket.current) return;
    pickedFromSocket.current = false;
    setPointer(x);
    if (!inSocket) {
      clearTimeout(holdTimer.current);
      holdTimer.current = undefined;
      setPhase("idle");
      setDraft(nearestStop(geometry, x));
      return;
    }
    setDraft(stops - 1);
    setPhase("holding");
    holdTimer.current ??= setTimeout(() => {
      release();
      commit(stops);
    }, LEVEL_HOLD_MS);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (inert || event.metaKey || event.ctrlKey || event.altKey) return;
    const step = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1 : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    if (step === 1 && socket && index === stops - 1) {
      // Two separate presses: a held-down key stops at the last plain level.
      if (event.repeat) return;
      if (phase !== "armed") { setPhase("armed"); return; }
      setPhase("idle");
      commit(stops);
      return;
    }
    if (phase === "armed") {
      setPhase("idle");
      if (step === -1) return;
    }
    if (step === 1 && index >= stops - 1) return;
    commit(event.key === "Home" ? 0 : event.key === "End" ? stops - 1 : Math.max(0, index + step));
  };

  return <div
    ref={root}
    role="slider"
    data-slot="level-slider"
    data-level-tone={tone}
    tabIndex={disabled ? -1 : 0}
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={levels.length - 1}
    aria-valuenow={Math.max(0, index)}
    aria-valuetext={levels[index]?.label ?? "Default"}
    aria-disabled={disabled || undefined}
    aria-readonly={onChange ? undefined : true}
    className={cn(
      "relative h-8 w-full touch-none select-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover",
      !inert && (pointer === null ? "cursor-grab" : "cursor-grabbing"),
      disabled && "opacity-50",
    )}
    onKeyDown={onKeyDown}
    onBlur={() => { if (phase === "armed") setPhase("idle"); }}
    onPointerDown={event => {
      if (inert || event.button !== 0) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      dragging.current = true;
      pickedFromSocket.current = unlocked;
      setPhase("idle");
      drag(event);
    }}
    onPointerMove={event => { if (dragging.current) drag(event); }}
    onPointerUp={() => {
      if (!dragging.current) return;
      const next = draft;
      release();
      if (next !== null) commit(next);
    }}
    onPointerCancel={release}
  >
    <div ref={track} className="absolute left-0 top-[5px] h-[22px] overflow-hidden rounded-full bg-foreground/12">
      <div ref={fill} className="absolute inset-y-0 left-0 overflow-hidden bg-level">
        <div className={cn("u-level-glow absolute inset-0 transition-opacity duration-300", hot ? "opacity-100" : "opacity-0")} />
        {socket && <div className={cn("u-level-glow-deep absolute inset-0 transition-opacity duration-300", unlocked ? "opacity-100" : "opacity-0")} />}
      </div>
      {levels.slice(0, stops).map((level, stop) => <span
        key={level.value}
        aria-hidden="true"
        className={cn("absolute top-[9px] size-1 -translate-x-1/2 rounded-full bg-foreground transition-opacity duration-200", hot ? "opacity-0" : "opacity-30")}
        style={{ left: stopPosition(geometry, stop) }}
      />)}
      <canvas ref={stars} aria-hidden="true" className={cn("absolute inset-y-0 left-0 h-full text-level-knob transition-opacity duration-300", hot ? "opacity-100" : "opacity-0")} style={{ width }} />
    </div>
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full overflow-visible drop-shadow-sm">
      <path ref={neck} className="fill-level-knob" />
      {socket && !unlocked && <circle cx={width - KNOB_RADIUS} cy={16} r={13} className="fill-level-knob" />}
      <circle ref={knob} cy={16} r={KNOB_RADIUS} className={cn("fill-level-knob transition-opacity", index < 0 && pointer === null && "opacity-60")} />
      <g ref={glyph} fill="none" className={cn("transition-colors", !socket && "hidden", unlocked || phase === "holding" ? "stroke-level" : "stroke-level-knob-ink")} strokeWidth={1.7}>
        <circle cx={-4} cy={-3.5} r={2.3} />
        <circle cx={4} cy={3.5} r={2.3} />
        <path d="M-4-1.2v2.7a2 2 0 0 0 2 2h3.7" />
      </g>
      <g ref={sparks} className="fill-level-hot">{Array.from({ length: SPARKS }, (_, spark) => <circle key={spark} opacity={0} />)}</g>
    </svg>
  </div>;
});
