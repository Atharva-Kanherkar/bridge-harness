import { useCallback, useEffect, useState } from "react";

export type DockPaneId = "changes" | "code" | "terminal" | "browser" | "transcript" | "tasks" | "github" | "inbox" | "context" | "work" | "device";

export type DockState = {
  open: boolean;
  width: number;
  pane: DockPaneId;
  expanded: boolean;
  visited: DockPaneId[];
};

export type DockAction =
  | { type: "toggle" }
  | { type: "open-pane"; pane: DockPaneId }
  | { type: "set-width"; width: number; available: number }
  | { type: "toggle-expanded" };

export const DOCK_PANES: readonly DockPaneId[] = ["changes", "code", "terminal", "browser", "transcript", "tasks", "github", "inbox", "context", "work", "device"];

export function dockPaneChord(pane: DockPaneId): string | null {
  const index = DOCK_PANES.indexOf(pane);
  return index >= 0 && index < 9 ? String(index + 1) : null;
}

export const MIN_DOCK_WIDTH = 320;
export const MAX_DOCK_WIDTH = 1080;
export const MIN_CONVERSATION_WIDTH = 440;
export const DEFAULT_DOCK_WIDTH = 440;
export const DOCK_SHEET_THRESHOLD = MIN_DOCK_WIDTH + MIN_CONVERSATION_WIDTH;

const DEFAULT_PANE: DockPaneId = "changes";

export function isDockPaneId(value: unknown): value is DockPaneId {
  return DOCK_PANES.includes(value as DockPaneId);
}

export function defaultDockState(): DockState {
  return { open: false, width: DEFAULT_DOCK_WIDTH, pane: DEFAULT_PANE, expanded: false, visited: [] };
}

export function clampDockWidth(width: number, available: number): number {
  const max = Math.min(MAX_DOCK_WIDTH, available - MIN_CONVERSATION_WIDTH);
  return Math.max(MIN_DOCK_WIDTH, Math.min(max, width));
}

export function dockReducer(state: DockState, action: DockAction): DockState {
  switch (action.type) {
    case "toggle":
      if (state.open) return { ...state, open: false, expanded: false };
      return {
        ...state,
        open: true,
        visited: state.visited.includes(state.pane) ? state.visited : [...state.visited, state.pane],
      };
    case "open-pane": {
      const visited = state.visited.includes(action.pane) ? state.visited : [...state.visited, action.pane];
      return { ...state, open: true, pane: action.pane, visited };
    }
    case "set-width":
      return { ...state, width: clampDockWidth(action.width, action.available) };
    case "toggle-expanded":
      return state.open ? { ...state, expanded: !state.expanded } : state;
  }
}

const STORAGE_PREFIX = "bridge.dock.v1.";

export function readDockState(key: string, storage: Pick<Storage, "getItem"> = localStorage): DockState {
  let raw: string | null = null;
  try {
    raw = storage.getItem(STORAGE_PREFIX + key);
  } catch {
    return defaultDockState();
  }
  if (!raw) return defaultDockState();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultDockState();
  }
  if (typeof parsed !== "object" || parsed === null) return defaultDockState();

  const record = parsed as Record<string, unknown>;
  if (typeof record.open !== "boolean" || typeof record.expanded !== "boolean" || typeof record.width !== "number" || !Number.isFinite(record.width)) {
    return defaultDockState();
  }
  const saved = record.pane === "clone" ? "browser" : record.pane;
  const pane = isDockPaneId(saved) ? saved : DEFAULT_PANE;
  const width = Math.max(MIN_DOCK_WIDTH, Math.min(MAX_DOCK_WIDTH, record.width));
  return {
    open: record.open,
    width,
    pane,
    expanded: record.expanded,
    visited: record.open ? [pane] : [],
  };
}

export function writeDockState(key: string, state: DockState, storage: Pick<Storage, "setItem"> = localStorage): void {
  const record = { open: state.open, width: state.width, pane: state.pane, expanded: state.expanded };
  try {
    storage.setItem(STORAGE_PREFIX + key, JSON.stringify(record));
  } catch {
  }
}

export function useDockLayout(key: string | undefined): [DockState, (action: DockAction) => void] {
  const [state, setState] = useState<DockState>(() => (key ? readDockState(key) : defaultDockState()));

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- an action dispatched beside the key change must reach the screen first
    setState(key ? readDockState(key) : defaultDockState());
  }, [key]);

  const dispatch = useCallback((action: DockAction) => {
    setState(previous => {
      const next = dockReducer(previous, action);
      if (key) writeDockState(key, next);
      return next;
    });
  }, [key]);

  return [state, dispatch];
}

export const DOCK_BADGE_MAX = 99;

export function dockBadgeText(count: number): string {
  return count > DOCK_BADGE_MAX ? `${DOCK_BADGE_MAX}+` : String(count);
}
