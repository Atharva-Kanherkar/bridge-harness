import type { DatabaseGroup, DatabaseQueryResult, DatabaseRow, NoteDatabase, NoteDatabaseView, QueryDatabaseParams } from "../../../types";
import type { CellHost } from "./PropertyCell";
import type { ViewQuery } from "./useViewOverride";
import { countConditions, isGroup, MAX_CONDITIONS, readFilter, writeFilter, type Condition, type FieldColumn, type Group } from "./viewModel";

export interface ViewBodyProps {
  database: NoteDatabase;
  view: NoteDatabaseView;
  query: ViewQuery;
  rows: DatabaseRow[];
  groups: DatabaseGroup[] | null;
  run: (params: Omit<QueryDatabaseParams, "databaseId">) => Promise<DatabaseQueryResult>;
  version: number;
  host: CellHost;
  onCommit: (row: DatabaseRow, column: FieldColumn, value: unknown) => Promise<boolean>;
  onNewRow: (initial?: { column: FieldColumn; value: unknown }) => Promise<string | null>;
  onOpenRow: (id: string) => void;
}

export function composeFilter(base: unknown, conditions: Condition[]): unknown | null {
  const top = readFilter(base);
  const alwaysTrue = top.join === "or" && top.items.some(item => isGroup(item) && !item.items.length);
  let composed: Group;
  if (!top.items.length || alwaysTrue) composed = { join: "and", items: conditions };
  else if (top.join === "and") composed = { join: "and", items: [...top.items, ...conditions] };
  else composed = {
    join: "or",
    items: top.items.flatMap((item): (Condition | Group)[] => {
      if (!isGroup(item)) return [{ join: "and", items: [item, ...conditions] }];
      return item.join === "and" ? [{ join: "and", items: [...item.items, ...conditions] }] : item.items.map(sub => ({ join: "and" as const, items: [sub, ...conditions] }));
    }),
  };
  return countConditions(composed) <= MAX_CONDITIONS ? writeFilter(composed) : null;
}

export async function readAll(run: ViewBodyProps["run"], params: Omit<QueryDatabaseParams, "databaseId" | "limit" | "cursor">): Promise<DatabaseRow[]> {
  const rows: DatabaseRow[] = [];
  let cursor: string | null = null;
  do {
    const result: DatabaseQueryResult = await run({ ...params, limit: 500, cursor });
    rows.push(...result.rows);
    cursor = result.nextCursor ?? null;
  } while (cursor);
  return rows;
}

export async function readWith(run: ViewBodyProps["run"], base: unknown, sorts: QueryDatabaseParams["sorts"], conditions: Condition[], matches: (row: DatabaseRow) => boolean): Promise<DatabaseRow[]> {
  const composed = composeFilter(base, conditions);
  return composed !== null ? readAll(run, { filter: composed, sorts }) : (await readAll(run, { filter: base ?? null, sorts })).filter(matches);
}
