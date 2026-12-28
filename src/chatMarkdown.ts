// A chat as Markdown, for sharing it outside Bridge: what the person and the
// agent said, in order. Tool calls, thinking and approvals stay out; they are
// the agent's work, not the conversation. Pure, so the phone shares it.

import { replyCopyText } from "./replyTo";
import type { ConversationItem } from "./transcript/item";

const SPEAKER: Record<string, string> = { user: "You", assistant: "Agent" };

/** `title` as a heading, then each message under who said it. Empty messages are left out. */
export function chatMarkdown(title: string, items: readonly ConversationItem[], agent = SPEAKER.assistant): string {
  const parts = [`# ${title.trim() || "Chat"}`];
  for (const item of items) {
    if (item.type !== "message") continue;
    const mine = item.role === "user";
    const text = (mine ? replyCopyText(item.text) : item.text).trim();
    if (!text) continue;
    parts.push(`**${mine ? SPEAKER.user : agent}**\n\n${text}`);
  }
  return `${parts.join("\n\n")}\n`;
}
