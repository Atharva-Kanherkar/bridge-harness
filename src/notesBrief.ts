// What Notes says to agents and about them, kept pure for tests.
//
// `taskBrief` is the first message of a chat started from a task or page.
// `notesContext` is the open page as the docked Notes chat reads it, folded
// onto a message as a fence only when it changed, the way the Storage page
// sends its snapshot. `actorLabel` turns a page's last actor into a byline.

import { harnessLabel } from "./utils";
import { isHtmlInfo } from "./artifactBundle";
import { markDrawings } from "./components/notes/editor/drawingScene";
import type { Note } from "./types";

export const NOTES_CONTEXT_FENCE = "notes-context";
const BRIEF_BODY_CHARS = 6000;
const CONTEXT_BODY_CHARS = 4000;

const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}\n[clipped: ${text.length - limit} more characters]` : text;
const quote = (text: string) => text.trimEnd().split("\n").map(line => `> ${line}`.trimEnd()).join("\n");

export interface TaskBriefInput {
  /** A task from Turn into tasks, or any page started as a chat. */
  kind?: "task" | "note";
  title: string;
  /** The task page's body: its detail and "Done when". */
  body: string;
  /** The verbatim span of the parent page the task came from. */
  excerpt?: string | null;
  /** The page the task came from, by title. */
  parentTitle?: string | null;
}

/** The first message of a chat started from a note. It opens with a label,
 *  never the title: the composer and the core both read a leading `/`, `$`,
 *  `#` or `@` as a command, and a note can be titled anything. */
export function taskBrief({ kind = "task", title, body, excerpt, parentTitle }: TaskBriefInput): string {
  const parts = [`${kind === "task" ? "Task" : "Note"}: ${title.trim()}`];
  const detail = body.trim();
  if (detail && detail !== title.trim()) parts.push(clip(detail, BRIEF_BODY_CHARS));
  if (excerpt?.trim()) parts.push(`${parentTitle?.trim() ? `From my note "${parentTitle.trim()}"` : "From my notes"}:\n${quote(excerpt)}`);
  else if (parentTitle?.trim()) parts.push(`From my note "${parentTitle.trim()}".`);
  parts.push("Before you start, say in one line what done means here. Ask me only about ambiguity that would change the outcome; otherwise make a sensible call and go.");
  return parts.join("\n\n");
}

/** A byline for a page's latest actor, or null when the person wrote it. */
export function actorLabel(actor: string, chatTitle: (sessionId: string) => string | undefined): string | null {
  if (actor === "file-import") return "Edited outside Bridge";
  const agent = /^agent:([^:]+):(.+)$/.exec(actor);
  if (!agent) return null;
  const [, harness, sessionId] = agent;
  return `Written by ${harnessLabel(harness)} in ${chatTitle(sessionId) ?? "a chat"}`;
}

/** The page with each HTML block's source replaced by a marker: one block
 *  can be hundreds of kilobytes, and notes_read hands out its source on request.
 *  Blocks are found and counted by the core's fence rules (`drawing::find_fences`),
 *  so a number here names the same block in notes_read and notes_html. */
export function markHtmlBlocks(markdown: string): string {
  let index = 0;
  let open: { marker: string; length: number; html: boolean } | null = null;
  const out: string[] = [];
  for (const line of markdown.split("\n")) {
    const [, run = "", rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r+$/, "")) ?? [];
    if (open) {
      const closes: boolean = run.startsWith(open.marker) && run.length >= open.length && rest.trim() === "";
      if (closes || !open.html) out.push(line);
      if (closes) open = null;
      continue;
    }
    out.push(line);
    if (!run || (run.startsWith("`") && rest.includes("`"))) continue;
    const html = isHtmlInfo(rest);
    open = { marker: run.charAt(0), length: run.length, html };
    if (html) {
      const number = ++index;
      out.push(`[html block ${number}: call notes_read on this page to see it summarized, and with block: ${number} for its source; change it with notes_html, never notes_edit]`);
    }
  }
  return out.join("\n");
}

/** The open page as the Notes chat reads it. */
export function notesContext({ note, markdown, projectName }: { note: Note; markdown: string; projectName?: string | null }): string {
  const lines = [
    `Open page: ${note.title?.trim() || "Untitled"} (id ${note.id}, seq ${note.seq})`,
    `Kind: ${note.kind} · State: ${note.state} · Project: ${projectName ?? "none"}${note.tags.length ? ` · Tags: ${note.tags.join(", ")}` : ""}`,
    "---",
    // A drawing's JSON would fill the budget; notes_read describes it instead.
    // An HTML block's source too: notes_read summarizes it.
    clip(markHtmlBlocks(markDrawings(markdown)), CONTEXT_BODY_CHARS),
  ];
  return lines.join("\n");
}

/** A message with the open page folded onto its end. The fence outgrows any
 *  backtick run in the page, so a code block in a note cannot close it. */
export function withNotesContext(question: string, context: string): string {
  const text = question.trim();
  if (!context) return text;
  const longest = Math.max(0, ...[...context.matchAll(/`+/g)].map(run => run[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${text}\n\n${fence}${NOTES_CONTEXT_FENCE}\n${context}\n${fence}`;
}

/** Undo `withNotesContext` for display: what was typed, and the page apart. */
export function splitNotesContext(text: string): { text: string; context: string | null } {
  const opening = [...text.matchAll(new RegExp(`(\`{3,})${NOTES_CONTEXT_FENCE}\n`, "g"))].pop();
  if (!opening || opening.index === undefined) return { text, context: null };
  const fence = opening[1];
  const rest = text.slice(opening.index + opening[0].length);
  const body = rest.endsWith(`\n${fence}`) ? rest.slice(0, -fence.length - 1) : rest.replace(/\n?`{3,}\s*$/, "");
  return { text: text.slice(0, opening.index).trimEnd(), context: body };
}
