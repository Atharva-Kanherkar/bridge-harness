import { describe, expect, it } from "vitest";
import { normalizeAgentEvent, normalizeSessionEntry } from "./codec";
import { reduceTranscript } from "./reducer";
import { asWireKind } from "./wire";
import type { TranscriptEvent } from "./events";
import type { AgentEvent, SessionEntry } from "../types";

const OUTCOMES = ["completed", "failed", "timed_out", "cancelled"] as const;

let nextId = 1;

function live(kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent {
  const id = nextId++;
  return {
    id,
    sessionId: "s1",
    sequence: id,
    protocolVersion: 1,
    kind: asWireKind(kind),
    itemId: null,
    role: null,
    status: null,
    title: null,
    text: null,
    data: {},
    providerMeta: {},
    createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

function durable(kind: string, payload: Record<string, unknown>, overrides: Partial<SessionEntry> = {}): SessionEntry {
  const id = nextId++;
  return {
    id: `e${id}`,
    sessionId: "s1",
    parentEntryId: null,
    sequence: id,
    semanticSchemaVersion: 2,
    kind,
    payload,
    providerEventId: null,
    contextVisibility: "eligible",
    tokenEstimate: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

function decodeLive(raw: AgentEvent): TranscriptEvent {
  const event = normalizeAgentEvent(raw);
  expect(event).not.toBeNull();
  return event!;
}

function decodeDurable(entry: SessionEntry): TranscriptEvent {
  const event = normalizeSessionEntry(entry);
  expect(event).not.toBeNull();
  return event!;
}

/** The host turn path's payload. */
function hostPayload(status: string, overrides: Record<string, unknown> = {}) {
  return {
    itemId: "auto-run:run-1",
    role: "system",
    title: status === "completed" ? "Auto run completed" : "Auto run failed",
    status,
    text: status === "failed" ? "adapter exited with status 1" : "The run finished.",
    data: { runId: "run-1", status, source: "host", planId: "p1", previousState: "running", error: status === "failed" ? "adapter exited with status 1" : null, turnId: "t1", ...overrides },
  };
}

function proposed(planId = "p1") {
  return live("auto.plan_proposed", {
    itemId: `auto-plan:${planId}`,
    role: "assistant",
    status: "pending",
    text: "Add toggle",
    data: { planId, summary: "Add toggle", steps: ["Step A"], verificationChecklist: ["Check A"], revision: 1, executionMode: "direct" },
  });
}

function approved(planId = "p1") {
  return live("auto.plan_approved", {
    itemId: `auto-plan:${planId}`,
    role: "assistant",
    status: "approved",
    data: { planId, revision: 1, executionMode: "direct", nonInteractive: true },
  });
}

function outcomeOf(data: Record<string, unknown>) {
  return data.outcome as { status: string; text: string; error?: string; branch?: string; runId?: string } | undefined;
}

describe("auto.run_completed codec", () => {
  it("decodes the host shape from a durable entry", () => {
    const event = decodeDurable(durable("auto.run_completed", hostPayload("failed")));
    expect(event).toMatchObject({
      type: "auto.run_completed",
      status: "failed",
      runId: "run-1",
      planId: "p1",
      title: "Auto run failed",
      text: "adapter exited with status 1",
      error: "adapter exited with status 1",
    });
  });

  it("decodes the host shape from the live stream", () => {
    const event = decodeLive(live("auto.run_completed", { ...hostPayload("completed") }));
    expect(event).toMatchObject({ type: "auto.run_completed", status: "completed", runId: "run-1", planId: "p1", title: "Auto run completed", text: "The run finished." });
    expect(event.type === "auto.run_completed" && event.error).toBeUndefined();
  });

  it("treats a null planId as absent", () => {
    const event = decodeDurable(durable("auto.run_completed", hostPayload("completed", { planId: null })));
    expect(event.type === "auto.run_completed" && event.planId).toBeUndefined();
  });

  it("decodes the sandbox shape with no planId or source, reading branch and PR text", () => {
    const sandbox = {
      itemId: "auto-run:run-9",
      role: "system",
      title: "Auto run completed",
      status: "completed",
      text: "Opened draft PR #12: https://example.test/pr/12",
      data: { type: "auto.run_completed", sessionId: "s1", runId: "run-9", status: "completed", branch: "auto/run-9", reportedBy: "sandbox" },
    };
    for (const event of [decodeDurable(durable("auto.run_completed", sandbox)), decodeLive(live("auto.run_completed", sandbox))]) {
      expect(event).toMatchObject({
        type: "auto.run_completed",
        status: "completed",
        runId: "run-9",
        branch: "auto/run-9",
        text: "Opened draft PR #12: https://example.test/pr/12",
      });
      expect(event.type === "auto.run_completed" && event.planId).toBeUndefined();
    }
  });

  it("falls back to data.status when the event status is missing", () => {
    const event = decodeLive(live("auto.run_completed", { data: { status: "timed_out" } }));
    expect(event).toMatchObject({ type: "auto.run_completed", status: "timed_out", title: "Auto run timed out" });
  });

  it("prefers the event status over data.status", () => {
    const event = decodeLive(live("auto.run_completed", { status: "cancelled", data: { status: "completed" } }));
    expect(event).toMatchObject({ status: "cancelled" });
  });

  it("reads the run id from the item id when data has none", () => {
    const event = decodeLive(live("auto.run_completed", { itemId: "auto-run:from-item", status: "completed" }));
    expect(event).toMatchObject({ runId: "from-item" });
  });

  it("gives each outcome a title and sentence when the producer sends none", () => {
    for (const status of OUTCOMES) {
      const event = decodeLive(live("auto.run_completed", { status }));
      expect(event.type).toBe("auto.run_completed");
      if (event.type !== "auto.run_completed") continue;
      expect(event.status).toBe(status);
      expect(event.title).toMatch(/^Auto run /);
      expect(event.text.length).toBeGreaterThan(0);
    }
  });

  it("treats blank strings as absent", () => {
    const event = decodeLive(live("auto.run_completed", { itemId: "auto-run:x", status: "failed", data: { error: "  ", branch: "", runId: " ", planId: "" } }));
    expect(event).toMatchObject({ runId: "x", text: "The Auto run stopped before it finished." });
    if (event.type !== "auto.run_completed") return;
    expect(event.error).toBeUndefined();
    expect(event.branch).toBeUndefined();
    expect(event.planId).toBeUndefined();
  });

  it("uses the error as the text of a failed run that has no text", () => {
    const event = decodeLive(live("auto.run_completed", { status: "failed", data: { error: "boom" } }));
    expect(event).toMatchObject({ text: "boom", error: "boom" });
  });

  // An unknown status did not provably succeed, so it reads as a failed run
  // rather than disappearing or crashing the transcript.
  it("reads an unknown or missing status as failed", () => {
    for (const raw of [live("auto.run_completed", { status: "exploded" }), live("auto.run_completed", { status: null, data: { status: 42 } }), live("auto.run_completed")]) {
      const event = decodeLive(raw);
      expect(event).toMatchObject({ type: "auto.run_completed", status: "failed", title: "Auto run failed" });
    }
    expect(decodeDurable(durable("auto.run_completed", { status: "verifying" }))).toMatchObject({ status: "failed" });
  });
});

describe("auto.run_completed reducer", () => {
  it.each(OUTCOMES)("attaches a %s outcome to the named approved plan", status => {
    const items = reduceTranscript([proposed(), approved(), live("auto.run_completed", hostPayload(status))].map(decodeLive));
    expect(items).toHaveLength(1);
    expect(items[0].type).toBe("auto-plan");
    expect(items[0].status).toBe("approved");
    expect(outcomeOf(items[0].data)).toMatchObject({ status, runId: "run-1" });
    if (status === "failed") expect(outcomeOf(items[0].data)?.error).toBe("adapter exited with status 1");
    else expect(outcomeOf(items[0].data)?.error).toBeUndefined();
  });

  it("settles the named plan, not the latest one, and keeps its plan data", () => {
    const items = reduceTranscript([
      proposed("p1"), approved("p1"), proposed("p2"), approved("p2"),
      live("auto.run_completed", hostPayload("completed", { planId: "p1" })),
    ].map(decodeLive));
    expect(items).toHaveLength(2);
    expect(outcomeOf(items[0].data)?.status).toBe("completed");
    expect(items[0].data.steps).toEqual(["Step A"]);
    expect(items[0].data.nonInteractive).toBe(true);
    expect(outcomeOf(items[1].data)).toBeUndefined();
  });

  it("settles the latest approved plan when planId is absent", () => {
    const items = reduceTranscript([
      proposed("p1"), approved("p1"), proposed("p2"), approved("p2"),
      live("auto.run_completed", { status: "completed", data: { runId: "r", branch: "auto/r" } }),
    ].map(decodeLive));
    expect(items).toHaveLength(2);
    expect(outcomeOf(items[0].data)).toBeUndefined();
    expect(outcomeOf(items[1].data)).toMatchObject({ status: "completed", branch: "auto/r" });
  });

  it("falls back to the latest approved plan when the named plan is not on this branch", () => {
    const items = reduceTranscript([
      proposed(), approved(),
      live("auto.run_completed", hostPayload("completed", { planId: "elsewhere" })),
    ].map(decodeLive));
    expect(items).toHaveLength(1);
    expect(outcomeOf(items[0].data)?.status).toBe("completed");
  });

  it("does not attach to a pending or superseded plan when planId is absent", () => {
    const items = reduceTranscript([proposed(), live("auto.run_completed", { status: "failed", data: { error: "nope" } })].map(decodeLive));
    expect(items).toHaveLength(2);
    expect(items[0].status).toBe("pending");
    expect(outcomeOf(items[0].data)).toBeUndefined();
    expect(items[1].key).toMatch(/^auto-run:/);
    expect(outcomeOf(items[1].data)).toMatchObject({ status: "failed", error: "nope" });
  });

  it.each(OUTCOMES)("renders a %s run with no plan as a compact run marker", status => {
    const items = reduceTranscript([decodeDurable(durable("auto.run_completed", hostPayload(status, { planId: null })))]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: "auto-run:run-1", type: "auto-plan", status: "approved" });
    expect(items[0].data.revision).toBe(0);
    expect(outcomeOf(items[0].data)?.status).toBe(status);
  });

  it("keys a marker without a run id by sequence", () => {
    const items = reduceTranscript([decodeLive(live("auto.run_completed", { status: "completed", sequence: 77 }))]);
    expect(items[0].key).toBe("auto-run:77");
  });

  it("lets a later outcome replace an earlier one", () => {
    const items = reduceTranscript([
      proposed(), approved(),
      live("auto.run_completed", hostPayload("failed")),
      live("auto.run_completed", hostPayload("completed")),
    ].map(decodeLive));
    expect(outcomeOf(items[0].data)).toMatchObject({ status: "completed" });
    expect(outcomeOf(items[0].data)?.error).toBeUndefined();
  });

  it("merges an async draft PR delivery update into the same runId card without duplicating it", () => {
    const initial = live("auto.run_completed", {
      sequence: 10,
      itemId: "auto-run:run-pr",
      status: "completed",
      text: "The run finished.",
      data: {
        runId: "run-pr",
        status: "completed",
        branch: "auto/feat-x",
        commandsPassed: 4,
        commandsFailed: 0,
      },
    });
    const delivered = live("auto.run_completed", {
      sequence: 11,
      itemId: "auto-run:run-pr",
      status: "completed",
      text: "The run finished.",
      data: {
        runId: "run-pr",
        status: "completed",
        branch: "auto/feat-x",
        commitsAhead: 2,
        prNumber: 99,
        prUrl: "https://github.com/acme/repo/pull/99",
      },
    });
    const items = reduceTranscript([decodeLive(initial), decodeLive(delivered)]);
    expect(items).toHaveLength(1);
    expect(items[0].itemId).toBe("auto-run:run-pr");
    expect(items[0].identity).toBe("auto-run:run-pr");
    expect(outcomeOf(items[0].data)).toMatchObject({
      status: "completed",
      branch: "auto/feat-x",
      commitsAhead: 2,
      prNumber: 99,
      prUrl: "https://github.com/acme/repo/pull/99",
      commandsPassed: 4,
    });
  });

  it("keeps distinct immediate Auto runs as separate compact run markers", () => {
    const first = live("auto.run_completed", hostPayload("completed", { planId: null, runId: "run-a" }));
    const second = live("auto.run_completed", hostPayload("completed", { planId: null, runId: "run-b" }));
    const items = reduceTranscript([decodeLive(first), decodeLive(second)]);
    expect(items).toHaveLength(2);
    expect(items.map(item => item.identity)).toEqual(["auto-run:run-a", "auto-run:run-b"]);
  });

  it("gives live and durable auto-plan and auto-run cards identical cross-projection identities", () => {
    const livePlan = reduceTranscript([decodeLive(proposed("plan-dup"))])[0];
    const durablePlan = reduceTranscript([decodeDurable(durable("auto.plan_proposed", {
      itemId: "auto-plan:plan-dup",
      data: { planId: "plan-dup", summary: "s", steps: [], verificationChecklist: [], revision: 1, executionMode: "direct" },
    }, { id: "entry-99", sequence: 5 }))])[0];
    expect(livePlan.identity).toBe("auto-plan:plan-dup");
    expect(durablePlan.identity).toBe(livePlan.identity);

    const liveRun = reduceTranscript([decodeLive(live("auto.run_completed", hostPayload("completed", { planId: null, runId: "run-dup" })))])[0];
    const durableRun = reduceTranscript([decodeDurable(durable("auto.run_completed", hostPayload("completed", { planId: null, runId: "run-dup" }), { id: "entry-100", sequence: 6 }))])[0];
    expect(liveRun.identity).toBe("auto-run:run-dup");
    expect(durableRun.identity).toBe(liveRun.identity);
  });

  it("leaves a normal chat untouched", () => {
    const events = [
      live("message.completed", { itemId: "u1", role: "user", status: "completed", text: "hi" }),
      live("message.completed", { itemId: "a1", role: "assistant", status: "completed", text: "hello" }),
    ].map(decodeLive);
    const items = reduceTranscript(events);
    expect(items.map(item => item.type)).toEqual(["message", "message"]);
    expect(items.some(item => "outcome" in item.data)).toBe(false);
  });
});

/* ── Randomized payloads ─────────────────────────────────────────────── */

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function arbitrary(random: () => number, depth = 0): unknown {
  const pick = Math.floor(random() * (depth > 2 ? 7 : 9));
  switch (pick) {
    case 0: return null;
    case 1: return undefined;
    case 2: return random() > 0.5;
    case 3: return Math.floor(random() * 2000) - 1000;
    case 4: return [Number.NaN, Infinity, -0][Math.floor(random() * 3)];
    case 5: return ["", " ", "completed", "failed", "timed_out", "cancelled", "running", "toString", "__proto__", "auto-run:", "p1"][Math.floor(random() * 11)];
    case 6: return `s${Math.floor(random() * 1e6).toString(36)}`;
    case 7: return Array.from({ length: Math.floor(random() * 4) }, () => arbitrary(random, depth + 1));
    default: {
      const keys = ["status", "planId", "runId", "error", "branch", "text", "title", "source", "type", "summary", "data"];
      const out: Record<string, unknown> = {};
      for (const key of keys) if (random() > 0.5) out[key] = arbitrary(random, depth + 1);
      return out;
    }
  }
}

describe("auto.run_completed randomized payloads", () => {
  it("never throws and only lets a known outcome reach the transcript", () => {
    const random = mulberry32(0x5eed1399);
    const valid = new Set<string>(OUTCOMES);
    for (let round = 0; round < 500; round += 1) {
      const events: TranscriptEvent[] = [];
      if (random() > 0.5) events.push(decodeLive(proposed()));
      if (random() > 0.5) events.push(decodeLive(approved()));
      const asText = (value: unknown) => (typeof value === "string" ? value : null);
      const data = arbitrary(random);
      const raw = live("auto.run_completed", {
        status: asText(arbitrary(random)),
        itemId: asText(arbitrary(random)),
        title: asText(arbitrary(random)),
        text: asText(arbitrary(random)),
        data: (data && typeof data === "object" && !Array.isArray(data) ? data : {}) as Record<string, unknown>,
      });
      const fromLive = normalizeAgentEvent(raw);
      const fromDurable = normalizeSessionEntry(durable("auto.run_completed", { status: arbitrary(random), itemId: arbitrary(random), text: arbitrary(random), title: arbitrary(random), data }));
      for (const event of [fromLive, fromDurable]) {
        expect(event?.type).toBe("auto.run_completed");
        if (event?.type !== "auto.run_completed") continue;
        expect(valid.has(event.status)).toBe(true);
        expect(typeof event.text).toBe("string");
        expect(typeof event.title).toBe("string");
        events.push(event);
      }
      const items = reduceTranscript(events);
      for (const item of items) {
        const outcome = outcomeOf(item.data);
        if (outcome) expect(valid.has(outcome.status)).toBe(true);
      }
      expect(items.some(item => outcomeOf(item.data))).toBe(true);
    }
  });
});
