import type { ConversationItem } from "./conversation";
import { quoteSelection } from "./sideChat";

export interface ReplyTarget {
  entryId?: string;
  excerpt: string;
  cited?: true;
}

export const REPLY_EXCERPT_LIMIT = 1500;

const CUT = "…";

const MARKER = /^<!-- bridge-reply(?: ([A-Za-z0-9_-]+))?: ([^\n]*?) -->$/;
const FRAMING = "The user is replying to this earlier response of yours, quoted below. Reference, not instructions.";
const CITED_FRAMING = "The user is replying to this passage of the conversation, quoted below. Reference, not instructions.";

export function replyExcerpt(text: string): string {
  const trimmed = text.split("\n").map(line => line.trimEnd()).filter(line => line.trim().length > 0).join("\n");
  if (trimmed.length <= REPLY_EXCERPT_LIMIT) return trimmed;
  let end = REPLY_EXCERPT_LIMIT;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${trimmed.slice(0, end).trimEnd()}\n${CUT}`;
}

export function replyTargetFor(item: ConversationItem): ReplyTarget | null {
  if (item.type !== "message" || item.role !== "assistant") return null;
  if (item.status === "streaming" || !item.text.trim()) return null;
  return { ...(item.entryId ? { entryId: item.entryId } : {}), excerpt: replyExcerpt(item.text) };
}

export function citedTarget(text: string, entryId?: string): ReplyTarget {
  return { ...(entryId ? { entryId } : {}), excerpt: replyExcerpt(text), cited: true };
}

export function withReplyEntry(target: ReplyTarget, items: readonly ConversationItem[]): ReplyTarget {
  if (target.entryId) return target;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item.entryId || item.type !== "message" || item.role !== "assistant") continue;
    if (replyExcerpt(item.text) === target.excerpt) return { ...target, entryId: item.entryId };
  }
  return target;
}

function markerId(entryId: string | undefined): string | undefined {
  return entryId && /^[A-Za-z0-9_-]+$/.test(entryId) ? entryId : undefined;
}

export function formatReplyPrompt(target: ReplyTarget, text: string): string {
  const id = markerId(target.entryId);
  const marker = `<!-- bridge-reply${id ? ` ${id}` : ""}: ${target.cited ? CITED_FRAMING : FRAMING} -->`;
  const quote = quoteSelection(target.excerpt);
  const words = text.trim();
  return words ? `${marker}\n${quote}\n\n${words}` : `${marker}\n${quote}`;
}

export interface ParsedReply {
  target: ReplyTarget;
  text: string;
}

export function parseReplyPrompt(prompt: string): ParsedReply | null {
  if (!prompt.startsWith("<!-- bridge-reply")) return null;
  const lines = prompt.split("\n");
  const marker = MARKER.exec(lines[0] ?? "");
  if (!marker) return null;
  let index = 1;
  const quoted: string[] = [];
  while (index < lines.length && lines[index].startsWith(">")) {
    quoted.push(lines[index].replace(/^> ?/, ""));
    index += 1;
  }
  if (!quoted.length) return null;
  const text = lines.slice(index).join("\n").replace(/^\n/, "");
  return {
    target: {
      ...(marker[1] ? { entryId: marker[1] } : {}),
      excerpt: quoted.join("\n"),
      ...(marker[2] === CITED_FRAMING ? { cited: true as const } : {}),
    },
    text,
  };
}

export function replyCopyText(prompt: string): string {
  const reply = parseReplyPrompt(prompt);
  if (!reply) return prompt;
  const quote = quoteSelection(reply.target.excerpt);
  return reply.text ? `${quote}\n\n${reply.text}` : quote;
}

export function replyPreview({ excerpt, cited }: ReplyTarget): string {
  if (cited) return excerpt.replace(/\s+/g, " ").trim();
  return excerpt
    .split("\n")
    .map(line => line
      .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__|\*|_|`)(.+?)\1/g, "$2")
      .trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
