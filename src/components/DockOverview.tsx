import { useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import { dockBadgeText, type DockPaneId } from "../dockLayout";
import type { SessionPullRequest } from "../protocol/generated/protocol";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { RowButton } from "./ui/row";
import { Tip } from "./ui/tooltip";
import { PullRequestGlyph } from "./ChatPullRequests";
import type { DockPaneDescriptor } from "./SessionDock";

/** Panes that report on the chat's activity rather than open a tool: they
 *  close the card as count rows, under the pull requests. */
export const OVERVIEW_ACTIVITY_PANES: readonly DockPaneId[] = ["work", "tasks"];

/** Pull requests the card lists before "See all" hands off to the Work pane. */
export const OVERVIEW_PR_LIMIT = 4;

export type DockOverviewProps = {
  panes: DockPaneDescriptor[];
  onOpenPane: (pane: DockPaneId) => void;
  /** This chat's pull requests, newest first. */
  pullRequests?: SessionPullRequest[];
  /** Open the Work pane on one pull request. */
  onOpenPullRequest?: (number: number) => void;
  onHide: () => void;
  /** Fold the card to an icon rail: the window is too narrow for the full
   *  card to sit in the conversation's margin. Pull requests stay in Work. */
  compact?: boolean;
};

type Entry =
  | { kind: "pane"; pane: DockPaneDescriptor }
  | { kind: "pr"; pr: SessionPullRequest }
  | { kind: "all-prs" };

/**
 * The session's overview (issue #1252): one floating card in place of the
 * toolbar's pane buttons and the dock's tab strip. The tool panes come
 * first, then this chat's pull requests, then the activity panes with their
 * counts. Every entry is one stop in a single roving focus order: the arrow
 * keys, Home and End move it, and Enter or a click opens the entry.
 */
export function DockOverview({ panes, onOpenPane, pullRequests = [], onOpenPullRequest, onHide, compact = false }: DockOverviewProps) {
  const tools = panes.filter(pane => !OVERVIEW_ACTIVITY_PANES.includes(pane.id));
  const activity = panes.filter(pane => OVERVIEW_ACTIVITY_PANES.includes(pane.id));
  const shownPrs = onOpenPullRequest && !compact ? pullRequests.slice(0, OVERVIEW_PR_LIMIT) : [];
  const workPane = panes.find(pane => pane.id === "work");
  const entries: Entry[] = [
    ...tools.map(pane => ({ kind: "pane" as const, pane })),
    ...shownPrs.map(pr => ({ kind: "pr" as const, pr })),
    ...(shownPrs.length && workPane ? [{ kind: "all-prs" as const }] : []),
    ...activity.map(pane => ({ kind: "pane" as const, pane })),
  ];
  const [focused, setFocused] = useState(0);
  const current = Math.min(focused, Math.max(entries.length - 1, 0));
  const items = useRef<(HTMLButtonElement | null)[]>([]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const last = entries.length - 1;
    let next: number;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = current === last ? 0 : current + 1;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = current === 0 ? last : current - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    else return;
    event.preventDefault();
    setFocused(next);
    items.current[next]?.focus();
  };

  const stop = (index: number) => ({
    ref: (node: HTMLButtonElement | null) => { items.current[index] = node; },
    tabIndex: index === current ? 0 : -1,
    onFocus: () => setFocused(index),
  });

  if (compact) return (
    <nav aria-label="Overview" className="flex max-h-full w-11 flex-col items-center overflow-hidden rounded-lg border border-border bg-card py-1 shadow-float">
      <div role="toolbar" aria-orientation="vertical" aria-label="Panes and activity" onKeyDown={onKeyDown} className="flex min-h-0 flex-col items-center gap-0.5 overflow-y-auto">
        {tools.map((pane, index) => <PaneIcon key={pane.id} pane={pane} stop={stop(index)} onOpen={onOpenPane} />)}
        {activity.length > 0 && <span aria-hidden="true" className="my-1 h-px w-5 shrink-0 bg-border" />}
        {activity.map((pane, offset) => <PaneIcon key={pane.id} pane={pane} stop={stop(tools.length + offset)} onOpen={onOpenPane} />)}
      </div>
      <span aria-hidden="true" className="my-1 h-px w-5 shrink-0 bg-border" />
      <Button variant="quiet" size="icon-2xs" onClick={onHide} aria-label="Hide overview" tooltip="Hide overview" tooltipSide="left">
        <X strokeWidth={1.8} aria-hidden="true" />
      </Button>
    </nav>
  );

  return (
    <nav aria-label="Overview" className="flex max-h-full w-72 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-float">
      <div className="flex h-10 shrink-0 items-center justify-between pl-3.5 pr-1.5">
        <h2 className="text-meta font-medium text-muted-foreground">Overview</h2>
        <Button variant="quiet" size="icon-2xs" onClick={onHide} aria-label="Hide overview" tooltip="Hide overview">
          <X strokeWidth={1.8} aria-hidden="true" />
        </Button>
      </div>
      <div role="toolbar" aria-orientation="vertical" aria-label="Panes and activity" onKeyDown={onKeyDown} className="flex min-h-0 flex-col overflow-y-auto pb-1.5">
        <div className="flex flex-col gap-0.5 px-1.5">
          {tools.map((pane, index) => <PaneRow key={pane.id} pane={pane} stop={stop(index)} onOpen={onOpenPane} />)}
        </div>

        {shownPrs.length > 0 && (
          <section aria-label="Pull requests" className="mt-1.5 flex flex-col gap-0.5 border-t border-border px-1.5 pt-1.5">
            <h3 className="flex items-center gap-2 px-2 py-1 text-meta text-muted-foreground">
              Pull requests
              <span className="rounded-full bg-muted px-1.5 font-mono text-caption leading-4 tabular-nums">{pullRequests.length}</span>
            </h3>
            {shownPrs.map((pr, offset) => {
              const index = tools.length + offset;
              return (
                <RowButton key={pr.number} {...stop(index)} onClick={() => onOpenPullRequest?.(pr.number)} aria-label={`Pull request #${pr.number}: ${pr.title}`}>
                  <PullRequestGlyph pr={pr} size={14} />
                  <span className="shrink-0 font-mono text-meta tabular-nums text-muted-foreground">#{pr.number}</span>
                  <span className="min-w-0 truncate">{pr.title}</span>
                </RowButton>
              );
            })}
            {workPane && (
              <RowButton tone="muted" {...stop(tools.length + shownPrs.length)} onClick={() => onOpenPane("work")}>
                See all
              </RowButton>
            )}
          </section>
        )}

        {activity.length > 0 && (
          <div className="mt-1.5 flex flex-col gap-0.5 border-t border-border px-1.5 pt-1.5">
            {activity.map((pane, offset) => {
              const index = entries.length - activity.length + offset;
              return <PaneRow key={pane.id} pane={pane} stop={stop(index)} onOpen={onOpenPane} chevron />;
            })}
          </div>
        )}
      </div>
    </nav>
  );
}

function PaneRow({ pane, stop, onOpen, chevron = false }: {
  pane: DockPaneDescriptor;
  stop: { ref: (node: HTMLButtonElement | null) => void; tabIndex: number; onFocus: () => void };
  onOpen: (pane: DockPaneId) => void;
  chevron?: boolean;
}) {
  const Icon = pane.icon;
  const badge = pane.available && pane.badge ? pane.badge : 0;
  return (
    <Tip label={pane.available ? undefined : pane.unavailableReason ?? "Unavailable here"} side="left">
      <RowButton {...stop} onClick={() => onOpen(pane.id)} aria-label={pane.label}>
        {/* Unavailable panes stay reachable (they explain why) but recede. */}
        <Icon size={15} strokeWidth={1.7} aria-hidden="true" className={cn("shrink-0 text-muted-foreground", !pane.available && "opacity-40")} />
        <span className={cn("min-w-0 flex-1 truncate", !pane.available && "text-muted-foreground")}>{pane.label}</span>
        {!!badge && <span className="shrink-0 rounded-full bg-muted px-1.5 font-mono text-caption leading-4 tabular-nums text-muted-foreground">{dockBadgeText(badge)}</span>}
        {pane.alert && pane.available && <span data-testid={`overview-alert-${pane.id}`} className="mission-live-accent size-1.5 shrink-0 rounded-full bg-warning" />}
        {chevron && <ChevronRight size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
      </RowButton>
    </Tip>
  );
}

/** A pane on the folded rail: its icon, with the label in the tooltip. */
function PaneIcon({ pane, stop, onOpen }: {
  pane: DockPaneDescriptor;
  stop: { ref: (node: HTMLButtonElement | null) => void; tabIndex: number; onFocus: () => void };
  onOpen: (pane: DockPaneId) => void;
}) {
  const Icon = pane.icon;
  const badge = pane.available && pane.badge ? pane.badge : 0;
  const tip = pane.available ? `${pane.label}${badge ? ` (${badge})` : ""}` : `${pane.label} — ${pane.unavailableReason ?? "unavailable here"}`;
  return (
    <Button {...stop} variant="quiet" size="icon-sm" onClick={() => onOpen(pane.id)} aria-label={pane.label} tooltip={tip} tooltipSide="left" className="relative">
      {/* Unavailable panes stay reachable (they explain why) but recede. */}
      <Icon size={15} strokeWidth={1.7} aria-hidden="true" className={cn(!pane.available && "opacity-40")} />
      {!!badge && <span className="absolute -right-0.5 -top-0.5 min-w-3.5 rounded-full bg-muted px-0.5 text-center font-mono text-micro leading-3.5 tabular-nums text-muted-foreground">{dockBadgeText(badge)}</span>}
      {pane.alert && pane.available && <span data-testid={`overview-alert-${pane.id}`} className="mission-live-accent absolute right-1 top-1 size-1.5 rounded-full bg-warning" />}
    </Button>
  );
}

const OVERVIEW_STORAGE_KEY = "bridge.dock.overview";

/** Whether the Overview card shows while the dock is shut. On by default,
 *  remembered across launches once hidden or shown again. */
export function useOverviewPreference(): [boolean, (next: boolean) => void] {
  const [shown, setShown] = useState(() => {
    try {
      return localStorage.getItem(OVERVIEW_STORAGE_KEY) !== "hidden";
    } catch {
      return true;
    }
  });
  const update = (next: boolean) => {
    setShown(next);
    try {
      localStorage.setItem(OVERVIEW_STORAGE_KEY, next ? "shown" : "hidden");
    } catch {
      // Storage refused: the choice lasts for this window only.
    }
  };
  return [shown, update];
}
