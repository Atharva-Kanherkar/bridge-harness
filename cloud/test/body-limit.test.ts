import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../src/http";
import { LIMITS, readJson } from "../src/validate";
import { CLIENT_ID, FakeWorkOS, makeKey, signIn } from "./helpers";

const MIB = 1024 * 1024;

/** A body of `chunks` MiB with no Content-Length, counting how much was pulled. */
function streamedBody(chunks: number) {
  const state = { pulled: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled === chunks) {
        controller.close();
        return;
      }
      state.pulled += 1;
      controller.enqueue(new Uint8Array(MIB).fill(0x20));
    },
  });
  return { stream, state };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("request body limit", () => {
  it("stops reading a body without Content-Length once it passes the limit", async () => {
    const { stream, state } = streamedBody(40);
    const request = new Request("https://cloud.test/v1/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
    });
    expect(request.headers.get("content-length")).toBeNull();
    const error = await readJson(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(413);
    // 8 MiB is the limit: it stops within a chunk or two of it, not at 40.
    expect(state.pulled).toBeLessThanOrEqual(LIMITS.maxBodyBytes / MIB + 2);
  });

  it("refuses a declared Content-Length over the limit without reading", async () => {
    const { stream, state } = streamedBody(40);
    const request = new Request("https://cloud.test/v1/devices", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(40 * MIB) },
      body: stream,
    });
    const error = await readJson(request).catch((caught: unknown) => caught);
    expect((error as HttpError).status).toBe(413);
    expect(state.pulled).toBeLessThanOrEqual(1);
  });

  it("still reads a streamed body under the limit", async () => {
    const text = JSON.stringify({ hello: "world" });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    const request = new Request("https://cloud.test/v1/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
    });
    expect(await readJson(request)).toEqual({ hello: "world" });
  });

  it("answers 413 through the Worker for a streamed push over the limit", async () => {
    const key = await makeKey("kid_body");
    const workos = new FakeWorkOS();
    workos.publish(CLIENT_ID, key);
    workos.install();
    const who = await signIn(key, "user_body_limit", "dev_body_limit_01");
    const { stream } = streamedBody(40);
    const response = await exports.default.fetch(
      new Request(`https://cloud.test/v1/owners/${who.ownerId}/records:push`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${who.token}`,
          "x-bridge-device": who.device,
          "content-type": "application/json",
        },
        body: stream,
      }),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "body_too_large" });
  });
});
