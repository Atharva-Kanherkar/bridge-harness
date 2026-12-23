// The small Bridge window the look settings show, and the keys that move
// between such pictures.

import type { CSSProperties, KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import type { ThemePicture } from "../../protocol/generated/protocol";
import { usePicture } from "../../themes/pictures";

export type Ground = "paper" | "graphite";

const GROUND = {
  paper: { sidebar: "bg-[var(--preview-paper-sidebar)]", canvas: "bg-[var(--preview-paper-canvas)]", line: "bg-[var(--preview-paper-line)]", head: "bg-[var(--preview-paper-head)]", field: "bg-[var(--preview-paper-field)]" },
  graphite: { sidebar: "bg-[var(--preview-graphite-sidebar)]", canvas: "bg-[var(--preview-graphite-canvas)]", line: "bg-[var(--preview-graphite-line)]", head: "bg-[var(--preview-graphite-head)]", field: "bg-[var(--preview-graphite-field)]" },
} as const;

/** A small Bridge window in the mode's own grounds. */
export function WindowPreview({ sidebar, canvas, small, colors }: { sidebar: Ground; canvas: Ground; small?: boolean; /** Values for the `--preview-*` variables, for a color theme. */ colors?: Record<string, string> }) {
  const side = GROUND[sidebar], main = GROUND[canvas];
  return <span aria-hidden="true" style={colors as CSSProperties | undefined} className={cn("flex overflow-hidden rounded-control border border-foreground/15 shadow-md", small ? "h-[56px] w-[86px]" : "h-[73px] w-[122px]")}>
    <span className={cn("flex shrink-0 flex-col", small ? "w-6 gap-1.5 p-1" : "w-9 gap-2 p-1.5", side.sidebar)}>
      <span className={cn("flex", small ? "gap-0.5" : "gap-1")}>{[0, 1, 2].map(dot => <span key={dot} className={cn("size-1 shrink-0 rounded-full", side.head)} />)}</span>
      {[0, 1, 2].map(line => <span key={line} className={cn("h-[3px] rounded-full", side.line)} />)}
    </span>
    <span className={cn("flex flex-1 flex-col", small ? "px-2 pt-2.5" : "px-3 pt-4", main.canvas)}>
      <span className={cn("h-1 w-8 rounded-full", main.head)} />
      <span className={cn("mt-2 h-[3px] rounded-full", main.line)} />
      <span className={cn("mt-1 h-[3px] w-10 rounded-full", main.line)} />
      <span className={cn("h-3 rounded-xs", small ? "mt-2" : "mt-3", main.field)} />
    </span>
  </span>;
}

/** The window as wide as its place, with the picture a theme has. */
export function TileWindow({ ground, colors, picture }: { ground: Ground; colors?: Record<string, string>; picture?: ThemePicture | null }) {
  const url = usePicture(picture?.id, true);
  const part = GROUND[ground];
  return <span aria-hidden="true" style={colors as CSSProperties | undefined} className="relative flex aspect-[8/5] w-full overflow-hidden rounded-app">
    <span className={cn("absolute inset-0", part.canvas)} />
    {picture && url && <img alt="" src={url} className="absolute inset-0 size-full object-cover" style={{ objectPosition: `${picture.x}% ${picture.y}%` }} />}
    <span className="relative flex w-1/4 shrink-0 flex-col gap-1.5 p-2">
      <span className={cn("absolute inset-0", picture && "opacity-75", part.sidebar)} />
      {["w-3/4", "w-full", "w-2/3"].map(width => <span key={width} className={cn("relative h-1 rounded-full", width, part.line)} />)}
    </span>
    <span className="relative flex flex-1 flex-col justify-end gap-2 p-2.5">
      <span className={cn("relative flex flex-col gap-1.5 overflow-hidden rounded-xs", picture ? "p-2" : "mt-1 flex-1")}>
        {picture && <span className={cn("absolute inset-0 opacity-85", part.canvas)} />}
        <span className={cn("relative h-1 w-1/2 rounded-full", part.head)} />
        <span className={cn("relative h-1 rounded-full", part.line)} />
        <span className={cn("relative h-1 w-3/4 rounded-full", part.line)} />
      </span>
      <span className={cn("relative h-3 rounded-xs", part.field)} />
    </span>
  </span>;
}

/** Arrow keys, Home and End across a group of radio buttons, taking focus along. */
export function radioKeys(event: KeyboardEvent<HTMLButtonElement>, index: number, count: number, pick: (index: number) => void): void {
  const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
  if (!step && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1 : (index + step + count) % count;
  pick(next);
  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
}
