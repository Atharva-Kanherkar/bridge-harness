import { useEffect, useState, type ComponentType } from "react";
import {
  Archive,
  ArchiveRestore,
  CircleAlert,
  CircleDot,
  FileText,
  GitBranch,
  GitPullRequest,
  MessageSquare,
  MessagesSquare,
  FolderGit2,
  PencilLine,
  PenLine,
  Plus,
  RefreshCw,
  Send,
  X,
} from "lucide-react";
import type { PreviewTrailBriefResult, TrailDetail, TrailEvent, TrailSummary } from "@/protocol/generated/protocol";
import { bridgeApi } from "@/api";
import { TRAIL_STATE_LABEL, briefKind, formatTokens, groupByDay, memberNoun, stageLabel, timeLabel, type BriefKind } from "@/trails";
import { HarnessMark } from "@/components/harnessMarks";
import { harnessLabel } from "@/utils";
import { Button } from "@/components/ui/button";
import { AppScreen } from "@/components/AppScreen";
import { MetaLine } from "@/components/ui/app-page";
import { ToolbarSeparator } from "@/components/ui/app-toolbar";
import { MoreMenu } from "@/components/ui/more-menu";
import { PaneState } from "@/components/ui/pane";
import { KIND_ICON, KIND_LABEL, RailSection, STATE_INK, StageBar, TONE_INK, riseDelay } from "./TrailParts";
import { TrailBodySkeleton, TrailBriefSkeleton, TrailHeaderSkeleton, TrailRailSkeleton, TrailTimelineSkeleton } from "./TrailSkeletons";
import { clsx as cn } from "clsx";
import { Tip } from "@/components/ui/tooltip";

const BRIEF_ICON: Record<BriefKind, ComponentType<{ className?: string }>> = {
  issue: CircleDot,
  note: FileText,
  pullRequest: GitPullRequest,
  chat: MessagesSquare,
  message: Send,
  other: MessageSquare,
};

function EventRow({ event, last, order, onOpen, onRemove }: { event: TrailEvent; last: boolean; order: number; onOpen?: () => void; onRemove?: () => void }) {
  const Icon = KIND_ICON[event.kind];
  const title = <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">{event.title}</span>;
  const auto = event.addedBy === "auto" && event.kind !== "checks";
  return (
    <li className="trail-reveal group relative pb-5" data-event-kind={event.kind}>
      {!last && <span aria-hidden="true" className="trail-draw absolute left-3.5 top-8 h-full w-px bg-foreground/10" style={riseDelay(order)} />}
      <div className="trail-rise relative flex gap-3" style={riseDelay(order)}>
        <span className="relative z-10 flex size-7 shrink-0 items-center justify-center rounded-full bg-background ring-1 ring-foreground/12">
          {event.harness ? <HarnessMark harness={event.harness} size={14} /> : <Icon className={cn("size-3.5", TONE_INK[event.tone])} />}
        </span>
        <div className="min-w-0 flex-1 pt-1">
          <div className="flex items-center gap-3">
            {onOpen ? (
              <Button variant="link" size="inline" onClick={onOpen} className="min-w-0 flex-1 justify-start">{title}</Button>
            ) : title}
            <time dateTime={event.at} className="w-10 shrink-0 text-right text-meta tabular-nums text-foreground/60">{timeLabel(event.at)}</time>
            {/* Always the slot, so every time sits in one column; checks have no button in it. */}
            <span data-remove-slot="" className="flex size-6 shrink-0 items-center justify-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
              {onRemove && (
                <Button variant="ghost" size="icon-compact" tooltip="Remove from trail"
                  onClick={onRemove}
                  aria-label={`Remove this ${memberNoun(event.member)} from the trail`}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              )}
            </span>
          </div>
          <p data-event-meta="" className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-meta text-foreground/60">
            <span className="font-medium text-foreground/65">{KIND_LABEL[event.kind]}</span>
            {event.detail && <><span aria-hidden="true">·</span><span className={cn("min-w-0", TONE_INK[event.tone])}>{event.detail}</span></>}
            {auto && <><span aria-hidden="true">·</span><span>added automatically</span></>}
          </p>
          {event.excerpt && <p className="mt-2 rounded-lg bg-card px-3 py-2 text-ui leading-relaxed text-foreground/80">{event.excerpt}</p>}
        </div>
      </div>
    </li>
  );
}

export function TrailPage({ trail, summary: knownSummary, workspaceTitle, loading, refreshing = false, error, onBack, onContinue, onOpenEvent, onRemove, onRename, onArchive, onRefresh, onRetry, onAdd }: {
  trail: TrailDetail | null;
  /** What is known before the detail arrives (the list's row): the header paints from it. */
  summary?: TrailSummary | null;
  workspaceTitle?: string;
  loading: boolean;
  /** A GitHub re-read is in flight: Refresh spins and waits. */
  refreshing?: boolean;
  error?: string;
  onBack: () => void;
  onContinue: () => void;
  onOpenEvent: (event: TrailEvent) => void;
  onRemove: (event: TrailEvent) => void;
  onRename: (title: string) => Promise<void>;
  onArchive: (archived: boolean) => void;
  onRefresh: () => void;
  /** Read the trail again after its first read failed. */
  onRetry?: () => void;
  /** Open the Add picker: a new or existing note, a chat, a pull request, a draft or an issue. */
  onAdd: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  // The brief answers for one trail; another trail's brief never shows here.
  const [brief, setBrief] = useState<{ trailId: string; result: PreviewTrailBriefResult | null } | null>(null);
  const summary = trail?.summary ?? knownSummary ?? null;
  const memberCount = trail?.summary.memberCount ?? 0;

  const trailId = trail?.summary.id;
  useEffect(() => {
    if (!trailId) return;
    let live = true;
    bridgeApi.previewTrailBrief(trailId)
      .then(result => { if (live) setBrief({ trailId, result }); })
      .catch(() => { if (live) setBrief({ trailId, result: null }); });
    return () => { live = false; };
  }, [trailId, trail?.summary.updatedAt, memberCount]);

  const crumbs = [{ label: "All trails", onClick: onBack }, ...(summary ? [{ label: summary.title }] : [])];

  if (!summary) {
    return (
      <AppScreen app="trails" crumbs={crumbs}>
        {error ? <FirstReadError error={error} onRetry={onRetry} /> : loading ? (
          <>
            <div className="mb-6"><TrailHeaderSkeleton /></div>
            <TrailBodySkeleton />
          </>
        ) : null}
      </AppScreen>
    );
  }

  const events = trail?.events ?? [];
  const newestPr = [...events].reverse().find(event => event.kind === "pullRequest");
  const chats = summary.harnesses.reduce((sum, item) => sum + item.chats, 0);
  const days = groupByDay(events);
  const shownBrief = trail && brief?.trailId === trail.summary.id ? brief : null;
  const chosenBrief = shownBrief?.result?.items.filter(item => item.defaultOn) ?? [];

  async function commitTitle() {
    const next = draftTitle.trim();
    setEditing(false);
    if (next && next !== summary?.title) await onRename(next);
  }

  // One count down the timeline, so its events cascade in order across days:
  // each day starts where the one above it ended.
  const dayOrder: number[] = [];
  let order = 0;
  for (const day of days) {
    dayOrder.push(order);
    order += day.events.length;
  }

  const startRename = () => { setDraftTitle(summary.title); setEditing(true); };
  return (
    // Keyed on the trail: another trail's page starts at its top.
    <AppScreen key={summary.id} app="trails" crumbs={crumbs} actions={<>
      <Button tooltip="Add a note, chat, pull request, draft or issue" variant="ghost" onClick={onAdd} aria-haspopup="dialog"><Plus aria-hidden="true" />Add</Button>
      <Button tooltip="Refresh from GitHub" loading={refreshing} variant="ghost" size="icon" onClick={onRefresh} aria-label="Refresh from GitHub"><RefreshCw aria-hidden="true" /></Button>
      <MoreMenu label={`More for ${summary.title}`} actions={[
        { label: "Rename", icon: PencilLine, onSelect: startRename },
        summary.archivedAt
          ? { label: "Unarchive", ariaLabel: "Unarchive trail", icon: ArchiveRestore, onSelect: () => onArchive(false) }
          : { label: "Archive", ariaLabel: "Archive trail", icon: Archive, onSelect: () => onArchive(true) },
      ]} />
      <ToolbarSeparator />
      <Button onClick={onContinue}><PenLine aria-hidden="true" />Continue this trail</Button>
    </>}>
        <header className="mb-8">
            {editing ? (
              // oxlint-disable-next-line bridge/no-raw-controls -- an in-place heading editor keeps the heading's own type
              <input
                autoFocus
                value={draftTitle}
                maxLength={120}
                onChange={event => setDraftTitle(event.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={event => { if (event.key === "Enter") void commitTitle(); if (event.key === "Escape") setEditing(false); }}
                aria-label="Trail title"
                className="-mx-2 w-full rounded-control border border-foreground/14 bg-background px-2 font-display text-title font-semibold tracking-tight text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            ) : (
              <h1 className="text-balance font-display text-title font-semibold tracking-tight text-foreground">
                {/* oxlint-disable-next-line bridge/no-raw-controls -- the heading is its own rename control and keeps the heading's type */}
                <Tip label="Rename"><button type="button" onClick={startRename} className="rounded-control text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{summary.title}</button></Tip>
              </h1>
            )}
          <MetaLine spread className="mt-2">
            <span className={cn("font-medium", STATE_INK[summary.state])}>{TRAIL_STATE_LABEL[summary.state]}</span>
            {workspaceTitle && <span className="flex items-center gap-1.5"><FolderGit2 aria-hidden="true" />{workspaceTitle}</span>}
            {trail?.branch && <Tip label="Branch of the newest pull request"><span className="flex min-w-0 items-center gap-1.5"><GitBranch aria-hidden="true" /><span className="truncate">{trail.branch}</span></span></Tip>}
            {newestPr && <span className="flex items-center gap-1.5"><GitPullRequest aria-hidden="true" />{newestPr.title.split(" ")[0]} · {newestPr.detail}</span>}
            <span className="flex items-center gap-1.5"><MessagesSquare aria-hidden="true" />{chats} {chats === 1 ? "chat" : "chats"}</span>
            <span className="flex items-center gap-2.5"><StageBar stage={summary.stage} state={summary.state} />{stageLabel(summary.stage)}</span>
          </MetaLine>
          {summary.needsYouReason && (
            <p className="mt-5 flex min-h-11 items-center gap-3 rounded-control bg-foreground/6 px-4 py-2 text-ui text-foreground">
              <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
              <span className="flex-1">{summary.needsYouReason}</span>
            </p>
          )}
          {error && trail && <p role="alert" className="mt-3 text-meta text-destructive">{error}</p>}
        </header>

        <div className="flex flex-col gap-12 @min-[900px]/main:flex-row">
          <div className="min-w-0 flex-1">
            {!trail && (error ? <FirstReadError error={error} onRetry={onRetry} /> : <TrailTimelineSkeleton />)}
            {trail && (
              <ol aria-label="Timeline">
                {events.length === 0 && (
                  <li className="border-y border-foreground/8 py-6 text-ui text-foreground/70">
                    Nothing on this trail yet. Add the issue or note it starts from, a chat, a pull request or a draft with Add, or start a chat with Continue this trail.
                  </li>
                )}
                {days.map((day, dayIndex) => (
                  <li key={day.key}>
                    <p className="trail-rise mb-3 pl-10 text-meta font-medium text-foreground/65" style={riseDelay(dayOrder[dayIndex])}>{day.label}</p>
                    <ol>
                      {day.events.map((event, index) => (
                        <EventRow
                          key={event.id}
                          event={event}
                          last={dayIndex === days.length - 1 && index === day.events.length - 1}
                          order={dayOrder[dayIndex] + index}
                          onOpen={event.kind === "removed" ? undefined : () => onOpenEvent(event)}
                          onRemove={event.kind === "checks" ? undefined : () => onRemove(event)}
                        />
                      ))}
                    </ol>
                  </li>
                ))}
              </ol>
            )}
          </div>

          {/* The rail stays in view while a long timeline scrolls past it. */}
          <aside className="w-full shrink-0 @min-[900px]/main:sticky @min-[900px]/main:top-7 @min-[900px]/main:w-72 @min-[900px]/main:self-start">
            {!trail ? <TrailRailSkeleton /> : (
              <div className="trail-rise space-y-5" style={riseDelay(2)}>
                <RailSection title="A new chat starts with" aside={shownBrief?.result ? `${formatTokens(chosenBrief.reduce((sum, item) => sum + item.tokens, 0))} tokens` : undefined}>
                  {!shownBrief && <TrailBriefSkeleton />}
                  {shownBrief && !shownBrief.result && <p className="text-ui text-foreground/65">Could not read the brief.</p>}
                  {shownBrief?.result && chosenBrief.length === 0 && <p className="text-ui text-foreground/65">Nothing yet. A new chat joins the trail and starts fresh.</p>}
                  {chosenBrief.length > 0 && (
                    <ul className="space-y-2.5 text-ui leading-snug text-foreground/80">
                      {chosenBrief.map(item => {
                        const Icon = BRIEF_ICON[briefKind(item.id)];
                        return (
                          <li key={item.id} data-brief-kind={briefKind(item.id)} className="flex gap-2.5">
                            <Icon className="mt-0.5 size-3.5 shrink-0 text-foreground/60" aria-hidden="true" />
                            <span className="min-w-0 flex-1">{item.label}</span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </RailSection>
                <RailSection title="Open" aside={String(trail.open.length)}>
                  {trail.open.length === 0 ? <p className="text-ui text-foreground/65">Nothing waits on you.</p> : (
                    <ul className="space-y-2 text-ui">
                      {trail.open.map(item => (
                        <li key={`${item.kind}:${item.label}`} className="flex items-center gap-2">
                          <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", item.kind === "failingCheck" ? "bg-destructive" : "bg-warning")} />
                          {item.url
                            ? <a href={item.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-foreground/80 underline-offset-4 hover:underline">{item.label}</a>
                            : <span className="min-w-0 flex-1 truncate text-foreground/80">{item.label}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </RailSection>
                {summary.harnesses.length > 0 && (
                  <RailSection title="Agents">
                    <ul className="space-y-2 text-ui text-foreground/70">
                      {summary.harnesses.map(item => (
                        <li key={item.harness} className="flex items-center gap-2.5"><HarnessMark harness={item.harness} size={14} /><span className="flex-1">{harnessLabel(item.harness)}</span><span className="text-meta text-foreground/65">{item.chats} {item.chats === 1 ? "chat" : "chats"}</span></li>
                      ))}
                    </ul>
                  </RailSection>
                )}
              </div>
            )}
          </aside>
        </div>
    </AppScreen>
  );
}

/** The first read failed and nothing is on screen: say why, offer to read again. */
function FirstReadError({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return <PaneState role="alert" icon={CircleAlert} title="This trail did not load" action={onRetry && <Button variant="outline" onClick={onRetry}><RefreshCw aria-hidden="true" />Retry</Button>}>{error}</PaneState>;
}
