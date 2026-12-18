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

const RESUMABLE_AGENTS = new Set(["claude", "codex"]);

export function terminalAgentLabel(agentId: string): string {
  return TERMINAL_AGENTS.find(agent => agent.id === agentId)?.label ?? agentId;
}

const isNamed = (record: TerminalRecord) => !!record.title && record.title !== "Shell" && record.title !== record.agentId;

export function terminalTitle(record: TerminalRecord, branch?: string | null): string {
  if (isNamed(record)) return record.title;
  if (record.agentId) return record.agentTitle || terminalAgentLabel(record.agentId);
  if (record.command) return branch ? `${record.command} · ${branch}` : record.command;
  return "Shell";
}

export const isClosedTerminal = (record: TerminalRecord) => record.status === "closed";

export const resumesConversation = (record: TerminalRecord) => !!record.agentId && RESUMABLE_AGENTS.has(record.agentId);

export const ranInShell = (record: TerminalRecord) => !record.agentId || !!record.agentStartedAt;

export function terminalActivity(record: TerminalRecord): number {
  return Date.parse(record.lastActiveAt ?? record.closedAt ?? record.createdAt) || 0;
}

const byActivity = (a: TerminalRecord, b: TerminalRecord) => terminalActivity(b) - terminalActivity(a);

export function terminalsByWorkspace(records: TerminalRecord[]): Map<string, TerminalRecord[]> {
  const sorted = [...records].sort(byActivity);
  const groups = new Map<string, TerminalRecord[]>();
  for (const record of [...sorted.filter(r => !isClosedTerminal(r)), ...sorted.filter(isClosedTerminal)]) {
    groups.set(record.workspaceId, [...groups.get(record.workspaceId) ?? [], record]);
  }
  return groups;
}

export function recentlyClosed(records: TerminalRecord[], workspaceId: string, limit = 10): TerminalRecord[] {
  return records
    .filter(record => record.workspaceId === workspaceId && isClosedTerminal(record))
    .sort((a, b) => (Date.parse(b.closedAt ?? "") || terminalActivity(b)) - (Date.parse(a.closedAt ?? "") || terminalActivity(a)))
    .slice(0, limit);
}

export function nextShellOrdinal(ids: Iterable<string>, floor = 0): number {
  let highest = floor;
  for (const id of ids) {
    const ordinal = Number(/^t(\d+)$/.exec(id)?.[1] ?? NaN);
    if (Number.isFinite(ordinal)) highest = Math.max(highest, ordinal);
  }
  return highest + 1;
}

const listeners = new Set<() => void>();

export function terminalHistoryChanged(): void {
  for (const listener of [...listeners]) listener();
}

export function onTerminalHistoryChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const OUTPUT_REFRESH_MS = 5_000;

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
  let offChanged: (() => void) | undefined;
  void bridgeApi.onTerminalChanged(() => reload()).then(off => { if (live) offChanged = off; else off(); });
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
    offChanged?.();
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

export function useTerminalHistory(enabled = true): TerminalRecord[] {
  return useSyncExternalStore(enabled ? subscribe : noSubscription, enabled ? () => snapshot : emptySnapshot);
}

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

export function resetTerminalHistoryForTests() {
  stopWatching?.();
  stopWatching = undefined;
  subscribers.clear();
  snapshot = EMPTY;
  loading = false;
  reloadAfter = false;
  lastOutputRefresh = 0;
}
