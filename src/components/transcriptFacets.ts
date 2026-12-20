import { readWireKind } from "../transcript/wire";
import type { AgentEvent } from "../types";

export const TRANSCRIPT_FACETS = [
  "all",
  "messages",
  "thinking",
  "tools",
  "turns",
  "usage",
  "approvals",
  "delegation",
  "problems",
] as const;

export type TranscriptFacet = (typeof TRANSCRIPT_FACETS)[number];

export const FACET_LABELS: Record<TranscriptFacet, string> = {
  all: "All",
  messages: "Messages",
  thinking: "Thinking",
  tools: "Tools",
  turns: "Turns",
  usage: "Usage",
  approvals: "Approvals",
  delegation: "Delegation",
  problems: "Problems",
};

export type PrimaryFacet = Exclude<TranscriptFacet, "all" | "problems"> | "other";

export type TranscriptRow = {
  event: AgentEvent;
  kind: string;
  turnIndex: number;
  facet: PrimaryFacet;
  problem: string | null;
  detail: string;
};

const FAILED_STATUSES = new Set(["failed", "error", "errored"]);

function bucket(kind: string): PrimaryFacet {
  if (kind === "user.message" || kind === "assistant.message" || kind.startsWith("message.")) return "messages";
  if (kind === "reasoning" || kind.startsWith("reasoning.")) return "thinking";
  if (kind.startsWith("tool.") || kind.startsWith("command.")) return "tools";
  if (kind.startsWith("turn.")) return "turns";
  if (kind.startsWith("usage.")) return "usage";
  if (kind.startsWith("approval.") || kind.startsWith("permission.") || kind.startsWith("question.")) return "approvals";
  if (kind.startsWith("delegation.") || kind.startsWith("worker.")) return "delegation";
  return "other";
}

export function problemReason(event: AgentEvent, kind: string): string | null {
  const status = (event.status ?? "").toLowerCase();
  if (kind === "worker.result") {
    return status && status !== "completed" ? `A delegated worker ended ${status}.` : null;
  }
  if (FAILED_STATUSES.has(status)) {
    if (kind.startsWith("tool.") || kind.startsWith("command.")) return "This tool call failed.";
    if (kind.startsWith("turn.")) return "The turn ended in failure.";
    return "This step reported a failure.";
  }
  if (kind === "error" || kind.endsWith(".error")) return "The provider reported an error.";
  if (kind.endsWith(".failed") || kind.endsWith("_failed")) return "This step failed.";
  return null;
}

function detailFor(event: AgentEvent, facet: PrimaryFacet): string {
  const text = (event.text ?? "").trim();
  const title = (event.title ?? "").trim();
  if (facet === "thinking" || facet === "messages") return text || title;
  return title || text || (event.status ?? "");
}

function stampedTurn(event: AgentEvent): number | null {
  const stamped = (event.data as { turnIndex?: unknown })?.turnIndex;
  return typeof stamped === "number" && Number.isFinite(stamped) ? stamped : null;
}

export function buildTranscriptRows(events: AgentEvent[]): TranscriptRow[] {
  let turnIndex = 0;
  return events.map(event => {
    const kind = readWireKind(event.kind);
    if (kind === "turn.started") turnIndex = stampedTurn(event) ?? turnIndex + 1;
    const facet = bucket(kind);
    return { event, kind, turnIndex, facet, problem: problemReason(event, kind), detail: detailFor(event, facet) };
  });
}

export function turnNumbersAreAbsolute(rows: TranscriptRow[], hasSessionStart: boolean): boolean {
  if (hasSessionStart) return true;
  return rows.some(row => row.kind === "turn.started" && stampedTurn(row.event) !== null);
}

export function matchesFacet(row: TranscriptRow, facet: TranscriptFacet): boolean {
  if (facet === "all") return true;
  if (facet === "problems") return row.problem !== null;
  return row.facet === facet;
}

export function countFacets(rows: TranscriptRow[]): Record<TranscriptFacet, number> {
  const counts = Object.fromEntries(TRANSCRIPT_FACETS.map(facet => [facet, 0])) as Record<TranscriptFacet, number>;
  for (const row of rows) {
    counts.all += 1;
    if (row.problem) counts.problems += 1;
    if (row.facet !== "other") counts[row.facet] += 1;
  }
  return counts;
}

export function filterTranscriptRows(
  rows: TranscriptRow[],
  facet: TranscriptFacet,
  query: string,
): TranscriptRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter(row => {
    if (!matchesFacet(row, facet)) return false;
    if (!needle) return true;
    return row.kind.toLowerCase().includes(needle)
      || row.detail.toLowerCase().includes(needle)
      || (row.event.text ?? "").toLowerCase().includes(needle)
      || (row.event.title ?? "").toLowerCase().includes(needle);
  });
}
