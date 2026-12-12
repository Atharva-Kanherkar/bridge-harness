import {
  Archive, AtSign, CalendarClock, CalendarDays, CalendarRange, CircleAlert, CircleCheck, CircleDashed, CircleDot, CircleHelp, CircleSlash,
  Clock3, FilePlus2, GitPullRequestArrow, Inbox, ListTodo, LoaderCircle, MessageSquare, MessagesSquare, Repeat, Sunrise, Waypoints, type LucideIcon,
} from "lucide-react";
import type { WorkflowEventKind, WorkflowRunStatus, WorkflowTrigger } from "../../protocol/generated/protocol";

const EVENT_GLYPH: Record<WorkflowEventKind, LucideIcon> = {
  slack_mention: AtSign,
  slack_direct_message: MessageSquare,
  slack_thread_reply: MessagesSquare,
  github_pull_request_opened: GitPullRequestArrow,
  github_issue_opened: CircleDot,
  github_review_requested: GitPullRequestArrow,
  gmail_message_received: Inbox,
  linear_issue_assigned: ListTodo,
  notion_page_created: FilePlus2,
};

/**
 * A workflow's line glyph in the library, from what starts it: the event's
 * app, the schedule's shape (a morning job rises with the sun, a weekly one is
 * a calendar with a clock), or a cleanup's archive box.
 */
export function workflowGlyph(workflow: { name: string; trigger: WorkflowTrigger }): LucideIcon {
  const { trigger } = workflow;
  if (/\b(archive|clean ?up|clean|prune|tidy)\b/i.test(workflow.name)) return Archive;
  if (trigger.kind === "event") return EVENT_GLYPH[trigger.event] ?? Waypoints;
  if (trigger.kind === "manual") return Waypoints;
  const [minute, hour, dom, month, dow] = trigger.cron.trim().split(/\s+/);
  const timed = /^\d+$/.test(minute ?? "") && /^\d+$/.test(hour ?? "");
  if (timed && dom === "*" && month === "*") {
    if (dow === "*" || dow === "1-5") return Number(hour) < 12 ? Sunrise : CalendarRange;
    if (/^[0-7]$/.test(dow ?? "")) return CalendarClock;
  }
  if (timed && /^\d+$/.test(dom ?? "") && month === "*") return CalendarDays;
  return Repeat;
}

/** A run status's icon and tint, as the library and the details draw it. */
export const RUN_STATUS_GLYPH: Record<WorkflowRunStatus, { icon: LucideIcon; tint: string }> = {
  queued: { icon: Clock3, tint: "text-foreground/60" },
  waiting_quota: { icon: Clock3, tint: "text-warning" },
  running: { icon: LoaderCircle, tint: "text-info motion-safe:animate-spin" },
  waiting_approval: { icon: CircleDashed, tint: "text-info" },
  succeeded: { icon: CircleCheck, tint: "text-success" },
  unverified: { icon: CircleHelp, tint: "text-warning" },
  failed: { icon: CircleAlert, tint: "text-destructive" },
  cancelled: { icon: CircleSlash, tint: "text-foreground/50" },
  skipped: { icon: CircleSlash, tint: "text-foreground/50" },
};
