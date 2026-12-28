import { describe, expect, it } from "vitest";
import { formatReplyPrompt } from "../replyTo";
import { withSnapshot } from "../diskSpace";
import { withNotesContext } from "../notesBrief";
import { keyRuns, userMessageParts } from "./userMessage";

describe("userMessageParts", () => {
  it("takes the reply marker and quote off the person's words", () => {
    const prompt = formatReplyPrompt([{ entryId: "e1", excerpt: "Try cargo-nextest.", cited: true }], "across machines as in?");
    expect(userMessageParts(prompt)).toEqual({
      reply: { entryId: "e1", excerpt: "Try cargo-nextest.", cited: true },
      words: "across machines as in?",
      page: null,
    });
  });

  it("folds a Storage snapshot and a Notes page away from the words", () => {
    expect(userMessageParts(withSnapshot("what can go?", "Disk: 10 GB free"))).toEqual({
      reply: null, words: "what can go?", page: { kind: "storage", body: "Disk: 10 GB free" },
    });
    expect(userMessageParts(withNotesContext("tidy this", "# Page"))).toEqual({
      reply: null, words: "tidy this", page: { kind: "notes", body: "# Page" },
    });
  });

  it("folds a page that rides on a reply", () => {
    const prompt = formatReplyPrompt([{ excerpt: "Done." }], withSnapshot("and now?", "Disk: 1 GB free"));
    const parts = userMessageParts(prompt);
    expect(parts.reply?.excerpt).toBe("Done.");
    expect(parts.words).toBe("and now?");
    expect(parts.page).toEqual({ kind: "storage", body: "Disk: 1 GB free" });
  });

  it("leaves an ordinary message alone", () => {
    expect(userMessageParts("<!-- not ours -->\nhi")).toEqual({ reply: null, words: "<!-- not ours -->\nhi", page: null });
  });
});

describe("keyRuns", () => {
  it("names a saved key and calls a pasted one an API key", () => {
    expect(keyRuns("use [secret:OPENAI_API_KEY] or [secret:sec_9f2]")).toEqual([
      { kind: "text", text: "use " },
      { kind: "key", name: "OPENAI_API_KEY", reference: "OPENAI_API_KEY" },
      { kind: "text", text: " or " },
      { kind: "key", name: "API key", reference: "sec_9f2" },
    ]);
  });
});
