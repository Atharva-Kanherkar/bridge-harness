import type { SessionForestSnapshot } from "./types";

export const FIRST_PAGE_ENTRIES = 160;

const partialForests = new WeakSet<SessionForestSnapshot>();

export function markPartialForest(value: SessionForestSnapshot): SessionForestSnapshot {
  partialForests.add(value);
  return value;
}

export function isPartialForest(value: SessionForestSnapshot | undefined): boolean {
  return !!value && partialForests.has(value);
}

export function pageIsComplete(page: SessionForestSnapshot, requested = FIRST_PAGE_ENTRIES): boolean {
  const window = page.entryWindow as SessionForestSnapshot["entryWindow"] | undefined;
  if (!window) return true;
  return window.returned >= window.total || window.returned > requested;
}

export function estimateForestBytes(value: unknown): number {
  let bytes = 0;
  const stack: unknown[] = [value];
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === "string") bytes += node.length * 2 + 2;
    else if (typeof node === "number" || typeof node === "boolean") bytes += 8;
    else if (Array.isArray(node)) { bytes += 2; for (const item of node) stack.push(item); }
    else if (node && typeof node === "object") {
      for (const [key, item] of Object.entries(node)) { bytes += key.length * 2 + 4; stack.push(item); }
    }
  }
  return bytes;
}

export interface CachedForest {
  value: SessionForestSnapshot;
  digest?: string;
  partial: boolean;
}

export class ForestCache {
  private entries = new Map<string, CachedForest & { bytes: number }>();
  private bytes = 0;
  constructor(private maxEntries = 8, private maxBytes = 48 * 1024 * 1024, private pageEntries = FIRST_PAGE_ENTRIES) {}
  get(id: string) {
    return this.peek(id)?.value;
  }
  peek(id: string): CachedForest | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    this.entries.delete(id);
    this.entries.set(id, entry);
    return { value: entry.value, digest: entry.digest, partial: entry.partial };
  }
  set(id: string, value: SessionForestSnapshot, digest?: string) {
    const old = this.entries.get(id);
    if (old) { this.bytes -= old.bytes; this.entries.delete(id); }
    let stored = value;
    let partial = isPartialForest(value);
    let bytes = estimateForestBytes(value);
    if (bytes > this.maxBytes && value.entries.length > this.pageEntries) {
      stored = markPartialForest({ ...value, entries: value.entries.slice(-this.pageEntries) });
      partial = true;
      bytes = estimateForestBytes(stored);
    }
    if (bytes > this.maxBytes) return;
    this.entries.set(id, { value: stored, digest: partial ? undefined : digest, partial, bytes });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(oldest)!.bytes;
      this.entries.delete(oldest);
    }
  }
  has(id: string) { return this.entries.has(id); }
  get size() { return this.entries.size; }
  get retainedBytes() { return this.bytes; }
}
