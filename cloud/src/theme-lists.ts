// Lists of themes (docs/artifacts.md, "Lists of themes"): one public list that
// anyone with an account can publish to, and one for each team and
// organization, where an admin approves. Contract: testing/feat-themes-list.md.
//
// Whether a listing is shown is kept by triggers in the database
// (migrations/0006_theme_lists.sql), so an organization that turns public
// links off hides its themes whatever code changed the setting.

import { ABORT } from "./artifact-share";
import { iso } from "./bytes";
import type { PublicContext } from "./companion";
import { newAuditId } from "./directory";
import type { Env } from "./env";
import { badRequest, HttpError, json, notFound } from "./http";
import { requireReviewer } from "./ops-reports";
import { primary } from "./page-access";
import { ipKey, rateLimit } from "./rate-limit";
import type { Context } from "./routes";
import { listAccess } from "./theme-access";
import { checkSubmission, MAX_THEME_BYTES, phrasesOf, searchText, type CheckedTheme, type ThemeCard } from "./theme-body";
import { holdPicture, needPicture } from "./theme-pictures";
import { OWNER_ID, readJson, strictObject, strictQuery } from "./validate";

export const THEME_PAGE = 24;
export const THEMES_PER_DAY = 5;
export const LISTING_ID = /^thl_[0-9a-f]{32}$/;
const PUBLIC = "public";
const HASH = /^[0-9a-f]{64}$/;
const MAX_REASON = 500;
const MAX_REQUEST_BYTES = 4 * MAX_THEME_BYTES;
const REPORT_REASONS = ["stolen", "offensive", "misleading", "other"] as const;
/** Sorts after every character a name can hold. */
const LAST = "\u{10ffff}";

interface ListingRow {
  id: string;
  list_id: string;
  author_id: string;
  live_hash: string | null;
  name: string;
  light: 0 | 1;
  dark: 0 | 1;
  card: string | null;
  /** The name its author wants shown. */
  author_name: string | null;
  listed_at: string | null;
  pending_hash: string | null;
  pending: string | null;
  pending_at: string | null;
  rejected_reason: string | null;
  withdrawn_at: string | null;
  removed_at: string | null;
  removed_reason: string | null;
  org_blocked: 0 | 1;
  shown: 0 | 1;
  adds: number;
}

/** A theme as a list shows it. It never says who added it. */
interface ThemeItem {
  id: string;
  hash: string;
  added: number;
  listed_at: string;
  /** Whoever published it, if they want to be named. */
  author: string | null;
  card: ThemeCard;
}

export type ThemeState = "listed" | "waiting" | "rejected" | "withdrawn" | "removed" | "hidden_by_organization";

const itemOf = (row: Pick<ListingRow, "id" | "live_hash" | "adds" | "listed_at" | "card" | "author_name">): ThemeItem => ({
  id: row.id,
  hash: row.live_hash ?? "",
  added: row.adds,
  listed_at: row.listed_at ?? "",
  author: row.author_name,
  card: JSON.parse(row.card ?? "null") as ThemeCard,
});

function stateOf(row: ListingRow): ThemeState {
  if (row.withdrawn_at) return "withdrawn";
  if (row.removed_at) return "removed";
  if (row.org_blocked) return "hidden_by_organization";
  if (row.live_hash) return "listed";
  return row.pending_hash ? "waiting" : "rejected";
}

/** A listing as its author sees it. */
const mineOf = (row: ListingRow) => ({
  id: row.id,
  list: row.list_id,
  name: row.name || (JSON.parse(row.pending ?? "{}") as Partial<CheckedTheme>).name || "",
  state: stateOf(row),
  hash: row.live_hash,
  waiting_hash: row.pending_hash,
  reason: row.removed_at ? row.removed_reason : row.rejected_reason,
  added: row.adds,
});

// ---------------------------------------------------------------- reading

/** An open cursor of a list, `value|id`, with the count's day before it when sorted by adds. */
function cursorOf(raw: string | undefined, parts: number): string[] | null {
  if (raw === undefined) return null;
  const found = raw.split("|");
  if (found.length !== parts || !LISTING_ID.test(found.at(-1) ?? "")) throw badRequest("after: invalid");
  return found;
}

/** One page of a list, from an index that holds only what is shown. */
export async function readList(db: D1Database, listId: string, query: Map<string, string>): Promise<{ themes: ThemeItem[]; next: string | null; rowsRead: number }> {
  const mode = query.get("mode");
  if (mode !== undefined && mode !== "light" && mode !== "dark") throw badRequest("mode: use light or dark");
  const sort = query.get("sort") ?? "new";
  if (sort !== "new" && sort !== "added") throw badRequest("sort: use new or added");
  const text = query.get("q");
  if (text !== undefined && text.length > 100) throw badRequest("q: too long");
  const wanted = searchText(text ?? "");
  // `mode` is one of two words here, so it can name the column its index has.
  const only = (table: string) => `${table}.shown = 1${mode ? ` AND ${table}.${mode} = 1` : ""}`;
  const columns = "l.id, l.live_hash, l.adds, l.listed_at, l.card, l.author_name";
  const page = <Row extends ListingRow>(rows: Row[], next: (last: Row) => string) => {
    const last = rows.length > THEME_PAGE ? rows[THEME_PAGE - 1] : undefined;
    return { rows: rows.slice(0, THEME_PAGE), next: last ? next(last) : null };
  };

  if (wanted) {
    const after = cursorOf(query.get("after"), 2);
    const found = await db
      .prepare(
        `SELECT n.phrase, l.name, ${columns} FROM theme_names n CROSS JOIN theme_listings l ON l.id = n.listing_id
         WHERE n.list_id = ?1 AND n.phrase < ?2 AND ${only("n")}
           AND ${after ? "(n.phrase, n.listing_id) > (?3, ?4)" : "n.phrase >= ?3"}
         ORDER BY n.phrase, n.listing_id LIMIT ${THEME_PAGE + 1}`,
      )
      .bind(listId, wanted + LAST, ...(after ?? [wanted]))
      .all<ListingRow & { phrase: string }>();
    const { rows, next } = page(found.results, (last) => `${last.phrase}|${last.id}`);
    // "Dark Darker" matches "dark" twice. It is shown where its first matching word is.
    const themes = rows.filter((row) => phrasesOf(row.name).find((phrase) => phrase.startsWith(wanted)) === row.phrase).map(itemOf);
    return { themes, next, rowsRead: found.meta.rows_read };
  }

  if (sort === "new") {
    const after = cursorOf(query.get("after"), 2);
    const found = await db
      .prepare(
        `SELECT ${columns} FROM theme_listings l WHERE l.list_id = ?1 AND ${only("l")}
           ${after ? "AND (l.listed_at, l.id) < (?2, ?3)" : ""}
         ORDER BY l.listed_at DESC, l.id DESC LIMIT ${THEME_PAGE + 1}`,
      )
      .bind(listId, ...(after ?? []))
      .all<ListingRow>();
    const { rows, next } = page(found.results, (last) => `${last.listed_at}|${last.id}`);
    return { themes: rows.map(itemOf), next, rowsRead: found.meta.rows_read };
  }

  // Sorted by the last daily count, which a page marker names, so counting
  // while somebody browses moves nothing on them.
  const after = cursorOf(query.get("after"), 3);
  const days = await db.prepare("SELECT day, day_before FROM theme_count_days").first<{ day: string; day_before: string }>();
  const day = after?.[0] ?? days?.day ?? "";
  const column = day === days?.day ? "counted" : day === days?.day_before ? "counted_before" : null;
  const count = Number(after?.[1] ?? 0);
  if (!Number.isSafeInteger(count)) throw badRequest("after: invalid");
  if (!column) throw new HttpError(410, "list_moved", "The counts are older than two days. Start from the top.");
  const found = await db
    .prepare(
      `SELECT ${columns}, l.${column} AS at_count FROM theme_listings l WHERE l.list_id = ?1 AND ${only("l")}
         ${after ? `AND (l.${column}, l.id) < (?2, ?3)` : ""}
       ORDER BY l.${column} DESC, l.id DESC LIMIT ${THEME_PAGE + 1}`,
    )
    .bind(listId, ...(after ? [count, after[2]] : []))
    .all<ListingRow & { at_count: number }>();
  const { rows, next } = page(found.results, (last) => `${day}|${last.at_count}|${last.id}`);
  return { themes: rows.map(itemOf), next, rowsRead: found.meta.rows_read + 1 };
}

const LIST_QUERY = ["sort", "mode", "q", "after"] as const;

async function listing(db: D1Database, id: string): Promise<ListingRow> {
  const row = LISTING_ID.test(id) ? await db.prepare("SELECT * FROM theme_listings WHERE id = ?1").bind(id).first<ListingRow>() : null;
  if (!row) throw notFound();
  return row;
}

async function bodyOf(db: D1Database, hash: string): Promise<string> {
  const copy = await db.prepare("SELECT body FROM theme_copies WHERE hash = ?1").bind(hash).first<{ body: string }>();
  if (!copy) throw notFound();
  return copy.body;
}

/** GET /v1/themes: the public list. No account. */
export async function publicListHandler(ctx: PublicContext): Promise<Response> {
  const query = strictQuery(ctx.url, LIST_QUERY);
  await rateLimit(ctx.env.RL_THEMES, "RL_THEMES", ipKey(ctx.request));
  const { themes, next } = await readList(primary(ctx.env), PUBLIC, query);
  return json(200, { themes, next });
}

/** GET /v1/themes/:id: one theme of the public list, with the text its hash names. No account. */
export async function publicThemeHandler(ctx: PublicContext): Promise<Response> {
  strictQuery(ctx.url, []);
  await rateLimit(ctx.env.RL_THEMES, "RL_THEMES", ipKey(ctx.request));
  const db = primary(ctx.env);
  const row = await listing(db, ctx.params[0] ?? "");
  if (row.list_id !== PUBLIC || !row.shown || !row.live_hash) throw notFound();
  return json(200, { theme: itemOf(row), body: await bodyOf(db, row.live_hash) });
}

// ---------------------------------------------------------------- who may

/** Whether what this person makes may leave their organization by a public link. */
async function mayPublish(db: D1Database, personId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT p.managed_org_id IS NULL OR p.managed_org_id IN (SELECT id FROM theme_open_orgs) AS may FROM persons p WHERE p.id = ?1")
    .bind(personId)
    .first<{ may: number }>();
  return row?.may === 1;
}

/** Whether this person's versions on a list go up at once, and for an admin on their own list, whose decision that is. */
async function goesLive(ctx: Context, listId: string): Promise<{ live: boolean; decides?: Decider }> {
  if (listId !== PUBLIC) {
    const { canWrite: live, owner } = await listAccess(ctx, listId);
    return live ? { live, decides: { personId: ctx.caller.personId, deviceId: ctx.deviceId, orgId: owner.org_id } } : { live };
  }
  if (!(await mayPublish(primary(ctx.env), ctx.caller.personId))) {
    throw new HttpError(403, "disabled_by_policy", "Your organization does not allow public links, so its members' themes stay off the public list.");
  }
  return { live: true };
}

/** A listing whose list the caller decides about. */
async function decided(ctx: Context): Promise<{ row: ListingRow; orgId: string | null }> {
  const row = await listing(primary(ctx.env), ctx.params[0] ?? "");
  if (row.list_id === PUBLIC) throw notFound();
  const access = await listAccess(ctx, row.list_id);
  if (!access.canWrite) throw new HttpError(403, "role_required", "Only an admin of this list can do that.");
  return { row, orgId: access.owner.org_id };
}

/** A listing of the caller's own. */
async function ownListing(ctx: Context): Promise<ListingRow> {
  const row = await listing(primary(ctx.env), ctx.params[0] ?? "");
  if (row.author_id !== ctx.caller.personId) throw notFound();
  return row;
}

// ---------------------------------------------------------------- writing

const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;

/** Fails the whole batch unless the listing is still as it was read. */
const stillAs = (db: D1Database, row: ListingRow) =>
  db
    .prepare(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM theme_listings WHERE id = ?1 AND live_hash IS ?2 AND pending_hash IS ?3
         AND withdrawn_at IS ?4 AND removed_at IS ?5) THEN 1 ELSE ${ABORT} END`,
    )
    .bind(row.id, row.live_hash, row.pending_hash, row.withdrawn_at, row.removed_at);

const listedAlready = () => new HttpError(409, "theme_listed_already", "This list already has a theme with exactly these colors.");

/** What a failed batch means to the person who sent it. */
function whyNot(error: unknown): unknown {
  const text = String(error);
  if (text.includes("theme_day_limit")) return new HttpError(429, "theme_day_limit", undefined, undefined, { limit: THEMES_PER_DAY, message: `You can publish ${THEMES_PER_DAY} themes a day. Try again tomorrow.` });
  if (text.includes("theme_listings.live_colors")) return listedAlready();
  if (/integer overflow/i.test(text)) return new HttpError(409, "theme_moved", "This theme changed since you opened it. Look at it again.");
  return error;
}

async function write(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  try {
    await db.batch(statements);
  } catch (error) {
    throw whyNot(error);
  }
}

/** [`write`] for a theme that needs its picture on the list, in the same step. */
async function writeTheme(db: D1Database, listId: string, { picture }: CheckedTheme, at: string, statements: D1PreparedStatement[]): Promise<void> {
  try {
    await db.batch([...holdPicture(db, listId, picture, at), ...statements]);
  } catch (error) {
    await needPicture(db, listId, picture);
    throw whyNot(error);
  }
}

const keepCopy = (db: D1Database, theme: CheckedTheme, at: string) =>
  db.prepare("INSERT INTO theme_copies (hash, body, created_at) VALUES (?1, ?2, ?3) ON CONFLICT (hash) DO NOTHING").bind(theme.hash, theme.body, at);

/** One of the person's submissions of the day. The table refuses the sixth. */
const countSubmission = (db: D1Database, personId: string, at: string) =>
  db
    .prepare("INSERT INTO theme_submissions (person_id, day, used) VALUES (?1, ?2, 1) ON CONFLICT (person_id, day) DO UPDATE SET used = used + 1")
    .bind(personId, at.slice(0, 10));

type Listed = Omit<CheckedTheme, "body" | "picture">;

/** Puts a checked version on the list, with its name in the search. */
const goLive = (db: D1Database, id: string, theme: Listed, at: string): D1PreparedStatement[] => [
  db
    .prepare(
      `UPDATE theme_listings SET live_hash = ?2, live_colors = ?3, name = ?4, light = ?5, dark = ?6, card = ?7, listed_at = coalesce(listed_at, ?8),
         pending_hash = NULL, pending = NULL, pending_at = NULL, rejected_reason = NULL, updated_at = ?8 WHERE id = ?1`,
    )
    .bind(id, theme.hash, theme.colors, theme.name, theme.light, theme.dark, theme.card, at),
  db.prepare("DELETE FROM theme_names WHERE listing_id = ?1").bind(id),
  db
    .prepare(
      `INSERT INTO theme_names (listing_id, phrase, list_id, light, dark, shown)
       SELECT l.id, p.value, l.list_id, l.light, l.dark, l.shown FROM theme_listings l, json_each(?2) p WHERE l.id = ?1`,
    )
    .bind(id, JSON.stringify(phrasesOf(theme.name))),
];

const wait = (db: D1Database, id: string, theme: CheckedTheme, at: string) =>
  db
    .prepare("UPDATE theme_listings SET pending_hash = ?2, pending = ?3, pending_at = ?4, rejected_reason = NULL, updated_at = ?4 WHERE id = ?1")
    .bind(id, theme.hash, JSON.stringify({ ...theme, body: undefined, picture: undefined }), at);

/** Refuses a copy of what is listed before an admin is asked about it. For what goes up, the unique index decides. */
async function refuseCopy(db: D1Database, listId: string, id: string, theme: Listed): Promise<void> {
  const same = await db
    .prepare("SELECT 1 FROM theme_listings WHERE list_id = ?1 AND live_colors = ?2 AND withdrawn_at IS NULL AND id != ?3")
    .bind(listId, theme.colors, id)
    .first();
  if (same) throw listedAlready();
}

type Decision = "approve" | "reject" | "remove" | "restore";

/** The one record of a decision: who, when and why. */
/** Who decided; nobody named is the operator. */
interface Decider { personId: string | null; deviceId: string | null; orgId: string | null }

const record = (db: D1Database, by: Decider, action: Decision, row: Pick<ListingRow, "id" | "list_id">, hash: string | null, reason: string, at: string) =>
  db
    .prepare(
      `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'theme', ?6, ?7, ?8)`,
    )
    .bind(newAuditId(), by.orgId, by.personId, by.deviceId, `theme.${action}`, row.id, JSON.stringify({ list: row.list_id, hash: hash ?? "", reason }), at);

function reasonOf(value: unknown, required: boolean): string {
  const reason = typeof value === "string" ? value.trim() : value === undefined && !required ? "" : null;
  if (reason === null || (required && reason === "")) throw badRequest("body.reason: say why");
  if (reason.length > MAX_REASON || /\p{Cc}/u.test(reason)) throw badRequest(`body.reason: at most ${MAX_REASON} characters on one line`);
  return reason;
}

/** The checked theme of a request, for the list the request or `known` names. */
async function submission(ctx: Context, allowed: readonly string[], known?: string): Promise<{ list: string; theme: CheckedTheme; named: boolean }> {
  const body = strictObject(await readJson(ctx.request, MAX_REQUEST_BYTES), allowed, "body");
  const { named = false } = body;
  if (typeof named !== "boolean") throw badRequest("body.named: expected a boolean");
  const list = known ?? body.list;
  if (typeof list !== "string" || (list !== PUBLIC && !OWNER_ID.test(list))) throw badRequest("body.list: invalid");
  return { list, theme: await checkSubmission(body.theme, body.mine, list === PUBLIC), named };
}

/** The author's name as it is now, or none. Never their address: a person without a name stays unnamed. */
const nameAuthor = (db: D1Database, id: string, named: boolean) =>
  db
    .prepare("UPDATE theme_listings SET author_name = CASE WHEN ?2 THEN (SELECT nullif(trim(p.name), '') FROM persons p WHERE p.id = author_id) END WHERE id = ?1")
    .bind(id, named ? 1 : 0);

/** POST /v1/themes { list, theme, mine, named }: publish to the public list, or submit to a team's. */
export async function submitThemeHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { list, theme, named } = await submission(ctx, ["list", "theme", "mine", "named"]);
  const { live, decides } = await goesLive(ctx, list);
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  const id = newId("thl");
  await refuseCopy(db, list, id, theme);
  await writeTheme(db, list, theme, at, [
    countSubmission(db, ctx.caller.personId, at),
    keepCopy(db, theme, at),
    db.prepare("INSERT INTO theme_listings (id, list_id, author_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)").bind(id, list, ctx.caller.personId, at),
    nameAuthor(db, id, named),
    ...(live ? goLive(db, id, theme, at) : [wait(db, id, theme, at)]),
    ...(decides ? [record(db, decides, "approve", { id, list_id: list }, theme.hash, "", at)] : []),
  ]);
  return json(201, { listing: mineOf(await listing(db, id)) });
}

/** PUT /v1/themes/:id { theme, mine, named }: a new version. The old one stays up until the new one is allowed. */
export async function changeThemeHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const row = await ownListing(ctx);
  const { theme, named } = await submission(ctx, ["theme", "mine", "named"], row.list_id);
  const { live, decides } = await goesLive(ctx, row.list_id);
  if (row.withdrawn_at || row.removed_at) throw new HttpError(409, "theme_moved", "This theme is no longer on the list.");
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  await refuseCopy(db, row.list_id, row.id, theme);
  await writeTheme(db, row.list_id, theme, at, [
    stillAs(db, row),
    countSubmission(db, ctx.caller.personId, at),
    keepCopy(db, theme, at),
    nameAuthor(db, row.id, named),
    ...(live ? goLive(db, row.id, theme, at) : [wait(db, row.id, theme, at)]),
    ...(decides ? [record(db, decides, "approve", row, theme.hash, "", at)] : []),
  ]);
  return json(200, { listing: mineOf(await listing(db, row.id)) });
}

/** POST /v1/themes/:id/withdraw: its author takes it off the list for good. */
export async function withdrawThemeHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const row = await ownListing(ctx);
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  await db
    .prepare("UPDATE theme_listings SET withdrawn_at = ?2, pending_hash = NULL, pending = NULL, pending_at = NULL, updated_at = ?2 WHERE id = ?1 AND withdrawn_at IS NULL")
    .bind(row.id, at)
    .run();
  return json(200, { listing: mineOf(await listing(db, row.id)) });
}

/** GET /v1/me/themes: what the caller published or submitted, newest first. */
export async function myThemesHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { results } = await primary(ctx.env)
    .prepare("SELECT * FROM theme_listings WHERE author_id = ?1 ORDER BY created_at DESC LIMIT 200")
    .bind(ctx.caller.personId)
    .all<ListingRow>();
  return json(200, { listings: results.map(mineOf) });
}

// ---------------------------------------------------------------- a team's list

/** GET /v1/owners/:owner_id/themes: a team's or organization's list, for its members. */
export async function ownerListHandler(ctx: Context): Promise<Response> {
  const query = strictQuery(ctx.url, LIST_QUERY);
  const access = await listAccess(ctx, ctx.params[0] ?? "");
  const { themes, next } = await readList(primary(ctx.env), access.owner.id, query);
  return json(200, { themes, next, can_decide: access.canWrite });
}

/** GET /v1/owners/:owner_id/themes/waiting: what waits for an admin, oldest first. */
export async function waitingThemesHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await listAccess(ctx, ctx.params[0] ?? "");
  if (!access.canWrite) throw new HttpError(403, "role_required", "Only an admin of this list can do that.");
  const { results } = await primary(ctx.env)
    .prepare(
      `SELECT l.*, p.name AS author_name FROM theme_listings l JOIN persons p ON p.id = l.author_id
       WHERE l.list_id = ?1 AND l.pending_hash IS NOT NULL ORDER BY l.pending_at, l.id LIMIT 100`,
    )
    .bind(access.owner.id)
    .all<ListingRow & { author_name: string | null }>();
  return json(200, {
    waiting: results.map((row) => ({
      id: row.id,
      hash: row.pending_hash,
      card: JSON.parse((JSON.parse(row.pending ?? "{}") as { card?: string }).card ?? "null") as ThemeCard,
      replaces: row.live_hash,
      author_name: row.author_name,
      submitted_at: row.pending_at,
    })),
  });
}

/** GET /v1/owners/:owner_id/themes/:id: one theme of a team's list, with its text. */
export async function ownerThemeHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const access = await listAccess(ctx, ctx.params[0] ?? "");
  const db = primary(ctx.env);
  const row = await listing(db, ctx.params[1] ?? "");
  if (row.list_id !== access.owner.id || !row.shown || !row.live_hash) throw notFound();
  return json(200, { theme: itemOf(row), body: await bodyOf(db, row.live_hash) });
}

/** POST /v1/themes/:id/approve { hash }: this version, and no other, goes on the list. */
export async function approveThemeHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const { hash } = strictObject(await readJson(ctx.request), ["hash"], "body");
  if (typeof hash !== "string" || !HASH.test(hash)) throw badRequest("body.hash: invalid");
  const { row, orgId } = await decided(ctx);
  if (row.pending_hash !== hash || !row.pending || row.withdrawn_at || row.removed_at) throw new HttpError(409, "theme_moved", "This theme changed since you opened it. Look at it again.");
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  await write(db, [
    stillAs(db, row),
    ...goLive(db, row.id, JSON.parse(row.pending) as Listed, at),
    record(db, { personId: ctx.caller.personId, deviceId: ctx.deviceId, orgId }, "approve", row, hash, "", at),
  ]);
  return json(200, { theme: itemOf(await listing(db, row.id)) });
}

/** POST /v1/themes/:id/reject { hash, reason }: the version that waits is refused. An older one stays up. */
export async function rejectThemeHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request), ["hash", "reason"], "body");
  const reason = reasonOf(body.reason, true);
  const { row, orgId } = await decided(ctx);
  if (row.pending_hash === null || row.pending_hash !== body.hash) throw new HttpError(409, "theme_moved", "This theme changed since you opened it. Look at it again.");
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  await write(db, [
    stillAs(db, row),
    db.prepare("UPDATE theme_listings SET pending_hash = NULL, pending = NULL, pending_at = NULL, rejected_reason = ?2, updated_at = ?3 WHERE id = ?1").bind(row.id, reason, at),
    record(db, { personId: ctx.caller.personId, deviceId: ctx.deviceId, orgId }, "reject", row, row.pending_hash, reason, at),
  ]);
  return json(200, { id: row.id });
}

async function takeOff(db: D1Database, row: ListingRow, by: Decider, reason: string, at: string): Promise<void> {
  if (row.removed_at) throw new HttpError(409, "theme_moved", "This theme was removed already.");
  await write(db, [
    stillAs(db, row),
    db.prepare("UPDATE theme_listings SET removed_at = ?2, removed_reason = ?3, updated_at = ?2 WHERE id = ?1").bind(row.id, at, reason),
    db.prepare("UPDATE theme_reports SET status = 'actioned', resolved_at = ?2 WHERE listing_id = ?1 AND status = 'open'").bind(row.id, at),
    record(db, by, "remove", row, row.live_hash, reason, at),
  ]);
}

async function putBack(db: D1Database, row: ListingRow, by: Decider, reason: string, at: string): Promise<void> {
  if (!row.removed_at) throw new HttpError(409, "theme_moved", "This theme is not removed.");
  await write(db, [
    stillAs(db, row),
    db.prepare("UPDATE theme_listings SET removed_at = NULL, removed_reason = NULL, updated_at = ?2 WHERE id = ?1").bind(row.id, at),
    record(db, by, "restore", row, row.live_hash, reason, at),
  ]);
}

const decideWith = (change: typeof takeOff, required: boolean) => async (ctx: Context): Promise<Response> => {
  strictQuery(ctx.url, []);
  const reason = reasonOf(strictObject(await readJson(ctx.request), ["reason"], "body").reason, required);
  const { row, orgId } = await decided(ctx);
  await change(primary(ctx.env), row, { personId: ctx.caller.personId, deviceId: ctx.deviceId, orgId }, reason, iso(ctx.now));
  return json(200, { id: row.id });
};

/** POST /v1/themes/:id/remove { reason }: an admin takes a theme off their list. */
export const removeThemeHandler = decideWith(takeOff, true);
/** POST /v1/themes/:id/restore { reason? }: and puts it back. */
export const restoreThemeHandler = decideWith(putBack, false);

// ---------------------------------------------------------------- readers

/** A listing the caller can see on its list. */
async function seen(ctx: Context): Promise<ListingRow> {
  const row = await listing(primary(ctx.env), ctx.params[0] ?? "");
  if (row.list_id !== PUBLIC) await listAccess(ctx, row.list_id);
  if (!row.shown) throw notFound();
  return row;
}

/** POST /v1/themes/:id/added: counted once a person, and never says who. */
export async function addedThemeHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const row = await seen(ctx);
  const db = primary(ctx.env);
  await db.prepare("INSERT INTO theme_adds (listing_id, person_id, added_at) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING").bind(row.id, ctx.caller.personId, iso(ctx.now)).run();
  return json(200, { added: (await listing(db, row.id)).adds });
}

/** POST /v1/themes/:id/report { reason, detail? }: once a person. The answer is the same the second time. */
export async function reportThemeHandler(ctx: Context): Promise<Response> {
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request), ["reason", "detail"], "body");
  if (!(REPORT_REASONS as readonly unknown[]).includes(body.reason)) throw badRequest("body.reason: invalid");
  const detail = reasonOf(body.detail, false);
  const row = await seen(ctx);
  if (row.list_id !== PUBLIC) throw badRequest("Ask an admin of this list to remove it.");
  await primary(ctx.env)
    .prepare("INSERT INTO theme_reports (id, listing_id, reporter_id, reason, detail, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING")
    .bind(newId("trep"), row.id, ctx.caller.personId, body.reason, detail, iso(ctx.now))
    .run();
  return json(200, { reported: true });
}

// ---------------------------------------------------------------- the operator

/** GET /v1/ops/theme-reports: open reports, oldest first. It never says who reported. */
export async function themeReportsHandler(ctx: PublicContext): Promise<Response> {
  await requireReviewer(ctx);
  strictQuery(ctx.url, []);
  const { results } = await primary(ctx.env)
    .prepare(
      `SELECT r.id, r.listing_id, l.name, l.live_hash AS hash, r.reason, r.detail, r.created_at FROM theme_reports r JOIN theme_listings l ON l.id = r.listing_id
       WHERE r.status = 'open' ORDER BY r.created_at, r.id LIMIT 200`,
    )
    .all();
  return json(200, { reports: results });
}

/** POST /v1/ops/themes/:id { action, reason }: remove or restore a public theme, or dismiss its reports. */
export async function opsThemeHandler(ctx: PublicContext): Promise<Response> {
  await requireReviewer(ctx);
  strictQuery(ctx.url, []);
  const body = strictObject(await readJson(ctx.request), ["action", "reason"], "body");
  const db = primary(ctx.env);
  const at = iso(ctx.now);
  const row = await listing(db, ctx.params[0] ?? "");
  if (row.list_id !== PUBLIC) throw notFound();
  const ops = { personId: null, deviceId: null, orgId: null };
  if (body.action === "remove") await takeOff(db, row, ops, reasonOf(body.reason, true), at);
  else if (body.action === "restore") await putBack(db, row, ops, reasonOf(body.reason, false), at);
  else if (body.action === "dismiss") {
    await db.prepare("UPDATE theme_reports SET status = 'dismissed', resolved_at = ?2 WHERE listing_id = ?1 AND status = 'open'").bind(row.id, at).run();
  } else throw badRequest("body.action: invalid");
  return json(200, { listing: { id: row.id, state: stateOf(await listing(db, row.id)) } });
}

// ---------------------------------------------------------------- once a day

/** The daily count behind "most added", and the copies and pictures nothing lists any more. Runs every hour, works once a day. */
export async function countThemes(env: Env, now: number): Promise<void> {
  const db = primary(env);
  const day = iso(now).slice(0, 10);
  const days = await db.prepare("SELECT day FROM theme_count_days").first<{ day: string }>();
  if (days?.day === day) return;
  await db.batch([
    // Two runs at once: the second finds the day done and fails as a whole.
    db.prepare(`SELECT CASE WHEN (SELECT day FROM theme_count_days) = ?1 THEN ${ABORT} ELSE 1 END`).bind(day),
    db.prepare("UPDATE theme_listings SET counted_before = counted, counted = adds WHERE counted_before != counted OR counted != adds"),
    db.prepare("UPDATE theme_count_days SET day_before = day, day = ?1").bind(day),
    db.prepare("DELETE FROM theme_submissions WHERE day < ?1").bind(day),
    db.prepare("DELETE FROM theme_picture_days WHERE day < ?1").bind(day),
    db.prepare("DELETE FROM theme_copies WHERE hash NOT IN (SELECT live_hash FROM theme_listings WHERE live_hash IS NOT NULL UNION SELECT pending_hash FROM theme_listings WHERE pending_hash IS NOT NULL)"),
  ]);
}
