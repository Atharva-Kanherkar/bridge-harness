// Where an interactive block's state lives on each web surface (A9):
//
// - a signed-in reader on `/a/`: `PageRoom`, through `/api/a/:id/storage`;
// - a signed-out reader on a public link: `shared` is the snapshot published
//   with the version, read-only, and `personal` stays in this browser's
//   `localStorage` (1 MB per page). Nothing leaves the tab.
//
// Bridge's store, through the core, is in `bridgeStorage.ts`.

import { BlockError, type BlockStorage, type StorageItem, type StorageScope } from "./rpc";

/** A refusal from the storage API, in the shape the block sees. */
function refusal(status: number, body: Record<string, unknown>): BlockError {
  const code = typeof body.error === "string" ? body.error : status === 401 ? "signed_out" : "failed";
  if (code === "storage_conflict") return new BlockError(code, "The value changed since it was read", { currentRev: body.current_rev, currentValue: body.current_value });
  if (code === "quota_exceeded") return new BlockError(code, "This page has no room for that", { resource: body.resource, limit: body.limit, used: body.used });
  if (code === "storage_write_refused") return new BlockError(code, "You cannot change what everyone sees on this page");
  return new BlockError(code, "The page could not save that");
}

/** A signed-in reader's block state on `/a/<artifactId>`. */
export function apiStorage(artifactId: string, blockId: string, fetcher: typeof fetch = fetch): BlockStorage {
  const base = `/api/a/${encodeURIComponent(artifactId)}/storage`;
  const query = (fields: Record<string, string | number | null | undefined>) => {
    const search = new URLSearchParams({ block_id: blockId });
    for (const [name, value] of Object.entries(fields)) if (value !== null && value !== undefined) search.set(name, String(value));
    return `${base}?${search}`;
  };
  const send = async <T>(url: string, init: RequestInit = {}): Promise<T> => {
    let response: Response;
    try {
      response = await fetcher(url, { credentials: "same-origin", ...init });
    } catch {
      throw new BlockError("offline", "The page could not reach Bridge");
    }
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw refusal(response.status, body);
    return body as T;
  };
  return {
    get: (scope, key) => send(query({ scope, key })),
    set: (scope, key, value, ifRev) =>
      send(base, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ block_id: blockId, scope, key, value, ...(ifRev === null ? {} : { if_rev: ifRev }) }) }),
    delete: (scope, key, ifRev) => send(query({ scope, key, if_rev: ifRev }), { method: "DELETE" }),
    list: (scope, { prefix, cursor, limit }) => send(query({ scope, prefix: prefix || null, cursor, limit })),
  };
}

/** One page's shared state as published: `{ blockId: { key: value } }`. */
export type SharedSnapshot = Record<string, Record<string, string>>;

export const LOCAL_BYTES = 1024 * 1024;

const encoder = new TextEncoder();

/** The `localStorage` namespace of one public link: the first 16 hex of its token's SHA-256. */
export async function publicNamespace(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token)));
  return [...digest.slice(0, 8)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

interface LocalRow {
  v: string;
  r: number;
}

/**
 * A signed-out reader's block state on a public link: `shared` from the
 * published snapshot, read-only; `personal` in this browser under
 * `bridge:art:<namespace>:<blockId>:<key>`, at most 1 MB per page.
 */
export function publicStorage(namespace: string, blockId: string, snapshot: SharedSnapshot | null, local: Storage | null = safeLocalStorage()): BlockStorage {
  const pagePrefix = `bridge:art:${namespace}:`;
  const blockPrefix = `${pagePrefix}${blockId}:`;
  // Own keys only: `constructor` or `__proto__` must read as absent or as data.
  const shared: Record<string, string> = snapshot && Object.hasOwn(snapshot, blockId) ? (snapshot[blockId] ?? {}) : {};
  const store = () => {
    if (!local) throw new BlockError("storage_unavailable", "This browser keeps no data for this page");
    return local;
  };
  const read = (key: string): LocalRow | null => {
    const raw = store().getItem(blockPrefix + key);
    if (raw === null) return null;
    try {
      const row = JSON.parse(raw) as LocalRow;
      return typeof row.v === "string" && typeof row.r === "number" ? row : null;
    } catch {
      return null;
    }
  };
  const used = () => {
    const storage = store();
    let total = 0;
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index);
      if (name?.startsWith(pagePrefix)) total += encoder.encode(name).length + encoder.encode(storage.getItem(name) ?? "").length;
    }
    return total;
  };
  const conflict = (row: LocalRow | null, ifRev: number | null) => {
    if (ifRev === null || ifRev === (row?.r ?? 0)) return;
    throw new BlockError("storage_conflict", "The value changed since it was read", { currentRev: row?.r ?? 0, currentValue: row?.v ?? null });
  };
  const signIn = () => new BlockError("sign_in_required", "Sign in to change what everyone sees on this page");
  return {
    async get(scope, key) {
      if (scope === "shared") return Object.hasOwn(shared, key) ? { value: shared[key] ?? null, rev: 1 } : { value: null, rev: 0 };
      const row = read(key);
      return row ? { value: row.v, rev: row.r } : { value: null, rev: 0 };
    },
    async set(scope, key, value, ifRev) {
      if (scope === "shared") throw signIn();
      const row = read(key);
      conflict(row, ifRev);
      const next: LocalRow = { v: value, r: (row?.r ?? 0) + 1 };
      const name = blockPrefix + key;
      const stored = JSON.stringify(next);
      const before = row === null ? 0 : encoder.encode(name).length + encoder.encode(store().getItem(name) ?? "").length;
      const now = used();
      const after = now - before + encoder.encode(name).length + encoder.encode(stored).length;
      if (after > now && after > LOCAL_BYTES) throw new BlockError("quota_exceeded", "This page keeps at most 1 MB in this browser", { resource: "local_bytes", limit: LOCAL_BYTES, used: now });
      try {
        store().setItem(name, stored);
      } catch {
        throw new BlockError("quota_exceeded", "This browser has no room for that", { resource: "local_bytes", limit: LOCAL_BYTES, used: now });
      }
      return { rev: next.r };
    },
    async delete(scope, key, ifRev) {
      if (scope === "shared") throw signIn();
      const row = read(key);
      conflict(row, ifRev);
      if (!row) return { deleted: false };
      store().removeItem(blockPrefix + key);
      return { deleted: true };
    },
    async list(scope, { prefix, cursor, limit }) {
      let rows: StorageItem[];
      if (scope === "shared") rows = Object.entries(shared).map(([key, value]) => ({ key, value, rev: 1 }));
      else {
        const storage = store();
        rows = [];
        for (let index = 0; index < storage.length; index += 1) {
          const name = storage.key(index);
          if (!name?.startsWith(blockPrefix)) continue;
          const row = read(name.slice(blockPrefix.length));
          if (row) rows.push({ key: name.slice(blockPrefix.length), value: row.v, rev: row.r });
        }
      }
      const sorted = rows.filter(row => row.key.startsWith(prefix) && (cursor === null || row.key > cursor)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const items = sorted.slice(0, limit);
      return { items, cursor: sorted.length > limit ? (items.at(-1)?.key ?? null) : null };
    },
  };
}

export function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Whether the reader already agreed to share on this block: kept in this
 * browser per page and block, so they are asked once.
 */
export function sharedConsent(surface: string, blockId: string, local: Storage | null = safeLocalStorage()) {
  const name = `bridge:shared-ok:${surface}:${blockId}`;
  return {
    given: () => {
      try {
        return local?.getItem(name) === "1";
      } catch {
        return false;
      }
    },
    remember: () => {
      try {
        local?.setItem(name, "1");
      } catch {
        // Asked again next time; nothing is lost.
      }
    },
  };
}

export type { StorageScope };
