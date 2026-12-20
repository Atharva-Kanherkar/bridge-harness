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
      <RowButton size="bare" tone="plain" shape="rounded"
        onClick={onOpen}
        data-running-row={row.chat.id}
        data-active={active || undefined}><span className="flex h-11 min-w-0 flex-1 items-center gap-2 pl-2 font-sans">
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          <Tip label={`${row.chat.titleLadder?.at(-1) ?? name} · ${harnessLabel(row.chat.harness)}`}><span className={clsx("min-w-0 truncate text-ui leading-4 tracking-snug text-foreground", active && "font-medium")}>{name}</span></Tip>
          <span className="flex min-w-0 items-center gap-1.5 text-caption leading-3.5 tracking-snug text-muted-foreground">
            <span data-active-dot aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-info motion-safe:animate-pulse" />
            <span data-running-elapsed className="shrink-0 tabular-nums text-info">{formatElapsed(now - row.since)}</span>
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

function activeItems(rows: readonly RunningChat[], reviews: readonly ReviewJob[], now: number): ActiveItem[] {
  const items: ActiveItem[] = [
    ...rows.map(row => ({ kind: "chat" as const, key: row.chat.id, since: row.since, row })),
    ...reviews.map(job => ({ kind: "review" as const, key: `review:${job.id}`, since: reviewSince(job, now), job })),
  ];
  return items.sort((a, b) => b.since - a.since);
}

const COLLAPSED_KEY = "bridge.sidebar.active.collapsed";

export function SidebarRunning({ rows, reviews = [], activeSessionId, onOpenSession, onOpenReview, onOpenMissionControl, missionControlActive = false, trailBySession, onOpenTrail }: {
  rows: readonly RunningChat[];
  reviews?: readonly ReviewJob[];
  onOpenReview?: (job: ReviewJob) => void;
  activeSessionId?: string;
  onOpenSession: (id: string) => void;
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
            variant="quiet"
            size="icon-2xs"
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
