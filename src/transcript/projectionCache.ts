/// <reference types="vite/client" />
import { projectSessionConversation, type ConversationItem } from "../conversation";
import type { SessionEntry } from "../types";

const MAX_LEAVES_PER_ARRAY = 4;

interface LeafVariant {
  leaf: string | null;
  items: ConversationItem[];
}

interface EntryVariants {
  variants: LeafVariant[];
}

let cache = new WeakMap<SessionEntry[], EntryVariants>();

function project(entries: SessionEntry[], leaf: string | null): ConversationItem[] {
  const items = projectSessionConversation(entries, leaf);
  if (import.meta.env.DEV) Object.freeze(items);
  return items;
}

export function projectSessionConversationCached(
  entries: SessionEntry[],
  activeLeafId: string | null,
): ConversationItem[] {
  const leaf = activeLeafId ?? null;
  const cached = cache.get(entries);
  if (cached) {
    const index = cached.variants.findIndex(variant => variant.leaf === leaf);
    if (index !== -1) {
      const [hit] = cached.variants.splice(index, 1);
      cached.variants.unshift(hit);
      return hit.items;
    }
    const items = project(entries, leaf);
    cached.variants.unshift({ leaf, items });
    if (cached.variants.length > MAX_LEAVES_PER_ARRAY) cached.variants.pop();
    return items;
  }

  const items = project(entries, leaf);
  cache.set(entries, { variants: [{ leaf, items }] });
  return items;
}

export function resetProjectionCache(): void {
  cache = new WeakMap();
}
