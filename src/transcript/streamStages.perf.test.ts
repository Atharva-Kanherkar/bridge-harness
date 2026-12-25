import { cpuUsage } from "node:process";
import { describe, expect, it } from "vitest";
import { appendAgentEventBatch } from "../agentEvents";
import { alignTurns, foldHarnessSubagents, foldWorkerDelegations, mergeConversationProjections, projectSessionConversation, reduceConversation, type ConversationItem } from "../conversation";
import { foldRepeatedFailures } from "../providerFailure";
import type { AgentEvent, SessionEntry } from "../types";
import { normalizeAgentEvent } from "./codec";
import { orderTranscript } from "./events";
import { floodStream } from "./fixtures/codexFlood";
import { createGrouper, type Grouper } from "./grouping";
import { createLiveReducer, type LiveReducer } from "./incremental";
import { reduceTranscript } from "./reducer";
import { drawnItems } from "./toolCallsInChat";

/**
 * Where a streaming batch's time goes, stage by stage: the derivations the open
 * transcript runs on every batch (AgentConversation's `visibleItems`, `drawn`
 * and `renderedItems`). A report, not a guard: it prints one `STREAM_STAGES`
 * line per scenario for the PR to compare against the merge base, and asserts
 * only that the scenario ran, so it runs only with `STREAM_STAGES=1`.
 *
 * Scenarios: the flood turn streaming in 10-event batches at 100 and 300
 * steps, alone and under 2,000 durable entries of history; and a batch for
 * another chat, which the open transcript should not pay for at all.
 */

const HISTORY = 2_000;
const BATCH = 10;

function history(size: number): SessionEntry[] {
  return Array.from({ length: size }, (_, i) => ({
    id: `e${i}`, sessionId: "flood", parentEntryId: i ? `e${i - 1}` : null, sequence: i + 1,
    semanticSchemaVersion: 2, kind: i % 2 ? "assistant.message" : "user.message",
    payload: { itemId: `h${i}`, text: `history message ${i}`, role: i % 2 ? "assistant" : "user", status: "completed" },
    providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: "now",
  }));
}

/** The flood turn, renumbered to land after `after` durable entries. */
function turnAfter(after: number, steps: number): AgentEvent[] {
  return floodStream(steps).map(event => event.sequence > 0 ? { ...event, id: event.id + after, sequence: event.sequence + after } : event);
}

const STAGES = ["reduce", "merge", "fold", "align", "drawn", "group"] as const;
type Stage = typeof STAGES[number];

function ms(started: ReturnType<typeof cpuUsage>): number {
  const used = cpuUsage(started);
  return (used.user + used.system) / 1000;
}

/** One batch through the open transcript's derivations, timed per stage. */
const parts = { fullReduce: [] as number[], normalize: [] as number[], order: [] as number[], foldAndFinish: [] as number[] };

function derive({ reducer, grouper }: { reducer: LiveReducer; grouper: Grouper }, durable: ConversationItem[], events: AgentEvent[], spent: Record<Stage, number[]>): number {
  let at = cpuUsage();
  // What the transcript runs: the live reducer, a batch at a time.
  const live = reducer.reduce(events);
  spent.reduce.push(ms(at)); at = cpuUsage();
  const merged = mergeConversationProjections(durable, live);
  spent.merge.push(ms(at)); at = cpuUsage();
  const folded = foldWorkerDelegations(foldRepeatedFailures(foldHarnessSubagents(merged)).filter(item => item.type !== "raw" && !(item.type === "activity" && item.tool?.pendingIdentity)));
  spent.fold.push(ms(at)); at = cpuUsage();
  const visible = alignTurns(folded);
  spent.align.push(ms(at)); at = cpuUsage();
  const drawn = drawnItems(visible, "showAll", { liveTurn: visible.at(-1)?.turn ?? null, settledAnswer: undefined, keepEntryId: null });
  spent.drawn.push(ms(at)); at = cpuUsage();
  const rendered = grouper.group(drawn);
  spent.group.push(ms(at));
  // The full reduction's parts, measured apart (not in the batch total).
  at = cpuUsage();
  reduceConversation(events);
  parts.fullReduce.push(ms(at)); at = cpuUsage();
  const normalized = events.map(normalizeAgentEvent);
  parts.normalize.push(ms(at)); at = cpuUsage();
  orderTranscript(normalized);
  parts.order.push(ms(at)); at = cpuUsage();
  reduceTranscript(normalized);
  parts.foldAndFinish.push(ms(at));
  return rendered.length;
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
};
const round = (value: number) => Math.round(value * 1000) / 1000;

function stream(steps: number, historySize: number) {
  const entries = history(historySize);
  const durable = historySize ? projectSessionConversation(entries, `e${historySize - 1}`) : [];
  const turn = turnAfter(historySize, steps);
  const spent = Object.fromEntries(STAGES.map(stage => [stage, [] as number[]])) as Record<Stage, number[]>;
  let events: AgentEvent[] = [];
  let rows = 0;
  for (const list of Object.values(parts)) list.length = 0;
  // A warm-up pass, so the first batches do not carry the JIT.
  const warm = { reducer: createLiveReducer(), grouper: createGrouper() };
  for (let at = 0; at < turn.length; at += BATCH) derive(warm, durable, turn.slice(0, at + BATCH), Object.fromEntries(STAGES.map(stage => [stage, []])) as unknown as Record<Stage, number[]>);
  for (const list of Object.values(parts)) list.length = 0;
  const reducer = createLiveReducer();
  const grouper = createGrouper();
  const folds = { incremental: 0, full: 0, unchanged: 0 };
  for (let at = 0; at < turn.length; at += BATCH) {
    events = appendAgentEventBatch(events, turn.slice(at, at + BATCH));
    rows = derive({ reducer, grouper }, durable, events, spent);
    folds[reducer.last] += 1;
  }
  const total = spent.reduce.map((_, index) => STAGES.reduce((sum, stage) => sum + spent[stage][index], 0));
  return {
    steps, history: historySize, batches: total.length, rows, folds,
    batchMs: { p50: round(percentile(total, 0.5)), p95: round(percentile(total, 0.95)), sum: round(total.reduce((a, b) => a + b, 0)) },
    stageP50Ms: Object.fromEntries(STAGES.map(stage => [stage, round(percentile(spent[stage], 0.5))])),
    stageP95Ms: Object.fromEntries(STAGES.map(stage => [stage, round(percentile(spent[stage], 0.95))])),
    fullReducePartsP50Ms: Object.fromEntries(Object.entries(parts).map(([part, values]) => [part, round(percentile(values, 0.5))])),
  };
}

describe.runIf(process.env.STREAM_STAGES)("streaming batch cost by stage", () => {
  it.each([
    [100, 0], [300, 0], [100, HISTORY], [300, HISTORY],
  ])("reports the flood at %i steps over %i history entries", (steps, historySize) => {
    const report = stream(steps, historySize);
    console.log(`STREAM_STAGES ${JSON.stringify(report)}`);
    expect(report.rows).toBeGreaterThan(0);
  });
});
