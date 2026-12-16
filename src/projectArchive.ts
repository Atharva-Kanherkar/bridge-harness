import { diskBytes } from "./diskSpace";
import type { ArchiveProjectResult, UnarchiveProjectResult } from "./protocol/generated/protocol";
import type { Session } from "./types";

const chats = (count: number) => `${count} ${count === 1 ? "chat" : "chats"}`;

/** The confirm before a project is put away: what goes, what stays. A
 *  repository with several checkouts says how many go with it. */
export function archiveProjectPrompt(title: string, chatCount: number, workspaceCount = 1): string {
  const what = workspaceCount > 1
    ? `${title}${chatCount ? "," : " and"} its ${workspaceCount} workspaces${chatCount ? ` and their ${chats(chatCount)}` : ""}`
    : chatCount ? `${title} and its ${chats(chatCount)}` : title;
  return `Archive ${what}? Running chats stop. History is kept in Settings > Archived chats, and each chat's worktree is reclaimed only if nothing is unsaved there. The project folder is not touched.`;
}

/** What the archive did, for the notice after it. */
export function archiveProjectNotice(title: string, result: ArchiveProjectResult, workspaceCount = 1): { message: string; retained: boolean } {
  const what = [workspaceCount > 1 && `${workspaceCount} workspaces`, result.archivedChats > 0 && chats(result.archivedChats)].filter(Boolean).join(" and ");
  const parts = [`${title} was archived${what ? ` with ${what}` : ""}.`];
  if (result.bytesFreed > 0) parts.push(`Freed ${diskBytes(result.bytesFreed)}.`);
  if (result.worktreesKept > 0) {
    parts.push(`${result.worktreesKept === 1 ? "One worktree was" : `${result.worktreesKept} worktrees were`} kept because ${result.worktreesKept === 1 ? "it has" : "they have"} unsaved work.`);
  }
  parts.push(`Restore ${workspaceCount > 1 ? "each workspace" : "it"} from Settings > Archived chats.`);
  return { message: parts.join(" "), retained: result.worktreesKept > 0 };
}

export function unarchiveProjectNote(title: string, result: UnarchiveProjectResult): string {
  return result.restoredChats
    ? `${title} is back with ${chats(result.restoredChats)}. Worktrees were not restored.`
    : `${title} is back.`;
}

/** Every session a project archive hides: the project's own, and the workers
 *  and side chats under them wherever they run. */
export function projectFamily(sessions: readonly Pick<Session, "id" | "workspaceId" | "parentSessionId">[], workspaceId: string): Set<string> {
  const family = new Set(sessions.filter(item => item.workspaceId === workspaceId).map(item => item.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const item of sessions) {
      if (item.parentSessionId && family.has(item.parentSessionId) && !family.has(item.id)) { family.add(item.id); grew = true; }
    }
  }
  return family;
}
