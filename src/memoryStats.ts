import type { MemoryRecallStats, MemoryRecord } from "./types";

export type MemoryRecordState = "pinned" | "active" | "proposed" | "superseded" | "tombstoned";

export const PACKET_BUDGET_CHARS = 4000;
const RECALL_DAYS = 14;

export function recordState(record: MemoryRecord): MemoryRecordState {
  switch (record.status) {
    case "proposed": return "proposed";
    case "superseded": return "superseded";
    case "deleted": return "tombstoned";
    default:
      return record.provenance === "model_proposal" || record.provenance === "agent_proposal" ? "active" : "pinned";
  }
}

export interface PacketInjection {
  day: number;
  ids: string[];
}

export function deriveRecallStats(records: MemoryRecord[], audit: PacketInjection[]): MemoryRecallStats {
  const perRecord = new Map<string, { recalls: number; lastDay: number; daily: number[] }>();
  for (const record of records) {
    perRecord.set(record.id, { recalls: 0, lastDay: -1, daily: Array<number>(RECALL_DAYS).fill(0) });
  }
  const injectionsPerDay = Array<number>(RECALL_DAYS).fill(0);
  const injectionCount = audit.length;
  for (const injection of audit) {
    const day = Math.max(0, Math.min(RECALL_DAYS - 1, injection.day));
    injectionsPerDay[day] += 1;
    for (const id of injection.ids) {
      const stat = perRecord.get(id);
      if (!stat) continue;
      stat.recalls += 1;
      stat.daily[day] += 1;
      if (day > stat.lastDay) stat.lastDay = day;
    }
  }
  const active = records.filter(record => recordState(record) === "pinned" || recordState(record) === "active");
  const byKind = new Map<string, { kind: string; active: number; recalled: number; recalls: number }>();
  let recalledRecords = 0;
  for (const record of active) {
    const recalls = perRecord.get(record.id)?.recalls ?? 0;
    const entry = byKind.get(record.kind) ?? { kind: record.kind, active: 0, recalled: 0, recalls: 0 };
    entry.active += 1;
    entry.recalls += recalls;
    if (recalls > 0) { entry.recalled += 1; recalledRecords += 1; }
    byKind.set(record.kind, entry);
  }
  const budgetCharsUsed = records
    .filter(record => recordState(record) === "pinned" || recordState(record) === "active")
    .reduce((sum, record) => sum + [...record.body.trim()].length, 0);
  return {
    perRecord: [...perRecord.entries()].map(([id, stat]) => ({
      id,
      recalls: stat.recalls,
      lastRecalledDay: stat.lastDay,
      inPacketRatio: injectionCount === 0 ? 0 : stat.recalls / injectionCount,
      daily: stat.daily,
    })),
    injectionsPerDay,
    budgetCharsUsed: Math.min(budgetCharsUsed, PACKET_BUDGET_CHARS),
    budgetCharsMax: PACKET_BUDGET_CHARS,
    packets: injectionCount,
    packetsWithMemories: audit.filter(injection => injection.ids.length > 0).length,
    activeRecords: active.length,
    recalledRecords,
    byKind: [...byKind.values()],
    exclusions: [],
  };
}

export function searchRecords(records: MemoryRecord[], query: string): MemoryRecord[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return records;
  return records.filter(record =>
    record.body.toLowerCase().includes(needle) || record.kind.toLowerCase().includes(needle));
}
