// Shared skills (#1483 Part B): a member publishes one of their own skills to
// their team's or organization's page, and teammates read it there and
// install it on their Mac. Contract: testing/feat-team-skills-cloud.md.
//
// A skill is one record in the owner's store, collection `skill`, written only
// through these routes: they check its files, keep its author, and audit each
// publish, update and remove. The generic push refuses `skill` and the generic
// pull leaves it out (`validate.ts` RESERVED_COLLECTIONS), so a member's Mac
// reads skills when someone opens the Skills page, not on every sync.

import { ownerAccess, type OwnerAccess } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import { policyRefusal } from "./policy";
import type { ChangeResult, RecordSummary } from "./owner-store";
import type { Context } from "./routes";
import { LIMITS, OWNER_ID, payloadBytes, readJson, SKILL_COLLECTION, strictObject, strictQuery } from "./validate";

export const SKILL_ID = /^skl_[0-9a-f]{32}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEGMENT = /^[A-Za-z0-9._-]+$/;
export const SKILL_HARNESSES = ["claude", "codex", "opencode"] as const;

export const SKILL_LIMITS = {
  maxNameChars: 80,
  maxDescriptionChars: 1_024,
  maxFiles: 64,
  maxPathChars: 200,
  maxDepth: 8,
  /** Live skills one team or organization holds. */
  maxLive: 200,
} as const;

/** What a caller sends: the Worker adds the author and the version. */
export interface SkillInput {
  name: string;
  slug: string;
  description: string;
  harnesses: string[];
  files: { path: string; text: string }[];
}

/** The stored payload, schema version 1. */
export interface SkillPayload extends SkillInput {
  author_person_id: string;
  version: number;
}

/** A skill as the list shows it: never its files. */
export interface SkillMeta {
  id: string;
  owner_id: string;
  name: string;
  slug: string;
  description: string;
  harnesses: string[];
  author_person_id: string;
  author_name: string | null;
  version: number;
  rev: number;
  updated_at: string;
  file_count: number;
  /** The UTF-8 bytes of the files' text. */
  bytes: number;
}

const FIELDS = ["name", "slug", "description", "harnesses", "files", "base_rev"] as const;

function printable(value: string, max: number, allowNewline: boolean): boolean {
  if (value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowNewline && code === 0x0a) continue;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function skillPath(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > SKILL_LIMITS.maxPathChars) {
    throw badRequest(`${where}: a relative path of 1 to ${SKILL_LIMITS.maxPathChars} characters`);
  }
  const segments = value.split("/");
  if (segments.length > SKILL_LIMITS.maxDepth) throw badRequest(`${where}: at most ${SKILL_LIMITS.maxDepth} folders deep`);
  for (const segment of segments) {
    // An empty segment is a leading `/`, a trailing `/` or `//`; `\` fails the pattern.
    // A hidden part (`.env`, `.git`) is refused too: the Mac never shares one.
    if (!SEGMENT.test(segment) || segment.startsWith(".")) {
      throw badRequest(`${where}: each part is letters, digits, '.', '_' or '-', and never starts with '.'`);
    }
  }
  return value;
}

/** Read a publish or update body. Every rule a skill's files must meet is here. */
export function parseSkillInput(body: unknown, update: boolean): SkillInput & { base_rev: number | null } {
  const obj = strictObject(body, update ? FIELDS : FIELDS.filter((key) => key !== "base_rev"), "body");
  for (const key of FIELDS) {
    if (key === "base_rev" && !update) continue;
    if (!(key in obj)) throw badRequest(`body: missing ${key}`);
  }
  const { name, slug, description, harnesses, files } = obj;
  if (typeof name !== "string" || name.trim().length === 0 || !printable(name, SKILL_LIMITS.maxNameChars, false)) {
    throw badRequest(`body.name: 1 to ${SKILL_LIMITS.maxNameChars} characters, no control characters`);
  }
  if (typeof slug !== "string" || !SLUG.test(slug)) {
    throw badRequest("body.slug: lowercase letters, digits and '-', at most 64, starting with a letter or digit");
  }
  if (typeof description !== "string" || !printable(description, SKILL_LIMITS.maxDescriptionChars, true)) {
    throw badRequest(`body.description: at most ${SKILL_LIMITS.maxDescriptionChars} characters, no control characters`);
  }
  if (!Array.isArray(harnesses) || harnesses.length === 0 || harnesses.length > SKILL_HARNESSES.length) {
    throw badRequest(`body.harnesses: 1 to ${SKILL_HARNESSES.length} of ${SKILL_HARNESSES.join(", ")}`);
  }
  for (const harness of harnesses) {
    if (!SKILL_HARNESSES.includes(harness as (typeof SKILL_HARNESSES)[number])) {
      throw badRequest(`body.harnesses: each one of ${SKILL_HARNESSES.join(", ")}`);
    }
  }
  if (new Set(harnesses).size !== harnesses.length) throw badRequest("body.harnesses: duplicate harness");
  if (!Array.isArray(files) || files.length === 0 || files.length > SKILL_LIMITS.maxFiles) {
    throw badRequest(`body.files: 1 to ${SKILL_LIMITS.maxFiles} files`);
  }
  const seen = new Set<string>();
  // Every folder a file sits in, so no file can also be a folder: a Mac
  // cannot write both `scripts` and `scripts/collect.sh`.
  const folders = new Set<string>();
  const parsed = files.map((file, index) => {
    const where = `body.files[${index}]`;
    const entry = strictObject(file, ["path", "text"], where);
    const path = skillPath(entry.path, `${where}.path`);
    if (typeof entry.text !== "string") throw badRequest(`${where}.text: expected a string`);
    if (entry.text.includes("\u0000")) throw badRequest(`${where}.text: text only, no NUL characters`);
    // macOS folders ignore case: README.md and readme.md would be one file.
    const key = path.toLowerCase();
    if (seen.has(key)) throw badRequest(`${where}.path: another file has this path, ignoring case`);
    if (folders.has(key)) throw badRequest(`${where}.path: another file is inside a folder with this path, ignoring case`);
    const parts = key.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      const folder = parts.slice(0, depth).join("/");
      if (seen.has(folder)) throw badRequest(`${where}.path: ${folder} is a file, so it cannot be a folder too, ignoring case`);
      folders.add(folder);
    }
    seen.add(key);
    return { path, text: entry.text };
  });
  if (!parsed.some((file) => file.path === "SKILL.md")) throw badRequest("body.files: a SKILL.md at the top is required");
  let baseRev: number | null = null;
  if (update) {
    if (typeof obj.base_rev !== "number" || !Number.isSafeInteger(obj.base_rev) || obj.base_rev < 1) {
      throw badRequest("body.base_rev: the rev you read");
    }
    baseRev = obj.base_rev;
  }
  return { name, slug, description, harnesses: harnesses as string[], files: parsed, base_rev: baseRev };
}

function storeFor(env: Env, ownerId: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(ownerId));
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The team or organization in the path, as the caller may see it. */
async function sharedOwner(ctx: Context): Promise<OwnerAccess & { orgId: string }> {
  const ownerId = ctx.params[0] ?? "";
  if (!OWNER_ID.test(ownerId)) throw notFound();
  const access = await ownerAccess(ctx.env.DB, ctx.caller.personId, ownerId);
  if (!access) throw notFound();
  if (access.owner.kind === "person" || access.owner.org_id === null) {
    throw new HttpError(400, "not_shared_owner", "Skills are shared on a team or an organization.");
  }
  return { ...access, orgId: access.owner.org_id };
}

function policyGate(access: OwnerAccess): void {
  const refusal = policyRefusal(access.policy, access.owner.kind, SKILL_COLLECTION);
  if (refusal) throw new HttpError(403, refusal, "Your organization has turned shared skills off.");
}

function skillIdOf(ctx: Context): string {
  const id = ctx.params[1] ?? "";
  if (!SKILL_ID.test(id)) throw new HttpError(404, "skill_not_found");
  return id;
}

async function names(db: D1Database, ids: string[]): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .prepare("SELECT id, name FROM persons WHERE id IN (SELECT value FROM json_each(?1))")
    .bind(JSON.stringify(unique))
    .all<{ id: string; name: string | null }>();
  return new Map(rows.results.map((row) => [row.id, row.name]));
}

interface Loaded {
  payload: SkillPayload;
  rev: number;
  updated_at: string;
}

async function load(env: Env, ownerId: string, id: string): Promise<Loaded> {
  const record = await storeFor(env, ownerId).get(SKILL_COLLECTION, id);
  if (!record || "gone" in record || record.payload_json === null) throw new HttpError(404, "skill_not_found");
  return {
    payload: JSON.parse(record.payload_json) as SkillPayload,
    rev: record.rev,
    updated_at: record.updated_at,
  };
}

/** What a skill's files come to: the UTF-8 bytes of their text, the size the Mac shows before it shares one. */
const textBytes = (payload: SkillPayload) =>
  payload.files.reduce((total, file) => total + new TextEncoder().encode(file.text).byteLength, 0);

function metaOf(ownerId: string, id: string, payload: SkillPayload, rev: number, updatedAt: string, authorName: string | null): SkillMeta {
  return {
    id,
    owner_id: ownerId,
    name: payload.name,
    slug: payload.slug,
    description: payload.description,
    harnesses: payload.harnesses,
    author_person_id: payload.author_person_id,
    author_name: authorName,
    version: payload.version,
    rev,
    updated_at: updatedAt,
    file_count: payload.files.length,
    bytes: textBytes(payload),
  };
}

/** An audit row's detail: the same `bytes` the list and the console show, never file text. */
const auditDetail = (id: string, payload: SkillPayload) => ({
  skill_id: id,
  slug: payload.slug,
  version: payload.version,
  file_count: payload.files.length,
  bytes: textBytes(payload),
});

/** Write one skill change and turn the store's answer into an HTTP one. */
async function write(
  ctx: Context,
  access: OwnerAccess & { orgId: string },
  id: string,
  payload: SkillPayload | null,
  baseRev: number,
  action: "skill.publish" | "skill.update" | "skill.remove",
  detail: Record<string, unknown>,
): Promise<Extract<ChangeResult, { status: "applied" }>> {
  const results = await storeFor(ctx.env, access.owner.id).push(
    {
      personId: ctx.caller.personId,
      deviceId: ctx.deviceId,
      audit: { orgId: access.orgId, ownerId: access.owner.id, event: { action, detail } },
      guard: payload ? { unique: "slug", maxLive: SKILL_LIMITS.maxLive } : undefined,
    },
    [
      {
        collection: SKILL_COLLECTION,
        id,
        scope_key: "account",
        schema_version: 1,
        payload,
        base_rev: baseRev,
        deleted: payload === null,
      },
    ],
    iso(ctx.now),
  );
  if (!Array.isArray(results)) throw notFound();
  const result = results[0];
  if (!result) throw new Error("the store answered no change");
  if (result.status === "applied") return result;
  if (result.status === "stale") {
    throw new HttpError(409, "stale", `The skill changed since you read it; it is at rev ${result.rev}.`);
  }
  if (result.reason === "duplicate") throw new HttpError(409, "slug_taken", "Another skill here has this slug.");
  if (result.reason === "limit_reached") {
    throw new HttpError(409, "too_many_skills", `A team or organization holds at most ${SKILL_LIMITS.maxLive} skills.`);
  }
  if (result.reason === "payload_too_large") throw tooLarge();
  throw new HttpError(400, result.reason);
}

const tooLarge = () =>
  new HttpError(413, "payload_too_large", `A skill's files come to at most ${LIMITS.maxSkillPayloadBytes / 1024} KB.`);

/** The 512 KB limit applies to the payload as stored. */
function checkSize(payload: SkillPayload): void {
  if (payloadBytes(payload) > LIMITS.maxSkillPayloadBytes) throw tooLarge();
}

/** POST /v1/owners/:owner_id/skills: any member publishes. */
export async function publishSkillHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await sharedOwner(ctx);
  policyGate(access);
  const input = parseSkillInput(await readJson(ctx.request), false);
  const { base_rev: _unused, ...fields } = input;
  const payload: SkillPayload = { ...fields, author_person_id: ctx.caller.personId, version: 1 };
  checkSize(payload);
  const id = `skl_${crypto.randomUUID().replace(/-/g, "")}`;
  const applied = await write(ctx, access, id, payload, 0, "skill.publish", auditDetail(id, payload));
  const author = (await names(ctx.env.DB, [ctx.caller.personId])).get(ctx.caller.personId) ?? null;
  return json(201, { skill: metaOf(access.owner.id, id, payload, applied.rev, iso(ctx.now), author) });
}

/** GET /v1/owners/:owner_id/skills: any member; metadata only, newest first. */
export async function listSkillsHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await sharedOwner(ctx);
  // With shared skills off, the people who can remove them still see them,
  // told that they are off so the Mac offers no Share.
  const disabled = policyRefusal(access.policy, access.owner.kind, SKILL_COLLECTION) !== null;
  if (!access.canWrite) policyGate(access);
  const rows = await storeFor(ctx.env, access.owner.id).summaries(
    SKILL_COLLECTION,
    ["name", "slug", "description", "harnesses", "author_person_id", "version"],
    ["files"],
    ["files"],
  );
  if (!Array.isArray(rows)) throw notFound();
  const authors = await names(ctx.env.DB, rows.map((row) => String(row.fields.author_person_id ?? "")));
  return json(200, { skills: rows.map((row) => summaryMeta(access.owner.id, row, authors)), disabled });
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

function summaryMeta(ownerId: string, row: RecordSummary, authors: Map<string, string | null>): SkillMeta {
  let harnesses: string[] = [];
  try {
    const parsed: unknown = JSON.parse(text(row.fields.harnesses) || "[]");
    if (Array.isArray(parsed)) harnesses = parsed.filter((item): item is string => typeof item === "string");
  } catch {
    harnesses = [];
  }
  const author = text(row.fields.author_person_id);
  return {
    id: row.id,
    owner_id: ownerId,
    name: text(row.fields.name),
    slug: text(row.fields.slug),
    description: text(row.fields.description),
    harnesses,
    author_person_id: author,
    author_name: authors.get(author) ?? null,
    version: Number(row.fields.version ?? 0),
    rev: row.rev,
    updated_at: row.updated_at,
    file_count: row.lengths.files ?? 0,
    bytes: row.text_bytes.files ?? 0,
  };
}

/** GET /v1/owners/:owner_id/skills/:id: any member; with every file. */
export async function getSkillHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await sharedOwner(ctx);
  // An admin reads a skill with sharing off to judge removing it; `disabled`
  // tells the Mac not to install it.
  const disabled = policyRefusal(access.policy, access.owner.kind, SKILL_COLLECTION) !== null;
  if (!access.canWrite) policyGate(access);
  const id = skillIdOf(ctx);
  const loaded = await load(ctx.env, access.owner.id, id);
  const author = (await names(ctx.env.DB, [loaded.payload.author_person_id])).get(loaded.payload.author_person_id) ?? null;
  return json(200, {
    skill: {
      ...metaOf(access.owner.id, id, loaded.payload, loaded.rev, loaded.updated_at, author),
      files: loaded.payload.files,
    },
    disabled,
  });
}

function mayChange(ctx: Context, access: OwnerAccess, payload: SkillPayload): void {
  if (payload.author_person_id === ctx.caller.personId || access.canWrite) return;
  throw new HttpError(403, "role_required", "Only its author or an admin can change or remove a skill.");
}

/** PUT /v1/owners/:owner_id/skills/:id: the author or a writer. */
export async function updateSkillHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await sharedOwner(ctx);
  const id = skillIdOf(ctx);
  policyGate(access);
  const current = await load(ctx.env, access.owner.id, id);
  mayChange(ctx, access, current.payload);
  const input = parseSkillInput(await readJson(ctx.request), true);
  if (input.slug !== current.payload.slug) throw new HttpError(400, "slug_immutable", "A skill keeps its slug.");
  const { base_rev: baseRev, ...fields } = input;
  // The version comes from the skill read here, so the write must land on
  // that same rev: a base_rev that skips ahead of it would repeat a version.
  if (baseRev !== current.rev) {
    throw new HttpError(409, "stale", `The skill changed since you read it; it is at rev ${current.rev}.`);
  }
  const payload: SkillPayload = {
    ...fields,
    author_person_id: current.payload.author_person_id,
    version: current.payload.version + 1,
  };
  checkSize(payload);
  const applied = await write(ctx, access, id, payload, current.rev, "skill.update", auditDetail(id, payload));
  const author = (await names(ctx.env.DB, [payload.author_person_id])).get(payload.author_person_id) ?? null;
  return json(200, { skill: metaOf(access.owner.id, id, payload, applied.rev, iso(ctx.now), author) });
}

/** DELETE /v1/owners/:owner_id/skills/:id: the author or a writer, even with shared skills off. */
export async function removeSkillHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await sharedOwner(ctx);
  const id = skillIdOf(ctx);
  // A remove names no rev, so a change that lands between the read and the
  // write is read again: removed meanwhile answers 404, changed meanwhile is
  // removed at its new rev, checked again against who may remove it.
  for (let attempt = 1; ; attempt += 1) {
    const current = await load(ctx.env, access.owner.id, id);
    mayChange(ctx, access, current.payload);
    try {
      await write(ctx, access, id, null, current.rev, "skill.remove", auditDetail(id, current.payload));
      return json(200, { removed: true, id });
    } catch (error) {
      if (!(error instanceof HttpError && error.code === "stale") || attempt >= REMOVE_ATTEMPTS) throw error;
    }
  }
}

/** How many times a remove reads again after losing a race. */
const REMOVE_ATTEMPTS = 3;
