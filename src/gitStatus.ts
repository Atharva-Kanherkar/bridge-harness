import type { SourceControlArea, SourceControlEntry, SourceControlStatus } from "./types";

/** The one-letter mark a file explorer puts beside a changed path. */
export const STATUS_LETTER: Record<SourceControlStatus, string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  copied: "C",
  untracked: "U",
  conflicted: "!",
};

/** Theme text colour for each status. Green for new, amber for edited, red
 *  for gone or conflicted, blue for moved. */
export const STATUS_TONE: Record<SourceControlStatus, string> = {
  modified: "text-warning",
  added: "text-success",
  untracked: "text-success",
  deleted: "text-destructive",
  conflicted: "text-destructive",
  renamed: "text-info",
  copied: "text-info",
};

export const STATUS_LABEL: Record<SourceControlStatus, string> = {
  modified: "Modified",
  added: "Added",
  deleted: "Deleted",
  renamed: "Renamed",
  copied: "Copied",
  untracked: "Untracked",
  conflicted: "Conflict",
};

/** When one path carries several statuses (staged and edited again, or a
 *  folder over many files), the loudest wins. */
const PRIORITY: Record<SourceControlStatus, number> = {
  conflicted: 6,
  deleted: 5,
  modified: 4,
  added: 3,
  untracked: 3,
  renamed: 2,
  copied: 1,
};

export function dominantStatus(statuses: Iterable<SourceControlStatus>): SourceControlStatus | undefined {
  let best: SourceControlStatus | undefined;
  for (const status of statuses) if (!best || PRIORITY[status] > PRIORITY[best]) best = status;
  return best;
}

/** Path to status for the files the tree draws. Only uncommitted entries
 *  colour the tree: a file committed on the branch is not "changed" while
 *  browsing, the same as every editor. */
export function statusByPath(entries: readonly SourceControlEntry[]): Map<string, SourceControlStatus> {
  const map = new Map<string, SourceControlStatus>();
  for (const entry of entries) {
    if (entry.area === "committed") continue;
    const existing = map.get(entry.path);
    map.set(entry.path, existing ? dominantStatus([existing, entry.status])! : entry.status);
  }
  return map;
}

/** Folder path to the loudest status of anything inside it. A deletion does
 *  not tint its folder: the file is gone, and the folder that is left is not
 *  itself changed. */
export function statusByFolder(entries: readonly SourceControlEntry[]): Map<string, SourceControlStatus> {
  const collected = new Map<string, SourceControlStatus[]>();
  for (const entry of entries) {
    if (entry.area === "committed" || entry.status === "deleted") continue;
    const segments = entry.path.split("/").filter(Boolean);
    let current = "";
    for (const segment of segments.slice(0, -1)) {
      current = current ? `${current}/${segment}` : segment;
      const list = collected.get(current);
      if (list) list.push(entry.status); else collected.set(current, [entry.status]);
    }
  }
  const map = new Map<string, SourceControlStatus>();
  for (const [folder, statuses] of collected) map.set(folder, dominantStatus(statuses)!);
  return map;
}

/** Ignored paths as Git lists them: files by name, wholly ignored folders
 *  once with a trailing slash. A path is ignored when it is listed or sits
 *  under a listed folder. */
export function ignoredMatcher(ignored: readonly string[]): (path: string, isDir?: boolean) => boolean {
  const files = new Set<string>();
  const folders: string[] = [];
  for (const entry of ignored) {
    if (entry.endsWith("/")) folders.push(entry.slice(0, -1)); else files.add(entry);
  }
  const folderSet = new Set(folders);
  return (path, isDir = false) => {
    if (!isDir && files.has(path)) return true;
    if (folderSet.has(path)) return true;
    return folders.some(folder => path.startsWith(`${folder}/`));
  };
}

/** A section of the Changes list. */
export interface ChangeSection {
  id: "conflicts" | "staged" | "changes" | "committed";
  label: string;
  entries: SourceControlEntry[];
}

const byPath = (a: SourceControlEntry, b: SourceControlEntry) => a.path.localeCompare(b.path);

/** Split uncommitted entries the way a source control list reads: conflicts
 *  first when there are any, then what is staged, then everything else. */
export function uncommittedSections(entries: readonly SourceControlEntry[]): ChangeSection[] {
  const conflicts = entries.filter(entry => entry.status === "conflicted").sort(byPath);
  const staged = entries.filter(entry => entry.area === "staged").sort(byPath);
  const changes = entries
    .filter(entry => (entry.area === "unstaged" || entry.area === "untracked") && entry.status !== "conflicted")
    .sort(byPath);
  const sections: ChangeSection[] = [];
  if (conflicts.length) sections.push({ id: "conflicts", label: "Conflicts", entries: conflicts });
  sections.push({ id: "staged", label: "Staged", entries: staged });
  sections.push({ id: "changes", label: "Changes", entries: changes });
  return sections.filter(section => section.entries.length > 0 || section.id === "changes");
}

/** Distinct paths and line totals over some rows. Lines are `null` when any
 *  row has no counts (binary, or not inspected), so no partial sum shows. */
export function summarize(entries: readonly SourceControlEntry[]): { files: number; additions: number; deletions: number; known: boolean } {
  const paths = new Set<string>();
  let additions = 0;
  let deletions = 0;
  let known = true;
  for (const entry of entries) {
    paths.add(entry.path);
    if (entry.additions == null || entry.deletions == null) known = false;
    else { additions += entry.additions; deletions += entry.deletions; }
  }
  return { files: paths.size, additions, deletions, known };
}

/** `refs/remotes/origin/main` and `origin/main` both read as `origin/main`. */
export function refLabel(ref: string): string {
  return ref.trim().replace(/^refs\/remotes\//, "").replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "");
}

export const AREA_LABEL: Record<SourceControlArea, string> = {
  staged: "staged",
  unstaged: "unstaged",
  untracked: "untracked",
  committed: "committed on this branch",
};
