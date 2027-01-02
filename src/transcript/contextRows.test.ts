import { describe, expect, it } from "vitest";
import { projectSessionConversation, reduceConversation } from "../conversation";
import type { AgentEvent, SessionEntry } from "../types";
import { composeTranscript } from "./compose";

type Row = [kind: string, payload: Record<string, unknown>, id?: string];

const stored = (rows: Row[]): SessionEntry[] => rows.map(([kind, payload, id], index) => ({
  id: id ?? `e${index + 1}`, sessionId: "s", parentEntryId: index === 0 ? null : rows[index - 1][2] ?? `e${index}`, sequence: index + 1,
  semanticSchemaVersion: 2, kind, payload, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
}));
const replay = (rows: Row[]): AgentEvent[] => rows.map(([kind, payload, id], index) => ({
  id: index + 1, sessionId: "s", sequence: index + 1, protocol: "bridge.v1", kind, itemId: payload.itemId as string | undefined,
  title: payload.title as string | undefined, status: payload.status as string | undefined, text: payload.text as string | undefined, role: payload.role as string | undefined,
  data: (payload.data as Record<string, unknown>) ?? payload, providerMeta: { bridgeEntryId: id ?? `e${index + 1}` }, createdAt: "now",
}) as unknown as AgentEvent);

/** The chat as the forest holds it, as the stream replays it, and as both at once: always one reading. */
function rows(chat: Row[]) {
  const entries = stored(chat);
  const durable = projectSessionConversation(entries, entries.at(-1)!.id);
  const live = reduceConversation(replay(chat));
  const read = (items: ReturnType<typeof composeTranscript>) => items.map(item => ({
    type: item.type, title: item.title, ...(item.note ? { note: item.note } : {}), ...(item.status === "failed" ? { failed: true } : {}),
  }));
  const shown = read(composeTranscript(durable, live));
  expect(read(composeTranscript(durable, []))).toEqual(shown);
  expect(read(composeTranscript([], live))).toEqual(shown);
  return shown;
}

const ask = (text: string): Row => ["user.message", { role: "user", text, itemId: text }];
const switched = (itemId = "model-change-1"): Row => ["session.model_changed", { title: "Chat model changed", itemId, data: { harness: "claude", model: "opus", freshProviderSession: true } }];
const requested = (reason: string): Row => ["compaction.requested", { reason, attempt: 0 }];
const boundary = (reason: string, retained: string): Row[] => [
  ["checkpoint", { summary: "We built the store.", reason, firstRetainedEntryId: retained }],
  ["compaction", { summary: "We built the store.", reason, firstRetainedEntryId: retained }],
  ["branch.summary", { summary: "Compaction boundary; subsequent entries are retained" }, retained],
];
const failed = (extra: Record<string, unknown>): Row => ["compaction.failed", { reason: "provider went away", message: "It did not finish.", retryable: true, ...extra }];
const SAVED = { type: "compaction", title: "Summary saved" };
const PROMPT = { type: "message", title: undefined };
const SWITCH = { type: "model-change", title: "Chat model changed" };

describe("a compaction", () => {
  it("is one row, however many entries it wrote", () => {
    expect(rows([ask("Go"), requested("manual"), ...boundary("manual", "kept")])).toEqual([PROMPT, SAVED]);
  });

  it("is one row each time it happens", () => {
    expect(rows([ask("Go"), requested("manual"), ...boundary("manual", "k1"), ask("More"), requested("context_pressure"), ...boundary("context_pressure", "k2")]))
      .toEqual([PROMPT, SAVED, PROMPT, SAVED]);
  });

  it("draws nothing while it runs", () => {
    expect(rows([ask("Go"), requested("manual")])).toEqual([PROMPT]);
  });

  it("leaves a branch summary that is not its boundary alone", () => {
    expect(rows([ask("Go"), ["branch.summary", { summary: "Tried nextest." }], ...boundary("manual", "kept")]))
      .toEqual([PROMPT, { type: "branch-summary", title: "Branch summary" }, SAVED]);
  });
});

describe("a compaction that failed", () => {
  const FAILED = { type: "compaction", title: "Compaction failed", failed: true };

  it("is shown to the person who asked for it", () => {
    expect(rows([ask("Go"), requested("manual"), failed({ trigger: "manual" })])).toEqual([PROMPT, FAILED]);
    expect(rows([ask("Go"), requested("manual"), failed({})]), "an older chat's failure names no trigger").toEqual([PROMPT, FAILED]);
  });

  it("is not their problem when Bridge started it, or when they stopped it", () => {
    expect(rows([ask("Go"), requested("context_pressure"), failed({ trigger: "context_pressure" })])).toEqual([PROMPT]);
    expect(rows([ask("Go"), requested("manual"), failed({ trigger: "manual", failureKind: "stopped", retryable: false })])).toEqual([PROMPT]);
    expect(rows([ask("Go"), failed({})]), "nothing says who asked").toEqual([PROMPT]);
  });

  it("is over once a later one is asked for or finishes", () => {
    const first: Row[] = [ask("Go"), requested("manual"), failed({ trigger: "manual" })];
    expect(rows([...first, requested("manual")])).toEqual([PROMPT]);
    expect(rows([...first, requested("manual"), ...boundary("manual", "kept")])).toEqual([PROMPT, SAVED]);
    expect(rows([...first, ["context.compacted", { data: { harness: "claude" } }]])).toEqual([PROMPT, { type: "context-compacted", title: "Context compacted" }]);
    expect(rows([...first, requested("manual"), failed({ trigger: "manual" })])).toEqual([PROMPT, FAILED]);
  });

  it("is not answered by a switch's note", () => {
    expect(rows([ask("Go"), requested("manual"), failed({ trigger: "manual" }), switched(), ["checkpoint", { summary: "Note", landing: "switch", switchItemId: "model-change-1" }]]))
      .toEqual([PROMPT, FAILED, { ...SWITCH, note: { outcome: "saved", text: "Note" } }]);
  });
});

describe("a model switch's note", () => {
  it("is told on its own switch, however late it lands", () => {
    expect(rows([
      ask("Go"), switched("model-change-1"), ask("More"), switched("model-change-2"), ask("And more"),
      ["checkpoint", { summary: "Late note", landing: "late", switchItemId: "model-change-1" }],
      ["handoff.note_failed", { reason: "it took too long", switchItemId: "model-change-2" }],
    ])).toEqual([
      PROMPT, { ...SWITCH, note: { outcome: "saved", text: "Late note" } },
      PROMPT, { ...SWITCH, note: { outcome: "failed", text: "it took too long" } },
      PROMPT,
    ]);
  });

  it("is not drawn by itself when its switch is further back than what is loaded", () => {
    expect(rows([ask("More"), ["checkpoint", { summary: "Late note", landing: "late", switchItemId: "model-change-1" }]])).toEqual([PROMPT]);
  });

  it("hides none of the conversation around it", () => {
    expect(rows([ask("Go"), switched(), requested("manual"), ["checkpoint", { summary: "Note", landing: "late", switchItemId: "model-change-1" }],
      ["assistant.message", { role: "assistant", text: '{"summary":"internal"}', itemId: "a" }], ...boundary("manual", "kept")]))
      .toEqual([PROMPT, { ...SWITCH, note: { outcome: "saved", text: "Note" } }, SAVED]);
  });

  describe("in a chat from before notes named their switch", () => {
    it("is the switch that followed the request", () => {
      // The entries of a real chat: a switch's note replaced, then /compact twice.
      expect(rows([
        ask("Go"), ["compaction.requested", { reason: "before_downgrade", attempt: 0, background: true }], switched(),
        failed({ reason: "model-switch summary stopped (replaced); stored history carried" }),
        ask("More"), requested("manual"), ...boundary("manual", "k1"),
        ask("Again"), requested("manual"), ...boundary("manual", "k2"),
      ])).toEqual([PROMPT, { ...SWITCH, note: { outcome: "failed", text: "" } }, PROMPT, SAVED, PROMPT, SAVED]);
    });

    it("is found whether it landed after the switch or before it", () => {
      const note: Row = ["checkpoint", { summary: "Note", reason: "before_downgrade", firstRetainedEntryId: "never-written", landing: "switch" }];
      const told = [PROMPT, { ...SWITCH, note: { outcome: "saved", text: "Note" } }];
      expect(rows([ask("Go"), ["compaction.requested", { reason: "before_downgrade", background: true }], switched(), note])).toEqual(told);
      expect(rows([ask("Go"), switched("earlier"), requested("before_downgrade"), ...boundary("before_downgrade", "kept"), switched()]))
        .toEqual([PROMPT, SWITCH, { ...SWITCH, note: { outcome: "saved", text: "We built the store." } }]);
    });
  });
});
