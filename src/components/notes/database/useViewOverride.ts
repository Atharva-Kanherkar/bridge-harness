import { useCallback, useMemo, useState } from "react";
import type { NoteDatabaseView, NoteGroupBy, NoteSort } from "../../../types";
import { readFilter, writeFilter } from "./viewModel";

export interface ViewQuery {
  filter: unknown;
  sorts: NoteSort[];
  groupBy: NoteGroupBy | null;
}

export function savedQuery(view: NoteDatabaseView): ViewQuery {
  return { filter: writeFilter(readFilter(view.filter)), sorts: view.sorts ?? [], groupBy: view.groupBy ? { property: view.groupBy.property, dateBucket: view.groupBy.dateBucket ?? null } : null };
}

const normal = (query: ViewQuery) => JSON.stringify([writeFilter(readFilter(query.filter)), query.sorts.map(sort => [sort.property, sort.direction]), query.groupBy ? [query.groupBy.property, query.groupBy.dateBucket ?? null] : null]);
export const sameQuery = (a: ViewQuery, b: ViewQuery) => normal(a) === normal(b);

export interface ViewOverride {
  effective: (view: NoteDatabaseView) => ViewQuery;
  dirty: (view: NoteDatabaseView) => boolean;
  change: (view: NoteDatabaseView, patch: Partial<ViewQuery>) => void;
  reset: (view: NoteDatabaseView) => void;
  save: (view: NoteDatabaseView, save: (query: ViewQuery) => Promise<boolean | void> | boolean | void) => Promise<void>;
}

export function useViewOverride(): ViewOverride {
  const [overrides, setOverrides] = useState<Record<string, ViewQuery>>({});
  const effective = useCallback((view: NoteDatabaseView) => overrides[view.id] ?? savedQuery(view), [overrides]);
  const dirty = useCallback((view: NoteDatabaseView) => !!overrides[view.id] && !sameQuery(overrides[view.id], savedQuery(view)), [overrides]);
  const drop = useCallback((view: NoteDatabaseView) => setOverrides(current => {
    if (!(view.id in current)) return current;
    const next = { ...current };
    delete next[view.id];
    return next;
  }), []);
  const change = useCallback((view: NoteDatabaseView, patch: Partial<ViewQuery>) => setOverrides(current => {
    const next = { ...(current[view.id] ?? savedQuery(view)), ...patch };
    if (sameQuery(next, savedQuery(view))) {
      const rest = { ...current };
      delete rest[view.id];
      return rest;
    }
    return { ...current, [view.id]: next };
  }), []);
  const save = useCallback(async (view: NoteDatabaseView, write: (query: ViewQuery) => Promise<boolean | void> | boolean | void) => {
    const query = overrides[view.id];
    if (!query) return;
    try {
      if ((await write({ ...query, filter: writeFilter(readFilter(query.filter)) })) === false) return;
    } catch {
      return;
    }
    setOverrides(current => {
      if (current[view.id] !== query) return current;
      const rest = { ...current };
      delete rest[view.id];
      return rest;
    });
  }, [overrides]);
  return useMemo(() => ({ effective, dirty, change, reset: drop, save }), [effective, dirty, change, drop, save]);
}
