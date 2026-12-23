import { beforeEach, describe, expect, it } from "vitest";
import { adoptWarming, createChatPrefetch, type ChatPrefetch, type HistoryRead } from "./chatPrefetch";
import type { SessionHistoryPage } from "./types";

const page = (id: string) => ({ sessionId: id, entries: [], head: null, revision: "", olderCursor: null, trimmedPayloads: 0 }) as SessionHistoryPage;
const flush = async () => { for (let turn = 0; turn < 40; turn += 1) await Promise.resolve(); };

let calls: string[];
let stored: Array<[string, string | undefined]>;
let skipped: Set<string>;
let digests: Map<string, () => void>;
let histories: Map<string, { land: () => void; fail: () => void }>;
let holdDigests: boolean;
let prefetch: ChatPrefetch;

beforeEach(() => {
  calls = [];
  stored = [];
  skipped = new Set();
  digests = new Map();
  histories = new Map();
  holdDigests = false;
  prefetch = createChatPrefetch({
    skip: id => skipped.has(id),
    digests: id => {
      calls.push(`digest ${id}`);
      const pair = { digest: `${id}:w`, historyDigest: id };
      return holdDigests ? new Promise(resolve => { digests.set(id, () => resolve(pair)); }) : Promise.resolve(pair);
    },
    history: id => {
      calls.push(`history ${id}`);
      return new Promise((resolve, reject) => { histories.set(id, { land: () => resolve(page(id)), fail: () => reject(new Error("locked")) }); });
    },
    store: (id, _page, digest) => { stored.push([id, digest?.historyDigest]); },
  });
});

describe("createChatPrefetch", () => {
  it("keeps the page under the digest read before it", async () => {
    prefetch.want("a");
    await flush();
    expect(calls).toEqual(["digest a", "history a"]);
    histories.get("a")!.land();
    await flush();
    expect(stored).toEqual([["a", "a"]]);
  });

  it("has one read out, and only the newest target waits behind it", async () => {
    for (const id of ["a", "b", "c", "d"]) prefetch.want(id);
    expect(calls).toEqual(["digest a"]);
    // The digest lands after the reader moved on, so a's history is never read.
    await flush();
    expect(calls).toEqual(["digest a", "digest d", "history d"]);
    histories.get("d")!.land();
    await flush();
    expect(stored).toEqual([["d", "d"]]);
  });

  it("does not start the next read until the one out has landed, and drops that one", async () => {
    prefetch.want("a");
    await flush();
    prefetch.want("b");
    await flush();
    expect(calls).toEqual(["digest a", "history a"]);
    histories.get("a")!.land();
    await flush();
    expect(calls).toEqual(["digest a", "history a", "digest b", "history b"]);
    expect(stored).toEqual([]);
  });

  it("drops a waiting target, and a read that is out, when the reader leaves", async () => {
    prefetch.want("a");
    await flush();
    prefetch.want("b");
    prefetch.cancel("b");
    prefetch.cancel("a");
    histories.get("a")!.land();
    await flush();
    expect(calls).toEqual(["digest a", "history a"]);
    expect(stored).toEqual([]);
  });

  it("keeps the result when the reader comes back before it lands", async () => {
    prefetch.want("a");
    await flush();
    prefetch.cancel("a");
    prefetch.want("a");
    histories.get("a")!.land();
    await flush();
    expect(calls).toEqual(["digest a", "history a"]);
    expect(stored).toEqual([["a", "a"]]);
  });

  it("starts over when the reader leaves and comes back while the digest is out", async () => {
    holdDigests = true;
    prefetch.want("a");
    prefetch.cancel("a");
    prefetch.want("a");
    holdDigests = false;
    digests.get("a")!();
    await flush();
    expect(calls).toEqual(["digest a", "digest a", "history a"]);
  });

  it("hands a read that is out to the open with the digest read before it, and does not keep it as warmed", async () => {
    prefetch.want("a");
    await flush();
    const warming = prefetch.take("a");
    expect(warming?.digest).toEqual({ digest: "a:w", historyDigest: "a" });
    histories.get("a")!.land();
    await expect(warming?.read).resolves.toEqual({ page: page("a") });
    await flush();
    expect(calls).toEqual(["digest a", "history a"]);
    expect(stored).toEqual([]);
  });

  it("has nothing to hand over before the history read started", async () => {
    holdDigests = true;
    prefetch.want("a");
    expect(prefetch.take("a")).toBeUndefined();
    digests.get("a")!();
    await flush();
    expect(calls).toEqual(["digest a"]);
  });

  it("drops everything speculative when another chat is opened", async () => {
    prefetch.want("a");
    await flush();
    prefetch.want("b");
    expect(prefetch.take("c")).toBeUndefined();
    histories.get("a")!.land();
    await flush();
    expect(calls).toEqual(["digest a", "history a"]);
    expect(stored).toEqual([]);
  });

  it("keeps nothing from a failed read, and carries on with the next target", async () => {
    prefetch.want("a");
    await flush();
    histories.get("a")!.fail();
    await flush();
    prefetch.want("b");
    await flush();
    histories.get("b")!.land();
    await flush();
    expect(stored).toEqual([["b", "b"]]);
  });

  it("reads nothing for a chat with nothing to warm", async () => {
    skipped.add("a");
    prefetch.want("a");
    await flush();
    expect(calls).toEqual([]);
  });
});

describe("adoptWarming", () => {
  const pair = (historyDigest?: string) => ({ digest: "w", historyDigest });
  const landed = { page: page("warm") };
  const now = { page: page("now") };
  let reads: number;
  const adopt = (read: Awaited<HistoryRead>, before: ReturnType<typeof pair> | undefined, after: ReturnType<typeof pair> | undefined) => {
    reads = 0;
    return adoptWarming({ read: Promise.resolve(read), digest: before }, after, async () => { reads += 1; return now; }, error => error === "missing");
  };

  it("keeps the read while the chat's history has not moved, whatever its workspace did", async () => {
    await expect(adopt(landed, pair("h1"), { digest: "w2", historyDigest: "h1" })).resolves.toBe(landed);
    expect(reads).toBe(0);
  });

  it("reads the current page when the history moved, or either digest is unknown", async () => {
    await expect(adopt(landed, pair("h1"), pair("h2"))).resolves.toBe(now);
    await expect(adopt(landed, undefined, pair("h1"))).resolves.toBe(now);
    await expect(adopt(landed, pair("h1"), undefined)).resolves.toBe(now);
    await expect(adopt(landed, pair(), pair())).resolves.toBe(now);
  });

  it("does not wait for a read it will not use", async () => {
    await expect(adoptWarming({ read: new Promise(() => {}), digest: pair("h1") }, pair("h2"), async () => now, () => false)).resolves.toBe(now);
  });

  it("reads a failed read again once, unless the daemon has no such method", async () => {
    await expect(adopt({ error: "locked" }, pair("h1"), pair("h1"))).resolves.toBe(now);
    expect(reads).toBe(1);
    await expect(adopt({ error: "missing" }, pair("h1"), pair("h1"))).resolves.toEqual({ error: "missing" });
    expect(reads).toBe(0);
  });
});
