import { harnessLabel } from "./utils";
import { markDrawings } from "./components/notes/editor/drawingScene";
import type { Note } from "./types";

export const NOTES_CONTEXT_FENCE = "notes-context";
const BRIEF_BODY_CHARS = 6000;
const CONTEXT_BODY_CHARS = 4000;

const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}\n[clipped: ${text.length - limit} more characters]` : text;
const quote = (text: string) => text.trimEnd().split("\n").map(line => `> ${line}`.trimEnd()).join("\n");

export interface TaskBriefInput {
  kind?: "task" | "note";
  title: string;
  body: string;
  excerpt?: string | null;
  parentTitle?: string | null;
}

export function taskBrief({ kind = "task", title, body, excerpt, parentTitle }: TaskBriefInput): string {
  const parts = [`${kind === "task" ? "Task" : "Note"}: ${title.trim()}`];
  const detail = body.trim();
  if (detail && detail !== title.trim()) parts.push(clip(detail, BRIEF_BODY_CHARS));
  if (excerpt?.trim()) parts.push(`${parentTitle?.trim() ? `From my note "${parentTitle.trim()}"` : "From my notes"}:\n${quote(excerpt)}`);
  else if (parentTitle?.trim()) parts.push(`From my note "${parentTitle.trim()}".`);
  parts.push("Before you start, say in one line what done means here. Ask me only about ambiguity that would change the outcome; otherwise make a sensible call and go.");
  return parts.join("\n\n");
}

export function actorLabel(actor: string, chatTitle: (sessionId: string) => string | undefined): string | null {
  if (actor === "file-import") return "Edited outside Bridge";
  const agent = /^agent:([^:]+):(.+)$/.exec(actor);
  if (!agent) return null;
  const [, harness, sessionId] = agent;
  return `Written by ${harnessLabel(harness)} in ${chatTitle(sessionId) ?? "a chat"}`;
}

export function notesContext({ note, markdown, projectName }: { note: Note; markdown: string; projectName?: string | null }): string {
  const lines = [
    `Open page: ${note.title?.trim() || "Untitled"} (id ${note.id}, seq ${note.seq})`,
    `Kind: ${note.kind} · State: ${note.state} · Project: ${projectName ?? "none"}${note.tags.length ? ` · Tags: ${note.tags.join(", ")}` : ""}`,
    "---",
    clip(markDrawings(markdown), CONTEXT_BODY_CHARS),
  ];
  return lines.join("\n");
}

export function withNotesContext(question: string, context: string): string {
  const text = question.trim();
  if (!context) return text;
  const longest = Math.max(0, ...[...context.matchAll(/`+/g)].map(run => run[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${text}\n\n${fence}${NOTES_CONTEXT_FENCE}\n${context}\n${fence}`;
}

export function splitNotesContext(text: string): { text: string; context: string | null } {
  const opening = [...text.matchAll(new RegExp(`(\`{3,})${NOTES_CONTEXT_FENCE}\n`, "g"))].pop();
  if (!opening || opening.index === undefined) return { text, context: null };
  const fence = opening[1];
  const rest = text.slice(opening.index + opening[0].length);
  const body = rest.endsWith(`\n${fence}`) ? rest.slice(0, -fence.length - 1) : rest.replace(/\n?`{3,}\s*$/, "");
  return { text: text.slice(0, opening.index).trimEnd(), context: body };
}
