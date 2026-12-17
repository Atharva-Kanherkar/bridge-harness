import { useState } from "react";
import { Trash2 } from "lucide-react";
import { APP_GLYPHS } from "../../apps/registry";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { isClosedTerminal, terminalHistoryChanged, terminalTitle, useTerminalHistory } from "../../terminal/history";
import type { TerminalRecord } from "../../terminal/types";
import { shortPath } from "../ProjectsScreen";
import { GhostButton, SettingsGroup, TextButton } from "./kit";
import { HarnessMark } from "../harnessMarks";

// Closed terminals keep their output until the person deletes it or the
// history budget trims the oldest. This is where they are kept.
// Contract: testing/feat-terminal-history.md F10.

const closedAt = (record: TerminalRecord) => Date.parse(record.closedAt ?? record.lastActiveAt ?? record.createdAt) || 0;

export function ClosedTerminals({ query, onOpenTerminal }: { query: string; onOpenTerminal?: (workspaceId: string, terminalId: string) => void }) {
  const history = useTerminalHistory();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const needle = query.trim().toLowerCase();
  const closed = history
    .filter(isClosedTerminal)
    .filter(record => !needle || [terminalTitle(record), record.command, record.cwd].some(text => text?.toLowerCase().includes(needle)))
    .sort((a, b) => closedAt(b) - closedAt(a));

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

  return <SettingsGroup label="Closed terminals" note="A closed terminal keeps its output here until you delete it. Open brings it back in Terminals.">
    {error && <p role="alert" className="pt-3 text-ui text-destructive">{error}</p>}
    {closed.length === 0
      ? <div className="p-8 text-center text-muted-foreground"><APP_GLYPHS.terminals size={24} className="mx-auto mb-3" /><p className="text-ui">{needle ? "No closed terminals match your search." : "No closed terminals."}</p></div>
      : <>
        <ul className="divide-y divide-border" aria-label="Closed terminals">
          {closed.map(record => <li key={`${record.workspaceId}:${record.terminalId}`} data-closed-terminal={record.terminalId} className="flex flex-wrap items-center gap-3 p-4">
            {record.agentId ? <HarnessMark harness={record.agentId} size={14} className="shrink-0 text-muted-foreground" /> : <APP_GLYPHS.terminals size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ui font-medium text-foreground">{terminalTitle(record)}</span>
              <span className="mt-1 block truncate text-meta text-muted-foreground">{shortPath(record.cwd)} · closed {new Date(closedAt(record)).toLocaleDateString()}{record.historyTruncated ? " · older output trimmed" : ""}</span>
            </span>
            {onOpenTerminal && <GhostButton disabled={busy} ariaLabel={`Open ${terminalTitle(record)}`} onClick={() => onOpenTerminal(record.workspaceId, record.terminalId)}>Open</GhostButton>}
            <TextButton tone="destructive" disabled={busy} ariaLabel={`Delete ${terminalTitle(record)}`} onClick={() => void remove([record])}><Trash2 size={14} />Delete</TextButton>
          </li>)}
        </ul>
        <div className="flex justify-end border-t border-border p-3">
          <TextButton tone="destructive" busy={busy} disabled={busy} onClick={removeAll}>Delete all</TextButton>
        </div>
      </>}
  </SettingsGroup>;
}
