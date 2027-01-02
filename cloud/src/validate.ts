import { LEVEL_KEYS, LEVELS, USES, type Level, type LevelKey, type TeamChoices } from "../../shared/cloud-projects/rights";
import { parseSite } from "../../shared/cloud-projects/site";
import { badRequest, HttpError } from "./http";
import {
  isRepositoryGlob,
  MAX_SCOPE_REPOSITORIES,
  POLICY_KEYS,
  TELEMETRY_LEVELS,
  TELEMETRY_RETENTION,
  type PolicyPatch,
  type PolicyRefusal,
  type TelemetryLevel,
  ARTIFACT_AUDIENCES,
  ARTIFACT_RETENTION,
  ARTIFACT_RETENTION_KEYS,
} from "./policy";

/**
 * Input rules. A request whose JSON has the wrong shape (a missing or unknown
 * field, a wrong type, too many changes) is refused whole with a 400. A change
 * whose values break a rule is refused alone, with a reason, so one bad
 * change never blocks the rest of a push.
 */
export const LIMITS = {
  maxChanges: 100,
  maxPullLimit: 500,
  /**
   * A pull page also stops once its payloads pass this many UTF-8 bytes,
   * always returning at least one record. 500 records of 64 KB would be about
   * 31 MB, and twice that as JavaScript strings, which is near the RPC message
   * cap and past what a 128 MB isolate should hold.
   */
  maxPullBytes: 4 * 1024 * 1024,
  maxPayloadBytes: 64 * 1024,
  /** A shared skill: its files travel in one record (`skills.ts`). */
  maxSkillPayloadBytes: 512 * 1024,
  /** 100 changes of 64 KB each, plus their envelopes. */
  maxBodyBytes: 8 * 1024 * 1024,
  /** Longest string accepted in a field before it is a shape error. */
  maxFieldChars: 512,
} as const;

export const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
export const OWNER_ID = /^own_[0-9a-f]{32}$/;
const COLLECTION = /^[a-z][a-z0-9_]{1,31}$/;
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLATFORM = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SLUG_PART = /^[A-Za-z0-9._-]{1,100}$/;
const PROJECT_SCOPE = /^project:([^/]+)\/([^/]+)$/;
const DECIMAL = /^(0|[1-9][0-9]{0,15})$/;

/** Read a JSON object, refusing any key outside `allowed`. */
export function strictObject(
  value: unknown,
  allowed: readonly string[],
  where: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw badRequest(`${where}: expected an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw badRequest(`${where}: unknown field, allowed are ${allowed.join(", ")}`);
    }
  }
  return value as Record<string, unknown>;
}

function requireKeys(obj: Record<string, unknown>, keys: readonly string[], where: string): void {
  for (const key of keys) {
    if (!(key in obj)) throw badRequest(`${where}: missing ${key}`);
  }
}

function string(value: unknown, where: string): string {
  if (typeof value !== "string") throw badRequest(`${where}: expected a string`);
  if (value.length > LIMITS.maxFieldChars) throw badRequest(`${where}: too long`);
  return value;
}

function number(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequest(`${where}: expected a number`);
  }
  return value;
}

function boolean(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") throw badRequest(`${where}: expected a boolean`);
  return value;
}

/** Printable text: no control characters, 1 to `max` characters. */
function displayText(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** Refuse any query parameter outside `allowed`, and any repeated one. */
export function strictQuery(url: URL, allowed: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key)) throw badRequest("query: unknown parameter");
    if (out.has(key)) throw badRequest("query: repeated parameter");
    out.set(key, value);
  }
  return out;
}

/** A non-negative safe integer from a query string, or the fallback when absent. */
export function queryInt(raw: string | undefined, fallback: number, where: string): number {
  if (raw === undefined) return fallback;
  if (!DECIMAL.test(raw)) throw badRequest(`${where}: expected a non-negative integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw badRequest(`${where}: too large`);
  return value;
}

const bodyTooLarge = () => new HttpError(413, "body_too_large");

/**
 * The body, counted while it streams. A body with no `Content-Length`
 * (chunked, or HTTP/2) is cut off as soon as it passes the limit instead of
 * being buffered whole first.
 */
export async function readBody(request: Request, maxBytes: number = LIMITS.maxBodyBytes): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw bodyTooLarge();
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw bodyTooLarge();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function readJson(request: Request, maxBytes: number = LIMITS.maxBodyBytes): Promise<unknown> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) {
    throw new HttpError(415, "unsupported_media_type");
  }
  const bytes = await readBody(request, maxBytes);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    // The parser's message quotes the body, so it is dropped, not forwarded.
    throw badRequest("body: not valid JSON");
  }
}

// ---------------------------------------------------------------- devices

export interface DeviceInput {
  id: string;
  name: string;
  platform: string;
}

export function parseDeviceHeader(raw: string | null): string {
  if (raw === null) throw badRequest("X-Bridge-Device: missing");
  if (!DEVICE_ID.test(raw)) throw badRequest("X-Bridge-Device: malformed");
  return raw;
}

export function parseDeviceInput(body: unknown): DeviceInput {
  const obj = strictObject(body, ["id", "name", "platform"], "body");
  requireKeys(obj, ["id", "name", "platform"], "body");
  const id = string(obj.id, "body.id");
  const name = string(obj.name, "body.name");
  const platform = string(obj.platform, "body.platform");
  if (!DEVICE_ID.test(id)) throw badRequest("body.id: malformed");
  if (!displayText(name, 100)) throw badRequest("body.name: 1 to 100 printable characters");
  if (!PLATFORM.test(platform)) throw badRequest("body.platform: malformed");
  return { id, name, platform };
}

// ---------------------------------------------------------------- profile hints

/** Display hints only. They never take part in an access decision. */
export interface DisplayHints {
  email: string | null;
  name: string | null;
  avatar_url: string | null;
}

function base64UrlToText(raw: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(raw)) throw new Error("not base64url");
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(raw.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
}

/** `X-Bridge-Profile`: base64url of `{"email","name","avatar_url"}`, each optional. */
const invalidProfile = () => new HttpError(400, "invalid_profile");

export function parseProfileHeader(raw: string | null): DisplayHints | null {
  if (raw === null) return null;
  const invalid = invalidProfile;
  if (raw.length > 4096) throw invalid();
  let decoded: unknown;
  try {
    decoded = JSON.parse(base64UrlToText(raw));
  } catch {
    throw invalid();
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) throw invalid();
  const obj = decoded as Record<string, unknown>;
  const hints: DisplayHints = { email: null, name: null, avatar_url: null };
  for (const [key, value] of Object.entries(obj)) {
    if (!(key in hints)) throw invalid();
    if (value === null) continue;
    if (typeof value !== "string") throw invalid();
    const ok =
      key === "email"
        ? displayText(value, 320) && value.includes("@")
        : key === "name"
          ? displayText(value, 200)
          : displayText(value, 2048) && value.startsWith("https://");
    if (!ok) throw invalid();
    hints[key as keyof DisplayHints] = value;
  }
  return hints;
}

// ---------------------------------------------------------------- records

export interface Change {
  collection: string;
  id: string;
  scope_key: string;
  schema_version: number;
  /** Absent or null on a delete. */
  payload: unknown;
  base_rev: number;
  deleted: boolean;
}

export interface PushInput {
  device_id: string;
  changes: Change[];
}

const CHANGE_FIELDS = [
  "collection",
  "id",
  "scope_key",
  "schema_version",
  "payload",
  "base_rev",
  "deleted",
] as const;
const REQUIRED_CHANGE_FIELDS = CHANGE_FIELDS.filter((field) => field !== "payload");

export function parsePushInput(body: unknown): PushInput {
  const obj = strictObject(body, ["device_id", "changes"], "body");
  requireKeys(obj, ["device_id", "changes"], "body");
  const deviceId = string(obj.device_id, "body.device_id");
  if (!Array.isArray(obj.changes)) throw badRequest("body.changes: expected an array");
  if (obj.changes.length > LIMITS.maxChanges) {
    throw badRequest(`body.changes: at most ${LIMITS.maxChanges} per push`);
  }
  const changes = obj.changes.map((raw: unknown, index): Change => {
    const where = `body.changes[${index}]`;
    const change = strictObject(raw, CHANGE_FIELDS, where);
    requireKeys(change, REQUIRED_CHANGE_FIELDS, where);
    return {
      collection: string(change.collection, `${where}.collection`),
      id: string(change.id, `${where}.id`),
      scope_key: string(change.scope_key, `${where}.scope_key`),
      schema_version: number(change.schema_version, `${where}.schema_version`),
      payload: change.payload ?? null,
      base_rev: number(change.base_rev, `${where}.base_rev`),
      deleted: boolean(change.deleted, `${where}.deleted`),
    };
  });
  return { device_id: deviceId, changes };
}

/**
 * Collections only their own routes write and the generic sync never moves:
 * `skill` goes through `/v1/owners/:id/skills` (`skills.ts`), which checks
 * its files, its author and its size, and a pull leaves it out.
 */
export const SKILL_COLLECTION = "skill";
export const RESERVED_COLLECTIONS: readonly string[] = [SKILL_COLLECTION];

export function isReservedCollection(collection: string): boolean {
  return RESERVED_COLLECTIONS.includes(collection);
}

/** The largest payload a record of `collection` may carry. */
export function maxPayloadBytesFor(collection: string): number {
  return collection === SKILL_COLLECTION ? LIMITS.maxSkillPayloadBytes : LIMITS.maxPayloadBytes;
}

export type Refusal =
  | "invalid_collection"
  | "reserved_collection"
  | "invalid_id"
  | "invalid_scope_key"
  | "invalid_schema_version"
  | "invalid_base_rev"
  | "payload_required"
  | "payload_too_large"
  | "locked"
  | "workflow_grants_not_shared"
  | "duplicate"
  | "limit_reached"
  | PolicyRefusal;

/** Whether `collection` and `id` name a record the store could hold. */
export function validRecordRef(collection: string, id: string): boolean {
  return COLLECTION.test(collection) && RECORD_ID.test(id);
}

export function validScopeKey(value: string): boolean {
  if (value === "account") return true;
  const match = PROJECT_SCOPE.exec(value);
  if (!match) return false;
  return [match[1], match[2]].every(
    (part) => part !== undefined && SLUG_PART.test(part) && part !== "." && part !== "..",
  );
}

export function payloadBytes(payload: unknown): number {
  return new TextEncoder().encode(JSON.stringify(payload)).byteLength;
}

/** The value rules one change must meet, or the reason it is refused. */
export function refusalFor(change: Change): Refusal | null {
  if (!COLLECTION.test(change.collection)) return "invalid_collection";
  if (!RECORD_ID.test(change.id)) return "invalid_id";
  if (!validScopeKey(change.scope_key)) return "invalid_scope_key";
  if (!Number.isInteger(change.schema_version) || change.schema_version < 1 || change.schema_version > 1_000_000) {
    return "invalid_schema_version";
  }
  if (!Number.isSafeInteger(change.base_rev) || change.base_rev < 0) return "invalid_base_rev";
  if (!change.deleted) {
    if (change.payload === null || change.payload === undefined) return "payload_required";
    if (payloadBytes(change.payload) > maxPayloadBytesFor(change.collection)) return "payload_too_large";
  }
  return null;
}

/**
 * The payload keys a workflow definition may carry its "Always allow" grants
 * under: `always_allow` is what the desktop sends; `alwaysAllow` is held to
 * the same rule so a client that forgets to rename cannot slip grants past.
 */
export const WORKFLOW_GRANT_KEYS = ["always_allow", "alwaysAllow"] as const;

/**
 * Whether a payload carries workflow grants. Any present value other than
 * `[]` or `null` counts: a malformed value is still a claim to grants, and a
 * shared copy must claim none.
 */
export function carriesWorkflowGrants(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  return WORKFLOW_GRANT_KEYS.some((key) => {
    const value = record[key];
    if (value === undefined || value === null) return false;
    return !(Array.isArray(value) && value.length === 0);
  });
}

/** A workflow payload with its grants removed and every other key kept. */
export function withoutWorkflowGrants(payload: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...payload };
  for (const key of WORKFLOW_GRANT_KEYS) delete copy[key];
  return copy;
}

/**
 * The extra rule for an owner inside an organization (a team or the org
 * itself). "Always allow" grants belong to one person; a shared workflow
 * that carried them would hand that person's permissions to every member.
 * A personal owner is never held to this, because every copy there is the
 * same person's. A tombstone carries no payload, so it is never refused here.
 */
export function sharedRefusalFor(change: Change): Refusal | null {
  if (change.deleted || change.collection !== "workflow") return null;
  return carriesWorkflowGrants(change.payload) ? "workflow_grants_not_shared" : null;
}

// ---------------------------------------------------------------- orgs & teams

export const ORG_ID = /^org_[0-9a-f]{32}$/;
const EMAIL = /^[^\s@]{1,128}@[^\s@]{1,190}\.[^\s@]{1,63}$/;
const ALL_ROLES = ["org_owner", "org_admin", "team_admin", "member"] as const;
export type RoleInput = (typeof ALL_ROLES)[number];

function trimmedName(value: unknown, where: string, max = 100): string {
  const raw = string(value, where).trim();
  if (!displayText(raw, max)) throw badRequest(`${where}: 1 to ${max} printable characters`);
  return raw;
}

export function parseCreateOrgInput(body: unknown): { name: string } {
  const obj = strictObject(body, ["name"], "body");
  requireKeys(obj, ["name"], "body");
  return { name: trimmedName(obj.name, "body.name") };
}

/** The Admin Portal screens an org admin may open for their IT team. */
export const ADMIN_PORTAL_INTENTS = ["sso", "dsync", "domain_verification"] as const;
export type AdminPortalIntent = (typeof ADMIN_PORTAL_INTENTS)[number];

export function parseAdminPortalInput(body: unknown): { intent: AdminPortalIntent } {
  const obj = strictObject(body, ["intent"], "body");
  requireKeys(obj, ["intent"], "body");
  const intent = ADMIN_PORTAL_INTENTS.find((value) => value === obj.intent);
  if (!intent) throw badRequest(`body.intent: one of ${ADMIN_PORTAL_INTENTS.join(", ")}`);
  return { intent };
}

export interface CreateTeamInput {
  name: string;
  parent_owner_id: string | null;
  share_requires_approval: boolean | undefined;
  /** The team's telemetry ceiling; `null` or absent follows the organization. */
  telemetry_level: TelemetryLevel | null | undefined;
}

/** A team's ceiling: `0..4`, or `null` to follow the organization. */
function teamTelemetryLevel(obj: Record<string, unknown>): TelemetryLevel | null | undefined {
  if (!("telemetry_level" in obj) || obj.telemetry_level === undefined) return undefined;
  if (obj.telemetry_level === null) return null;
  return telemetryLevel(obj.telemetry_level, "body.telemetry_level");
}

export function parseCreateTeamInput(body: unknown): CreateTeamInput {
  const obj = strictObject(body, ["name", "parent_owner_id", "share_requires_approval", "telemetry_level"], "body");
  requireKeys(obj, ["name"], "body");
  const name = trimmedName(obj.name, "body.name");
  let parentOwnerId: string | null = null;
  if ("parent_owner_id" in obj && obj.parent_owner_id !== null && obj.parent_owner_id !== undefined) {
    const raw = string(obj.parent_owner_id, "body.parent_owner_id");
    if (!OWNER_ID.test(raw)) throw badRequest("body.parent_owner_id: malformed");
    parentOwnerId = raw;
  }
  // Absent: the team follows the organization's `share_needs_team_admin`.
  const shareRequiresApproval =
    "share_requires_approval" in obj && obj.share_requires_approval !== undefined
      ? boolean(obj.share_requires_approval, "body.share_requires_approval")
      : undefined;
  return {
    name,
    parent_owner_id: parentOwnerId,
    share_requires_approval: shareRequiresApproval,
    telemetry_level: teamTelemetryLevel(obj),
  };
}

export interface UpdateTeamInput {
  name?: string;
  share_requires_approval?: boolean;
  /** `null` clears the team's ceiling, so it follows the organization again. */
  telemetry_level?: TelemetryLevel | null;
  /** The team's own choices for its cloud projects; `null` follows the organization again. */
  cloud?: TeamCloudPatch;
}

export type TeamCloudPatch = { [Key in keyof TeamChoices]: Level | null };

function cloudLevel(value: unknown, where: string): Level {
  const level = LEVELS.find((candidate) => candidate === value);
  if (level === undefined) throw badRequest(`${where}: everyone, ask or admins`);
  return level;
}

function teamCloudPatch(value: unknown): TeamCloudPatch {
  const obj = strictObject(value, LEVEL_KEYS, "body.cloud");
  const out: TeamCloudPatch = {};
  for (const [key, level] of Object.entries(obj)) {
    out[key as LevelKey] = level === null ? null : cloudLevel(level, `body.cloud.${key}`);
  }
  if (Object.keys(out).length === 0) throw badRequest("body.cloud: at least one choice");
  return out;
}

export function parseUpdateTeamInput(body: unknown): UpdateTeamInput {
  const obj = strictObject(body, ["name", "share_requires_approval", "telemetry_level", "cloud"], "body");
  const out: UpdateTeamInput = {};
  if ("name" in obj && obj.name !== undefined) {
    out.name = trimmedName(obj.name, "body.name");
  }
  if ("share_requires_approval" in obj && obj.share_requires_approval !== undefined) {
    out.share_requires_approval = boolean(obj.share_requires_approval, "body.share_requires_approval");
  }
  const level = teamTelemetryLevel(obj);
  if (level !== undefined) out.telemetry_level = level;
  if ("cloud" in obj && obj.cloud !== undefined) out.cloud = teamCloudPatch(obj.cloud);
  if (Object.keys(out).length === 0) {
    throw badRequest("body: provide name, share_requires_approval, telemetry_level or cloud");
  }
  return out;
}

export interface InviteInput {
  email: string;
  role: "org_admin" | "member";
  team_owner_id: string | null;
  team_role: "team_admin" | "member";
}

export function parseInviteInput(body: unknown): InviteInput {
  const obj = strictObject(body, ["email", "role", "team_owner_id", "team_role"], "body");
  requireKeys(obj, ["email"], "body");
  const email = string(obj.email, "body.email").trim().toLowerCase();
  if (!displayText(email, 320) || !EMAIL.test(email)) {
    throw badRequest("body.email: invalid email");
  }
  let role: "org_admin" | "member" = "member";
  if ("role" in obj && obj.role !== undefined) {
    const raw = string(obj.role, "body.role");
    if (raw !== "org_admin" && raw !== "member") {
      throw badRequest("body.role: expected org_admin or member");
    }
    role = raw;
  }
  let teamOwnerId: string | null = null;
  if ("team_owner_id" in obj && obj.team_owner_id !== null && obj.team_owner_id !== undefined) {
    const raw = string(obj.team_owner_id, "body.team_owner_id");
    if (!OWNER_ID.test(raw)) throw badRequest("body.team_owner_id: malformed");
    teamOwnerId = raw;
  }
  let teamRole: "team_admin" | "member" = "member";
  if ("team_role" in obj && obj.team_role !== undefined) {
    if (teamOwnerId === null) {
      throw badRequest("body.team_role: requires team_owner_id");
    }
    const raw = string(obj.team_role, "body.team_role");
    if (raw !== "team_admin" && raw !== "member") {
      throw badRequest("body.team_role: expected team_admin or member");
    }
    teamRole = raw;
  }
  return { email, role, team_owner_id: teamOwnerId, team_role: teamRole };
}

/** A person id as WorkOS issues it, in a path or a body. */
const PERSON_ID = /^[A-Za-z0-9_.:|-]{1,255}$/;
/** A WorkOS invitation id. */
export const INVITATION_ID = /^[A-Za-z0-9_]{1,200}$/;

export interface AddTeamMemberInput {
  person_id: string;
  role: "team_admin" | "member";
}

/** `POST /v1/organizations/{org_id}/teams/{team_owner_id}/members`. */
export function parseAddTeamMemberInput(body: unknown): AddTeamMemberInput {
  const obj = strictObject(body, ["person_id", "role"], "body");
  requireKeys(obj, ["person_id"], "body");
  const personId = string(obj.person_id, "body.person_id");
  if (!PERSON_ID.test(personId)) throw badRequest("body.person_id: malformed");
  let role: "team_admin" | "member" = "member";
  if ("role" in obj && obj.role !== undefined) {
    const raw = string(obj.role, "body.role");
    if (raw !== "team_admin" && raw !== "member") throw badRequest("body.role: expected team_admin or member");
    role = raw;
  }
  return { person_id: personId, role };
}

export function parseChangeRoleInput(body: unknown): { role: RoleInput } {
  const obj = strictObject(body, ["role"], "body");
  requireKeys(obj, ["role"], "body");
  const raw = string(obj.role, "body.role");
  if (!ALL_ROLES.includes(raw as RoleInput)) {
    throw badRequest(`body.role: expected one of ${ALL_ROLES.join(", ")}`);
  }
  return { role: raw as RoleInput };
}

export interface ShareRecordInput {
  source_rev: number | null;
  source_owner_id: string | null;
  collection: string;
  record_id: string;
}

export function parseShareRecordInput(body: unknown): ShareRecordInput {
  const obj = strictObject(body, ["source_owner_id", "source_rev", "collection", "record_id"], "body");
  requireKeys(obj, ["collection", "record_id"], "body");
  let sourceOwnerId: string | null = null;
  if ("source_owner_id" in obj && obj.source_owner_id !== null && obj.source_owner_id !== undefined) {
    const raw = string(obj.source_owner_id, "body.source_owner_id");
    if (!OWNER_ID.test(raw)) throw badRequest("body.source_owner_id: malformed");
    sourceOwnerId = raw;
  }
  const collection = string(obj.collection, "body.collection");
  const recordId = string(obj.record_id, "body.record_id");
  if (!COLLECTION.test(collection)) throw badRequest("body.collection: malformed");
  if (!RECORD_ID.test(recordId)) throw badRequest("body.record_id: malformed");
  const sourceRev = obj.source_rev;
  if (sourceRev !== undefined && (typeof sourceRev !== "number" || !Number.isSafeInteger(sourceRev) || sourceRev < 1)) {
    throw badRequest("body.source_rev: expected a positive integer");
  }
  return { source_owner_id: sourceOwnerId, source_rev: sourceRev ?? null, collection, record_id: recordId };
}

export function parseCascadeQuery(raw: string | undefined): boolean {
  if (raw === undefined || raw === "false" || raw === "0") return false;
  if (raw === "true" || raw === "1") return true;
  throw badRequest("cascade: expected true or false");
}

/** Most teams that `cloud_use_teams`, and most websites that `cloud_blocked_sites`, take. */
const MAX_CLOUD_LIST = 200;

/** A list of distinct strings, each as `read` returns it, sorted so the same set always reads the same. */
function cloudList(value: unknown, where: string, read: (item: string) => string | null, wanted: string): string[] {
  if (!Array.isArray(value)) throw badRequest(`${where}: expected a list`);
  if (value.length > MAX_CLOUD_LIST) throw badRequest(`${where}: at most ${MAX_CLOUD_LIST}`);
  const items = value.map((item, index) => {
    const clean = read(string(item, `${where}[${index}]`));
    if (clean === null) throw badRequest(`${where}[${index}]: ${wanted}`);
    return clean;
  });
  return [...new Set(items)].toSorted();
}

/** Who may do what in cloud projects. A blocked website covers everything below it, so `*.` is dropped. */
function cloudPatch(obj: Record<string, unknown>): PolicyPatch {
  const out: PolicyPatch = {};
  if ("cloud_use" in obj) {
    const use = USES.find((candidate) => candidate === obj.cloud_use);
    if (use === undefined) throw badRequest("body.cloud_use: everyone, teams or nobody");
    out.cloud_use = use;
  }
  if ("cloud_use_teams" in obj) {
    out.cloud_use_teams = cloudList(obj.cloud_use_teams, "body.cloud_use_teams", (id) => (OWNER_ID.test(id) ? id : null), "not a team");
  }
  for (const key of LEVEL_KEYS) {
    if (key in obj) out[key] = cloudLevel(obj[key], `body.${key}`);
  }
  if ("cloud_personal_keys" in obj) {
    const value = obj.cloud_personal_keys;
    if (value !== "on" && value !== "off") throw badRequest("body.cloud_personal_keys: on or off");
    out.cloud_personal_keys = value;
  }
  if ("cloud_blocked_sites" in obj) {
    out.cloud_blocked_sites = cloudList(
      obj.cloud_blocked_sites,
      "body.cloud_blocked_sites",
      (site) => parseSite(site)?.replace(/^\*\./, "") ?? null,
      "not a website such as example.com",
    );
  }
  return out;
}

/** Longest `collections_allowed` list a policy takes. */
const MAX_POLICY_COLLECTIONS = 32;

/**
 * `PATCH /v1/organizations/{org_id}/policy`: any subset of the policy's keys.
 * The collection list is sorted so the same set always reads the same.
 */
export function parsePolicyPatch(body: unknown): PolicyPatch {
  const obj = strictObject(body, POLICY_KEYS, "body");
  const out: PolicyPatch = cloudPatch(obj);
  if ("collections_allowed" in obj) {
    const value = obj.collections_allowed;
    if (value === null) {
      out.collections_allowed = null;
    } else {
      if (!Array.isArray(value)) throw badRequest("body.collections_allowed: expected a list or null");
      if (value.length > MAX_POLICY_COLLECTIONS) {
        throw badRequest(`body.collections_allowed: at most ${MAX_POLICY_COLLECTIONS} collections`);
      }
      const names = value.map((name, index) => {
        const text = string(name, `body.collections_allowed[${index}]`);
        if (!COLLECTION.test(text)) throw badRequest(`body.collections_allowed[${index}]: not a collection name`);
        return text;
      });
      if (new Set(names).size !== names.length) throw badRequest("body.collections_allowed: duplicate collection");
      out.collections_allowed = names.toSorted();
    }
  }
  for (const key of ["about_me_memory", "personal_sync"] as const) {
    if (!(key in obj)) continue;
    const value = obj[key];
    if (value !== "allowed" && value !== "off") throw badRequest(`body.${key}: allowed or off`);
    out[key] = value;
  }
  if ("share_needs_team_admin" in obj) {
    out.share_needs_team_admin = boolean(obj.share_needs_team_admin, "body.share_needs_team_admin");
  }
  if ("telemetry_level" in obj) out.telemetry_level = telemetryLevel(obj.telemetry_level, "body.telemetry_level");
  if ("telemetry_scope" in obj) out.telemetry_scope = telemetryScope(obj.telemetry_scope);
  if ("telemetry_member_visibility" in obj) {
    const value = obj.telemetry_member_visibility;
    if (value !== "own" && value !== "team_totals" && value !== "org_totals") {
      throw badRequest("body.telemetry_member_visibility: own, team_totals or org_totals");
    }
    out.telemetry_member_visibility = value;
  }
  if ("telemetry_content_readers" in obj) {
    const value = obj.telemetry_content_readers;
    if (value !== "org_admins" && value !== "org_and_team_admins") {
      throw badRequest("body.telemetry_content_readers: org_admins or org_and_team_admins");
    }
    out.telemetry_content_readers = value;
  }
  if ("telemetry_retention_days" in obj) {
    const value = obj.telemetry_retention_days;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < TELEMETRY_RETENTION.min ||
      value > TELEMETRY_RETENTION.max
    ) {
      throw badRequest(
        `body.telemetry_retention_days: a whole number of days from ${TELEMETRY_RETENTION.min} to ${TELEMETRY_RETENTION.max}`,
      );
    }
    out.telemetry_retention_days = value;
  }
  if ("telemetry_self_delete" in obj) out.telemetry_self_delete = boolean(obj.telemetry_self_delete, "body.telemetry_self_delete");
  if ("artifacts" in obj) {
    if (obj.artifacts !== "on" && obj.artifacts !== "off") throw badRequest("body.artifacts: on or off");
    out.artifacts = obj.artifacts;
  }
  if ("artifact_audiences" in obj) {
    const value = obj.artifact_audiences;
    if (!Array.isArray(value)) throw badRequest("body.artifact_audiences: expected a list");
    for (const [index, item] of value.entries()) {
      if (!(ARTIFACT_AUDIENCES as readonly unknown[]).includes(item)) {
        throw badRequest(`body.artifact_audiences[${index}]: people, team, organization or public_link`);
      }
    }
    if (new Set(value).size !== value.length) throw badRequest("body.artifact_audiences: duplicate audience");
    out.artifact_audiences = ARTIFACT_AUDIENCES.filter((audience) => value.includes(audience));
  }
  if ("artifact_people_outside_org" in obj) {
    out.artifact_people_outside_org = boolean(obj.artifact_people_outside_org, "body.artifact_people_outside_org");
  }
  if ("artifact_agent_publish" in obj) {
    const value = obj.artifact_agent_publish;
    if (value !== "ask" && value !== "always_ask" && value !== "allowed" && value !== "off") {
      throw badRequest("body.artifact_agent_publish: ask, always_ask, allowed or off");
    }
    out.artifact_agent_publish = value;
  }
  if ("artifact_agent_comments" in obj) {
    const value = obj.artifact_agent_comments;
    if (value !== "off" && value !== "owner_approve" && value !== "page_only") {
      throw badRequest("body.artifact_agent_comments: off, owner_approve or page_only");
    }
    out.artifact_agent_comments = value;
  }
  for (const key of ARTIFACT_RETENTION_KEYS) {
    if (!(key in obj)) continue;
    const value = obj[key];
    if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < ARTIFACT_RETENTION.min || value > ARTIFACT_RETENTION.max)) {
      throw badRequest(`body.${key}: null or a whole number of days from ${ARTIFACT_RETENTION.min} to ${ARTIFACT_RETENTION.max}`);
    }
    out[key] = value as number | null;
  }
  return out;
}

const MAX_POLICY_EXPECTED_BYTES = 16 * 1024;

/**
 * Optional `x-bridge-if-policy` precondition: a non-empty JSON object of the
 * policy values the caller reviewed before sending the PATCH.
 */
export function parsePolicyExpected(raw: string | null): PolicyPatch | null {
  if (raw === null) return null;
  if (raw.length === 0 || raw.length > MAX_POLICY_EXPECTED_BYTES) {
    throw badRequest("x-bridge-if-policy: a JSON object of policy settings");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw badRequest("x-bridge-if-policy: valid JSON");
  }
  const expected = parsePolicyPatch(parsed);
  if (Object.keys(expected).length === 0) {
    throw badRequest("x-bridge-if-policy: at least one policy setting");
  }
  return expected;
}

/** A capture level, `0` (Off) to `4` (Transcripts). */
export function telemetryLevel(value: unknown, where: string): TelemetryLevel {
  const level = TELEMETRY_LEVELS.find((candidate) => candidate === value);
  if (level === undefined) throw badRequest(`${where}: 0, 1, 2, 3 or 4`);
  return level;
}

/**
 * `{ repositories: null | string[] }`. Each entry is an `owner/name` glob,
 * saved lowercased (GitHub names ignore case), duplicates dropped, order kept.
 */
function telemetryScope(value: unknown): { repositories: string[] | null } {
  const obj = strictObject(value, ["repositories"], "body.telemetry_scope");
  requireKeys(obj, ["repositories"], "body.telemetry_scope");
  const list = obj.repositories;
  if (list === null) return { repositories: null };
  if (!Array.isArray(list)) throw badRequest("body.telemetry_scope.repositories: expected a list or null");
  if (list.length > MAX_SCOPE_REPOSITORIES) {
    throw badRequest(`body.telemetry_scope.repositories: at most ${MAX_SCOPE_REPOSITORIES} repositories`);
  }
  const globs: string[] = [];
  list.forEach((entry, index) => {
    const where = `body.telemetry_scope.repositories[${index}]`;
    const glob = string(entry, where).trim().toLowerCase();
    if (!isRepositoryGlob(glob)) {
      throw badRequest(`${where}: an owner/name pattern such as acme/* or acme/api`);
    }
    if (!globs.includes(glob)) globs.push(glob);
  });
  return { repositories: globs };
}
