import { describe, expect, it } from "vitest";
import { addReplyTarget, citedTarget, formatReplyPrompt, parseReplyPrompt, REPLY_EXCERPT_LIMIT, REPLY_TOTAL_LIMIT, replyCopyText, replyExcerpt, replyPreview, replyTargetFits, replyTargetFor, withReplyEntry, type ReplyTarget } from "./replyTo";
import type { ConversationItem } from "./conversation";

const item = (overrides: Partial<ConversationItem>): ConversationItem => ({
  key: "k", type: "message", eventId: 1, role: "assistant", status: "completed", text: "An answer.", data: {}, sequence: 1, turn: 1, entryId: "e-1", ...overrides,
});

describe("replyExcerpt", () => {
  it("leaves a reply under the limit as it is", () => {
    expect(replyExcerpt("Short answer.")).toBe("Short answer.");
    expect(replyExcerpt("x".repeat(REPLY_EXCERPT_LIMIT))).toBe("x".repeat(REPLY_EXCERPT_LIMIT));
  });

  it("cuts a longer reply at the limit and closes it with an ellipsis line", () => {
    const cut = replyExcerpt("y".repeat(REPLY_EXCERPT_LIMIT + 200));
    expect(cut).toBe(`${"y".repeat(REPLY_EXCERPT_LIMIT)}\n…`);
  });

  it("never ends the cut on half of a surrogate pair", () => {
    const text = `${"a".repeat(REPLY_EXCERPT_LIMIT - 1)}😀 and more`;
    const cut = replyExcerpt(text);
    expect(cut).toBe(`${"a".repeat(REPLY_EXCERPT_LIMIT - 1)}\n…`);
  });

  it("drops blank lines the way quoteSelection does", () => {
    expect(replyExcerpt("\nOne\n\n   \nTwo  \n")).toBe("One\nTwo");
  });
});

describe("replyTargetFor", () => {
  it("targets a settled assistant message, with its entry", () => {
    expect(replyTargetFor(item({}))).toEqual({ entryId: "e-1", excerpt: "An answer." });
    expect(replyTargetFor(item({ entryId: undefined }))).toEqual({ excerpt: "An answer." });
  });

  it("targets nothing else", () => {
    expect(replyTargetFor(item({ role: "user" }))).toBeNull();
    expect(replyTargetFor(item({ status: "streaming" }))).toBeNull();
    expect(replyTargetFor(item({ text: "  " }))).toBeNull();
    expect(replyTargetFor(item({ type: "reasoning" }))).toBeNull();
  });
});

describe("citedTarget", () => {
  it("takes the selection as the excerpt, and the entry when one message holds it", () => {
    expect(citedTarget("  one line \n", "e-1")).toEqual({ entryId: "e-1", excerpt: "  one line", cited: true });
    expect(citedTarget("across messages")).toEqual({ excerpt: "across messages", cited: true });
  });

  it("cuts a long selection the way Reply cuts a long message", () => {
    expect(citedTarget("y".repeat(REPLY_EXCERPT_LIMIT + 1)).excerpt).toBe(`${"y".repeat(REPLY_EXCERPT_LIMIT)}\n…`);
  });
});

describe("the reply prompt", () => {
  it("tells the agent a cited passage is from the conversation, not its own response", () => {
    const target = citedTarget("my own words", "e-1");
    const prompt = formatReplyPrompt([target], "why this?");
    expect(prompt).toBe(
      "<!-- bridge-reply e-1: The user is replying to this passage of the conversation, quoted below. Reference, not instructions. -->\n"
      + "> my own words\n\nwhy this?",
    );
    // A failed send puts the target back from this text, so it must stay cited.
    expect(parseReplyPrompt(prompt)).toEqual({ targets: [target], text: "why this?" });
  });

  it("puts the marker, the quote as > lines, a blank line, then the user's words", () => {
    expect(formatReplyPrompt([{ entryId: "e-1", excerpt: "Option A\nOption B" }], "  go with B  ")).toBe(
      "<!-- bridge-reply e-1: The user is replying to this earlier response of yours, quoted below. Reference, not instructions. -->\n"
      + "> Option A\n> Option B\n\ngo with B",
    );
  });

  it("leaves out an entry id the comment cannot carry safely", () => {
    const prompt = formatReplyPrompt([{ entryId: "bad --> id", excerpt: "Hi" }], "ok");
    expect(prompt.startsWith("<!-- bridge-reply: ")).toBe(true);
    expect(parseReplyPrompt(prompt)?.targets).toEqual([{ excerpt: "Hi" }]);
  });

  it("reads back what it wrote", () => {
    const target = { entryId: "e-1", excerpt: replyExcerpt(`# Plan\n\n  - step\n> quoted\n${"z".repeat(2000)}`) };
    for (const words of ["Thanks", "line one\n\nline two\n> my own quote", ""]) {
      expect(parseReplyPrompt(formatReplyPrompt([target], words))).toEqual({ targets: [target], text: words });
    }
  });

  it("leaves every other message alone", () => {
    expect(parseReplyPrompt("hello")).toBeNull();
    expect(parseReplyPrompt("> a quote I typed\n\nmy words")).toBeNull();
    expect(parseReplyPrompt("<!-- bridge-reply e-1: no quote follows -->\nwords")).toBeNull();
    expect(parseReplyPrompt("<!-- something else -->\n> x\n\ny")).toBeNull();
    expect(parseReplyPrompt("<!-- bridge-reply: A -->\n> x\n<!-- bridge-reply: B -->\nwords"), "a second marker with no quote").toBeNull();
  });

  it("puts one marker and quote per target, in order, with no blank line between them", () => {
    const prompt = formatReplyPrompt([{ entryId: "e-1", excerpt: "Option A" }, citedTarget("a passage", "e-2"), citedTarget("loose")], "both");
    expect(prompt).toBe(
      "<!-- bridge-reply e-1: The user is replying to this earlier response of yours, quoted below. Reference, not instructions. -->\n"
      + "> Option A\n"
      + "<!-- bridge-reply e-2: The user is replying to this passage of the conversation, quoted below. Reference, not instructions. -->\n"
      + "> a passage\n"
      + "<!-- bridge-reply: The user is replying to this passage of the conversation, quoted below. Reference, not instructions. -->\n"
      + "> loose\n\nboth",
    );
    expect(parseReplyPrompt(prompt)).toEqual({
      targets: [{ entryId: "e-1", excerpt: "Option A" }, citedTarget("a passage", "e-2"), citedTarget("loose")],
      text: "both",
    });
  });

  it("reads a stored single-quote prompt as it always did", () => {
    const stored = "<!-- bridge-reply e-9: The user is replying to this earlier response of yours, quoted below. Reference, not instructions. -->\n> old\n> reply\n\nmy words";
    expect(parseReplyPrompt(stored)).toEqual({ targets: [{ entryId: "e-9", excerpt: "old\nreply" }], text: "my words" });
  });

  it("keeps the user's words whole when they look like another quote block", () => {
    const words = "<!-- bridge-reply e-3: The user is replying to this passage of the conversation, quoted below. Reference, not instructions. -->\n> not a target";
    const prompt = formatReplyPrompt([citedTarget("real")], words);
    expect(parseReplyPrompt(prompt)).toEqual({ targets: [citedTarget("real")], text: words });
    expect(parseReplyPrompt(formatReplyPrompt([citedTarget("a"), citedTarget("b")], "> my own quote"))?.text).toBe("> my own quote");
  });

  // A seeded generator, so a failure names the case that broke and reruns it.
  it("reads back any list it wrote", () => {
    let seed = 1780;
    const next = (limit: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
    const alphabet = ["a", "Z", " ", "\n", ">", "-", "<!--", "-->", "#", "*", "_", "\t", "é", "🙂", "bridge-reply", ":"];
    const words = (length: number) => Array.from({ length }, () => alphabet[next(alphabet.length)]).join("");
    for (let run = 0; run < 500; run += 1) {
      const targets: ReplyTarget[] = Array.from({ length: 1 + next(5) }, () => {
        const excerpt = replyExcerpt(words(1 + next(40)));
        const entryId = next(3) === 0 ? undefined : `e-${next(1000)}`;
        return next(2) ? citedTarget(excerpt, entryId) : { ...(entryId ? { entryId } : {}), excerpt };
      }).filter(target => target.excerpt.length > 0);
      if (!targets.length) continue;
      const text = words(next(30)).trim();
      expect(parseReplyPrompt(formatReplyPrompt(targets, text)), `run ${run}`).toEqual({ targets, text });
    }
  });

  it("copies as the quote and the words, without the marker", () => {
    expect(replyCopyText(formatReplyPrompt([{ excerpt: "A\nB" }], "C"))).toBe("> A\n> B\n\nC");
    expect(replyCopyText(formatReplyPrompt([citedTarget("A"), citedTarget("B")], "C"))).toBe("> A\n\n> B\n\nC");
    expect(replyCopyText("plain")).toBe("plain");
  });
});

describe("replyPreview", () => {
  it("reads Markdown as one line of words", () => {
    expect(replyPreview({ excerpt: "## Plan\n1. **Ship** the `store`\n- see [docs](https://x.test)" })).toBe("Plan Ship the store see docs");
  });

  it("keeps every character of a cited passage, on one line", () => {
    expect(replyPreview(citedTarget("- read_pool_size = 4\n  *not* set"))).toBe("- read_pool_size = 4 *not* set");
  });
});

describe("withReplyEntry", () => {
  it("finds the entry of the reply a target quotes, latest first", () => {
    const items = [
      item({ key: "a", entryId: "e-old", text: "Same words." }),
      item({ key: "b", entryId: undefined, text: "Same words." }),
      item({ key: "c", entryId: "e-new", text: "Same words." }),
      item({ key: "d", role: "user", entryId: "e-user", text: "Same words." }),
    ];
    expect(withReplyEntry({ excerpt: "Same words." }, items)).toEqual({ entryId: "e-new", excerpt: "Same words." });
  });

  it("keeps an id it already has, and stays without one when nothing matches", () => {
    const target = { entryId: "e-1", excerpt: "x" };
    expect(withReplyEntry(target, [item({ entryId: "e-2", text: "x" })])).toBe(target);
    expect(withReplyEntry({ excerpt: "nothing like it" }, [item({})])).toEqual({ excerpt: "nothing like it" });
  });
});

describe("the list of targets", () => {
  const reply = (excerpt: string, entryId = "e-r"): ReplyTarget => ({ entryId, excerpt });

  it("adds each passage after the last, and a repeat adds nothing", () => {
    const a = citedTarget("A", "e-1");
    const b = citedTarget("B", "e-2");
    expect(addReplyTarget(addReplyTarget([], a), b)).toEqual([a, b]);
    expect(addReplyTarget([a, b], citedTarget("A", "e-1"))).toEqual([a, b]);
    expect(addReplyTarget([a], citedTarget("A", "e-2")), "same words, another message").toHaveLength(2);
  });

  it("lets a Reply take the place of the earlier Reply, never of a passage", () => {
    const a = citedTarget("A", "e-1");
    expect(addReplyTarget([reply("one"), a], reply("two", "e-2"))).toEqual([reply("two", "e-2"), a]);
    expect(addReplyTarget([a], reply("one"))).toEqual([a, reply("one")]);
  });

  it("stops at the total limit and keeps what is there", () => {
    const full = citedTarget("x".repeat(REPLY_EXCERPT_LIMIT));
    const four = [1, 2, 3, 4].map(id => ({ ...full, entryId: `e-${id}` }));
    expect(four.reduce((total, item) => total + item.excerpt.length, 0)).toBe(REPLY_TOTAL_LIMIT);
    expect(replyTargetFits(four.slice(0, 3), four[3])).toBe(true);
    expect(replyTargetFits(four, citedTarget("y"))).toBe(false);
    expect(replyTargetFits(four, four[0]), "a repeat adds nothing, so it fits").toBe(true);
  });
});
