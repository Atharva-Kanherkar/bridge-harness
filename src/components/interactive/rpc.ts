// The host's side of an interactive block's requests (A9). Every request
// arrives on the host's own `MessagePort`; this checks its shape, asks the
// surface's store, and shapes the answer. Nothing here trusts the block: a
// bad request is answered with an error, never thrown at the page.

export type StorageScope = "personal" | "shared";

export interface StorageItem {
  key: string;
  value: string;
  rev: number;
}

/** One block's state on one surface: the web API, the public link, or Bridge. */
export interface BlockStorage {
  get(scope: StorageScope, key: string): Promise<{ value: string | null; rev: number }>;
  set(scope: StorageScope, key: string, value: string, ifRev: number | null): Promise<{ rev: number }>;
  delete(scope: StorageScope, key: string, ifRev: number | null): Promise<{ deleted: boolean }>;
  list(scope: StorageScope, options: { prefix: string; cursor: string | null; limit: number }): Promise<{ items: StorageItem[]; cursor: string | null }>;
}

/** A refusal the block sees as `error.code`, with any extra fields beside it. */
export class BlockError extends Error {
  constructor(
    readonly code: string,
    message: string = code,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface BlockFile {
  filename: string;
  mime: string;
  bytes: Uint8Array;
}

export interface HostHooks {
  storage: BlockStorage;
  /** Asked before a `shared` write until the reader agrees; absent when nobody needs asking. */
  confirmShared?: () => Promise<boolean>;
  /** Shows the file to the reader and resolves with whether they saved it. */
  offerDownload: (file: BlockFile) => Promise<boolean>;
  /** Whether the reader is in the block now; it may copy only then. */
  focused: () => boolean;
  /** Puts text on the clipboard and resolves with whether it got there. */
  copy: (text: string) => Promise<boolean>;
  /** The block's script failed. One line of the block's own text: data, never instructions. */
  problem?: (text: string) => void;
  resize: (height: number) => void;
}

export interface Reply {
  bridge: 1;
  id: number;
  result?: unknown;
  error?: { code: string; message: string } & Record<string, unknown>;
}

export const LIMITS = {
  keyBytes: 256,
  valueBytes: 256 * 1024,
  listLimit: 100,
  downloadBytes: 10 * 1024 * 1024,
  copyBytes: 100 * 1024,
  problemChars: 500,
  minHeight: 48,
  maxHeight: 1200,
} as const;

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text).length;

function scopeOf(value: unknown): StorageScope {
  if (value === "personal" || value === "shared") return value;
  throw new BlockError("bad_request", "scope must be \"personal\" or \"shared\"");
}

function keyOf(value: unknown, field = "key"): string {
  if (typeof value !== "string" || value.length === 0 || bytesOf(value) > LIMITS.keyBytes) throw new BlockError("bad_request", `${field} must be a string of 1 to 256 bytes`);
  return value;
}

function ifRevOf(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new BlockError("bad_request", "ifRev must be a whole number from 0");
  return value;
}

const MIME = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i;

/** A name the reader's system can save: no folders, no control characters. */
export function safeFilename(value: unknown): string {
  if (typeof value !== "string") throw new BlockError("bad_request", "filename must be a string");
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/^\.+/, "").trim().slice(0, 200);
  if (!name) throw new BlockError("bad_request", "filename is empty");
  return name;
}

function decodeBase64(value: unknown): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new BlockError("bad_request", "dataBase64 must be base64");
  if ((value.length * 3) / 4 > LIMITS.downloadBytes + 3) throw new BlockError("too_large", "A download can be at most 10 MB", { limit: LIMITS.downloadBytes });
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new BlockError("bad_request", "dataBase64 must be base64");
  }
  if (binary.length > LIMITS.downloadBytes) throw new BlockError("too_large", "A download can be at most 10 MB", { limit: LIMITS.downloadBytes });
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** What a block says went wrong, as one bounded line, or null when it said nothing. */
export function problemLine(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value.slice(0, 4 * LIMITS.problemChars).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return line.slice(0, LIMITS.problemChars).replace(/[\uD800-\uDBFF]$/, "") || null;
}

async function run(method: string, params: Record<string, unknown>, hooks: HostHooks): Promise<unknown> {
  switch (method) {
    case "storage.get":
      return hooks.storage.get(scopeOf(params.scope), keyOf(params.key));
    case "storage.set": {
      const scope = scopeOf(params.scope);
      const key = keyOf(params.key);
      if (typeof params.value !== "string" || bytesOf(params.value) > LIMITS.valueBytes) throw new BlockError("bad_request", "value must be a string of at most 256 KB");
      const ifRev = ifRevOf(params.ifRev);
      if (scope === "shared" && hooks.confirmShared && !(await hooks.confirmShared())) throw new BlockError("declined", "The reader did not agree to share this");
      return hooks.storage.set(scope, key, params.value, ifRev);
    }
    case "storage.delete": {
      const scope = scopeOf(params.scope);
      const key = keyOf(params.key);
      const ifRev = ifRevOf(params.ifRev);
      if (scope === "shared" && hooks.confirmShared && !(await hooks.confirmShared())) throw new BlockError("declined", "The reader did not agree to share this");
      return hooks.storage.delete(scope, key, ifRev);
    }
    case "storage.list": {
      const scope = scopeOf(params.scope);
      const prefix = params.prefix === undefined || params.prefix === null ? "" : params.prefix;
      if (typeof prefix !== "string" || bytesOf(prefix) > LIMITS.keyBytes) throw new BlockError("bad_request", "prefix must be a string of at most 256 bytes");
      const cursor = params.cursor === undefined || params.cursor === null ? null : keyOf(params.cursor, "cursor");
      const limit = params.limit === undefined || params.limit === null ? LIMITS.listLimit : params.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LIMITS.listLimit) throw new BlockError("bad_request", "limit must be 1 to 100");
      return hooks.storage.list(scope, { prefix, cursor, limit });
    }
    case "host.requestDownload": {
      const filename = safeFilename(params.filename);
      const mime = typeof params.mime === "string" && MIME.test(params.mime) ? params.mime : "application/octet-stream";
      const bytes = decodeBase64(params.dataBase64);
      return { saved: await hooks.offerDownload({ filename, mime, bytes }) };
    }
    case "host.copy": {
      const { text } = params;
      if (typeof text !== "string" || text.length === 0) throw new BlockError("bad_request", "text must be a string that is not empty");
      if (bytesOf(text) > LIMITS.copyBytes) throw new BlockError("too_large", "A block can copy at most 100 KB", { limit: LIMITS.copyBytes });
      if (!hooks.focused()) throw new BlockError("not_focused", "A block can copy only while the reader is using it");
      return { copied: await hooks.copy(text) };
    }
    default:
      throw new BlockError("unknown_method", `No method ${method.slice(0, 64)}`);
  }
}

/**
 * The answer to one message from the block, or null when it needs none (a
 * resize, an error report, or something that is not a request at all).
 */
export async function answer(message: unknown, hooks: HostHooks): Promise<Reply | null> {
  if (!message || typeof message !== "object") return null;
  const { bridge, id, method, params } = message as Record<string, unknown>;
  if (bridge !== 1 || typeof id !== "number" || !Number.isSafeInteger(id) || id < 0 || typeof method !== "string") return null;
  const args = params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  if (method === "host.resize") {
    const height = args.height;
    if (typeof height === "number" && Number.isFinite(height)) hooks.resize(Math.min(LIMITS.maxHeight, Math.max(LIMITS.minHeight, Math.ceil(height))));
    return null;
  }
  if (method === "host.error") {
    const line = problemLine(args.message);
    if (line) hooks.problem?.(line);
    return null;
  }
  if (id === 0) return null;
  try {
    return { bridge: 1, id, result: await run(method, args, hooks) };
  } catch (error) {
    if (error instanceof BlockError) return { bridge: 1, id, error: { ...error.extra, code: error.code, message: error.message } }; // raw-error: our own fixed text, sent to the block
    return { bridge: 1, id, error: { code: "failed", message: "The page could not do that" } };
  }
}
