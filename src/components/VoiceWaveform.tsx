import { useEffect, useRef } from "react";
import { usePrefersReducedMotion } from "../motion";
import { VOICE_LEVEL_MS, type VoiceMeter } from "../voiceMeter";

const STEP = 4;
const BAR = 2;
/** Older bars fade out over this many pixels at the left edge. */
const FADE = 96;
const SETTLE_MS = 400;
/** With reduced motion the wave is redrawn in place this often, never scrolled. */
const REDUCED_MS = 500;

/**
 * Where the wave's leading edge is after `elapsed` ms. Levels arrive unevenly,
 * so the edge moves at the speed of sound captured and only hurries once it
 * falls more than two levels behind.
 */
export function advanceHead(head: number, count: number, elapsed: number): number {
  if (head >= count) return count;
  return Math.min(count, head + (elapsed / VOICE_LEVEL_MS) * Math.max(1, count - head - 1));
}

export type WaveBar = { x: number; height: number; alpha: number };

/** The bars to draw, newest first. `settle` runs from 1 to 0 as a finished take flattens. */
export function waveBars(meter: Pick<VoiceMeter, "at">, head: number, width: number, height: number, settle = 1): WaveBar[] {
  const bars: WaveBar[] = [];
  for (let index = Math.ceil(head) - 1; ; index -= 1) {
    const x = width - (head - index) * STEP;
    if (x <= 0) return bars;
    // Speech sits low in the range, so the curve lifts it a little.
    const loud = meter.at(index) ** 0.8 * Math.min(1, head - index) * settle;
    bars.push({ x, height: BAR + (height - BAR) * loud, alpha: Math.min(1, x / FADE) * (0.35 + 0.55 * Math.min(1, loud * 4)) });
  }
}

/** The voice being recorded, scrolling in from the right. Decorative: `VoiceStatus` says the state in words. */
export function VoiceWaveform({ meter, live }: { meter: VoiceMeter; live: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const reduced = usePrefersReducedMotion();
  useEffect(() => {
    const node = canvas.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const context = node.getContext("2d");
    if (!context) return;
    let width = 0;
    let height = 0;
    let scale = 1;
    let head = meter.count;
    let settle = live ? 1 : reduced ? 0 : 1;
    let last = performance.now();
    let frame = 0;

    const draw = () => {
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      // Read as it draws, so a theme change shows at once.
      context.fillStyle = getComputedStyle(node).color;
      for (const bar of waveBars(meter, head, width, height, settle)) {
        context.globalAlpha = bar.alpha;
        context.beginPath();
        // WebKit before macOS 13 has no roundRect: square ends there.
        if (context.roundRect) context.roundRect(bar.x, (height - bar.height) / 2, BAR, bar.height, BAR / 2);
        else context.rect(bar.x, (height - bar.height) / 2, BAR, bar.height);
        context.fill();
      }
    };
    const observer = new ResizeObserver(() => {
      width = node.clientWidth;
      height = node.clientHeight;
      scale = window.devicePixelRatio || 1;
      node.width = Math.round(width * scale);
      node.height = Math.round(height * scale);
      draw();
    });
    observer.observe(node);

    if (reduced) {
      const timer = live ? window.setInterval(() => { head = meter.count; draw(); }, REDUCED_MS) : undefined;
      return () => { window.clearInterval(timer); observer.disconnect(); };
    }
    const tick = (now: number) => {
      const elapsed = Math.max(0, now - last);
      last = now;
      head = advanceHead(head, meter.count, elapsed);
      if (!live) settle = Math.max(0, settle - elapsed / SETTLE_MS);
      draw();
      if (live || settle > 0) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [meter, live, reduced]);
  return <canvas ref={canvas} aria-hidden="true" data-voice-waveform="" className="h-9 min-w-0 flex-1 basis-0 text-foreground" />;
}
