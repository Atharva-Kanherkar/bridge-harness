import type { CostLedgers } from "./api";
import { formatCost, formatCount } from "./usage";

/** Said wherever usage from agents not run in Bridge shows (#1540). */
export const OUTSIDE_LABEL = "Not run in Bridge";

/** ", Not run in Bridge" after a session's harness, when it came from a transcript. */
export function OutsideMark({ outside }: { outside?: boolean }) {
  return outside ? <span title="Run outside Bridge; read from its transcript">, {OUTSIDE_LABEL}</span> : null;
}

/**
 * The two cost ledgers (#1540): agents run in Bridge, and all agents, which
 * adds those not run in Bridge (Claude Code or Codex in a terminal, read
 * from their transcripts and priced at list price).
 */
export function CostLedgerCards({ ledgers }: { ledgers: CostLedgers }) {
  const turns = `${formatCount(ledgers.outside_turns)} ${ledgers.outside_turns === 1 ? "turn" : "turns"} not run in Bridge`;
  const outside =
    ledgers.outside_turns === 0
      ? "Nothing ran outside Bridge"
      : ledgers.outside_microusd === null
        ? `Includes ${turns}, none of them priced`
        : `Includes ${formatCost(ledgers.outside_microusd)} from ${turns}, at list price`;
  return (
    <dl aria-label="Cost ledgers" className="grid gap-3 sm:grid-cols-2">
      <div className="rounded-card border border-border px-4 py-3">
        <dt className="text-meta text-muted-foreground">Bridge ledger</dt>
        <dd className="mt-1 text-ui font-semibold tabular-nums">{formatCost(ledgers.bridge_microusd)}</dd>
        <dd className="text-meta text-muted-foreground">Agents run in Bridge</dd>
      </div>
      <div className="rounded-card border border-border px-4 py-3">
        <dt className="text-meta text-muted-foreground">All agents ledger</dt>
        <dd className="mt-1 text-ui font-semibold tabular-nums">{formatCost(ledgers.all_microusd)}</dd>
        <dd className="text-meta text-muted-foreground">{outside}</dd>
      </div>
    </dl>
  );
}
