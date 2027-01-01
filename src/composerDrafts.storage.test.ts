import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerDrafts, DRAFT_SAVE_MS, DRAFTS_KEY, EMPTY_DRAFT, IMAGE_LOAD_LIMIT_MS, NEW_CHAT_DRAFT, type ComposerDraft } from "./composerDrafts";
import { parseDraftFile } from "./draftFile";
import type { DraftImages } from "./draftImages";
import type { ComposerAttachment } from "./pasteAttachments";

const image = (id: string): ComposerAttachment => ({ id, mediaType: "image/png", dataUri: `data:image/png;base64,${id}` });
const words = (text: string, ...attachments: ComposerAttachment[]): ComposerDraft => ({ text, attachments });

let store: Map<string, string>;
/** The most characters one value may have, like a full disk quota. */
let room: number;

function memoryImages(saved = new Map<string, ComposerAttachment>()): DraftImages & { saved: typeof saved } {
  return {
    saved,
    save: async (key, attachment) => { saved.set(key, attachment); },
    load: async keys => new Map(keys.flatMap(key => saved.has(key) ? [[key, saved.get(key)!] as const] : [])),
    remove: async keys => { for (const key of keys) saved.delete(key); },
    keys: async () => [...saved.keys()],
  };
}

const onDisk = (key = DRAFTS_KEY) => parseDraftFile(store.get(key) ?? null);

beforeEach(() => {
  vi.useFakeTimers();
  store = new Map();
  room = Infinity;
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > room) throw new Error("QuotaExceededError");
      store.set(key, value);
    },
    removeItem: (key: string) => { store.delete(key); },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("saving words", () => {
  it("writes once typing rests, and a restart reads them back", () => {
    const drafts = new ComposerDrafts({});
    drafts.put("a", words("h"));
    drafts.put("a", words("hello"));
    expect(store.size).toBe(0);
    vi.advanceTimersByTime(DRAFT_SAVE_MS);
    expect(new ComposerDrafts({}).peek("a").text).toBe("hello");
  });

  it("writes at once when asked", () => {
    const drafts = new ComposerDrafts({});
    drafts.put("a", { ...words("hello"), replyTo: [{ entryId: "e", excerpt: "Earlier" }] });
    drafts.put(NEW_CHAT_DRAFT, { ...words("new"), newChat: { workspaceId: "w", autoMode: true, cloud: true } });
    drafts.flush();
    const restarted = new ComposerDrafts({});
    expect(restarted.peek("a").replyTo).toEqual([{ entryId: "e", excerpt: "Earlier" }]);
    expect(restarted.peek(NEW_CHAT_DRAFT).newChat).toEqual({ workspaceId: "w", autoMode: true, cloud: true });
  });

  it("forgets a cleared draft and leaves no empty file", () => {
    const drafts = new ComposerDrafts({});
    drafts.put("a", words("sent"));
    drafts.flush();
    drafts.put("a", EMPTY_DRAFT);
    drafts.flush();
    expect(store.size).toBe(0);
  });

  it("writes nothing without storage", () => {
    const drafts = new ComposerDrafts();
    drafts.put("a", words("x"));
    drafts.flush();
    vi.runAllTimers();
    expect(store.size).toBe(0);
  });

  it("never writes a chat that may not be saved, and writes it once it may", () => {
    const drafts = new ComposerDrafts({});
    drafts.maySave = id => id !== "secret";
    drafts.put("secret", words("private"));
    drafts.put("a", words("ordinary"));
    drafts.flush();
    expect([...onDisk().keys()]).toEqual(["a"]);
    expect(drafts.peek("secret").text).toBe("private");
    drafts.maySave = () => true;
    drafts.flush();
    expect(onDisk().get("secret")?.text).toBe("private");
  });

  it("keeps the drafts another window saved", () => {
    const one = new ComposerDrafts({});
    const two = new ComposerDrafts({});
    one.put("a", words("from one"));
    one.flush();
    two.put("b", words("from two"));
    two.flush();
    expect([...onDisk().keys()].sort()).toEqual(["a", "b"]);
  });

  it("keeps each computer's drafts apart", () => {
    const local = new ComposerDrafts({});
    local.put("a", words("here"));
    local.flush();
    const remote = new ComposerDrafts({ machine: "studio" });
    expect(remote.size).toBe(0);
    remote.put("b", words("there"));
    remote.retain(new Set());
    remote.flush();
    expect(new ComposerDrafts({}).peek("a").text).toBe("here");
  });

  it("still forgets a sent draft when there is no room for a new one", () => {
    const drafts = new ComposerDrafts({});
    drafts.put("sent", words("gone"));
    drafts.put("kept", words("kept"));
    drafts.flush();
    room = store.get(DRAFTS_KEY)!.length;
    drafts.put("sent", EMPTY_DRAFT);
    drafts.put("big", words("x".repeat(500)));
    drafts.flush();
    expect([...onDisk().keys()]).toEqual(["kept"]);
    expect(drafts.peek("big").text).toHaveLength(500);
    room = Infinity;
    drafts.flush();
    expect(onDisk().get("big")?.text).toHaveLength(500);
  });

  it("drops the drafts of chats that are gone, but not the new chat's", () => {
    const drafts = new ComposerDrafts({});
    drafts.put("gone", words("x"));
    drafts.put(NEW_CHAT_DRAFT, words("new"));
    drafts.retain(new Set());
    drafts.flush();
    expect([...onDisk().keys()]).toEqual([NEW_CHAT_DRAFT]);
  });
});

describe("the list of drafts", () => {
  it("changes only when a draft appears or goes", () => {
    const drafts = new ComposerDrafts();
    const none = drafts.ids();
    drafts.put("a", words("h"));
    const one = drafts.ids();
    expect(one).not.toBe(none);
    expect([...one]).toEqual(["a"]);
    drafts.put("a", words("he"));
    expect(drafts.ids()).toBe(one);
    drafts.put("a", EMPTY_DRAFT);
    expect(drafts.ids().size).toBe(0);
  });

  it("tells listeners about a change and not about the same draft again", () => {
    const drafts = new ComposerDrafts();
    const heard = vi.fn();
    const stop = drafts.subscribe(heard);
    drafts.put("a", words("h", image("1")));
    drafts.put("a", words("h", image("1")));
    expect(heard).toHaveBeenCalledOnce();
    stop();
    drafts.put("a", EMPTY_DRAFT);
    expect(heard).toHaveBeenCalledOnce();
  });
});

describe("saving images", () => {
  it("brings an image back after a restart, in order", async () => {
    const images = memoryImages();
    const drafts = new ComposerDrafts({ images });
    drafts.put("a", words("", image("2"), image("1")));
    drafts.flush();
    await drafts.imagesSettled();
    const restarted = new ComposerDrafts({ images });
    expect(restarted.awaitsImages).toBe(true);
    await restarted.loadImages();
    expect(restarted.awaitsImages).toBe(false);
    expect(restarted.peek("a").attachments).toEqual([image("2"), image("1")]);
  });

  it("does not write an image again when only the words change", async () => {
    const images = memoryImages();
    const save = vi.spyOn(images, "save");
    const drafts = new ComposerDrafts({ images });
    const pasted = image("1");
    for (const text of ["", "h", "he"]) {
      drafts.put("a", words(text, pasted));
      drafts.flush();
    }
    await drafts.imagesSettled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("removes an image with its draft", async () => {
    const images = memoryImages();
    const drafts = new ComposerDrafts({ images });
    drafts.put("a", words("x", image("1"), image("2")));
    drafts.flush();
    drafts.put("a", words("x", image("2")));
    drafts.flush();
    await drafts.imagesSettled();
    expect([...images.saved.values()]).toEqual([image("2")]);
    drafts.put("a", EMPTY_DRAFT);
    drafts.flush();
    await drafts.imagesSettled();
    expect(images.saved.size).toBe(0);
  });

  it("clears images no draft names, on this computer only", async () => {
    const images = memoryImages(new Map([["|a|1", image("1")], ["studio|a|1", image("1")]]));
    await new ComposerDrafts({ images }).loadImages();
    expect([...images.saved.keys()]).toEqual(["studio|a|1"]);
  });

  it("names the draft whose image could not be saved, until the draft goes", async () => {
    const images = memoryImages();
    images.save = async () => { throw new Error("full"); };
    const drafts = new ComposerDrafts({ images });
    drafts.put("a", words("x", image("1")));
    drafts.flush();
    await drafts.imagesSettled();
    expect([...drafts.withRefusedImages()]).toEqual(["a"]);
    expect(drafts.peek("a").attachments).toHaveLength(1);
    drafts.put("a", EMPTY_DRAFT);
    drafts.flush();
    expect(drafts.withRefusedImages().size).toBe(0);
  });

  it("keeps the image saved when a start cannot read it, even after more typing", async () => {
    const images = memoryImages();
    const drafts = new ComposerDrafts({ images });
    drafts.put("a", words("x", image("1")));
    drafts.flush();
    await drafts.imagesSettled();

    const stuck = new ComposerDrafts({ images: { ...images, load: () => new Promise(() => {}) } });
    const loading = stuck.loadImages();
    await vi.advanceTimersByTimeAsync(IMAGE_LOAD_LIMIT_MS);
    await loading;
    expect(stuck.peek("a").text).toBe("x");
    stuck.put("a", words("x and more"));
    stuck.flush();
    await stuck.imagesSettled();

    const next = new ComposerDrafts({ images });
    await next.loadImages();
    expect(next.peek("a")).toEqual(words("x and more", image("1")));
  });
});
