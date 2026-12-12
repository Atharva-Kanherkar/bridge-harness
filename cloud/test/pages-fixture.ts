// Shared by the notes sync and artifact tests: Yjs updates shaped like the
// ones `notes/doc.rs` makes, and calls against the page routes.

import * as Y from "yjs";
import { toBase64, updateIdOf } from "../src/bytes";
import { callJson, type SignedIn } from "./helpers";

let pageCounter = 0;

/** A fresh UUIDv7-shaped page id, as `notes/ids.rs` makes them. */
export function newPageId(): string {
  pageCounter += 1;
  const hex = (crypto.randomUUID().replace(/-/g, "") + pageCounter.toString(16)).slice(-32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** An HLC stamp `notes/doc.rs` would write, at `ms`. */
export const hlc = (ms = Date.now(), counter = 0) => `${ms}-${String(counter).padStart(6, "0")}-mac_a`;

/** A doc whose `Y.Text("body")` the test edits, handing out each edit as one v1 update. */
export class Page {
  readonly doc = new Y.Doc();
  private pending: Uint8Array[] = [];

  constructor() {
    this.doc.on("update", (update: Uint8Array) => this.pending.push(update));
  }

  type(text: string, at = this.doc.getText("body").length): Uint8Array {
    this.doc.getText("body").insert(at, text);
    const out = Y.mergeUpdates(this.pending);
    this.pending = [];
    return out;
  }

  text(): string {
    return this.doc.getText("body").toString();
  }
}

export async function wireUpdate(bytes: Uint8Array, actor = "person", stamp = hlc()) {
  return { update_id: await updateIdOf(bytes), bytes: toBase64(bytes), hlc: stamp, actor };
}

export interface PushReply {
  results: { update_id: string; seq: number; status: "applied" | "duplicate" }[];
  head_seq: number;
  error?: string;
  detail?: string;
}

export async function pushPage(who: SignedIn, pageId: string, ownerId: string, updates: unknown[]) {
  return callJson<PushReply>(`/v1/pages/${pageId}/updates:push`, {
    method: "POST",
    token: who.token,
    device: who.device,
    body: { owner_id: ownerId, updates },
  });
}

export interface PullReply {
  compacted: boolean;
  head_seq: number;
  has_more?: boolean;
  updates?: { seq: number; update_id: string; bytes: string; hlc: string; person_id: string; actor: string; at: string }[];
  snapshot?: { sha256: string; upto_seq: number; size_bytes: number; url_path: string; last_actor: string };
  error?: string;
}

export async function pullPage(who: SignedIn, pageId: string, after = 0, limit?: number) {
  const query = limit === undefined ? `after=${after}` : `after=${after}&limit=${limit}`;
  return callJson<PullReply>(`/v1/pages/${pageId}/updates?${query}`, { token: who.token, device: who.device });
}

export interface ChangesReply {
  changes: { page_id: string; head_seq: number; feed_seq: number }[];
  feed_seq: number;
  has_more: boolean;
  latest_feed_seq: number;
  error?: string;
}

export async function changes(who: SignedIn, ownerId: string, after = 0) {
  return callJson<ChangesReply>(`/v1/owners/${ownerId}/pages/changes?after=${after}`, {
    token: who.token,
    device: who.device,
  });
}
