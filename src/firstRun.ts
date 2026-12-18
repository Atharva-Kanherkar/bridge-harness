import type { Session, SessionChangesResult, Workspace } from "./types";

export const FIRST_RUN_KEY = "bridge.first-run.v1";

export type FirstRunMark = "armed" | "dismissed" | "done";

export const FIRST_RUN_EXAMPLE_TASK = "Read this project and suggest one small improvement. Then make it.";

function browserStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function readFirstRun(storage?: Pick<Storage, "getItem">): FirstRunMark | null {
  try {
    const value = (storage ?? browserStorage())?.getItem(FIRST_RUN_KEY);
    return value === "armed" || value === "dismissed" || value === "done" ? value : null;
  } catch {
    return null;
  }
}

export function writeFirstRun(mark: FirstRunMark, storage?: Pick<Storage, "setItem">): void {
  try {
    (storage ?? browserStorage())?.setItem(FIRST_RUN_KEY, mark);
  } catch {
  }
}

export function armFirstRun(storage?: Pick<Storage, "getItem" | "setItem">): FirstRunMark {
  const current = readFirstRun(storage);
  if (current) return current;
  writeFirstRun("armed", storage);
  return "armed";
}

const TOP_LEVEL_CHAT_KINDS = new Set(["chat", "direct", "orchestrator"]);

export function firstRunChat(workspaces: readonly Workspace[], sessions: readonly Session[]): Session | null {
  const projects = new Set(workspaces.filter(workspace => !!workspace.projectId).map(workspace => workspace.id));
  return sessions.find(session => !session.parentSessionId
    && TOP_LEVEL_CHAT_KINDS.has(session.kind)
    && !!session.workspaceId && projects.has(session.workspaceId)) ?? null;
}

export function chatRunsInWorktree(chat: Pick<Session, "cwd">, workspace: Pick<Workspace, "path"> | undefined): boolean {
  return !!chat.cwd && !!workspace?.path && chat.cwd !== workspace.path;
}

export function firstRunChangesReady(result: SessionChangesResult | undefined, chat: Pick<Session, "activeTurnId"> | null): boolean {
  if (!chat || chat.activeTurnId || !result?.available || result.turns < 1) return false;
  return (result.changes?.totalFiles ?? result.changes?.files.length ?? 0) > 0;
}

export function firstRunChangesMeasured(result: SessionChangesResult): boolean {
  return firstRunChangesReady(result, { activeTurnId: null });
}

export type FirstRunStep = "project" | "task" | "review" | "done";

export interface FirstRunProgress {
  project: Workspace | null;
  chat: Session | null;
  chatInWorktree: boolean;
  step: FirstRunStep;
}

export function firstRunProgress(input: {
  workspaces: readonly Workspace[];
  sessions: readonly Session[];
  selectedWorkspaceId?: string | null;
  changesReady: boolean;
}): FirstRunProgress {
  const chat = firstRunChat(input.workspaces, input.sessions);
  const chatWorkspace = chat ? input.workspaces.find(workspace => workspace.id === chat.workspaceId) : undefined;
  const selected = input.workspaces.find(workspace => workspace.id === input.selectedWorkspaceId);
  const project = chatWorkspace
    ?? (selected ? (selected.projectId ? selected : null) : input.workspaces.find(workspace => !!workspace.projectId) ?? null);
  const step: FirstRunStep = !project ? "project" : !chat ? "task" : !input.changesReady ? "review" : "done";
  return { project, chat, chatInWorktree: chat ? chatRunsInWorktree(chat, chatWorkspace) : false, step };
}
