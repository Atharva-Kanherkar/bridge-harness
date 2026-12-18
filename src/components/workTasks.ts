import type { WorkTask, WorkTaskState } from "../protocol/generated/protocol";

export const ACTIONS_BY_STATE: Record<WorkTaskState, TaskAction[]> = {
  active: ["start", "done", "snooze", "dismiss"],
  stale: ["start", "done", "snooze", "dismiss"],
  snoozed: ["restore", "done", "dismiss"],
  done: [],
  dismissed: ["restore"],
};

export type TaskAction = "start" | "done" | "snooze" | "dismiss" | "restore";

export const ACTION_LABEL: Record<TaskAction, string> = {
  start: "Start",
  done: "Done",
  snooze: "Snooze 1 day",
  dismiss: "Dismiss",
  restore: "Restore",
};

export function isVisibleTask(task: Pick<WorkTask, "state" | "pinned">): boolean {
  if (task.state === "active") return true;
  if (task.state === "stale") return task.pinned;
  return false;
}

export function orderTasks(tasks: WorkTask[]): WorkTask[] {
  return tasks
    .filter(isVisibleTask)
    .slice()
    .sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (left.rank !== right.rank) return left.rank - right.rank;
      return left.id.localeCompare(right.id);
    });
}

export function confidenceLabel(confidenceBps: number): string {
  if (confidenceBps >= 7_500) return "high confidence";
  if (confidenceBps >= 4_000) return "medium confidence";
  return "low confidence";
}

export function sourceLabel(task: Pick<WorkTask, "sourceKind" | "connectorInstanceId">): string {
  const family = task.sourceKind.split(".")[0] || task.sourceKind;
  const pretty = family.charAt(0).toUpperCase() + family.slice(1);
  return task.connectorInstanceId ? `${pretty} · ${task.connectorInstanceId}` : pretty;
}

export function hasOpenableEvidence(task: Pick<WorkTask, "evidenceTarget">): boolean {
  const target = task.evidenceTarget;
  if (!target) return false;
  if (target.kind === "session") return Boolean(target.sessionId);
  return target.kind === "externalLink" && target.url.startsWith("https://");
}

export function evidenceLabel(task: Pick<WorkTask, "evidenceTarget">): string | null {
  const target = task.evidenceTarget;
  if (!target) return null;
  if (target.kind === "session") return "Open session";
  return target.kind === "externalLink" ? `Open on ${target.host}` : null;
}

export type TaskRoute = { kind: "code"; workspaceId: string } | { kind: "work" };

export function taskRoute(task: Pick<WorkTask, "workspaceId">): TaskRoute {
  return task.workspaceId ? { kind: "code", workspaceId: task.workspaceId } : { kind: "work" };
}

export function taskAnnouncement(task: WorkTask): string {
  const state = task.state === "stale" ? ", stale" : task.pinned ? ", pinned" : "";
  return `Suggested from ${sourceLabel(task)}${state}: ${task.title}. ${confidenceLabel(task.confidenceBps)}.`;
}
