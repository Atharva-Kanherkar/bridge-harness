import { useState } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { DisclosureRow } from "@/components/ui/disclosure";
import { Skeleton } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { MemoryActivityEntry, MemoryDreamOperation, MemoryDreamReport, MemoryDreamTally } from "../../types";
import { count, day } from "./model";

/** What a night changed, in the order a person reads it. */
const COUNTS: [keyof MemoryDreamTally, string][] = [
  ["merged", "merged"], ["corrected", "corrected"], ["expired", "set to expire"], ["grouped", "grouped"],
  ["retired", "retired"], ["approved", "saved"], ["rejected", "turned down"],
];

/** "Merged 6, saved 4, sorted 12 into 3 topics". */
export function nightSummary(tally: MemoryDreamTally): string {
  const parts = COUNTS.filter(([key]) => (tally[key] ?? 0) > 0).map(([key, label]) => `${label} ${tally[key]}`);
  if ((tally.sorted ?? 0) > 0) parts.push(`sorted ${tally.sorted} into ${count(tally.topics ?? 0, "topic")}`);
  const line = parts.join(", ") || "nothing to change";
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/** When it ran, what it cost and what was undone since. */
export function nightFacts(entry: MemoryActivityEntry): string {
  const at = new Date(entry.at);
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  const dollars = (entry.spendMicrousd ?? 0) / 1_000_000;
  return [
    `${day(entry.at)}, ${clock}`,
    ...(dollars > 0 ? [`$${dollars < 0.01 ? dollars.toFixed(4) : dollars.toFixed(2)}`] : []),
    ...(entry.dream && entry.dream.undone > 0 ? [`${entry.dream.undone} undone`] : []),
  ].join(" · ");
}

function changeLabel(operation: MemoryDreamOperation): string {
  switch (operation.operation) {
    case "merge": return `Merged ${operation.before.length}`;
    case "correct": return "Corrected";
    case "expire": return "Set to expire";
    case "group": return "Grouped";
    case "retire": return "Retired";
    case "approve": return "Saved";
    case "reject": return "Turned down";
    default: return operation.operation;
  }
}

/** One change: what it read, what it left, and its Undo. */
function Change({ operation, pending, disabled, onUndo }: { operation: MemoryDreamOperation; pending: boolean; disabled: boolean; onUndo: () => void }) {
  const before = new Set(operation.before.map(record => record.id));
  const created = operation.after.filter(record => !before.has(record.id));
  const expiry = operation.operation === "expire" ? operation.after[0]?.expiresAt : undefined;
  return <li className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 py-2 text-ui leading-relaxed">
    <div className="min-w-0 wrap-anywhere">
      <p className="text-foreground/65">{changeLabel(operation)}{operation.project && ` in ${operation.project}`}{operation.reason && `. ${operation.reason}`}</p>
      {operation.before.map(record => <p key={record.id} className={created.length > 0 ? "text-foreground/65 line-through" : "text-foreground"}>{record.body}</p>)}
      {created.map(record => <p key={record.id} className="text-foreground">{record.body}</p>)}
      {expiry && <p className="text-foreground/65">Goes away {day(expiry)}</p>}
    </div>
    <span className="-mr-2 flex h-lh items-center">{operation.undoneAt ? <span className="px-2 text-meta text-foreground/65">Undone</span>
      : <Button variant="ghost" size="compact" loading={pending} disabled={disabled} onClick={onUndo}>Undo</Button>}</span>
  </li>;
}

/** One night of clean-up. Opening it reads its report; every change has an
 *  Undo, and the night has one for all of them. */
export function Night({ entry, open, onOpen, onError }: { entry: MemoryActivityEntry; open: boolean; onOpen: (open: boolean) => void; onError: (message: string) => void }) {
  const [report, setReport] = useState<MemoryDreamReport>();
  const [pending, setPending] = useState<number | "all" | null>(null);
  const runId = entry.runId!;

  const toggle = () => {
    onOpen(!open);
    if (open || report) return;
    bridgeApi.getDreamReport(runId).then(setReport, error => {
      onOpen(false);
      onError(friendlyError(error, "Couldn't open this night."));
    });
  };
  const undo = async (index: number | "all") => {
    setPending(index);
    try {
      const result = index === "all" ? await bridgeApi.undoDream(runId) : await bridgeApi.undoDreamOperation(runId, index);
      setReport(result.report);
      if (result.skipped.length > 0) onError(`${count(result.skipped.length, "change was", "changes were")} left as they are. ${result.skipped[0].reason}`);
    } catch (error) {
      onError(friendlyError(error, "Couldn't undo this change."));
    } finally {
      setPending(null);
    }
  };

  const changes = report?.operations ?? [];
  return <DisclosureRow title={nightSummary(entry.dream!)} meta={nightFacts(entry)} open={open} onToggle={toggle}>
    <div role="group" aria-label="What changed" className="pb-4">
      {!report ? <div role="status" aria-label="Reading this night" className="flex flex-col gap-2.5 py-2"><Skeleton className="w-1/4" /><Skeleton index={1} className="w-3/5" /></div>
        : changes.length === 0 ? <p className="py-2 text-ui text-foreground/65">{(entry.dream?.sorted ?? 0) > 0 ? "No memory changed this night. It only sorted them into topics." : "Nothing changed this night."}</p>
        : <>
          <ul className={cn(changes.length > 1 && "divide-y divide-foreground/8")}>
            {changes.map(operation => <Change key={operation.index} operation={operation} pending={pending === operation.index} disabled={pending !== null} onUndo={() => void undo(operation.index)} />)}
          </ul>
          {changes.length > 1 && <Button variant="ghost" size="compact" className="mt-1 -ml-2" loading={pending === "all"} disabled={pending !== null || changes.every(operation => operation.undoneAt)} onClick={() => void undo("all")}>Undo all</Button>}
        </>}
    </div>
  </DisclosureRow>;
}
