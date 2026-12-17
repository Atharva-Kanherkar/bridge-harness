import { useMemo, useRef } from "react";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { AppScreen } from "../AppScreen";
import type { Session } from "../../types";
import { readShowWorkerChatsInMissionControl } from "../../missionControlSettings";
import { boardChats, planBoard, readLayout } from "./layout";
import { useMeasuredSize } from "./useMeasuredSize";

// What the window shows while the Mission Control chunk loads: the board in the
// shape it is about to take. It counts the chats the board will open with and
// plans the grid with the board's own planBoard, so the tiles, their columns and
// the queue land where the real ones will. It loads with App, not with the lazy
// board, so the Suspense fallback can use it.

// A compact chat, as a tile draws one: the user's ask, prose, a tool card.
const TILE_ROWS = [
  { kind: "user", width: "w-2/5" },
  { kind: "prose", widths: ["w-11/12", "w-3/5"] },
  { kind: "tool", width: "w-1/3" },
  { kind: "prose", widths: ["w-10/12", "w-2/5"] },
] as const;

function TileSkeleton({ index }: { index: number }) {
  return <div data-skeleton-tile="" className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-background">
    <div className="flex shrink-0 flex-col gap-0.5 border-b border-border bg-card py-1.5 pl-3 pr-1.5">
      <span className="flex h-6 min-w-0 items-center gap-2">
        <Skeleton index={index} className="h-4 w-14 shrink-0" />
        <span className="min-w-0 flex-1"><Skeleton index={index} width="title" /></span>
        <Skeleton index={index} className="size-1.5 shrink-0 rounded-full" />
        <Skeleton index={index} className="h-2.5 w-12 shrink-0" />
        <Skeleton index={index} className="mx-1.5 size-3 shrink-0" />
      </span>
      <span className="flex h-4 min-w-0 items-center gap-1.5 pr-1.5">
        <Skeleton index={index} className="size-2.5 shrink-0 rounded-full" />
        <Skeleton index={index} width="meta" />
      </span>
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-3 pt-3">
      {TILE_ROWS.map((row, line) => row.kind === "user"
        ? <span key={line} className="flex justify-end"><span className={cn("max-w-[85%]", row.width)}><Skeleton index={index} className="h-8 w-full rounded-2xl" /></span></span>
        : row.kind === "tool"
          ? <span key={line} className="flex h-8 shrink-0 items-center gap-2.5 rounded-xl border border-border/70 px-3">
            <Skeleton index={index} className="size-3 shrink-0" />
            <span className={row.width}><Skeleton index={index} className="h-2.5 w-full" /></span>
          </span>
          : <span key={line} className="flex flex-col gap-2.5">
            {row.widths.map(width => <span key={width} className={width}><Skeleton index={index} /></span>)}
          </span>)}
    </div>
    <div className="shrink-0 border-t border-border px-2 pb-2 pt-1.5">
      <span className="flex h-10 items-center gap-2 rounded-composer border border-composer-border bg-composer pl-3 pr-1.5">
        <span className="min-w-0 flex-1"><Skeleton index={index} className="h-2.5 w-1/4" /></span>
        <Skeleton index={index} className="h-7 w-16 shrink-0 rounded-full" />
      </span>
    </div>
  </div>;
}

/** How many chats the board opens with, and which tile is maximized, from the same inputs the board reads. */
export function expectedBoard(sessions: readonly Session[]): { count: number; limit: number | null } {
  const stored = readLayout();
  const { order } = boardChats(sessions, stored, readShowWorkerChatsInMissionControl());
  const expanded = !!stored.expandedId && order.includes(stored.expandedId);
  return { count: order.length, limit: expanded ? 1 : stored.stageLimit };
}

export function MissionControlSkeleton({ sessions, className }: { sessions: readonly Session[]; className?: string }) {
  const area = useRef<HTMLDivElement>(null);
  const size = useMeasuredSize(area);
  const { count, limit } = useMemo(() => expectedBoard(sessions), [sessions]);
  const plan = planBoard(size.width, size.height, count, limit);
  const queued = Math.min(count - plan.shown, 6);
  const queue = queued > 0 && <div aria-hidden="true" className={cn("flex shrink-0 gap-2 overflow-hidden", plan.queue === "rail" ? "w-64 flex-col" : "h-9")}>
    {Array.from({ length: queued }, (_, index) => plan.queue === "rail"
      ? <span key={index} className="flex flex-col gap-2 rounded-md border border-border bg-background px-2.5 py-2"><Skeleton index={index} width="title" /><Skeleton index={index} width="meta" /></span>
      : <span key={index} className="flex h-full w-40 shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2"><Skeleton index={index} className="size-2.5 shrink-0 rounded-full" /><Skeleton index={index} className="w-3/4" /></span>)}
  </div>;
  // the canvas is the board's own, around the region: the region owns no colour.
  return <AppScreen app="mission-control" fill><div className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", count > 0 && "bg-sidebar", className)}><SkeletonRegion label="Opening Mission Control" className="flex min-h-0 min-w-0 flex-1 flex-col">
    {count > 0 && <div className="flex h-11 shrink-0 items-center gap-4 border-b border-foreground/8 bg-background px-5">
      <Skeleton className="size-1.5 shrink-0 rounded-full" />
      <Skeleton className="h-2.5 w-16" />
      <Skeleton className="ml-auto h-6 w-40 rounded-md" />
      <Skeleton className="h-6 w-20 rounded-md" />
    </div>}
    <div className="flex min-h-0 min-w-0 flex-1 p-2">
      <div ref={area} className={cn("flex min-h-0 min-w-0 flex-1 gap-2 overflow-hidden", plan.queue === "strip" ? "flex-col" : "flex-row")}>
        {plan.queue === "strip" && queue}
        {/* the column and row counts are measured at runtime, as on the board, so the track template is the one inline value. */}
        {plan.shown > 0 && <div data-skeleton-stage="" data-cols={plan.cols} data-rows={plan.rows} className="grid min-h-0 min-w-0 flex-1 gap-2 overflow-hidden"
          style={{ gridTemplateColumns: `repeat(${plan.cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${plan.rows}, minmax(0, 1fr))` }}>
          {Array.from({ length: plan.shown }, (_, index) => <TileSkeleton key={index} index={index} />)}
        </div>}
        {plan.queue === "rail" && queue}
      </div>
    </div>
  </SkeletonRegion></div></AppScreen>;
}
