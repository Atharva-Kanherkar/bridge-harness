// Fuzzing the OTLP decoder, a parser of untrusted bytes (Team Dashboard 18):
// random bytes and mutations of real requests either decode or answer 400 or
// 413, and never throw anything else or run long.

import { describe, expect, it } from "vitest";
import { HttpError } from "../src/http";
import { decodeLogs, decodeMetrics, type Encoding } from "../src/otlp/decode";
import codexExec from "./fixtures/otlp/codex-exec-0.172.0.json";
import { logsJson, logsProtobuf, metricsProtobuf, type Json } from "./otlp-encode";

/** A small seeded generator, so a failure names its case. */
function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function outcome(run: () => unknown): string {
  try {
    run();
    return "decoded";
  } catch (error) {
    if (error instanceof HttpError && (error.status === 400 || error.status === 413)) return String(error.status);
    throw error;
  }
}

function mutate(base: Uint8Array, next: () => number): Uint8Array {
  const bytes = [...base];
  const edits = 1 + Math.floor(next() * 8);
  for (let edit = 0; edit < edits; edit += 1) {
    const at = Math.floor(next() * Math.max(1, bytes.length));
    const choice = next();
    if (choice < 0.4) bytes[at] = Math.floor(next() * 256);
    else if (choice < 0.6) bytes.splice(at, 1);
    else if (choice < 0.8) bytes.splice(at, 0, Math.floor(next() * 256));
    else bytes.length = at;
  }
  return new Uint8Array(bytes);
}

const CASES = 3000;

describe("the OTLP decoder under random input", () => {
  const logs = logsProtobuf(codexExec as Json);
  const json = new TextEncoder().encode(JSON.stringify(codexExec));
  const metrics = metricsProtobuf(5);

  it("answers 400 or 413 for random bytes, never anything else", () => {
    const next = random(1442);
    const seen = new Set<string>();
    for (let index = 0; index < CASES; index += 1) {
      const bytes = new Uint8Array(Math.floor(next() * 512)).map(() => Math.floor(next() * 256));
      for (const encoding of ["protobuf", "json"] as Encoding[]) {
        seen.add(outcome(() => decodeLogs(bytes, encoding)));
        seen.add(outcome(() => decodeMetrics(bytes, encoding)));
      }
    }
    expect(seen.has("400")).toBe(true);
  });

  it("survives mutations of a real request, with no slow case", () => {
    const next = random(18);
    const seen = new Set<string>();
    let slowest = 0;
    const timed = (decode: () => unknown) => {
      const started = Date.now();
      seen.add(outcome(decode));
      slowest = Math.max(slowest, Date.now() - started);
    };
    for (let index = 0; index < CASES; index += 1) {
      timed(() => decodeLogs(mutate(logs, next), "protobuf"));
      timed(() => decodeLogs(mutate(json, next), "json"));
      timed(() => decodeMetrics(mutate(metrics, next), "protobuf"));
    }
    expect(seen).toEqual(new Set(["decoded", "400"]));
    // Every case is linear in its bytes. A per-case bound, not a total, so a loaded machine stays green
    // while one input that blows up still fails.
    expect(slowest).toBeLessThan(2_000);
  }, 120_000);

  it("answers 400 for 500 levels of nested values rather than recursing without end", () => {
    let value: unknown = "leaf";
    for (let depth = 0; depth < 500; depth += 1) value = depth % 2 === 0 ? [value] : { inner: value };
    const request = logsJson({}, [{ name: "x", at: "2026-12-18T10:00:00Z", attributes: { deep: value } }]);
    expect(outcome(() => decodeLogs(logsProtobuf(request), "protobuf"))).toBe("400");
    expect(outcome(() => decodeLogs(new TextEncoder().encode(JSON.stringify(request)), "json"))).toBe("400");
  });
});

