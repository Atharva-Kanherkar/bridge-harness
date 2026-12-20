import {
  Archive, AtSign, CalendarClock, CalendarDays, CalendarRange, CircleAlert, CircleCheck, CircleDashed, CircleDot, CircleHelp, CircleSlash, CirclePlay,
  Clock3, FilePlus2, GitPullRequestArrow, Inbox, ListTodo, MessageSquare, MessagesSquare, Repeat, Sunrise, Waypoints, type LucideIcon,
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

export const RUN_STATUS_GLYPH: Record<WorkflowRunStatus, { icon: LucideIcon; tint: string }> = {
  queued: { icon: Clock3, tint: "text-foreground/60" },
  waiting_quota: { icon: Clock3, tint: "text-warning" },
  running: { icon: CirclePlay, tint: "text-info" },
  waiting_approval: { icon: CircleDashed, tint: "text-info" },
  succeeded: { icon: CircleCheck, tint: "text-success" },
  unverified: { icon: CircleHelp, tint: "text-warning" },
  failed: { icon: CircleAlert, tint: "text-destructive" },
  cancelled: { icon: CircleSlash, tint: "text-foreground/50" },
  skipped: { icon: CircleSlash, tint: "text-foreground/50" },
};
