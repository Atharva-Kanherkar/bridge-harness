import { hubForPerson, type PublicContext } from "./companion";
import { planEvent, type EventPlan } from "./enterprise";
import type { Env } from "./env";
import { badRequest, HttpError, json } from "./http";
import { readBody } from "./validate";

export const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;
export const MAX_WEBHOOK_BYTES = 1024 * 1024;

const EVENT_ID = /^event_[A-Za-z0-9]{1,100}$/;
const EVENT_TYPE = /^[a-z_]{1,40}(\.[a-z_]{1,40}){1,3}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const TIMESTAMP = /^\d{1,16}$/;
const HEX_SIGNATURE = /^[0-9a-f]{64}$/;

export interface WorkosEvent {
  id: string;
  event: string;
  data: Record<string, unknown>;
  created_at: string | null;
}

export type SignatureCheck = "ok" | "bad_signature" | "stale_signature";

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function verifySignature(
  header: string | null,
  body: Uint8Array,
  secret: string,
  now: number,
): Promise<SignatureCheck> {
  if (!header || header.length > 512) return "bad_signature";
  const parts = new Map<string, string>();
  for (const piece of header.split(",")) {
    const at = piece.indexOf("=");
    if (at <= 0) return "bad_signature";
    parts.set(piece.slice(0, at).trim(), piece.slice(at + 1).trim());
  }
  const t = parts.get("t");
  const v1 = parts.get("v1")?.toLowerCase();
  if (!t || !TIMESTAMP.test(t) || !v1 || !HEX_SIGNATURE.test(v1)) return "bad_signature";

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const prefix = new TextEncoder().encode(`${t}.`);
  const signed = new Uint8Array(prefix.byteLength + body.byteLength);
  signed.set(prefix, 0);
  signed.set(body, prefix.byteLength);
  if (!(await crypto.subtle.verify("HMAC", key, hexBytes(v1), signed))) return "bad_signature";

  const issued = Number(t);
  if (!Number.isSafeInteger(issued) || Math.abs(now - issued) > WEBHOOK_TOLERANCE_MS) {
    return "stale_signature";
  }
  return "ok";
}

export function parseEvent(raw: unknown): WorkosEvent {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw badRequest("body: expected an event");
  const event = raw as Record<string, unknown>;
  if (typeof event.id !== "string" || !EVENT_ID.test(event.id)) throw badRequest("body.id");
  if (typeof event.event !== "string" || !EVENT_TYPE.test(event.event)) throw badRequest("body.event");
  if (typeof event.data !== "object" || event.data === null || Array.isArray(event.data)) {
    throw badRequest("body.data");
  }
  const createdAt =
    typeof event.created_at === "string" && ISO_TIME.test(event.created_at) ? event.created_at : null;
  return {
    id: event.id,
    event: event.event,
    data: event.data as Record<string, unknown>,
    created_at: createdAt,
  };
}

export const markerId = (eventId: string) => `aud_whk_${eventId}`;

function storeFor(env: Env, ownerId: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(ownerId));
}

async function finish(env: Env, wipeOwnerIds: string[], wipePersonIds: string[], now: string): Promise<void> {
  for (const ownerId of wipeOwnerIds) await storeFor(env, ownerId).wipe(now);
  for (const personId of wipePersonIds) await hubForPerson(env, personId).wipe();
}

interface Marker {
  detail: string;
}

async function findMarker(env: Env, eventId: string): Promise<Marker | null> {
  return env.DB.prepare("SELECT detail FROM audit_events WHERE id = ?1")
    .bind(markerId(eventId))
    .first<Marker>();
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

async function finishFromMarker(env: Env, marker: Marker, now: string): Promise<void> {
  let detail: Record<string, unknown> = {};
  try {
    detail = JSON.parse(marker.detail) as Record<string, unknown>;
  } catch {
    return;
  }
  await finish(env, strings(detail.wipe_owner_ids), strings(detail.wipe_person_ids), now);
}

function markerStatement(env: Env, event: WorkosEvent, plan: EventPlan, now: string): D1PreparedStatement {
  const detail: Record<string, unknown> = {
    event: event.event,
    created_at: event.created_at,
    ...plan.detail,
  };
  if (plan.wipeOwnerIds?.length) detail.wipe_owner_ids = plan.wipeOwnerIds;
  if (plan.wipePersonIds?.length) detail.wipe_person_ids = plan.wipePersonIds;
  return env.DB.prepare(
    `INSERT INTO audit_events
       (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
     VALUES (?1, ?2, NULL, NULL, 'directory.event', 'workos_event', ?3, ?4, ?5)`,
  ).bind(markerId(event.id), plan.orgId, event.id, JSON.stringify(detail), now);
}

export async function workosWebhook(ctx: PublicContext): Promise<Response> {
  const secret = ctx.env.WORKOS_WEBHOOK_SECRET?.trim();
  if (!secret) throw new HttpError(503, "webhooks_unavailable");
  const body = await readBody(ctx.request, MAX_WEBHOOK_BYTES);
  const check = await verifySignature(ctx.request.headers.get("workos-signature"), body, secret, ctx.now);
  if (check !== "ok") throw new HttpError(401, check);

  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw badRequest("body: not valid JSON");
  }
  const event = parseEvent(raw);

  const now = new Date(ctx.now).toISOString();
  const seen = await findMarker(ctx.env, event.id);
  if (seen) {
    await finishFromMarker(ctx.env, seen, now);
    return json(200, { received: true, duplicate: true });
  }

  const plan = await planEvent(ctx.env, event, now);
  if (plan === "ignored") return json(200, { received: true, ignored: true });

  try {
    await ctx.env.DB.batch([markerStatement(ctx.env, event, plan, now), ...plan.statements]);
  } catch (error) {
    const raced = await findMarker(ctx.env, event.id);
    if (!raced) throw error;
    await finishFromMarker(ctx.env, raced, now);
    return json(200, { received: true, duplicate: true });
  }
  await finish(ctx.env, plan.wipeOwnerIds ?? [], plan.wipePersonIds ?? [], now);
  return json(200, { received: true });
}
