import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "@/components/ui/select";
import { bridgeApi, MEMORY_PAGE_SIZE } from "../api";
import type { MemoryRecord } from "../types";

export const ACCOUNT_SCOPE = "account:local";
/** Mirrors the contract cap in bridge-protocol's memory messages. */
export const MAX_MEMORY_BODY_CHARS = 4000;

/**
 * How long a body is *to the ledger*: trimmed, counted in code points. A
 * JavaScript `.length` counts UTF-16 units, so an emoji would score two and a
 * trailing newline would score at all — and the surface would refuse bodies
 * the server accepts. Mirrors `require_body` in memory_ledger.
 */
export function bodyLength(text: string): number {
  return [...text.trim()].length;
}

export const KINDS = ["preference", "fact", "decision", "constraint"] as const;
export type Kind = typeof KINDS[number];
export const KIND_LABEL: Record<Kind, string> = { preference: "Preference", fact: "Fact", decision: "Decision", constraint: "Constraint" };
export const KIND_PLURAL: Record<Kind, string> = { preference: "Preferences", fact: "Facts", decision: "Decisions", constraint: "Constraints" };

export type MemoryStatus = "active" | "proposed" | "expired";
/** What one memory list holds: the pages read so far, where the next starts, and the true total. */
export type MemoryList = { records: MemoryRecord[]; total: number; cursor?: string };

/** Where a record sits in core's order: newest change first, then id. */
export type ListPosition = Pick<MemoryRecord, "updatedAt" | "id">;

/** Whether `record` sorts at or after `position`, in core's descending order. */
export function atOrPast(record: ListPosition, position: ListPosition): boolean {
  return record.updatedAt < position.updatedAt || (record.updatedAt === position.updatedAt && record.id <= position.id);
}

/**
 * Read a list's pages until at least `want` records are loaded and, when
 * `through` is given, the read has reached that record's position, or the
 * list ends. A reload after a change passes the record that was last on
 * screen: records that arrived at the top would otherwise push loaded ones
 * onto an unread page, out of view and out of the selection.
 */
export async function readMemoryPages(status: MemoryStatus, want: number, through?: ListPosition, scopeKey = ACCOUNT_SCOPE): Promise<MemoryList> {
  const records: MemoryRecord[] = [];
  let cursor: string | undefined;
  let total = 0;
  const reached = () => {
    const last = records[records.length - 1];
    return !through || (last !== undefined && atOrPast(last, through));
  };
  do {
    const page = await bridgeApi.listMemoryRecords(scopeKey, status === "active" ? undefined : status, cursor ? { cursor } : {});
    records.push(...page.records);
    total = page.total ?? records.length;
    cursor = page.nextCursor ?? undefined;
  } while (cursor && (records.length < want || !reached()));
  return { records, total, cursor };
}

/** The first line of a memory, for a row whose full text is open under it. */
export const firstLine = (body: string) => { const line = body.trim().split("\n")[0]; return line.length > 80 ? `${line.slice(0, 80)}…` : line; };

export const PROVENANCE: Record<string, string> = { model_proposal: "Extracted from a chat", agent_proposal: "Proposed by an agent" };

/** A memory's whole record, under its row: the text as saved, where it came
 *  from, how sure the extraction was, and what can be done with it. */
export function MemoryDetail({ record, recalled, replaced, actions }: { record: MemoryRecord; recalled?: string; replaced?: string; actions: ReactNode }) {
  const facts: [string, string][] = [
    ["Source", PROVENANCE[record.provenance] ?? "Added by you"],
    ["Saved", new Date(record.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })],
    ...(record.confidenceBps != null ? [["Confidence", `${Math.round(record.confidenceBps / 100)}% confident`] as [string, string]] : []),
    ...(recalled ? [["Recalled", recalled] as [string, string]] : []),
    ...(replaced ? [["History", replaced] as [string, string]] : []),
  ];
  return <div data-memory-detail={record.id} className="relative z-10 col-span-full mt-1 pb-3">
    <p className="select-text whitespace-pre-wrap break-words rounded-control bg-foreground/4 px-4 py-3 text-ui leading-relaxed text-foreground">{record.body}</p>
    <div className="mt-3 flex flex-wrap items-center gap-x-8 gap-y-3">
      <dl className="flex min-w-0 flex-1 flex-wrap gap-x-8 gap-y-2 text-meta">
        {facts.map(([label, value]) => <div key={label}><dt className="text-foreground/60">{label}</dt><dd className="mt-0.5 text-foreground/80 tabular-nums">{value}</dd></div>)}
      </dl>
      <div className="flex shrink-0 items-center gap-1.5">{actions}</div>
    </div>
  </div>;
}

/** The next page of a memory list, sized to what is left. */
export function ShowMore({ remaining, loading, disabled, onClick }: { remaining: number; loading: boolean; disabled: boolean; onClick: () => void }) {
  // While the page loads the label stays and shimmers: one loading state.
  return <Button
    variant="ghost"
    className="mt-2"
    loading={loading}
    disabled={disabled}
    onClick={onClick}
  >Show <span className="tabular-nums">{Math.min(MEMORY_PAGE_SIZE, Math.max(remaining, 1))}</span> more</Button>;
}

/** A compact choice from a short list. The caller's wrapper sets the width. */
export function Choice({ label, value, options, onChange, disabled }: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const selected = options.find(option => option.value === value);
  return <Select value={value} disabled={disabled} onValueChange={next => { if (next !== null) onChange(next); }}>
    <SelectTrigger size="sm" aria-label={label} className="min-w-0">
      <span className="min-w-0 flex-1 truncate">{selected?.label ?? value}</span>
    </SelectTrigger>
    <SelectPopup alignItemWithTrigger={false}>
      {options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
    </SelectPopup>
  </Select>;
}
