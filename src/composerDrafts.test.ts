import { describe, expect, it, vi } from "vitest";
import { ComposerDrafts, EMPTY_DRAFT, HeldDraft, isEmptyDraft, mergeFailedAttachments, mergeFailedReply, mergeFailedSend, mergeFailedText, restoreFailedTurn, sameReplyTarget, withoutSent, withoutSentAttachments, withoutSentReply, withoutSentText } from "./composerDrafts";
import type { ComposerAttachment } from "./pasteAttachments";

const image = (id: string): ComposerAttachment => ({ id, mediaType: "image/png", dataUri: `data:image/png;base64,${id}` });

describe("mergeFailedText", () => {
  it("returns the failed words into an empty composer", () => {
    expect(mergeFailedText("", "prev")).toBe("prev");
  });

  it("treats a whitespace-only composer as empty", () => {
    expect(mergeFailedText("  \n ", "prev")).toBe("prev");
  });

  it("puts the failed words first, a blank line, then the newer typing", () => {
    expect(mergeFailedText("next", "prev")).toBe("prev\n\nnext");
  });

  it("leaves the composer alone when the failed send had no words", () => {
    expect(mergeFailedText("next", "")).toBe("next");
    expect(mergeFailedText("next", "   ")).toBe("next");
  });
});

describe("mergeFailedAttachments", () => {
  it("puts the failed images first and does not add one twice", () => {
    const merged = mergeFailedAttachments([image("b"), image("a")], [image("a"), image("c")]);
    expect(merged.map(item => item.id)).toEqual(["a", "c", "b"]);
  });

  it("returns the failed images into an empty composer", () => {
    expect(mergeFailedAttachments([], [image("a")]).map(item => item.id)).toEqual(["a"]);
  });
});

describe("mergeFailedSend", () => {
  it("merges words and images together", () => {
    const merged = mergeFailedSend({ text: "next", attachments: [image("b")] }, { text: "prev", attachments: [image("a")] });
    expect(merged.text).toBe("prev\n\nnext");
    expect(merged.attachments.map(item => item.id)).toEqual(["a", "b"]);
  });
});

describe("withoutSentText", () => {
  it("empties a composer that holds exactly the resent words", () => {
    expect(withoutSentText("prev", "prev")).toBe("");
    expect(withoutSentText("  prev \n", "prev")).toBe("");
  });

  it("removes the restored copy ahead of newer typing", () => {
    expect(withoutSentText(mergeFailedText("next", "prev"), "prev")).toBe("next");
  });

  it("finds the restored copy whatever whitespace surrounded the failed words", () => {
    expect(withoutSentText(mergeFailedText("next", "  prev \n"), "prev")).toBe("next");
    expect(withoutSentText(mergeFailedText("next", "prev"), " prev ")).toBe("next");
  });

  it("keeps what was typed after the sent words", () => {
    expect(withoutSentText("$claude review this and the tests", "$claude review this")).toBe("and the tests");
    expect(withoutSentText("  /btw why?\nmore", "/btw why?")).toBe("more");
  });

  it("leaves unrelated typing alone", () => {
    expect(withoutSentText("something else", "prev")).toBe("something else");
    expect(withoutSentText("previous thoughts", "prev")).toBe("previous thoughts");
  });

  it("never empties the composer for an image-only resend", () => {
    expect(withoutSentText("typing", "")).toBe("typing");
  });
});

describe("withoutSentAttachments", () => {
  it("removes only the resent images", () => {
    expect(withoutSentAttachments([image("a"), image("b")], [image("a")]).map(item => item.id)).toEqual(["b"]);
  });
});

describe("withoutSent", () => {
  it("takes the sent words and images and keeps an image pasted since", () => {
    const left = withoutSent({ text: "$claude review this", attachments: [image("late")] }, { text: "$claude review this", attachments: [] });
    expect(left.text).toBe("");
    expect(left.attachments.map(item => item.id)).toEqual(["late"]);
  });
});

describe("restoreFailedTurn", () => {
  const failed = { text: "/rimo-bug-hunt pls use it now.", attachments: [image("shot")] };

  it("fills an empty composer with the failed message and its images", () => {
    expect(restoreFailedTurn(EMPTY_DRAFT, failed)).toEqual(failed);
  });

  it("puts the failed message ahead of what is already typed", () => {
    const next = restoreFailedTurn({ text: "and check staging too", attachments: [image("late")] }, failed);
    expect(next.text).toBe("/rimo-bug-hunt pls use it now.\n\nand check staging too");
    expect(next.attachments.map(item => item.id)).toEqual(["shot", "late"]);
  });

  it("does not paste the message twice when asked twice", () => {
    const once = restoreFailedTurn({ text: "more", attachments: [] }, failed);
    // A second read of the same turn: same words, same image, a fresh id.
    const twice = restoreFailedTurn(once, { ...failed, attachments: [{ ...image("shot"), id: "fresh" }] });
    expect(twice).toEqual(once);
  });
});

describe("ComposerDrafts", () => {
  it("hands a draft back once and then forgets it", () => {
    const drafts = new ComposerDrafts();
    drafts.put("a", { text: "x", attachments: [image("1")] });
    expect(drafts.peek("a").text).toBe("x");
    expect(drafts.take("a")).toEqual({ text: "x", attachments: [image("1")] });
    expect(drafts.take("a")).toBe(EMPTY_DRAFT);
    expect(drafts.size).toBe(0);
  });

  it("does not store an empty draft, and an empty put clears a stored one", () => {
    const drafts = new ComposerDrafts();
    drafts.put("a", { text: "   ", attachments: [] });
    expect(drafts.size).toBe(0);
    drafts.put("a", { text: "x", attachments: [] });
    drafts.put("a", EMPTY_DRAFT);
    expect(drafts.size).toBe(0);
  });

  it("keeps an image-only draft", () => {
    const drafts = new ComposerDrafts();
    drafts.put("a", { text: "", attachments: [image("1")] });
    expect(drafts.take("a").attachments).toHaveLength(1);
  });

  it("drops drafts of chats that no longer exist", () => {
    const drafts = new ComposerDrafts();
    drafts.put("a", { text: "x", attachments: [] });
    drafts.put("b", { text: "y", attachments: [] });
    drafts.retain(new Set(["b"]));
    expect(drafts.peek("a")).toBe(EMPTY_DRAFT);
    expect(drafts.peek("b").text).toBe("y");
  });

  it("reports emptiness by words and images", () => {
    expect(isEmptyDraft(EMPTY_DRAFT)).toBe(true);
    expect(isEmptyDraft({ text: " ", attachments: [] })).toBe(true);
    expect(isEmptyDraft({ text: "", attachments: [image("1")] })).toBe(false);
  });
});

describe("the reply a draft holds", () => {
  const first = { entryId: "e-1", excerpt: "First answer" };
  const second = { entryId: "e-2", excerpt: "Second answer" };

  it("makes a draft worth keeping on its own", () => {
    expect(isEmptyDraft({ text: "", attachments: [], replyTo: first })).toBe(false);
    const drafts = new ComposerDrafts();
    drafts.put("a", { text: "", attachments: [], replyTo: first });
    expect(drafts.take("a")).toEqual({ text: "", attachments: [], replyTo: first });
  });

  it("is consumed by the send that carried it, and a newer one chosen since stays", () => {
    expect(sameReplyTarget(first, { ...first })).toBe(true);
    expect(sameReplyTarget(first, second)).toBe(false);
    expect(sameReplyTarget(undefined, undefined)).toBe(false);
    expect(withoutSentReply(first, first)).toBeUndefined();
    expect(withoutSentReply(second, first)).toBe(second);
    expect(withoutSent({ text: "more", attachments: [], replyTo: first }, { text: "", attachments: [], replyTo: first })).toEqual({ text: "more", attachments: [] });
  });

  it("comes back with a failed send, unless another was chosen while it was in flight", () => {
    expect(mergeFailedReply(undefined, first)).toBe(first);
    expect(mergeFailedReply(second, first)).toBe(second);
    expect(mergeFailedSend(EMPTY_DRAFT, { text: "go", attachments: [], replyTo: first })).toEqual({ text: "go", attachments: [], replyTo: first });
    expect(restoreFailedTurn({ text: "", attachments: [], replyTo: second }, { text: "go", attachments: [], replyTo: first }).replyTo).toBe(second);
  });
});

describe("HeldDraft", () => {
  it("keeps the draft for the next screen that shows it", () => {
    const held = new HeldDraft();
    const first = vi.fn();
    const leave = held.subscribe(first);
    held.update(current => ({ ...current, text: "half a thought", attachments: [image("a")] }));
    leave();
    held.update(current => ({ ...current, text: "half a thought more" }));
    expect(first).toHaveBeenCalledTimes(2);

    const second = vi.fn();
    held.subscribe(second);
    expect(second.mock.calls).toEqual([[{ text: "half a thought more", attachments: [image("a")] }]]);
  });

  it("counts text edits only, an edit away and back included", () => {
    const held = new HeldDraft();
    held.update(current => ({ ...current, attachments: [image("a")] }));
    expect(held.textRevision).toBe(0);
    held.update(current => ({ ...current, text: "a" }));
    held.update(current => ({ ...current, text: "" }));
    expect(held.textRevision).toBe(2);
  });
});
