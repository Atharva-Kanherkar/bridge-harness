import { useState } from "react";
import { Brush, ChevronDown } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DisclosureRow, Reveal } from "@/components/ui/disclosure";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import type { MemoryCleanupSuggestion } from "../types";
import { rowTitle } from "./memory/model";

/** Mirrors `MAX_MEMORY_REVIEW_BATCH`: the most ids one clean-up may decide. */
const CLEANUP_BATCH = 200;

const REASON: Record<string, string> = {
  agent_reply: "An agent's message, saved as your words",
  duplicate: "Repeats another memory",
};

/** Saved memories that were never worth keeping, and one click to clear them.
 *  Nothing shows when there are none. */
export function MemoryCleanup({ found, onError }: { found: MemoryCleanupSuggestion[]; onError: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  /** The memory being kept, or every one being cleared. */
  const [pending, setPending] = useState<string | null>(null);
  // Decided here, and gone from `found` once the screen reads again.
  const [decided, setDecided] = useState<ReadonlySet<string>>(new Set());
  const suggestions = found.filter(entry => !decided.has(entry.record.id));

  if (suggestions.length === 0) return null;

  const decide = async (key: string, retire: string[], keep: string[]) => {
    setPending(key);
    try {
      const done: string[] = [];
      let refused = 0;
      for (let start = 0; start < retire.length + keep.length; start += CLEANUP_BATCH) {
        const result = await bridgeApi.cleanUpMemory(retire.slice(start, start + CLEANUP_BATCH), keep.slice(start, start + CLEANUP_BATCH));
        done.push(...result.retired, ...result.kept);
        refused += result.refused.length;
      }
      setDecided(current => new Set([...current, ...done]));
      if (refused > 0) onError(`${refused} ${refused === 1 ? "memory" : "memories"} changed since, so nothing was done to ${refused === 1 ? "it" : "them"}.`);
    } catch (error) {
      onError(friendlyError(error, "Couldn't clean up your memories."));
    } finally {
      setPending(null);
    }
  };

  const count = suggestions.length;
  return <section aria-label="Memory clean-up" className="mb-7">
    <Alert role="status">
      <Brush aria-hidden="true" />
      <AlertTitle><span className="tabular-nums">{count}</span> saved {count === 1 ? "memory looks" : "memories look"} like {count === 1 ? "a mistake" : "mistakes"}</AlertTitle>
      <AlertDescription>
        <span>Agent messages saved as your words, or repeats. New chats still read them. You can restore anything you clear from Retired.</span>
      </AlertDescription>
      <AlertAction>
        <Button variant="outline" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "Hide" : "Show"}<ChevronDown aria-hidden="true" className="-me-0.5 text-foreground/60 transition-[rotate] duration-150 ease-out-bridge in-aria-expanded:rotate-180" /></Button>
        <Button variant="outline" loading={pending === "all"} disabled={pending !== null} onClick={() => void decide("all", suggestions.map(entry => entry.record.id), [])}>Clear {count}</Button>
      </AlertAction>
    </Alert>
    <Reveal open={open}>
      <div role="group" aria-label="Suggested to clear" className="pt-2">
        {suggestions.map(({ record, reason }) => <DisclosureRow key={record.id} title={rowTitle(record.body).title} meta={REASON[reason] ?? reason}
          end={<Button variant="ghost" size="compact" aria-label={`Keep: ${record.body.slice(0, 80)}`} loading={pending === record.id} disabled={pending !== null} onClick={() => void decide(record.id, [], [record.id])}>Keep</Button>} />)}
      </div>
    </Reveal>
  </section>;
}
