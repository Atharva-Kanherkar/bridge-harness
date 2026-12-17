import { apnsConfig, send, type ApnsConfig, type Push, type PushOutcome } from "./apns";
import type { PairInput, Settlement, Target, TokenField, TokenInput } from "./companion-hub";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound, unauthorized } from "./http";
import type { Context } from "./routes";
import { readJson, strictObject, strictQuery } from "./validate";

/**
 * Paired phones. The Mac side (pair, list, remove, send events) runs as the
 * signed-in person; the phone side has no WorkOS token and proves itself with
 * the pairing code once, then with its credential. See `companion-hub.ts` for
 * what is stored.
 */

/** A phone route: no person, no device header. */
export interface PublicContext {
  request: Request;
  env: Env;
  url: URL;
  params: string[];
  now: number;
}

const HUB_ID = /^[0-9a-f]{64}$/;
const COMPANION_ID = /^cmp_[0-9a-f]{32}$/;
const CODE = /^[A-Za-z0-9_-]{27}$/;
const CREDENTIAL = /^Bearer bcp1\.([0-9a-f]{64})\.(cmp_[0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;
const APNS_TOKEN = /^[0-9a-fA-F]{32,256}$/;
const PROVIDER = /^[a-z][a-z0-9_-]{0,31}$/;
const KIND = /^[a-z][a-z_]{0,31}$/;
const PLATFORMS = new Set(["ios"]);

export const COMPANION_LIMITS = {
  title: 120,
  body: 400,
  limits: 6,
  /** The Live Activity shows the Mac's status as stale after this long without an update. */
  staleAfterSeconds: 20 * 60,
} as const;

const pushUnavailable = () => new HttpError(503, "push_unavailable");

function bytesToBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function randomToken(bytes: number): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function hubIdFor(env: Env, personId: string): DurableObjectId {
  return env.COMPANION_HUB.idFromName(personId);
}

export function hubForPerson(env: Env, personId: string) {
  return env.COMPANION_HUB.get(hubIdFor(env, personId));
}

/** The hub a phone names, or null for an id this namespace never made. */
function hubFromId(env: Env, hub: string) {
  if (!HUB_ID.test(hub)) return null;
  try {
    return env.COMPANION_HUB.get(env.COMPANION_HUB.idFromString(hub));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- input

function text(value: unknown, max: number, where: string): string {
  if (typeof value !== "string") throw badRequest(`${where}: expected a string`);
  if (value.length === 0 || value.length > max) throw badRequest(`${where}: 1 to ${max} characters`);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) throw badRequest(`${where}: printable characters only`);
  }
  return value;
}

function optionalText(value: unknown, max: number, where: string): string | null {
  return value === undefined || value === null ? null : text(value, max, where);
}

function integer(value: unknown, min: number, max: number, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw badRequest(`${where}: an integer from ${min} to ${max}`);
  }
  return value;
}

function token(value: unknown, where: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !APNS_TOKEN.test(value)) throw badRequest(`${where}: a hex push token`);
  return value.toLowerCase();
}

function requireKeys(obj: Record<string, unknown>, keys: readonly string[], where: string): void {
  for (const key of keys) {
    if (!(key in obj)) throw badRequest(`${where}: missing ${key}`);
  }
}

export interface PairRequest {
  hub: string;
  code: string;
  input: PairInput;
}

export function parsePairInput(body: unknown): PairRequest {
  const fields = ["hub", "code", "name", "platform", "model", "app_version", "apns_token", "apns_environment"];
  const obj = strictObject(body, fields, "body");
  requireKeys(obj, ["hub", "code", "name", "platform", "apns_environment"], "body");
  const hub = typeof obj.hub === "string" ? obj.hub : "";
  const code = typeof obj.code === "string" ? obj.code : "";
  const platform = typeof obj.platform === "string" ? obj.platform : "";
  if (!PLATFORMS.has(platform)) throw badRequest("body.platform: ios");
  if (obj.apns_environment !== "production" && obj.apns_environment !== "development") {
    throw badRequest("body.apns_environment: production or development");
  }
  return {
    hub,
    code,
    input: {
      name: text(obj.name, 100, "body.name"),
      platform,
      model: optionalText(obj.model, 64, "body.model"),
      app_version: optionalText(obj.app_version, 32, "body.app_version"),
      apns_token: obj.apns_token === undefined ? null : token(obj.apns_token, "body.apns_token"),
      apns_environment: obj.apns_environment,
    },
  };
}

export function parseTokenInput(body: unknown): TokenInput {
  const fields: TokenField[] = ["apns_token", "activity_start_token", "activity_token"];
  const obj = strictObject(body, fields, "body");
  const out: TokenInput = {};
  for (const field of fields) {
    if (field in obj) out[field] = token(obj[field], `body.${field}`);
  }
  if (Object.keys(out).length === 0) throw badRequest("body: name at least one token");
  return out;
}

export interface Limit {
  provider: string;
  label: string;
  window: string;
  used: number;
  resets_at: number | null;
}

export interface Headline {
  kind: string;
  title: string;
  at: number;
}

/** The Live Activity's content state, as the iPhone app decodes it. */
export interface Status {
  updated_at: number;
  running: number;
  waiting: number;
  limits: Limit[];
  headline: Headline | null;
}

export interface Notification {
  kind: string;
  title: string;
  body: string | null;
  session_id: string | null;
}

export interface EventInput {
  status: Status | null;
  notification: Notification | null;
}

const UNIX_MAX = 32_503_680_000;

function parseHeadline(raw: unknown, where: string): Headline | null {
  if (raw === null || raw === undefined) return null;
  const obj = strictObject(raw, ["kind", "title", "at"], where);
  requireKeys(obj, ["kind", "title", "at"], where);
  const kind = text(obj.kind, 32, `${where}.kind`);
  if (!KIND.test(kind)) throw badRequest(`${where}.kind: malformed`);
  return { kind, title: text(obj.title, COMPANION_LIMITS.title, `${where}.title`), at: integer(obj.at, 0, UNIX_MAX, `${where}.at`) };
}

function parseStatus(raw: unknown): Status {
  const obj = strictObject(raw, ["updated_at", "running", "waiting", "limits", "headline"], "body.status");
  requireKeys(obj, ["updated_at", "running", "waiting", "limits"], "body.status");
  if (!Array.isArray(obj.limits)) throw badRequest("body.status.limits: expected an array");
  if (obj.limits.length > COMPANION_LIMITS.limits) {
    throw badRequest(`body.status.limits: at most ${COMPANION_LIMITS.limits}`);
  }
  const limits = obj.limits.map((rawLimit: unknown, index): Limit => {
    const where = `body.status.limits[${index}]`;
    const limit = strictObject(rawLimit, ["provider", "label", "window", "used", "resets_at"], where);
    requireKeys(limit, ["provider", "label", "window", "used"], where);
    const provider = text(limit.provider, 32, `${where}.provider`);
    if (!PROVIDER.test(provider)) throw badRequest(`${where}.provider: malformed`);
    return {
      provider,
      label: text(limit.label, 40, `${where}.label`),
      window: text(limit.window, 24, `${where}.window`),
      used: integer(limit.used, 0, 100, `${where}.used`),
      resets_at:
        limit.resets_at === undefined || limit.resets_at === null
          ? null
          : integer(limit.resets_at, 0, UNIX_MAX, `${where}.resets_at`),
    };
  });
  return {
    updated_at: integer(obj.updated_at, 0, UNIX_MAX, "body.status.updated_at"),
    running: integer(obj.running, 0, 9999, "body.status.running"),
    waiting: integer(obj.waiting, 0, 9999, "body.status.waiting"),
    limits,
    headline: parseHeadline(obj.headline, "body.status.headline"),
  };
}

export function parseEventInput(body: unknown): EventInput {
  const obj = strictObject(body, ["status", "notification"], "body");
  const status = obj.status === undefined || obj.status === null ? null : parseStatus(obj.status);
  let notification: Notification | null = null;
  if (obj.notification !== undefined && obj.notification !== null) {
    const raw = strictObject(obj.notification, ["kind", "title", "body", "session_id"], "body.notification");
    requireKeys(raw, ["kind", "title"], "body.notification");
    const kind = text(raw.kind, 32, "body.notification.kind");
    if (!KIND.test(kind)) throw badRequest("body.notification.kind: malformed");
    notification = {
      kind,
      title: text(raw.title, COMPANION_LIMITS.title, "body.notification.title"),
      body: optionalText(raw.body, COMPANION_LIMITS.body, "body.notification.body"),
      session_id: optionalText(raw.session_id, 128, "body.notification.session_id"),
    };
  }
  if (!status && !notification) throw badRequest("body: a status, a notification, or both");
  return { status, notification };
}

// ---------------------------------------------------------------- Mac routes

export async function createPairing(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  if (!apnsConfig(ctx.env)) throw pushUnavailable();
  const code = randomToken(20);
  const hubId = hubIdFor(ctx.env, ctx.caller.personId);
  const created = await ctx.env.COMPANION_HUB.get(hubId).createPairing(await sha256Hex(code), ctx.deviceId, ctx.now);
  if (created === "too_many") throw new HttpError(409, "too_many_pairings");
  return json(201, { hub: hubId.toString(), code, expires_at: created.expires_at });
}

export async function listCompanions(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  return json(200, { companions: await hubForPerson(ctx.env, ctx.caller.personId).list() });
}

export async function deleteCompanion(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const id = ctx.params[0] ?? "";
  if (!COMPANION_ID.test(id)) throw notFound();
  const removed = await hubForPerson(ctx.env, ctx.caller.personId).remove(id);
  if (!removed) throw notFound();
  return json(200, { companion: removed });
}

export async function postEvents(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const event = parseEventInput(await readJson(ctx.request));
  const config = apnsConfig(ctx.env);
  if (!config) throw pushUnavailable();
  const hub = hubForPerson(ctx.env, ctx.caller.personId);
  if (event.status) await hub.saveStatus(event.status);
  const targets = await hub.targets(ctx.now);
  if (targets.length === 0) return json(200, { companions: 0, delivered: 0 });
  const status = event.status ?? ((await hub.status()) as Status | null);
  const settlements = await Promise.all(targets.map((target) => deliver(config, target, status, event.notification, ctx.now)));
  await hub.settle(settlements, ctx.now);
  const delivered = settlements.filter((settlement) => settlement.delivered).length;
  return json(200, { companions: targets.length, delivered });
}

// ---------------------------------------------------------------- delivery

const EMPTY_STATUS = (now: number): Status => ({
  updated_at: Math.floor(now / 1000),
  running: 0,
  waiting: 0,
  limits: [],
  headline: null,
});

function alertOf(notification: Notification) {
  return notification.body
    ? { title: notification.title, body: notification.body }
    : { title: notification.title, body: "" };
}

/**
 * One phone, at most two pushes:
 * - its Live Activity, updated if it has one, started (throttled) if it can
 *   be, carrying the notification as the activity's alert;
 * - a regular notification only when no activity carried it.
 */
async function deliver(
  config: ApnsConfig,
  target: Target,
  stored: Status | null,
  notification: Notification | null,
  now: number,
): Promise<Settlement & { delivered: boolean }> {
  const seconds = Math.floor(now / 1000);
  const status = stored ?? EMPTY_STATUS(now);
  const state: Status = notification
    ? { ...status, headline: { kind: notification.kind, title: notification.title, at: seconds } }
    : status;
  const settlement: Settlement & { delivered: boolean } = { id: target.id, dead: [], started: false, delivered: false };
  const note = (field: TokenField, sentTo: string, outcome: PushOutcome) => {
    if (outcome === "dead") settlement.dead.push({ field, token: sentTo });
    if (outcome === "ok") settlement.delivered = true;
    return outcome;
  };
  let alerted = false;
  const aps: Record<string, unknown> = {
    timestamp: seconds,
    "content-state": state,
    "stale-date": seconds + COMPANION_LIMITS.staleAfterSeconds,
  };
  if (notification) aps.alert = { ...alertOf(notification), sound: "default" };
  const priority = notification ? 10 : 5;

  if (target.activity_token) {
    const push: Push = {
      kind: "liveactivity",
      deviceToken: target.activity_token,
      environment: target.apns_environment,
      priority,
      payload: { aps: { ...aps, event: "update" } },
    };
    alerted = note("activity_token", target.activity_token, await send(config, push, now)) === "ok" && !!notification;
  } else if (target.activity_start_token && target.may_start && (notification || status.running > 0 || status.waiting > 0 || status.limits.length > 0)) {
    const push: Push = {
      kind: "liveactivity",
      deviceToken: target.activity_start_token,
      environment: target.apns_environment,
      priority: 10,
      payload: {
        aps: {
          ...aps,
          event: "start",
          "attributes-type": "BridgeActivityAttributes",
          attributes: { title: "Bridge" },
          alert: aps.alert ?? { title: "Bridge", body: "Agent limits are on your Dynamic Island." },
          "input-push-token": 1,
        },
      },
    };
    const outcome = note("activity_start_token", target.activity_start_token, await send(config, push, now));
    settlement.started = outcome === "ok";
    alerted = settlement.started && !!notification;
  }

  if (notification && !alerted && target.apns_token) {
    const push: Push = {
      kind: "alert",
      deviceToken: target.apns_token,
      environment: target.apns_environment,
      priority: 10,
      payload: {
        aps: { alert: alertOf(notification), sound: "default", "thread-id": notification.session_id ?? "bridge" },
        bridge: { kind: notification.kind, session_id: notification.session_id },
      },
    };
    note("apns_token", target.apns_token, await send(config, push, now));
  }
  return settlement;
}

// ---------------------------------------------------------------- phone routes

/** The phone behind the `Authorization` header, or the same 401 for every refusal. */
async function authenticatePhone(ctx: PublicContext) {
  const found = CREDENTIAL.exec(ctx.request.headers.get("authorization") ?? "");
  if (!found) throw unauthorized();
  const [, hubId = "", companionId = "", secret = ""] = found;
  const hub = hubFromId(ctx.env, hubId);
  if (!hub) throw unauthorized();
  const companion = await hub.authenticate(companionId, await sha256Hex(secret), ctx.now);
  if (!companion) throw unauthorized();
  return { hub, companion };
}

export async function pairPhone(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const { hub: hubId, code, input } = parsePairInput(await readJson(ctx.request));
  // A wrong hub, a malformed code and a spent code all answer the same 404.
  if (!CODE.test(code)) throw notFound();
  const hub = hubFromId(ctx.env, hubId);
  if (!hub) throw notFound();
  const companionId = `cmp_${crypto.randomUUID().replace(/-/g, "")}`;
  const secret = randomToken(32);
  const paired = await hub.redeem(await sha256Hex(code), input, companionId, await sha256Hex(secret), ctx.now);
  if (paired === "not_found") throw notFound();
  if (paired === "too_many") throw new HttpError(409, "too_many_companions");
  return json(201, { companion: paired, credential: `bcp1.${hubId}.${companionId}.${secret}` });
}

export async function getPhone(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const { hub, companion } = await authenticatePhone(ctx);
  return json(200, { companion, status: await hub.status() });
}

export async function putPhoneTokens(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const { hub, companion } = await authenticatePhone(ctx);
  const tokens = parseTokenInput(await readJson(ctx.request));
  const updated = await hub.setTokens(companion.id, tokens);
  if (!updated) throw unauthorized();
  return json(200, { companion: updated });
}

export async function deletePhone(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  const { hub, companion } = await authenticatePhone(ctx);
  await hub.remove(companion.id);
  return json(200, { removed: true });
}

// ---------------------------------------------------------------- mentions (A8)

export interface MentionInput {
  pageId: string;
  threadId: string;
  commentId: string;
  /** The page's published title, or "" when it has none. */
  pageTitle: string;
  /** Who wrote the comment, as the reader sees them. */
  actorName: string;
}

/**
 * The phone push for a mention: the page title, "<name> mentioned you", and
 * ids. Never the comment's text, so a lock screen shows nothing from the page.
 */
export function mentionPush(target: Pick<Target, "apns_token" | "apns_environment">, input: MentionInput): Push | null {
  if (!target.apns_token) return null;
  return {
    kind: "alert",
    deviceToken: target.apns_token,
    environment: target.apns_environment,
    priority: 10,
    payload: {
      aps: {
        alert: { title: input.pageTitle.trim().slice(0, 120) || "Bridge page", body: `${input.actorName.slice(0, 80)} mentioned you` },
        sound: "default",
        "thread-id": `page:${input.pageId}`,
      },
      bridge: { kind: "mention", page_id: input.pageId, thread_id: input.threadId, comment_id: input.commentId },
    },
  };
}

/** Push a mention to each of the person's paired phones. Best effort: no push config or no phone sends nothing. */
export async function notifyMention(env: Env, personId: string, input: MentionInput, now: number): Promise<number> {
  const config = apnsConfig(env);
  if (!config) return 0;
  const hub = hubForPerson(env, personId);
  const targets = await hub.targets(now);
  let delivered = 0;
  const settlements: Settlement[] = [];
  for (const target of targets) {
    const push = mentionPush(target, input);
    if (!push) continue;
    const outcome = await send(config, push, now);
    if (outcome === "ok") delivered += 1;
    settlements.push({ id: target.id, dead: outcome === "dead" ? [{ field: "apns_token", token: push.deviceToken }] : [], started: false });
  }
  if (settlements.length > 0) await hub.settle(settlements, now);
  return delivered;
}
