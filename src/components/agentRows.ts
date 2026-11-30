import type { Session, WorkerRuntimeRecord } from "../types";
import { workerStatus, type WorkerTone } from "./workerStatus";

// The agent tree as rows: which agents are doing something now. The Agents pane
// and Mission Control's worker strips both read it, so the two screens list the
// same agents.

/// Running, or waiting on you: the two states in which an agent is doing
/// something now. Starting, resuming and restored resolve to `working`.
export function isActiveTone(tone: WorkerTone): boolean {
  return tone === "working" || tone === "waiting";
}

/// Every session under `rootId`, at any depth. The snapshot a chat reads holds
/// the whole workspace's workers, so this is what keeps another chat's workers
/// out of this one.
export function descendantIds(rootId: string, sessions: readonly Session[]): Set<string> {
  const children = new Map<string, string[]>();
  for (const session of sessions) {
    if (!session.parentSessionId) continue;
    children.set(session.parentSessionId, [...(children.get(session.parentSessionId) ?? []), session.id]);
  }
  const found = new Set<string>();
  const stack = [...(children.get(rootId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (found.has(id)) continue;
    found.add(id);
    stack.push(...(children.get(id) ?? []));
  }
  return found;
}

export type AgentRow = { runtime?: WorkerRuntimeRecord; session: Session; pinned: boolean };

/// The rows the pane lists: this chat's active workers, plus any it pinned.
export function activeAgentRows(chatId: string, sessions: readonly Session[], runtimes: readonly WorkerRuntimeRecord[], pinned: ReadonlySet<string>): AgentRow[] {
  const mine = descendantIds(chatId, sessions);
  const rows: AgentRow[] = runtimes.flatMap(runtime => {
    if (!mine.has(runtime.sessionId)) return [];
    const session = sessions.find(item => item.id === runtime.sessionId);
    if (!session || session.kind === "harness_subagent") return [];
    const isPinned = pinned.has(runtime.sessionId);
    if (!isPinned && !isActiveTone(workerStatus(session, runtime).tone)) return [];
    return [{ runtime, session, pinned: isPinned }];
  });
  for (const session of sessions) {
    if (session.kind !== "harness_subagent" || !mine.has(session.id)) continue;
    const isPinned = pinned.has(session.id);
    if (!isPinned && !isActiveTone(workerStatus(session).tone)) continue;
    rows.push({ session, pinned: isPinned });
  }
  return rows.sort((left, right) => Number(right.pinned) - Number(left.pinned) || (left.session.startedAt ?? "").localeCompare(right.session.startedAt ?? ""));
}
