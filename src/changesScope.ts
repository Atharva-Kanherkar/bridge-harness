// What the Changes pane lists and says, apart from how it draws it: the
// scopes, the sections each scope shows, and the words for an empty or
// unavailable list. The desktop pane and the phone's Changes screen both read
// it, so a chat's changes read the same on both.

import { refLabel, summarize, uncommittedSections, type ChangeSection } from "./gitStatus";
import type { SessionChangesResult, SessionChangesUnavailable, SourceControlEntry, WorkspaceFileChange, WorkspaceSourceControlResult } from "./protocol/generated/protocol";

/** Which changes the list shows. */
export type ChangesScope = "all" | "uncommitted" | "chat";

export const CHAT_CHANGES_UNAVAILABLE: Record<SessionChangesUnavailable, { title: string; body: string }> = {
  no_turns: { title: "No turns recorded yet", body: "This chat's changes appear after its first turn." },
  snapshot_failed: { title: "Could not measure this chat's changes", body: "Snapshotting the folder failed or ran out of time." },
  not_git: { title: "No Git repository", body: "This chat's folder is not a Git repository." },
  no_folder: { title: "No folder", body: "This chat has no folder to measure." },
};

/** "42 minutes ago", coarse on purpose: it says when the baseline was taken. */
export function sinceLabel(iso: string | null | undefined, now = Date.now()): string {
  const then = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(then)) return "";
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

export type ChatEntry = SourceControlEntry & { patch: string; patchTruncated: boolean };

/** A chat's own file as a row: the chat result carries its patch already. */
export function chatEntry(file: WorkspaceFileChange): ChatEntry {
  const status = file.changeKind === "added" ? "added" : file.changeKind === "deleted" ? "deleted" : file.changeKind === "renamed" ? "renamed" : "modified";
  return {
    path: file.path, previousPath: file.previousPath, area: "unstaged", status,
    additions: file.binary ? null : file.additions, deletions: file.binary ? null : file.deletions, binary: file.binary,
    patch: file.patch, patchTruncated: file.patchTruncated,
  };
}

/** The sections a scope lists, in the order the pane draws them. */
export function changeSections(state: WorkspaceSourceControlResult, scope: ChangesScope, chat: SessionChangesResult | undefined): ChangeSection[] {
  if (scope === "chat") {
    const files = chat?.available ? chat.changes?.files ?? [] : [];
    return [{ id: "changes", label: "Changed in this chat", entries: files.map(chatEntry) }];
  }
  const uncommitted = uncommittedSections(state.entries);
  if (scope === "uncommitted" || !state.compare) return uncommitted;
  return [...uncommitted, { id: "committed", label: "Committed on branch", entries: state.compare.entries }];
}

const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;

/** The scope menu: each scope with how much it holds. "This chat" only for a chat. */
export function scopeOptions(state: WorkspaceSourceControlResult | undefined, chat: boolean): { value: ChangesScope; label: string; hint: string }[] {
  const all = summarize([...(state?.entries ?? []), ...(state?.compare?.entries ?? [])]);
  const uncommitted = summarize(state?.entries ?? []);
  const ahead = state?.compare?.ahead ?? 0;
  return [
    { value: "all", label: "All changes", hint: `${files(all.files)}${ahead ? ` · ${ahead} commit${ahead === 1 ? "" : "s"}` : ""}` },
    { value: "uncommitted", label: "Uncommitted", hint: uncommitted.files ? files(uncommitted.files) : "None" },
    ...(chat ? [{ value: "chat" as const, label: "This chat", hint: "Files this chat's turns changed" }] : []),
  ];
}

/** What the scope shows in all: files and lines. */
export function scopeSummary(state: WorkspaceSourceControlResult, scope: ChangesScope, sections: readonly ChangeSection[]) {
  if (scope === "all") return summarize([...state.entries, ...(state.compare?.entries ?? [])]);
  if (scope === "uncommitted") return summarize(state.entries);
  return summarize(sections.flatMap(section => section.entries));
}

/** A list Git had more rows for than one answer carries. */
export function scopeCut(state: WorkspaceSourceControlResult, scope: ChangesScope): boolean {
  return scope !== "chat" && Boolean(state.entriesTruncated || (scope === "all" && state.compare?.entriesTruncated));
}

/** The words for a scope with nothing in it. */
export function emptyChanges(scope: ChangesScope, state: WorkspaceSourceControlResult): { title: string; body: string } {
  if (scope === "chat") return { title: "No changes from this chat", body: "This chat's turns have not changed any files, or their changes were undone." };
  const body = scope === "uncommitted" || !state.compare
    ? "The working tree matches the last commit."
    : `The working tree matches the last commit, and this branch has nothing beyond ${refLabel(state.compare.baseRef)}.`;
  return { title: "No changes", body };
}

/** "Measured from before this chat's first turn, …": where a chat's changes start. */
export function chatBaseline(chat: SessionChangesResult, now = Date.now()): string | null {
  if (!chat.since) return null;
  return `Measured from before this chat's first turn, ${sinceLabel(chat.since, now)}, across ${chat.turns} turn${chat.turns === 1 ? "" : "s"}.`;
}

/** The head as the branch line names it. */
export function headLabel(state: WorkspaceSourceControlResult): string {
  return state.branch ?? (state.head ? `detached at ${state.head.slice(0, 7)}` : "no commits yet");
}
