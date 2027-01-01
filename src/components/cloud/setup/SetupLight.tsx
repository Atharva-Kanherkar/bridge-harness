import { useEffect, useRef } from "react";
import { useAppearance } from "../../../appearance";
import { usePrefersReducedMotion } from "../../../motion";
import { HEIGHT, LIGHTS, paint, ramp, WIDTH } from "./light";

const ENLARGED = 3;
const FRAME_MS = 40;

/** A theme color as the three numbers a canvas draws with. */
function themeColor(name: string, pen: CanvasRenderingContext2D): [number, number, number] {
  pen.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "gray";
  pen.fillRect(0, 0, 1, 1);
  const [r, g, b] = pen.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

/** Draws only while it moves and can be seen. `level` is how bright it is, from 0 to 1. */
export function SetupLight({ which, level, moving }: { which: 0 | 1; level: number; moving: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const appearance = useAppearance();
  const still = usePrefersReducedMotion() || !moving;
  const held = useRef({ time: 2, gain: level });

  useEffect(() => {
    const screen = canvas.current?.getContext("2d");
    const small = document.createElement("canvas");
    small.width = WIDTH;
    small.height = HEIGHT;
    const pen = small.getContext("2d", { willReadFrequently: true });
    if (!screen || !pen) return;
    const colors = ramp(themeColor("--background", pen), themeColor("--ring", pen), appearance.startsWith("dark"));
    const film = pen.createImageData(WIDTH, HEIGHT);
    screen.imageSmoothingQuality = "high";
    const draw = () => {
      paint(film, LIGHTS[which], colors, held.current.time, held.current.gain);
      pen.putImageData(film, 0, 0);
      screen.drawImage(small, -ENLARGED, -ENLARGED, (WIDTH + 2) * ENLARGED, (HEIGHT + 2) * ENLARGED);
    };
    if (still) held.current.gain = level;
    draw();
    if (still) return;
    let frame = 0;
    let last = 0;
    const next = (now: number) => {
      frame = requestAnimationFrame(next);
      if (now - last < FRAME_MS) return;
      const passed = Math.min(120, now - (last || now));
      last = now;
      held.current.time += (passed / 1_000) * 0.34;
      held.current.gain += (level - held.current.gain) * Math.min(1, passed / 900);
      draw();
    };
    const watcher = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(([entry]) => {
      cancelAnimationFrame(frame);
      if (entry.isIntersecting) frame = requestAnimationFrame(next);
    });
    if (watcher && canvas.current) watcher.observe(canvas.current);
    return () => { watcher?.disconnect(); cancelAnimationFrame(frame); };
  }, [which, level, still, appearance]);

  return <canvas ref={canvas} aria-hidden="true" width={WIDTH * ENLARGED} height={HEIGHT * ENLARGED} className="absolute inset-0 size-full" />;
}
