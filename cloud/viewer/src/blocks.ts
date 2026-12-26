// Where this page's interactive blocks run and keep their state (A9): the
// sandbox host from the boot data, and per block the store a reader gets.
// Signed in, state lives in the page's room through `/api/a/:id/storage`;
// on a public link, `shared` is the published snapshot and `personal` stays
// in this browser.

import type { BlockStorage } from "@/components/interactive/rpc";
import { apiStorage, publicNamespace, publicStorage, sharedConsent, type SharedSnapshot } from "@/components/interactive/stores";
import type { SharedConsent } from "@/components/interactive/InteractiveBlock";
import type { Reading } from "./boot";

export interface Blocks {
  frame: { origin: string };
  storage: (blockId: string) => BlockStorage;
  /** Null for a reader nobody needs to ask: the owner, or one who cannot write `shared`. */
  consent: (blockId: string) => SharedConsent | null;
}

/** A store whose namespace is still being worked out; each call waits for it. */
function deferred(store: Promise<BlockStorage>): BlockStorage {
  return {
    get: async (scope, key) => (await store).get(scope, key),
    set: async (scope, key, value, ifRev) => (await store).set(scope, key, value, ifRev),
    delete: async (scope, key, ifRev) => (await store).delete(scope, key, ifRev),
    list: async (scope, options) => (await store).list(scope, options),
  };
}

const SHARED_WRITERS = new Set(["commenter", "editor"]);

/** The blocks of a page being read, or null when this site runs none. */
export function blocksFor(boot: Reading, pathname: string, snapshot: SharedSnapshot): Blocks | null {
  if (!boot.sandboxOrigin) return null;
  const frame = { origin: boot.sandboxOrigin };
  if (boot.mode === "private") {
    const asks = SHARED_WRITERS.has(boot.role) || (boot.role === "viewer" && boot.viewerSharedWrites);
    return {
      frame,
      storage: blockId => apiStorage(boot.artifactId, blockId),
      consent: blockId => (asks ? sharedConsent(boot.artifactId, blockId) : null),
    };
  }
  const token = /^\/p\/([^/]+)/.exec(pathname)?.[1] ?? pathname;
  const namespace = publicNamespace(token);
  return {
    frame,
    storage: blockId => deferred(namespace.then(space => publicStorage(space, blockId, snapshot))),
    consent: () => null,
  };
}
