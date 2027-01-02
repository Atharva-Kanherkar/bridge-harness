import { clsx } from "clsx";
import type { Mark } from "./setupView";

const shown = (on: boolean) => (on ? "opacity-100" : "opacity-0");

/** A ring that closes into a tick, or an exclamation mark. */
export function SetupMark({ mark }: { mark: Mark }) {
  const ring = mark === "running" || mark === "paused";
  const done = mark === "done";
  return <svg aria-hidden="true" width="22" height="22" viewBox="0 0 22 22" fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" className="block">
    <g className={clsx("transition-opacity duration-300", shown(ring))}>
      <circle cx="11" cy="11" r="5" pathLength="100" strokeDasharray="100" strokeDashoffset={done ? 0 : 32} transform="rotate(-60 11 11)"
        className={clsx("stroke-foreground transition-[stroke-dashoffset] duration-300", mark === "running" && "animate-thinking-pulse")} />
    </g>
    <path d="m7.4 11.3 2.5 2.5 4.8-5.3" pathLength="100" strokeDasharray="100" strokeDashoffset={done ? 0 : 100}
      className={clsx("stroke-success transition-[stroke-dashoffset,opacity] delay-150 duration-500 ease-out-bridge", shown(done))} />
    <path d="M11 7.2v4.4M11 14.7v.1" className={clsx("transition-opacity duration-200", mark === "stopped" ? "stroke-destructive" : "stroke-foreground", shown(mark === "needed" || mark === "stopped"))} />
  </svg>;
}
