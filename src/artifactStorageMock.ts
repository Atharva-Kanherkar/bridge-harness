// Interactive blocks' state without a backend (A9): one in-memory room per
// page, with the cloud's revisions and compare-and-set, so the plain-browser
// app and tests behave like a synced page.

import type {
  ArtifactStorageDeleted,
  ArtifactStorageList,
  ArtifactStorageValue,
  ArtifactStorageWritten,
  DeleteArtifactStorageParams,
  GetArtifactStorageParams,
  ListArtifactStorageParams,
  SetArtifactStorageParams,
} from "./protocol/generated/protocol";

const rows = new Map<string, { value: string; rev: number }>();
const name = (page: string, block: string, scope: string, key: string) => JSON.stringify([page, block, scope, key]);

/** Thrown as the backend would: `artifact_stale` with a `storage_conflict` detail. */
function conflict(current: { value: string; rev: number } | undefined) {
  return Object.assign(new Error("This block's value changed since it was read."), {
    code: 3101,
    kind: "artifact_stale",
    data: { kind: "storage_conflict", currentRev: current?.rev ?? 0, currentValue: current?.value ?? null },
  });
}

export function resetMockArtifactStorage() {
  rows.clear();
}

export async function mockGetArtifactStorage(params: GetArtifactStorageParams): Promise<ArtifactStorageValue> {
  const row = rows.get(name(params.pageId, params.blockId, params.scope, params.key));
  return row ? { value: row.value, rev: row.rev } : { value: null, rev: 0 };
}

export async function mockSetArtifactStorage(params: SetArtifactStorageParams): Promise<ArtifactStorageWritten> {
  const at = name(params.pageId, params.blockId, params.scope, params.key);
  const row = rows.get(at);
  if (params.ifRev !== undefined && params.ifRev !== null && params.ifRev !== (row?.rev ?? 0)) throw conflict(row);
  const rev = (row?.rev ?? 0) + 1;
  rows.set(at, { value: params.value, rev });
  return { rev };
}

export async function mockDeleteArtifactStorage(params: DeleteArtifactStorageParams): Promise<ArtifactStorageDeleted> {
  const at = name(params.pageId, params.blockId, params.scope, params.key);
  const row = rows.get(at);
  if (params.ifRev !== undefined && params.ifRev !== null && params.ifRev !== (row?.rev ?? 0)) throw conflict(row);
  return { deleted: rows.delete(at) };
}

export async function mockListArtifactStorage(params: ListArtifactStorageParams): Promise<ArtifactStorageList> {
  const limit = params.limit ?? 100;
  const items = [...rows.entries()]
    .map(([at, row]) => ({ at: JSON.parse(at) as string[], row }))
    .filter(({ at: [page, block, scope, key] }) => page === params.pageId && block === params.blockId && scope === params.scope && (key ?? "").startsWith(params.prefix ?? "") && (!params.cursor || (key ?? "") > params.cursor))
    .map(({ at, row }) => ({ key: at[3] ?? "", value: row.value, rev: row.rev }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const page = items.slice(0, limit);
  return { items: page, cursor: items.length > limit ? (page.at(-1)?.key ?? null) : null };
}
