import { useCallback, useSyncExternalStore } from "react";
import { DOCK_PANES, type DockPaneId } from "./dockLayout";

export const CORE_DOCK_PANES: readonly DockPaneId[] = ["work", "changes", "terminal", "browser"];
export const DOCK_ADDED_KEY = "bridge.dock.added.v1";
export const MAX_REMEMBERED_CHATS = 200;

type PaneLike = { id: DockPaneId; available: boolean; badge?: number; alert?: boolean };

export function splitDockPanes<T extends PaneLike>(panes: readonly T[], { active, added, visited = [] }: { active?: DockPaneId | null; added: readonly DockPaneId[]; visited?: readonly DockPaneId[] }): { shown: T[]; hidden: T[] } {
  const shown: T[] = [];
  const hidden: T[] = [];
  for (const pane of panes) {
    const earned = pane.id === active
      || visited.includes(pane.id)
      || added.includes(pane.id)
      || (pane.available && (CORE_DOCK_PANES.includes(pane.id) || !!pane.badge || !!pane.alert));
    (earned ? shown : hidden).push(pane);
  }
  return { shown, hidden };
}

type Stored = Record<string, { panes: DockPaneId[]; at: number }>;

const EMPTY: readonly DockPaneId[] = [];
const listeners = new Set<() => void>();
let cache: Stored | null = null;

function isPane(value: unknown): value is DockPaneId {
  return typeof value === "string" && (DOCK_PANES as readonly string[]).includes(value);
}

export function parseAddedPanes(raw: string | null): Stored {
  if (!raw) return {};
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const clean: Stored = {};
  for (const [sessionId, entry] of Object.entries(stored as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const { panes, at } = entry as { panes?: unknown; at?: unknown };
    if (!Array.isArray(panes) || typeof at !== "number") continue;
    const valid = [...new Set(panes.filter(isPane))];
    if (valid.length) clean[sessionId] = { panes: valid, at };
  }
  return clean;
}

function read(): Stored {
  if (cache === null) {
    let raw: string | null = null;
    try {
      raw = typeof localStorage === "undefined" ? null : localStorage.getItem(DOCK_ADDED_KEY);
    } catch {
      raw = null;
    }
    cache = parseAddedPanes(raw);
  }
  return cache;
}

function notify() {
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key !== null && event.key !== DOCK_ADDED_KEY) return;
    cache = null;
    notify();
  });
}

export function pruneAddedPanes(stored: Stored, cap = MAX_REMEMBERED_CHATS): Stored {
  const entries = Object.entries(stored);
  if (entries.length <= cap) return stored;
  return Object.fromEntries(entries.sort(([, a], [, b]) => b.at - a.at).slice(0, cap));
}

export function readAddedPanes(sessionId: string | null | undefined): readonly DockPaneId[] {
  if (!sessionId) return EMPTY;
  return read()[sessionId]?.panes ?? EMPTY;
}

export function addPaneToChat(sessionId: string, pane: DockPaneId, now = Date.now()): readonly DockPaneId[] {
  cache = null;
  const stored = read();
  const current = stored[sessionId]?.panes ?? [];
  const next = pruneAddedPanes({ ...stored, [sessionId]: { panes: current.includes(pane) ? current : [...current, pane], at: now } });
  cache = next;
  try {
    localStorage.setItem(DOCK_ADDED_KEY, JSON.stringify(next));
  } catch {
  }
  notify();
  return next[sessionId].panes;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAddedPanes(sessionId: string | null | undefined): [readonly DockPaneId[], (pane: DockPaneId) => void] {
  const added = useSyncExternalStore(subscribe, () => readAddedPanes(sessionId), () => readAddedPanes(sessionId));
  const add = useCallback((pane: DockPaneId) => { if (sessionId) addPaneToChat(sessionId, pane); }, [sessionId]);
  return [added, add];
}

export function resetAddedPanesCache() {
  cache = null;
}
