// Terminals as things the person keeps: their titles, how the sidebar groups
// them, and one signal that tells every list to read them again.
// Contract: testing/feat-terminal-history.md.

import { useEffect, useState, useSyncExternalStore } from "react";
import { bridgeApi } from "../api";
import type { TerminalRecord, TerminalSearchHit } from "./types";

export const TERMINAL_AGENTS = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude Code" },
  { id: "opencode", label: "OpenCode" },
  { id: "cursor", label: "Cursor" },
  { id: "grok", label: "Grok" },
] as const;

/** Agents whose terminal can pick its conversation up again on restart. */
const RESUMABLE_AGENTS = new Set(["claude", "codex"]);

export function terminalAgentLabel(agentId: string): string {
  return TERMINAL_AGENTS.find(agent => agent.id === agentId)?.label ?? agentId;
}

/** The title a terminal was born with: the agent id, or "Shell". */
const defaultTitle = (record: TerminalRecord) => record.agentId ?? "Shell";

/** What to call a terminal. A name the person gave wins; an agent terminal
 *  is its agent; a shell is its first command, with the branch when known. */
export function terminalTitle(record: TerminalRecord, branch?: string | null): string {
  if (record.title && record.title !== defaultTitle(record)) return record.title;
  if (record.agentId) return terminalAgentLabel(record.agentId);
  if (record.command) return branch ? `${record.command} · ${branch}` : record.command;
  return "Shell";
}

export const isClosedTerminal = (record: TerminalRecord) => record.status === "closed";

/** A restart of this terminal resumes the agent's conversation. */
export const resumesConversation = (record: TerminalRecord) => !!record.agentId && RESUMABLE_AGENTS.has(record.agentId);

export function terminalActivity(record: TerminalRecord): number {
  return Date.parse(record.lastActiveAt ?? record.closedAt ?? record.createdAt) || 0;
}

const byActivity = (a: TerminalRecord, b: TerminalRecord) => terminalActivity(b) - terminalActivity(a);

export type ProjectTerminals = {
  /** Agent CLIs still in the workspace: they read as conversations. */
  agents: TerminalRecord[];
  /** Plain shells, then every closed terminal, for the folded row. */
  shells: TerminalRecord[];
  /** Shells that are not closed, for the row's count. */
  open: number;
};

/** The sidebar's view of each workspace's terminals. Open shells come first,
 *  closed ones after; each part newest first. */
export function groupTerminals(records: TerminalRecord[]): Map<string, ProjectTerminals> {
  const groups = new Map<string, ProjectTerminals>();
  for (const record of [...records].sort(byActivity)) {
    let group = groups.get(record.workspaceId);
    if (!group) { group = { agents: [], shells: [], open: 0 }; groups.set(record.workspaceId, group); }
    if (record.agentId && !isClosedTerminal(record)) group.agents.push(record);
    else group.shells.push(record);
  }
  for (const group of groups.values()) {
    group.shells = [...group.shells.filter(r => !isClosedTerminal(r)), ...group.shells.filter(isClosedTerminal)];
    group.open = group.shells.filter(r => !isClosedTerminal(r)).length;
  }
  return groups;
}

/** A workspace's closed terminals, newest close first. */
export function recentlyClosed(records: TerminalRecord[], workspaceId: string, limit = 10): TerminalRecord[] {
  return records
    .filter(record => record.workspaceId === workspaceId && isClosedTerminal(record))
    .sort((a, b) => (Date.parse(b.closedAt ?? "") || terminalActivity(b)) - (Date.parse(a.closedAt ?? "") || terminalActivity(a)))
    .slice(0, limit);
}

/** The next unused `t<n>` id: past every id the workspace ever had, closed
 *  ones included, so a new shell never lands on saved history. */
export function nextShellOrdinal(ids: Iterable<string>, floor = 0): number {
  let highest = floor;
  for (const id of ids) {
    const ordinal = Number(/^t(\d+)$/.exec(id)?.[1] ?? NaN);
    if (Number.isFinite(ordinal)) highest = Math.max(highest, ordinal);
  }
  return highest + 1;
}

// --- one change signal -------------------------------------------------------

const listeners = new Set<() => void>();

/** Something created, closed, reopened, renamed or deleted a terminal. */
export function terminalHistoryChanged(): void {
  for (const listener of [...listeners]) listener();
}

export function onTerminalHistoryChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Output moves `lastActiveAt` and may name a shell; reading again on every
 *  frame would flood the runtime, so output refreshes at most this often. */
export const OUTPUT_REFRESH_MS = 5_000;

// One copy of the list for every surface that shows it (sidebar, Agent Fleet,
// dock, Settings), read again after any change this app makes, when a
// terminal exits, now and then while output flows, and on window focus.
const EMPTY: TerminalRecord[] = [];
let snapshot: TerminalRecord[] = EMPTY;
const subscribers = new Set<() => void>();
let stopWatching: (() => void) | undefined;
let loading = false;
let reloadAfter = false;
let lastOutputRefresh = 0;

function publish(next: TerminalRecord[]) {
  snapshot = next;
  for (const notify of [...subscribers]) notify();
}

function reload() {
  if (loading) { reloadAfter = true; return; }
  loading = true;
  bridgeApi.listTerminalHistory().then(
    next => { if (subscribers.size) publish(next); },
    () => undefined,
  ).finally(() => {
    loading = false;
    if (reloadAfter && subscribers.size) { reloadAfter = false; reload(); }
  });
}

function watch(): () => void {
  let live = true;
  const offChange = onTerminalHistoryChanged(reload);
  const onFocus = () => reload();
  window.addEventListener("focus", onFocus);
  let offExit: (() => void) | undefined;
  let offOutput: (() => void) | undefined;
  void bridgeApi.onTerminalExited(() => reload()).then(off => { if (live) offExit = off; else off(); });
  void bridgeApi.onTerminal(() => {
    const now = Date.now();
    if (now - lastOutputRefresh < OUTPUT_REFRESH_MS) return;
    lastOutputRefresh = now;
    reload();
  }).then(off => { if (live) offOutput = off; else off(); });
  reload();
  return () => {
    live = false;
    offChange();
    window.removeEventListener("focus", onFocus);
    offExit?.();
    offOutput?.();
  };
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify);
  if (subscribers.size === 1) stopWatching = watch();
  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) {
      stopWatching?.();
      stopWatching = undefined;
      snapshot = EMPTY;
    }
  };
}

const noSubscription = () => () => undefined;
const emptySnapshot = () => EMPTY;

/** Every terminal of every listed workspace, closed ones included. Empty
 *  while `enabled` is false, and nothing is read then. */
export function useTerminalHistory(enabled = true): TerminalRecord[] {
  return useSyncExternalStore(enabled ? subscribe : noSubscription, enabled ? () => snapshot : emptySnapshot);
}

/** Saved output matching `query`, read a moment after typing stops. */
export function useTerminalSearch(query: string, enabled = true, delayMs = 250): TerminalSearchHit[] {
  const [hits, setHits] = useState<{ query: string; hits: TerminalSearchHit[] }>({ query: "", hits: [] });
  const needle = enabled ? query.trim() : "";
  useEffect(() => {
    if (needle.length < 2) return;
    let live = true;
    const timer = window.setTimeout(() => {
      bridgeApi.searchTerminalHistory(needle).then(found => { if (live) setHits({ query: needle, hits: found }); }, () => undefined);
    }, delayMs);
    return () => { live = false; window.clearTimeout(timer); };
  }, [needle, delayMs]);
  return needle.length >= 2 && hits.query === needle ? hits.hits : EMPTY_HITS;
}
const EMPTY_HITS: TerminalSearchHit[] = [];

/** Tests only: forget the shared list between cases. */
export function resetTerminalHistoryForTests() {
  stopWatching?.();
  stopWatching = undefined;
  subscribers.clear();
  snapshot = EMPTY;
  loading = false;
  reloadAfter = false;
  lastOutputRefresh = 0;
}
