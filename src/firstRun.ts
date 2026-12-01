import type { Session, SessionChangesResult, Workspace } from "./types";

/**
 * The first-run guide: three steps from the end of setup to a first chat's
 * changes, shown on the new-chat screen.
 *
 * Only whether the guide is open is stored, and only on this machine, beside
 * the setup key. Progress is never stored: every step is read from what Bridge
 * records (a project, a chat, the chat's measured changes), so a click can
 * never tick one.
 */
export const FIRST_RUN_KEY = "bridge.first-run.v1";

/** `armed`: open. `dismissed`: closed early. `done`: closed after the last step. */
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
    // The guide is a hint. An unavailable store only means it may show again.
  }
}

/**
 * Open the guide after the setup wizard finishes on this machine. A guide that
 * was dismissed or finished stays closed. Returns what is now in effect.
 */
export function armFirstRun(storage?: Pick<Storage, "getItem" | "setItem">): FirstRunMark {
  const current = readFirstRun(storage);
  if (current) return current;
  writeFirstRun("armed", storage);
  return "armed";
}

const TOP_LEVEL_CHAT_KINDS = new Set(["chat", "direct", "orchestrator"]);

/** The chat the guide follows: the first top-level chat in a folder that is a Git repository. */
export function firstRunChat(workspaces: readonly Workspace[], sessions: readonly Session[]): Session | null {
  const projects = new Set(workspaces.filter(workspace => !!workspace.projectId).map(workspace => workspace.id));
  return sessions.find(session => !session.parentSessionId
    && TOP_LEVEL_CHAT_KINDS.has(session.kind)
    && !!session.workspaceId && projects.has(session.workspaceId)) ?? null;
}

/** A chat runs in its own worktree when its folder is not the project's own folder. */
export function chatRunsInWorktree(chat: Pick<Session, "cwd">, workspace: Pick<Workspace, "path"> | undefined): boolean {
  return !!chat.cwd && !!workspace?.path && chat.cwd !== workspace.path;
}

/**
 * Bridge's own measure of the chat's changes says a turn left files changed,
 * and no turn is running now.
 */
export function firstRunChangesReady(result: SessionChangesResult | undefined, chat: Pick<Session, "activeTurnId"> | null): boolean {
  if (!chat || chat.activeTurnId || !result?.available || result.turns < 1) return false;
  return (result.changes?.totalFiles ?? result.changes?.files.length ?? 0) > 0;
}

/** The measure alone shows changed files: nothing left for the guide to poll for. */
export function firstRunChangesMeasured(result: SessionChangesResult): boolean {
  return firstRunChangesReady(result, { activeTurnId: null });
}

export type FirstRunStep = "project" | "task" | "review" | "done";

export interface FirstRunProgress {
  /** The project workspace the guide is about, once one exists. */
  project: Workspace | null;
  chat: Session | null;
  /** Where the guide's chat runs. Meaningful only with a chat. */
  chatInWorktree: boolean;
  /** The first step not yet ticked, or `done`. */
  step: FirstRunStep;
}

export function firstRunProgress(input: {
  workspaces: readonly Workspace[];
  sessions: readonly Session[];
  /**
   * The folder the new-chat draft is on. Before the first chat the guide
   * describes that draft: a plain folder there keeps it on the first step,
   * whatever else is connected.
   */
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
