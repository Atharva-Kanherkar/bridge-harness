import { reduceConversation } from "../../conversation";
import type { AgentEvent, Project, Session, SessionEntry, Workspace } from "../../types";

const LINK_HEADING = /^(\S+) (PR|issue) #(\d+)$/i;

export function displayTitle(raw: string, project?: string | null): string {
  const title = raw.trim();
  const heading = LINK_HEADING.exec(title);
  if (!heading) return title;
  const [, repo, kind, number] = heading;
  const name = `${kind.toUpperCase() === "PR" ? "PR" : "Issue"} #${number}`;
  return project && project.toLowerCase() === repo.toLowerCase() ? name : `${repo} ${name}`;
}

export function projectLabel(session: Session, workspace?: Workspace, projects: readonly Project[] = []): string | null {
  const project = workspace?.projectId ? projects.find(candidate => candidate.id === workspace.projectId) : undefined;
  if (project?.name) return project.name;
  if (workspace?.title) return workspace.title;
  const folder = session.cwd?.split(/[\\/]/).filter(Boolean).at(-1);
  return folder ?? null;
}

/** Links read as where they point: `https://github.com/o/kairo/pull/43` becomes `kairo/pull/43`. */
export function compactLinks(text: string): string {
  return text
    .replace(/https?:\/\/(?:www\.)?github\.com\/[^/\s]+\/(\S+)/gi, "$1")
    .replace(/https?:\/\/(?:www\.)?(\S+?)\/?(?=\s|$)/gi, "$1");
}

export function askText(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed ? compactLinks(collapsed) : null;
}

function entryText(entry: SessionEntry): string | null {
  const payload = entry.payload as { text?: unknown; message?: unknown } | null;
  return askText(payload?.text) ?? askText(payload?.message);
}

export function latestAsk(entries: readonly SessionEntry[] | undefined, events: AgentEvent[] = []): string | null {
  const live = events.length ? reduceConversation(events) : [];
  for (let index = live.length - 1; index >= 0; index -= 1) {
    const item = live[index];
    if (item.type !== "message" || item.role !== "user") continue;
    const text = askText(item.text);
    if (text) return text;
  }
  if (!entries) return null;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind !== "user.message") continue;
    const text = entryText(entry);
    if (text) return text;
  }
  return null;
}
