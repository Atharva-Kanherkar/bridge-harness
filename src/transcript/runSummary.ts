import { toolCallDisplay } from "../conversation";
import { isToolItem } from "./grouping";
import type { ConversationItem } from "./item";
import type { ToolVerb } from "./toolCall";

/**
 * What a collapsed run says it did, in the order the work reads: commands
 * first, then the files it looked at, then the files it changed. This is the
 * only description of a hundred steps most readers will ever want, so it names
 * them by verb and count rather than by a step total alone.
 */
export function summarizeRun(items: ConversationItem[], live: boolean): string {
  const counts: Record<ToolVerb, number> = { edit: 0, read: 0, run: 0, search: 0, tool: 0 };
  // A web search and a code search share a verb but not a sentence: `rg` in
  // the repo is not "searching the web".
  let web = 0;
  const counted = new Set<string>();
  // "Edited 4 files" names files, not calls: a file edited twice is one file,
  // the way the turn's changes card counts it. A call without a path still
  // counts on its own.
  const files: Partial<Record<ToolVerb, Set<string>>> = { edit: new Set(), read: new Set() };
  for (const item of items) {
    if (!isToolItem(item)) continue;
    const call = toolCallDisplay(item);
    const identity = call.sourceCallId ?? item.identity ?? item.key;
    if (counted.has(identity)) continue;
    counted.add(identity);
    const named = files[call.verb];
    if (named) {
      const file = call.path ? `path:${call.path}` : `call:${identity}`;
      if (named.has(file)) continue;
      named.add(file);
    }
    counts[call.verb] += 1;
    if (call.verb === "search" && call.glyph === "globe") web += 1;
  }
  const code = counts.search - web;
  const noun = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts: string[] = [];
  if (counts.run) parts.push(live ? `running ${noun(counts.run, "command", "commands")}` : `ran ${noun(counts.run, "command", "commands")}`);
  if (counts.read) parts.push(live ? `reading ${noun(counts.read, "file", "files")}` : `read ${noun(counts.read, "file", "files")}`);
  if (counts.edit) parts.push(live ? `editing ${noun(counts.edit, "file", "files")}` : `edited ${noun(counts.edit, "file", "files")}`);
  if (code) parts.push(live ? "searching code" : "searched code");
  if (web) parts.push(live ? "searching the web" : "searched the web");
  if (counts.tool) parts.push(live ? `using ${noun(counts.tool, "tool", "tools")}` : `used ${noun(counts.tool, "tool", "tools")}`);
  if (!parts.length) return live ? "Working" : "Done";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
