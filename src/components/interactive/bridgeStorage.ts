// An HTML block's state in Bridge (A9): the page's room, through the core's
// `artifacts/*_artifact_storage` methods. Refusals come back as the same codes
// a block sees on the web.

import { bridgeApi } from "../../api";
import { BlockError, type BlockStorage } from "./rpc";

/** The typed detail an artifact error carries, from Tauri or the web daemon. */
function detailOf(error: unknown): { code: number | null; data: Record<string, unknown> | null; message: string } {
  const value = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
  const data = value.data && typeof value.data === "object" ? (value.data as Record<string, unknown>) : null;
  return { code: typeof value.code === "number" ? value.code : null, data, message: typeof value.message === "string" ? value.message : String(error) }; // raw-error: goes to the block as a failed call's message, never shown by Bridge
}

export function blockErrorOf(error: unknown): BlockError {
  const { data, message } = detailOf(error);
  switch (data?.kind) {
    case "storage_conflict":
      return new BlockError("storage_conflict", "The value changed since it was read", { currentRev: data.currentRev ?? 0, currentValue: data.currentValue ?? null });
    case "quota_exceeded":
      return new BlockError("quota_exceeded", "This page has no room for that", { resource: data.resource, limit: data.limit, used: data.used });
    case "policy_refused":
      return data.reason === "storage_write_refused" ? new BlockError("storage_write_refused", "You cannot change what everyone sees on this page") : new BlockError("failed", message);
    case "not_available":
      return new BlockError("storage_unavailable", "This page keeps no block state until it syncs with Bridge Cloud");
    default:
      return new BlockError("failed", message.slice(0, 200));
  }
}

const refusing = <T>(promise: Promise<T>): Promise<T> => promise.catch((error: unknown) => Promise.reject(blockErrorOf(error)));

export function bridgeStorage(pageId: string, blockId: string): BlockStorage {
  return {
    get: (scope, key) => refusing(bridgeApi.getArtifactStorage({ pageId, blockId, scope, key }).then(answer => ({ value: answer.value ?? null, rev: answer.rev }))),
    set: (scope, key, value, ifRev) => refusing(bridgeApi.setArtifactStorage({ pageId, blockId, scope, key, value, ...(ifRev === null ? {} : { ifRev }) })),
    delete: (scope, key, ifRev) => refusing(bridgeApi.deleteArtifactStorage({ pageId, blockId, scope, key, ...(ifRev === null ? {} : { ifRev }) })),
    list: (scope, { prefix, cursor, limit }) =>
      refusing(bridgeApi.listArtifactStorage({ pageId, blockId, scope, prefix: prefix || null, cursor, limit }).then(answer => ({ items: answer.items, cursor: answer.cursor ?? null }))),
  };
}
