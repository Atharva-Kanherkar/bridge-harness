import { describe, expect, it } from "vitest";
import { chatMarkdown } from "./chatMarkdown";
import { formatReplyPrompt } from "./replyTo";
import type { ConversationItem } from "./transcript/item";

const item = (key: string, type: ConversationItem["type"], text: string, role?: string): ConversationItem =>
  ({ key, type, role, text, data: {}, eventId: 0, sequence: 0, turn: 1 });

describe("chatMarkdown", () => {
  it("keeps what was said, in order, under who said it", () => {
    const markdown = chatMarkdown("Fix login", [
      item("1", "message", "Why does login fail?", "user"),
      item("2", "reasoning", "thinking", "assistant"),
      item("3", "activity", "ran tests"),
      item("4", "message", "The token **expired**.", "assistant"),
      item("5", "message", "   ", "assistant"),
    ], "Claude");
    expect(markdown).toBe("# Fix login\n\n**You**\n\nWhy does login fail?\n\n**Claude**\n\nThe token **expired**.\n");
  });

  it("writes a reply as its quote, not its hidden marker", () => {
    const prompt = formatReplyPrompt([{ excerpt: "the token expired", cited: true }], "How long does it last?");
    const markdown = chatMarkdown("", [item("1", "message", prompt, "user")]);
    expect(markdown).toBe("# Chat\n\n**You**\n\n> the token expired\n\nHow long does it last?\n");
  });
});
