import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { PURGE_LIMITS, type PurgeQueue, type PurgeResult } from "../src/purge-queue";

let n = 0;
const queue = () => env.PURGE_QUEUE.get(env.PURGE_QUEUE.idFromName(`queue-${++n}`));

/** Drive the queue by hand: record each purge and answer it as told. */
async function withQueue<T>(answer: (tags: string[]) => PurgeResult, run: (q: PurgeQueue, sent: string[][], state: DurableObjectState) => Promise<T>): Promise<T> {
  return runInDurableObject(queue(), async (instance: PurgeQueue, state) => {
    const sent: string[][] = [];
    instance.purger = async (tags) => {
      sent.push(tags);
      return answer(tags);
    };
    return run(instance, sent, state);
  });
}
const ok = (): PurgeResult => ({ success: true, errors: [] });
/** Alarms in the past fire at once, so tests count from an hour ahead. */
const base = () => Date.now() + 3_600_000;

describe("purge queue", () => {
  it("turns 250 tags into batches of at most 100, 12 s apart, then clears its alarm", async () => {
    await withQueue(ok, async (q, sent, state) => {
      const t0 = base();
      await q.enqueue(Array.from({ length: 250 }, (_, i) => `a:art_${String(i).padStart(24, "0")}`), t0);
      expect(await state.storage.getAlarm()).toBe(t0);
      await q.flush(t0);
      const second = await state.storage.getAlarm();
      expect(second).toBe(t0 + PURGE_LIMITS.spacingMs);
      await q.flush(second ?? 0);
      const third = await state.storage.getAlarm();
      expect(third).toBe(t0 + 2 * PURGE_LIMITS.spacingMs);
      await q.flush(third ?? 0);
      expect(sent.map((batch) => batch.length)).toEqual([100, 100, 50]);
      expect(new Set(sent.flat()).size).toBe(250);
      expect(q.pending()).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("drops duplicates and refuses tags the cache would not accept", async () => {
    await withQueue(ok, async (q) => {
      const t = base();
      expect(await q.enqueue(["a:x", "a:x", "pt:1", "has space", "a,b", "", "x".repeat(1025)], t)).toBe(2);
      expect(await q.enqueue(["a:x"], t + 1)).toBe(0);
      expect(q.pending()).toBe(2);
    });
  });

  it("waits out the spacing after a recent flush", async () => {
    await withQueue(ok, async (q, _sent, state) => {
      const t = base();
      await q.enqueue(["a:one"], t);
      await q.flush(t);
      await q.enqueue(["a:two"], t + 1_000);
      expect(await state.storage.getAlarm()).toBe(t + PURGE_LIMITS.spacingMs);
    });
  });

  it("re-queues on a 429 and retries 15 s later, giving up after 60 s", async () => {
    await withQueue(() => ({ success: false, errors: [{ code: 429, message: "rate limited" }] }), async (q, sent, state) => {
      const t = base();
      await q.enqueue(["a:busy"], t);
      await q.flush(t);
      expect(q.pending()).toBe(1);
      expect(await state.storage.getAlarm()).toBe(t + PURGE_LIMITS.retryMs);
      await q.flush(t + 30_000);
      expect(q.pending()).toBe(1);
      const result = await q.flush(t + PURGE_LIMITS.giveUpMs);
      expect(result.dropped).toBe(1);
      expect(q.pending()).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
      expect(sent).toHaveLength(2);
    });
  });

  it("keeps a tag enqueued again while its purge is in flight, and purges it again", async () => {
    let release: ((result: PurgeResult) => void) | undefined;
    const held = new Promise<PurgeResult>((resolve) => {
      release = resolve;
    });
    await runInDurableObject(queue(), async (q: PurgeQueue, state) => {
      const sent: string[][] = [];
      q.purger = async (tags) => {
        sent.push(tags);
        return sent.length === 1 ? held : ok();
      };
      const t = base();
      await q.enqueue(["u:user_x"], t);
      const flushing = q.flush(t);
      // A new revocation for the same tag lands while the first purge is out.
      await q.enqueue(["u:user_x"], t + 1);
      release?.(ok());
      await flushing;
      expect(q.pending()).toBe(1);
      expect(await state.storage.getAlarm()).toBe(t + PURGE_LIMITS.spacingMs);
      await q.flush(t + PURGE_LIMITS.spacingMs);
      expect(sent).toEqual([["u:user_x"], ["u:user_x"]]);
      expect(q.pending()).toBe(0);
    });
  });

  it("counts the give-up from a tag's latest enqueue", async () => {
    await withQueue(ok, async (q, sent) => {
      const t = base();
      await q.enqueue(["a:late"], t);
      await q.enqueue(["a:late"], t + 50_000);
      const result = await q.flush(t + 70_000);
      expect(result.dropped).toBe(0);
      expect(sent).toEqual([["a:late"]]);
    });
  });

  it("treats a thrown purge like a refused one", async () => {
    await withQueue(() => {
      throw new Error("down");
    }, async (q) => {
      const t = base();
      await q.enqueue(["a:x"], t);
      expect((await q.flush(t)).sent).toEqual([]);
      expect(q.pending()).toBe(1);
    });
  });

  it("enqueues through the PublicPages RPC, dropping bad tags", async () => {
    const pages = (await import("cloudflare:workers")).exports.default as unknown as { enqueueTags(tags: string[]): Promise<void> };
    await pages.enqueueTags(["a:rpc", "bad tag"]);
    const stub = env.PURGE_QUEUE.get(env.PURGE_QUEUE.idFromName("global"));
    await runInDurableObject(stub, async (instance: PurgeQueue) => {
      expect(instance.pending()).toBe(1);
    });
  });
});
