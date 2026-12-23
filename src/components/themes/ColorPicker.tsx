// A color, by dragging or by keyboard. Adapted from T3 Code,
// apps/web/src/components/ui/color-picker.tsx and
// components/settings/ThemeColorPicker.tsx at
// 39bff0816bc46d55cc957d49cfb7530c5088e094 (MIT, see THIRD_PARTY_NOTICES.md).
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "@/components/ui/popover";
import { hexToHsv, hsvToHex, type HsvColor } from "./hsv";

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** Answers where in the box the pointer is, 0 to 1 each way, from press to release. */
function useDrag(move: (x: number, y: number) => void, end: () => void) {
  const pointer = useRef<number | null>(null);
  const at = (event: PointerEvent<HTMLElement>) => {
    if (pointer.current !== event.pointerId) return;
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width > 0 && box.height > 0) move(clamp((event.clientX - box.left) / box.width), clamp((event.clientY - box.top) / box.height));
  };
  const stop = (event: PointerEvent<HTMLElement>) => {
    if (pointer.current !== event.pointerId) return;
    pointer.current = null;
    end();
  };
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (pointer.current !== null || event.button !== 0) return;
      event.preventDefault();
      pointer.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.focus({ preventScroll: true });
      at(event);
    },
    onPointerMove: at,
    onPointerUp: stop,
    onPointerCancel: stop,
    onLostPointerCapture: stop,
  };
}

// The colors there are, not colors Bridge wears.
const PLANE = "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)";
const HUES = "linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)";

const THUMB = "pointer-events-none absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white ring-1 ring-foreground/40";
const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover";

function Plane({ label, value, onChange, onEnd }: { label: string; value: HsvColor; onChange: (next: HsvColor) => void; onEnd: () => void }) {
  const drag = useDrag((s, y) => onChange({ ...value, s, v: 1 - y }), onEnd);
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.shiftKey ? 0.1 : 0.02;
    const [s, v] = event.key === "ArrowRight" ? [step, 0] : event.key === "ArrowLeft" ? [-step, 0] : event.key === "ArrowUp" ? [0, step] : event.key === "ArrowDown" ? [0, -step] : [0, 0];
    if (!s && !v) return;
    event.preventDefault();
    onChange({ ...value, s: clamp(value.s + s), v: clamp(value.v + v) });
  };
  return <div role="slider" tabIndex={0} aria-label={`${label}: strength and brightness`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value.s * 100)}
    aria-valuetext={`Strength ${Math.round(value.s * 100)}%, brightness ${Math.round(value.v * 100)}%. Left and right change the strength, up and down the brightness.`}
    onKeyDown={onKeyDown} {...drag}
    style={{ backgroundColor: `hsl(${value.h} 100% 50%)`, backgroundImage: PLANE }}
    className={`relative h-32 cursor-crosshair touch-none rounded-control forced-color-adjust-none ${FOCUS}`}>
    <span className={THUMB} style={{ left: `${value.s * 100}%`, top: `${(1 - value.v) * 100}%` }} />
  </div>;
}

function Hue({ label, value, onChange, onEnd }: { label: string; value: number; onChange: (next: number) => void; onEnd: () => void }) {
  const drag = useDrag(x => onChange(x * 360), onEnd);
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.shiftKey ? 10 : 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? 360
      : event.key === "ArrowRight" || event.key === "ArrowUp" ? Math.min(360, value + step)
        : event.key === "ArrowLeft" || event.key === "ArrowDown" ? Math.max(0, value - step) : null;
    if (next === null) return;
    event.preventDefault();
    onChange(next);
  };
  return <div role="slider" tabIndex={0} aria-label={`${label}: hue`} aria-valuemin={0} aria-valuemax={360} aria-valuenow={Math.round(value)} onKeyDown={onKeyDown} {...drag}
    style={{ backgroundImage: HUES }}
    className={`relative mt-4 h-3 cursor-pointer touch-none rounded-full forced-color-adjust-none ${FOCUS}`}>
    <span className={`${THUMB} top-1/2`} style={{ left: `${(value / 360) * 100}%`, backgroundColor: `hsl(${value} 100% 50%)` }} />
  </div>;
}

/** Hands on the newest color once per frame, however often the pointer reports. */
function useOncePerFrame(send: (color: string) => void) {
  const latest = useRef(send);
  const pending = useRef<{ color: string; frame: number } | null>(null);
  useEffect(() => { latest.current = send; });
  const flush = () => {
    if (!pending.current) return;
    const { color, frame } = pending.current;
    cancelAnimationFrame(frame);
    pending.current = null;
    latest.current(color);
  };
  const drop = () => {
    if (pending.current) cancelAnimationFrame(pending.current.frame);
    pending.current = null;
  };
  // The editor can close in the middle of a drag. Nothing may be sent after that.
  useEffect(() => drop, []);
  return {
    push(color: string) {
      if (pending.current) pending.current.color = color;
      else pending.current = { color, frame: requestAnimationFrame(flush) };
    },
    flush,
    drop,
  };
}

function Panel({ label, value, onPick, onEnd }: { label: string; value: string; onPick: (color: string) => void; onEnd: () => void }) {
  const [hsv, setHsv] = useState(() => hexToHsv(value.slice(0, 7)));
  // Another color from outside. Our own comes back the same, and gray, black and
  // white have no hue of their own, so the thumbs stay where the person left them.
  const [seen, setSeen] = useState(value);
  if (seen !== value) {
    setSeen(value);
    if (hsvToHex(hsv) !== value.slice(0, 7)) setHsv(hexToHsv(value.slice(0, 7)));
  }
  const pick = (next: HsvColor) => {
    setHsv(next);
    // A color that lets something through keeps doing so.
    onPick(hsvToHex(next) + value.slice(7));
  };
  return <div className="w-60 p-1.5">
    <Plane label={label} value={hsv} onChange={pick} onEnd={onEnd} />
    <Hue label={label} value={hsv.h} onChange={h => pick({ ...hsv, h })} onEnd={onEnd} />
  </div>;
}

export const Swatch = ({ color, large }: { color: string; large?: boolean }) =>
  <span aria-hidden="true" style={{ backgroundColor: color }} className={`shrink-0 rounded-full border border-foreground/30 ${large ? "size-5" : "size-3.5"}`} />;

/** The color as a round button. Escape puts back the color from before it was opened. */
export function ColorButton({ label, value, onPick, onOpen, onCancel }: {
  label: string;
  value: string;
  /** `dragged` while more is coming this moment. */
  onPick: (color: string, dragged: boolean) => void;
  onOpen: () => void;
  onCancel: () => void;
}) {
  const frames = useOncePerFrame(color => onPick(color, true));
  return <Popover onOpenChange={(open, details) => {
    if (open) return onOpen();
    if (details.reason !== "escape-key") return frames.flush();
    frames.drop();
    onCancel();
  }}>
    <PopoverTrigger render={<Button variant="ghost" size="icon-compact" aria-label={`Pick ${label}`} />}><Swatch color={value} large /></PopoverTrigger>
    <PopoverPopup align="end" sideOffset={8} data-theme-editor="">
      <Panel label={label} value={value} onPick={frames.push} onEnd={frames.flush} />
    </PopoverPopup>
  </Popover>;
}
