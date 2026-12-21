/**
 * A12: the hibernation guard's PurgeQueue half. Once its batches drain through
 * the real alarm, the queue keeps no alarm and goes back to sleep. The static
 * check over its source runs with the cloud tests
 * (`cloud/test/hibernation-guard.test.ts`).
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { PurgeQueue } from "../src/purge-queue";

describe("purge queue goes idle", () => {
  it("drains 150 tags through its alarm in two batches and then holds no alarm", async () => {
    const stub = env.PURGE_QUEUE.get(env.PURGE_QUEUE.idFromName("hibernation-guard"));
    const sent: number[] = [];
    await runInDurableObject(stub, async (queue: PurgeQueue, state) => {
      queue.purger = async (tags) => {
        sent.push(tags.length);
        return { success: true, errors: [] };
      };
      await queue.enqueue(Array.from({ length: 150 }, (_, i) => `a:art_${String(i).padStart(24, "0")}`), Date.now() + 3_600_000);
      // An hour ahead, so the alarm waits for the test instead of firing on its own.
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    let runs = 0;
    while (runs < 10 && (await runDurableObjectAlarm(stub))) runs += 1;
    expect(runs).toBe(2);
    expect(sent).toEqual([100, 50]);
    const idle = await runInDurableObject(stub, async (queue: PurgeQueue, state) => ({ pending: queue.pending(), alarm: await state.storage.getAlarm() }));
    expect(idle).toEqual({ pending: 0, alarm: null });
  });
});
