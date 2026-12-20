import type { SourceControlArea, SourceControlEntry, SourceControlStatus } from "./types";

export const STATUS_LETTER: Record<SourceControlStatus, string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  copied: "C",
  untracked: "U",
  conflicted: "!",
};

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

export function statusByPath(entries: readonly SourceControlEntry[]): Map<string, SourceControlStatus> {
  const map = new Map<string, SourceControlStatus>();
  for (const entry of entries) {
    if (entry.area === "committed") continue;
    const existing = map.get(entry.path);
    map.set(entry.path, existing ? dominantStatus([existing, entry.status])! : entry.status);
  }
  return map;
}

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

export interface ChangeSection {
  id: "conflicts" | "staged" | "changes" | "committed";
  label: string;
  entries: SourceControlEntry[];
}

const byPath = (a: SourceControlEntry, b: SourceControlEntry) => a.path.localeCompare(b.path);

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

export function refLabel(ref: string): string {
  return ref.trim().replace(/^refs\/remotes\//, "").replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "");
}

export const AREA_LABEL: Record<SourceControlArea, string> = {
  staged: "staged",
  unstaged: "unstaged",
  untracked: "untracked",
  committed: "committed on this branch",
};
