import { useEffect, useState } from "react";
import clsx from "clsx";
import { ChevronRight, GitPullRequest } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { HarnessMark } from "./harnessMarks";
import { chatName } from "./sidebarChats";
import { formatElapsed, runningDetail, type RunningChat } from "../sidebarRunning";
import { harnessLabel } from "../utils";
import type { ReviewJob, TrailSummary } from "../protocol/generated/protocol";
import { reviewRowName, reviewSince, reviewStep } from "../activeReviews";
import { SidebarTrailButton } from "./trails/SidebarTrailButton";
import { Tip } from "@/components/ui/tooltip";
import { RowButton } from "@/components/ui/row";
import { Button } from "@/components/ui/button";

const MissionControlGlyph = APP_GLYPHS["mission-control"];

/**
 * One clock for the whole group, ticking once a second: every row's timer
 * reads it, so ten running chats cost one interval, not ten. A hidden window's
 * timers are throttled, so it also catches up the moment the window shows.
 */
function useSecondClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("focus", tick);
    };
  }, []);
  return now;
}

function RunningRow({ row, now, active, onOpen, trail, onOpenTrail }: {
  row: RunningChat;
  now: number;
  active: boolean;
  onOpen: () => void;
  trail?: TrailSummary;
  onOpenTrail?: (trailId: string) => void;
}) {
  const name = chatName(row.chat);
  const detail = runningDetail(row);
  return (
    <div
      data-running-row-frame={row.chat.id}
      data-active={active || undefined}
      className={clsx(
        "group/row flex shrink-0 items-center rounded-md transition-colors",
        active ? "bg-selection text-selection-foreground" : "hover:bg-accent",
      )}
    >
      {/* The frame owns the fill, so the row adds none of its own: a second
          fill inside it stopped short of the mark and showed its own edge. */}
      <RowButton size="bare" tone="plain" shape="rounded"
        onClick={onOpen}
        data-running-row={row.chat.id}
        data-active={active || undefined}><span className="flex h-11 min-w-0 flex-1 items-center gap-2 pl-2 font-sans">
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          {/* The hover names the chat in full on the name itself: the row's own
              title stays with the chat's row in its project folder. */}
          <Tip label={`${row.chat.titleLadder?.at(-1) ?? name} · ${harnessLabel(row.chat.harness)}`}><span className={clsx("min-w-0 truncate text-ui leading-4 tracking-snug text-foreground", active && "font-medium")}>{name}</span></Tip>
          <span className="flex min-w-0 items-center gap-1.5 text-caption leading-3.5 tracking-snug text-muted-foreground">
            {/* A pulse says something runs. A chat that waits on the person does not. */}
            <span data-active-dot={detail.tone} aria-hidden="true" className={clsx("size-1.5 shrink-0 rounded-full", detail.tone === "needsYou" ? "bg-warning" : "bg-info motion-safe:animate-pulse")} />
            <span data-running-elapsed className={clsx("shrink-0 tabular-nums", detail.tone === "needsYou" ? "text-warning" : "text-info")}>{formatElapsed(now - row.since)}</span>
            <span aria-hidden="true">·</span>
            <span data-running-detail={detail.tone} className={clsx("min-w-0 truncate", detail.tone === "needsYou" && "text-warning")}>{detail.text}</span>
          </span>
        </span>
      </span></RowButton>
      {trail && onOpenTrail && <SidebarTrailButton trail={trail} onOpenTrail={onOpenTrail} />}
      <HarnessMark harness={row.chat.harness} size={13} className={clsx("mx-2 shrink-0", !active && "text-muted-foreground")} />
    </div>
  );
}

/**
 * A PR review at work: it has no chat of its own, so this row is the one place
 * in the rail that says it is running. It opens the review's detail.
 */
function ReviewRow({ job, since, now, onOpen }: { job: ReviewJob; since: number; now: number; onOpen?: () => void }) {
  const name = reviewRowName(job);
  const reviewers = job.harnesses.map(harness => harnessLabel(harness)).join(" and ");
  return (
    <div data-review-row-frame={job.id} className="group/row flex shrink-0 items-center rounded-md transition-colors hover:bg-accent">
      <RowButton size="bare" tone="plain" shape="rounded"
        onClick={onOpen}
        data-review-row={job.id}><span className="flex h-11 min-w-0 flex-1 items-center gap-2 pl-2 font-sans">
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          <Tip label={`Review of ${name}${reviewers ? ` · ${reviewers}` : ""}`}><span className="flex min-w-0 items-center gap-1.5 text-ui leading-4 tracking-snug text-foreground">
            <GitPullRequest size={12} strokeWidth={1.7} aria-hidden="true" className="shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{name}</span>
          </span></Tip>
          <span className="flex min-w-0 items-center gap-1.5 text-caption leading-3.5 tracking-snug text-muted-foreground">
            <span data-active-dot aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info motion-safe:animate-pulse" />
            <span data-running-elapsed className="shrink-0 tabular-nums text-info">{formatElapsed(now - since)}</span>
            <span aria-hidden="true">·</span>
            <span data-review-step={job.status} className="min-w-0 truncate">{reviewStep(job)}</span>
          </span>
        </span>
      </span></RowButton>
      <span className="mx-2 flex shrink-0 items-center gap-1">
        {job.harnesses.slice(0, 2).map(harness => <HarnessMark key={harness} harness={harness} size={13} className="text-muted-foreground" />)}
      </span>
    </div>
  );
}

type ActiveItem =
  | { kind: "chat"; key: string; since: number; row: RunningChat }
  | { kind: "review"; key: string; since: number; job: ReviewJob };

/** Chats and reviews in one list, the newest run first. The sort is stable, so
 *  chats keep their own tie order. */
function activeItems(rows: readonly RunningChat[], reviews: readonly ReviewJob[], now: number): ActiveItem[] {
  const items: ActiveItem[] = [
    ...rows.map(row => ({ kind: "chat" as const, key: row.chat.id, since: row.since, row })),
    ...reviews.map(job => ({ kind: "review" as const, key: `review:${job.id}`, since: reviewSince(job, now), job })),
  ];
  return items.sort((a, b) => b.since - a.since);
}

const COLLAPSED_KEY = "bridge.sidebar.active.collapsed";

/**
 * The sidebar's Active group: every chat with a turn, a worker or a
 * background task in flight, and every PR review at work, across projects,
 * above the project tree. A view, not a move: each chat keeps
 * its row in its project folder too. The host renders it only when something
 * runs, so an idle rail shows no empty heading.
 *
 * It is also the way into Mission Control, the same chats on one board: the
 * grid button beside the heading opens it. Folded, the group is its heading
 * and a count; the choice holds across launches.
 */
export function SidebarRunning({ rows, reviews = [], activeSessionId, onOpenSession, onOpenReview, onOpenMissionControl, missionControlActive = false, trailBySession, onOpenTrail }: {
  rows: readonly RunningChat[];
  /** PR reviews at work: they have no chat, so they list here on their own rows. */
  reviews?: readonly ReviewJob[];
  onOpenReview?: (job: ReviewJob) => void;
  activeSessionId?: string;
  onOpenSession: (id: string) => void;
  /** Each chat's trail: a running chat on one shows the trail button on hover. */
  trailBySession?: ReadonlyMap<string, TrailSummary>;
  onOpenTrail?: (trailId: string) => void;
  onOpenMissionControl?: () => void;
  missionControlActive?: boolean;
}) {
  const now = useSecondClock();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  const toggle = () => setCollapsed(value => {
    localStorage.setItem(COLLAPSED_KEY, value ? "0" : "1");
    return !value;
  });
  const listId = "sidebar-active-list";
  const items = activeItems(rows, reviews, now);
  return (
    <section aria-label="Active" data-sidebar-running data-collapsed={collapsed || undefined} className="mb-3 shrink-0">
      <div className="flex h-7 items-center gap-1 pr-1">
        <Tip label={collapsed ? "Show active chats" : "Hide active chats"}><RowButton size="bare" tone="default" shape="card"
          onClick={toggle}
          aria-expanded={!collapsed}
          aria-controls={listId}
          data-active-toggle><span className="flex h-7 min-w-0 flex-1 items-center gap-1.5 px-2">
          {/* A live dot, not a spinner: the group should read as calm presence. */}
          <span aria-hidden="true" className="relative grid size-3.25 shrink-0 place-items-center">
            <span className="absolute size-1.5 rounded-full bg-info/40 motion-safe:animate-ping" />
            <span className="relative size-1.5 rounded-full bg-info" />
          </span>
          <span className="text-meta font-medium tracking-snug text-muted-foreground">Active</span>
          <span data-active-count className="text-caption tabular-nums text-muted-foreground/60">{items.length}</span>
          <ChevronRight size={12} strokeWidth={1.7} aria-hidden="true" className={clsx("ml-auto shrink-0 text-muted-foreground/70 transition-transform", !collapsed && "rotate-90")} />
        </span></RowButton></Tip>
        {onOpenMissionControl && (
          <Button
            variant="ghost"
            size="icon-compact"
            onClick={onOpenMissionControl}
            tooltip="Open Mission Control"
            aria-label="Open Mission Control"
            aria-current={missionControlActive ? "page" : undefined}
            data-open-mission-control
          >
            <MissionControlGlyph size={13} strokeWidth={1.6} aria-hidden="true" />
          </Button>
        )}
      </div>
      {/* Capped, so a busy afternoon cannot push the project tree off the rail. */}
      {!collapsed && (
        <div id={listId} className="-mr-2 flex max-h-64 flex-col gap-0.5 overflow-y-auto pr-2">
          {items.map(item => item.kind === "chat" ? (
            <RunningRow
              key={item.key}
              row={item.row}
              now={now}
              active={item.row.chat.id === activeSessionId}
              onOpen={() => onOpenSession(item.row.chat.id)}
              trail={trailBySession?.get(item.row.chat.id)}
              onOpenTrail={onOpenTrail}
            />
          ) : (
            <ReviewRow key={item.key} job={item.job} since={item.since} now={now} onOpen={onOpenReview ? () => onOpenReview(item.job) : undefined} />
          ))}
        </div>
      )}
    </section>
  );
}
