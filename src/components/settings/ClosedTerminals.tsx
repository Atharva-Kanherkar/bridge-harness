import { useMemo, useState } from "react";
import { Trash2 } from "lucide-react";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { APP_GLYPHS } from "../../apps/registry";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { isClosedTerminal, terminalHistoryChanged, terminalTitle, useTerminalHistory } from "../../terminal/history";
import type { TerminalRecord } from "../../terminal/types";
import { useResetOnChange } from "../../useResetOnChange";
import { shortPath } from "../ProjectsScreen";
import { HarnessMark } from "../harnessMarks";
import { DayGroups, REVEAL_STEP, RevealMore } from "./ArchiveList";
import { GhostButton, TextButton } from "./kit";

// Closed terminals keep their output until the person deletes it or the
// history budget trims the oldest. This is where they are kept.
// Contract: testing/feat-terminal-history.md F10.

const closedAt = (record: TerminalRecord) => Date.parse(record.closedAt ?? record.lastActiveAt ?? record.createdAt) || 0;
const keyOf = (record: TerminalRecord) => `${record.workspaceId}:${record.terminalId}`;

/** Closed terminals matching `query`, newest first. */
export function useClosedTerminals(query: string): TerminalRecord[] {
  const history = useTerminalHistory();
  const needle = query.trim().toLowerCase();
  return useMemo(() => history
    .filter(isClosedTerminal)
    .filter(record => !needle || [terminalTitle(record), record.command, record.cwd].some(text => text?.toLowerCase().includes(needle)))
    .sort((a, b) => closedAt(b) - closedAt(a)), [history, needle]);
}

export function ClosedTerminals({ query, onOpenTerminal }: { query: string; onOpenTerminal?: (workspaceId: string, terminalId: string) => void }) {
  const closed = useClosedTerminals(query);
  const [shown, setShown] = useState(REVEAL_STEP);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useResetOnChange([query], () => setShown(REVEAL_STEP));

  async function remove(records: TerminalRecord[]) {
    setBusy(true);
    setError(undefined);
    try {
      for (const record of records) await bridgeApi.deleteTerminalHistory(record.workspaceId, record.terminalId);
    } catch (cause) {
      setError(friendlyError(cause, "Couldn't delete the terminal history."));
    } finally {
      setBusy(false);
      terminalHistoryChanged();
    }
  }
  const removeAll = () => {
    if (!window.confirm(`Delete the saved output of ${closed.length} closed ${closed.length === 1 ? "terminal" : "terminals"}? This can't be undone.`)) return;
    void remove(closed);
  };

  if (closed.length === 0) {
    return <PaneState plain icon={APP_GLYPHS.terminals} title={query.trim() ? "No closed terminals match your search." : "No closed terminals."}>
      {!query.trim() && "A terminal you close keeps its output here."}
    </PaneState>;
  }
  const rows = closed.slice(0, shown);
  return <div className="space-y-6">
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <p className="text-meta text-foreground/65">Output is kept until you delete it.</p>
      <TextButton tone="destructive" busy={busy} disabled={busy} onClick={removeAll}>Delete all</TextButton>
    </div>
    {error && <p role="alert" className="text-ui text-destructive">{error}</p>}
    <DayGroups items={rows} at={closedAt} itemKey={keyOf}>
      {record => {
        const title = terminalTitle(record);
        return <div data-closed-terminal={record.terminalId}>
          <ListRow density="compact" rule="none"
            lead={record.agentId ? <HarnessMark harness={record.agentId} size={14} /> : <APP_GLYPHS.terminals size={14} aria-hidden="true" />}
            title={title}
            description={`${shortPath(record.cwd)}${record.historyTruncated ? " · older output trimmed" : ""}`}
            end={<>
              {onOpenTerminal && <GhostButton disabled={busy} ariaLabel={`Open ${title}`} onClick={() => onOpenTerminal(record.workspaceId, record.terminalId)}>Open</GhostButton>}
              <TextButton tone="destructive" disabled={busy} ariaLabel={`Delete ${title}`} onClick={() => void remove([record])}><Trash2 size={14} />Delete</TextButton>
            </>} />
        </div>;
      }}
    </DayGroups>
    {closed.length > rows.length && <RevealMore key={rows.length} label="Loading more terminals" onReveal={() => setShown(rows.length + REVEAL_STEP)} />}
  </div>;
}
