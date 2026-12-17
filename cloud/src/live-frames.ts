/**
 * The live lane's frames (A7, `docs/artifacts.md`). Binary WebSocket
 * messages: byte 0 is the version, byte 1 the kind, bytes 2..6 a big-endian
 * header length, then a UTF-8 JSON header, then the body (Yjs bytes, or
 * nothing). Text messages are reserved for the `"ping"`/`"pong"` keep-alive
 * the runtime answers without waking the room.
 *
 * `bridge-core/src/notes/realtime.rs` speaks the same frames; a change here
 * is a change there.
 */

export const FRAME_VERSION = 1;

export const KIND = {
  syncStep1: 1,
  syncUpdate: 2,
  syncAck: 3,
  syncBroadcast: 4,
  awareness: 5,
  awarenessRemove: 6,
  error: 7,
  syncStep2: 8,
  commentsChanged: 9,
} as const;

export type FrameKind = (typeof KIND)[keyof typeof KIND];

/** A header is small: ids, stamps and lists of row metadata. */
export const MAX_HEADER_BYTES = 256 * 1024;

export interface Frame {
  kind: number;
  header: Record<string, unknown>;
  body: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function encodeFrame(kind: FrameKind, header: Record<string, unknown>, body: Uint8Array = new Uint8Array()): Uint8Array {
  const head = encoder.encode(JSON.stringify(header));
  const out = new Uint8Array(6 + head.byteLength + body.byteLength);
  out[0] = FRAME_VERSION;
  out[1] = kind;
  new DataView(out.buffer).setUint32(2, head.byteLength, false);
  out.set(head, 6);
  out.set(body, 6 + head.byteLength);
  return out;
}

/** A frame, or null for anything that is not one of ours. */
export function decodeFrame(data: ArrayBuffer | Uint8Array): Frame | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 6 || bytes[0] !== FRAME_VERSION) return null;
  const kind = bytes[1] ?? 0;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2, false);
  if (length > MAX_HEADER_BYTES || 6 + length > bytes.byteLength) return null;
  let header: unknown;
  try {
    header = JSON.parse(decoder.decode(bytes.subarray(6, 6 + length)));
  } catch {
    return null;
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) return null;
  return { kind, header: header as Record<string, unknown>, body: bytes.slice(6 + length) };
}

/** A palette of caret colors, picked by person so every install agrees. */
export const PEER_COLORS = ["#2563eb", "#db2777", "#059669", "#d97706", "#7c3aed", "#0891b2", "#dc2626", "#65a30d"] as const;

export function peerColor(personId: string): string {
  let hash = 0;
  for (let index = 0; index < personId.length; index += 1) hash = (hash * 31 + personId.charCodeAt(index)) >>> 0;
  return PEER_COLORS[hash % PEER_COLORS.length] ?? PEER_COLORS[0];
}
