// Lists of themes through the Worker. Contract: testing/feat-themes-list.md.

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkThemeText } from "../../src/themes/check";
import { THEME_COLOR_ROLES } from "../../src/themes/roles";
import { sha256Hex } from "../src/bytes";
import { linkCounts } from "../src/page-access";
import type { OrgPolicy } from "../src/directory";
import { publicPolicy } from "../src/policy";
import { runArtifactGc } from "../src/gc";
import { MAX_THEME_PICTURE_BYTES, MAX_UNUSED_BYTES, sweepThemePictures, THEME_PICTURES_PER_DAY } from "../src/theme-pictures";
import { countThemes, readList, THEME_PAGE, THEMES_PER_DAY, type ThemeState } from "../src/theme-lists";
import { phrasesOf } from "../src/theme-body";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);
const OPS = "ops-secret-".padEnd(40, "x");

beforeAll(async () => {
  key = await makeKey("kid-themes");
  Reflect.set(env, "ABUSE_REVIEWER_SECRET", OPS);
});
beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});
const empty = () => env.DB.batch(["theme_adds", "theme_reports", "theme_names", "theme_listings", "theme_copies", "theme_submissions", "theme_pictures", "theme_picture_days"].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
afterEach(async () => {
  vi.restoreAllMocks();
  await empty();
});

interface Item { id: string; hash: string; added: number; author: string | null; card: { name: string } }
interface Answer {
  listing: { id: string; state: ThemeState; name: string; hash: string | null; waiting_hash: string | null; reason: string | null; added: number };
  listings: Answer["listing"][];
  theme: Item;
  themes: Item[];
  waiting: { id: string; hash: string; card: { name: string }; replaces: string | null; author_name: string | null }[];
  reports: { id: string; listing_id: string }[];
  next: string | null;
  body: string;
  can_decide: boolean;
  added: number;
  error?: string;
  detail?: string;
}

/** The acceptance run takes 10,000: `VITE_THEME_SEQUENCES=10000`. */
const SEQUENCES = Number(import.meta.env.VITE_THEME_SEQUENCES ?? 100);

let seed = 0;
const hex = (value: number) => `#${(value & 0xffffff).toString(16).padStart(6, "0")}`;
/** A theme no other call made. */
const theme = (more: Record<string, unknown> = {}) => {
  seed += 1;
  return { version: 1, name: `Theme ${seed}`, appearance: "dark", colors: { canvas: hex(seed * 7919), text: "#ffffff" }, ...more };
};

const as = (who: Person) => ({ token: who.token, device: who.device });
const post = (who: Person, path: string, body: unknown = {}) => callJson<Answer>(path, { method: "POST", ...as(who), body });
const submit = (who: Person, file: unknown = theme(), list = "public", mine = true) => post(who, "/v1/themes", { list, theme: file, mine });
const change = (who: Person, id: string, file: unknown = theme()) => callJson<Answer>(`/v1/themes/${id}`, { method: "PUT", ...as(who), body: { theme: file, mine: true } });
const browse = (query = "") => callJson<Answer>(`/v1/themes${query}`);
const authors = async () => (await browse()).body.themes.map((each) => each.author);
const teamList = (who: Person, list: string, query = "") => callJson<Answer>(`/v1/owners/${list}/themes${query}`, as(who));
const ops = (path: string, body?: unknown) =>
  callJson<Answer>(path, { method: body === undefined ? "GET" : "POST", token: OPS, ...(body === undefined ? {} : { body }) });
/** Today's submissions start again, for a test that is about something else. */
const newDay = () => env.DB.prepare("DELETE FROM theme_submissions").run();
const policy = (org: Org, value: OrgPolicy | Record<string, unknown>) => env.DB.prepare("UPDATE organizations SET policy = ?2 WHERE id = ?1").bind(org.id, JSON.stringify(value)).run();
const OPEN = { artifacts: "on", artifact_audiences: ["people", "team", "organization", "public_link"] };
const decisions = async (id: string) =>
  (await env.DB.prepare("SELECT action, actor_person_id AS who, org_id AS org, json_extract(detail, '$.reason') AS reason, at FROM audit_events WHERE target_id = ?1 AND target_kind = 'theme' ORDER BY at, rowid").bind(id).all<{ action: string; who: string | null; org: string | null; reason: string; at: string }>()).results;

describe("the public list", () => {
  it("shows what anyone with an account publishes, at once and without an account", async () => {
    const ada = await person("ada");
    const made = await submit(ada, theme({ name: "Harbor" }));
    expect([made.status, made.body.listing.state]).toEqual([201, "listed"]);
    const list = await browse();
    expect(list.body.themes.map((each) => each.card.name)).toEqual(["Harbor"]);
    const one = await callJson<Answer>(`/v1/themes/${made.body.listing.id}`);
    expect(await sha256Hex(new TextEncoder().encode(one.body.body))).toBe(one.body.theme.hash);
    expect(checkThemeText(JSON.stringify({ ...(JSON.parse(one.body.body) as object), id: "copy" })).name).toBe("Harbor");
  });

  it("publishing needs an account", async () => {
    expect((await callJson("/v1/themes", { method: "POST", body: { list: "public", theme: theme(), mine: true } })).status).toBe(401);
  });

  it("refuses what the app would refuse, and names the field", async () => {
    const ada = await person("ada");
    for (const [file, detail] of [
      [theme({ css: "a{background:url(//example.org/a)}" }), "css"],
      [theme({ colors: { canvas: "red" } }), "colors.canvas"],
      [theme({ colors: { nothing: "#ffffff" } }), "colors.nothing"],
      [theme({ name: "a\u202eb" }), "name"],
      ["text", "file"],
      [null, "file"],
    ] as const) {
      const answer = await submit(ada, file);
      expect([answer.status, answer.body.error], JSON.stringify(file)).toEqual([400, "theme_refused"]);
      expect(answer.body.detail).toMatch(new RegExp(`^${detail.replace(".", "\\.")}: `));
    }
    expect((await browse()).body.themes).toEqual([]);
  });

  it("names the author only when they ask for it, and stops when they stop", async () => {
    const ada = await person("ada");
    const { id } = (await submit(ada)).body.listing;
    expect(await authors()).toEqual([null]);
    const send = (named: unknown) => callJson<Answer>(`/v1/themes/${id}`, { method: "PUT", ...as(ada), body: { theme: theme(), mine: true, named } });
    await env.DB.prepare("UPDATE persons SET name = ' Ada L ' WHERE id = ?1").bind(ada.sub).run();
    expect((await send(true)).status).toBe(200);
    expect(await authors()).toEqual(["Ada L"]);
    // Without a name there is nothing to show, and an address is not a name.
    await env.DB.prepare("UPDATE persons SET name = '' WHERE id = ?1").bind(ada.sub).run();
    await send(true);
    expect(await authors()).toEqual([null]);
    await env.DB.prepare("UPDATE persons SET name = 'Ada L' WHERE id = ?1").bind(ada.sub).run();
    await send(true);
    await send(false);
    expect(await authors()).toEqual([null]);
    expect((await send("yes")).status).toBe(400);
  });

  it("lists a theme with one of Bridge's scenes, and none with a person's own picture", async () => {
    const ada = await person("ada");
    const picture = { id: "scene:ridge", dim: 10, blur: 0, solid: 86, x: 50, y: 50 };
    const colors = { canvas: "#0b1020", text: "#ffffff" };
    expect((await submit(ada, theme({ colors, picture }))).status).toBe(201);
    expect((await browse()).body.themes[0]?.card).toMatchObject({ picture });
    // The same colors over another scene are another theme.
    expect((await submit(ada, theme({ colors, picture: { ...picture, id: "scene:dune" } }))).status).toBe(201);
    const own = theme({ picture: { ...picture, id: "assets/0123456789abcdef.jpg" } });
    const styled = theme({ css: ".chat-markdown{color:red}" });
    for (const [file, error] of [[own, "theme_picture"], [styled, "theme_css"]] as const) {
      const answer = await submit(ada, file);
      expect([answer.status, answer.body.error]).toEqual([400, error]);
      // Nor as a new version of one that is listed.
      const { id } = (await submit(ada)).body.listing;
      expect((await change(ada, id, file)).body.error).toBe(error);
    }
  });

  it("H7: needs a license or the author's word", async () => {
    const ada = await person("ada");
    for (const [source, mine, error] of [
      [undefined, false, "theme_source_unknown"],
      [{ url: "https://example.org/a" }, true, "theme_source_unknown"],
      [{ publisher: "Someone", license: "GPL-3.0" }, true, "theme_license"],
      [{ publisher: "Someone", license: "MIT" }, false, undefined],
      [undefined, true, undefined],
    ] as const) {
      await newDay();
      const answer = await submit(ada, theme(source ? { source } : {}), "public", mine);
      expect([answer.status, answer.body.error]).toEqual([error ? 400 : 201, error]);
    }
    const card = (await browse()).body.themes.find((each) => Reflect.get(each.card, "source") !== undefined);
    expect(card?.card).toMatchObject({ source: { publisher: "Someone", license: "MIT" } });
  });

  it("H7: refuses the same colors under any name, also when two come at once", async () => {
    const [ada, ben] = [await person("ada"), await person("ben")];
    for (let i = 0; i < 10; i += 1) {
      await newDay();
      const file = theme();
      const answers = await Promise.all([submit(ada, file), submit(ben, { ...file, name: `Copy ${i}` })]);
      expect(answers.map((each) => each.status).toSorted()).toEqual([201, 409]);
      expect(answers.find((each) => each.status === 409)?.body.error).toBe("theme_listed_already");
    }
    expect((await env.DB.prepare("SELECT count(*) AS n FROM theme_listings").first<{ n: number }>())?.n).toBe(10);
  });

  it("H7: five a day, exactly, with 50 at once", async () => {
    const ada = await person("ada");
    const answers = await Promise.all(Array.from({ length: 50 }, () => submit(ada)));
    expect(answers.filter((each) => each.status === 201)).toHaveLength(THEMES_PER_DAY);
    expect(new Set(answers.filter((each) => each.status !== 201).map((each) => `${each.status} ${each.body.error}`))).toEqual(new Set(["429 theme_day_limit"]));
    expect((await browse()).body.themes).toHaveLength(THEMES_PER_DAY);
  });

  it("H6: counts each person once, and never says who", async () => {
    const [ada, ben, cy] = [await person("ada"), await person("ben"), await person("cy")];
    const { id } = (await submit(ada)).body.listing;
    const counts = [];
    for (const who of [ben, ben, cy, ben]) counts.push((await post(who, `/v1/themes/${id}/added`)).body.added);
    expect(counts).toEqual([1, 1, 2, 2]);
    await Promise.all(Array.from({ length: 10 }, () => post(ada, `/v1/themes/${id}/added`)));
    const answers = [await browse(), await callJson(`/v1/themes/${id}`), await callJson("/v1/me/themes", as(ada))];
    expect(answers[0]?.body).toMatchObject({ themes: [{ added: 3 }] });
    for (const { body } of answers) for (const who of [ada, ben, cy]) expect(JSON.stringify(body)).not.toContain(who.sub);
  });

  it("a report reaches the operator, who removes and restores; nobody else can", async () => {
    const [ada, ben] = [await person("ada"), await person("ben")];
    const { id } = (await submit(ada)).body.listing;
    for (const action of ["remove", "restore", "approve", "reject"]) {
      expect((await post(ben, `/v1/themes/${id}/${action}`, { reason: "no", ...(action === "approve" ? { hash: "0".repeat(64) } : {}) })).status, action).toBeGreaterThanOrEqual(400);
      expect((await post(ada, `/v1/themes/${id}/${action}`, { reason: "no" })).status, action).toBeGreaterThanOrEqual(400);
    }
    for (let i = 0; i < 2; i += 1) expect((await post(ben, `/v1/themes/${id}/report`, { reason: "stolen", detail: "Mine" })).status).toBe(200);
    const open = await ops("/v1/ops/theme-reports");
    expect(open.body.reports).toMatchObject([{ listing_id: id }]);
    expect(JSON.stringify(open.body)).not.toContain(ben.sub);
    expect((await callJson("/v1/ops/theme-reports", as(ada))).status).toBe(404);
    expect((await ops(`/v1/ops/themes/${id}`, { action: "remove", reason: "Stolen" })).body.listing.state).toBe("removed");
    expect((await browse()).body.themes).toEqual([]);
    expect((await callJson(`/v1/themes/${id}`)).status).toBe(404);
    expect((await ops("/v1/ops/theme-reports")).body.reports).toEqual([]);
    expect((await callJson<Answer>("/v1/me/themes", as(ada))).body.listings).toMatchObject([{ state: "removed", reason: "Stolen" }]);
    expect((await ops(`/v1/ops/themes/${id}`, { action: "restore" })).body.listing.state).toBe("listed");
    expect((await decisions(id)).map(({ action, who, reason }) => [action, who, reason])).toEqual([["theme.remove", null, "Stolen"], ["theme.restore", null, ""]]);
  });

  it("a removed theme does not come back as a new one, a withdrawn one may", async () => {
    const [ada, ben] = [await person("ada"), await person("ben")];
    const file = theme();
    const { id } = (await submit(ada, file)).body.listing;
    await ops(`/v1/ops/themes/${id}`, { action: "remove", reason: "Stolen" });
    expect((await submit(ben, { ...file, name: "Other" })).body.error).toBe("theme_listed_already");
    expect((await change(ada, id)).status).toBe(409);
    const own = theme();
    const second = (await submit(ada, own)).body.listing.id;
    expect((await post(ben, `/v1/themes/${second}/withdraw`)).status).toBe(404);
    expect((await post(ada, `/v1/themes/${second}/withdraw`)).body.listing.state).toBe("withdrawn");
    expect((await submit(ada, own)).status).toBe(201);
  });
});

describe("a team's list", () => {
  it("shows a theme after an admin approved that version, to members only", async () => {
    const org = await organization();
    await join(org, org.member, org.teamA);
    const outsider = await person("outsider");
    const made = await submit(org.member, theme({ name: "Harbor" }), org.teamA);
    const { id, waiting_hash: hash } = made.body.listing;
    expect([made.status, made.body.listing.state]).toEqual([201, "waiting"]);
    expect((await teamList(org.member, org.teamA)).body).toMatchObject({ themes: [], can_decide: false });
    expect((await callJson(`/v1/owners/${org.teamA}/themes/waiting`, as(org.member))).status).toBe(403);
    for (const who of [org.member, outsider]) expect((await post(who, `/v1/themes/${id}/approve`, { hash })).status).toBeGreaterThanOrEqual(403);
    expect((await callJson<Answer>(`/v1/owners/${org.teamA}/themes/waiting`, as(org.teamAdmin))).body.waiting).toMatchObject([{ id, hash, card: { name: "Harbor" }, replaces: null }]);
    expect((await post(org.teamAdmin, `/v1/themes/${id}/approve`, { hash })).status).toBe(200);
    expect((await teamList(org.member, org.teamA)).body.themes).toMatchObject([{ id, hash }]);
    expect((await teamList(outsider, org.teamA)).status).toBe(404);
    expect((await browse()).body.themes).toEqual([]);
    expect((await callJson(`/v1/themes/${id}`)).status).toBe(404);
  });

  it("an organization's admin decides for its teams, a team's admin only for the team", async () => {
    const org = await organization();
    await join(org, org.member, org.teamB);
    const team = (await submit(org.member, theme(), org.teamB)).body.listing;
    const whole = (await submit(org.member, theme(), org.ownerId)).body.listing;
    expect((await post(org.teamAdmin, `/v1/themes/${team.id}/approve`, { hash: team.waiting_hash })).status).toBe(404);
    expect((await post(org.teamAdmin, `/v1/themes/${whole.id}/approve`, { hash: whole.waiting_hash })).status).toBe(403);
    for (const each of [team, whole]) expect((await post(org.admin, `/v1/themes/${each.id}/approve`, { hash: each.waiting_hash })).status).toBe(200);
  });

  it("a new version waits while the old one stays, and approval belongs to the version", async () => {
    const org = await organization();
    await join(org, org.member, org.teamA);
    const { id, waiting_hash: first } = (await submit(org.member, theme(), org.teamA)).body.listing;
    await post(org.teamAdmin, `/v1/themes/${id}/approve`, { hash: first });
    const second = (await change(org.member, id)).body.listing;
    expect([second.state, second.hash]).toEqual(["listed", first]);
    const third = (await change(org.member, id)).body.listing;
    expect((await post(org.teamAdmin, `/v1/themes/${id}/approve`, { hash: second.waiting_hash })).body.error).toBe("theme_moved");
    expect((await post(org.teamAdmin, `/v1/themes/${id}/reject`, { hash: third.waiting_hash, reason: "Too bright" })).status).toBe(200);
    expect((await callJson<Answer>("/v1/me/themes", as(org.member))).body.listings).toMatchObject([{ state: "listed", hash: first, reason: "Too bright", waiting_hash: null }]);
    expect((await decisions(id)).map(({ action, who, org: of }) => [action, who, of])).toEqual([
      ["theme.approve", org.teamAdmin.sub, org.id],
      ["theme.reject", org.teamAdmin.sub, org.id],
    ]);
  });
});

/** A PNG no other call made, as far as the cloud reads one. */
const png = (size = 64) => {
  seed += 1;
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed & 255, seed >> 8]);
  return bytes;
};
const putPicture = (who: Person, list: string, sha: string, bytes: Uint8Array<ArrayBuffer>) => callJson<Answer & { name?: string }>(`/v1/owners/${list}/themes/pictures/${sha}`, { method: "PUT", ...as(who), bytes });
const sendPicture = async (who: Person, list: string, bytes: Uint8Array<ArrayBuffer> = png()) => {
  const sha = await sha256Hex(bytes);
  const answer = await putPicture(who, list, sha, bytes);
  return { ...answer, sha, name: sha.slice(0, 16), bytes };
};
const openPicture = (who: Person, list: string, name: string) => call(`/v1/owners/${list}/themes/pictures/${name}`, as(who));
const overPicture = (name: string, more: Record<string, unknown> = {}) => theme({ picture: { id: `assets/${name}.png`, dim: 10, blur: 0, solid: 86, x: 50, y: 50 }, ...more });
const usedBytes = async (list: string) => (await env.DB.prepare("SELECT asset_bytes AS n FROM owner_usage WHERE owner_id = ?1").bind(list).first<{ n: number }>())?.n ?? 0;
const picturesInR2 = async (list: string) => (await env.PAGES_BUCKET.list({ prefix: `themes/${list}/` })).objects.length;
const orgWithTeam = async () => {
  const org = await organization();
  await join(org, org.member, org.teamA);
  return org;
};
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const picturesLeft = async (list: string) => (await env.DB.prepare("SELECT name FROM theme_pictures WHERE list_id = ?1").bind(list).all<{ name: string }>()).results.map(({ name }) => name).toSorted();
const queued = async () => (await env.DB.prepare("SELECT count(*) AS n FROM r2_gc_queue WHERE r2_key LIKE 'themes/%'").first<{ n: number }>())?.n;
/** Makes the pictures of a list look older. */
const age = (list: string, by: number) => env.DB.prepare("UPDATE theme_pictures SET sent_at = ?2, created_at = ?2 WHERE list_id = ?1").bind(list, new Date(Date.now() - by).toISOString()).run();

const textsKept = async () => (await env.DB.prepare("SELECT hash, body FROM theme_copies ORDER BY hash").all()).results;

describe("a picture and CSS of somebody's own on a team's list", () => {
  it("only its admins see the picture until one of them approved the theme, then every member does", async () => {
    const org = await orgWithTeam();
    await join(org, org.member, org.teamB);
    const outsider = await person("outsider");
    const { status, name, bytes } = await sendPicture(org.member, org.teamA);
    expect(status).toBe(201);
    const css = ".chat-markdown { color: red }";
    const { id, waiting_hash: hash, state } = (await submit(org.member, overPicture(name, { css }), org.teamA)).body.listing;
    expect(state).toBe("waiting");
    expect((await callJson<Answer>(`/v1/owners/${org.teamA}/themes/waiting`, as(org.teamAdmin))).body.waiting).toMatchObject([{ card: { css, picture: { id: `assets/${name}.png` } } }]);
    expect((await openPicture(org.member, org.teamA, name)).status).toBe(404);
    const seen = await openPicture(org.teamAdmin, org.teamA, name);
    expect([seen.status, seen.headers.get("content-type"), seen.headers.get("x-content-type-options")]).toEqual([200, "image/png", "nosniff"]);
    expect(new Uint8Array(await seen.arrayBuffer())).toEqual(bytes);
    await post(org.teamAdmin, `/v1/themes/${id}/approve`, { hash });
    expect((await openPicture(org.member, org.teamA, name)).status).toBe(200);
    // Not on another list, and not for anybody outside.
    for (const [who, list] of [[org.member, org.teamB], [org.admin, org.teamB], [outsider, org.teamA]] as const) expect((await openPicture(who, list, name)).status).toBe(404);
    expect((await call(`/v1/owners/${org.teamA}/themes/pictures/${name}`)).status).toBe(401);
    await post(org.teamAdmin, `/v1/themes/${id}/remove`, { reason: "Old" });
    expect((await openPicture(org.member, org.teamA, name)).status).toBe(404);
  });

  it("takes only a member's picture, of a known type, with the bytes its name says", async () => {
    const org = await orgWithTeam();
    const outsider = await person("outsider");
    const bytes = png();
    const sha = await sha256Hex(bytes);
    const text = new Uint8Array(new TextEncoder().encode("<svg onload=alert(1)>"));
    const large = png(MAX_THEME_PICTURE_BYTES + 1);
    expect((await putPicture(outsider, org.teamA, sha, bytes)).status).toBe(404);
    expect((await putPicture(org.member, "public", sha, bytes)).status).toBe(404);
    expect((await putPicture(org.member, org.teamA, await sha256Hex(text), text)).status).toBe(415);
    expect((await putPicture(org.member, org.teamA, "0".repeat(64), bytes)).status).toBe(400);
    expect((await putPicture(org.member, org.teamA, await sha256Hex(large), large)).status).toBe(413);
    expect([await usedBytes(org.teamA), await picturesInR2(org.teamA)]).toEqual([0, 0]);
  });

  it("refuses a theme whose picture the list does not have, also when another list has it", async () => {
    const org = await orgWithTeam();
    const { name } = await sendPicture(org.member, org.teamA);
    for (const [file, list] of [[overPicture("0123456789abcdef"), org.teamA], [overPicture(name), org.ownerId]] as const) {
      const answer = await submit(org.member, file, list);
      expect([answer.status, answer.body.error]).toEqual([409, "theme_picture_missing"]);
    }
    const jpg = theme({ picture: { id: `assets/${name}.jpg`, dim: 10, blur: 0, solid: 86, x: 50, y: 50 } });
    expect((await submit(org.member, jpg, org.teamA)).body.error).toBe("theme_picture_missing");
    const { id } = (await submit(org.member, theme(), org.teamA)).body.listing;
    expect((await change(org.member, id, overPicture("0123456789abcdef"))).body.error).toBe("theme_picture_missing");
    expect((await change(org.member, id, overPicture(name))).status).toBe(200);
  });

  it("the same colors under other CSS are another theme", async () => {
    const org = await orgWithTeam();
    const file = theme();
    expect((await submit(org.teamAdmin, file, org.teamA)).status).toBe(201);
    expect((await submit(org.teamAdmin, { ...file, css: ".chat-markdown{color:red}" }, org.teamA)).status).toBe(201);
    expect((await submit(org.teamAdmin, file, org.teamA)).body.error).toBe("theme_listed_already");
  });

  it("keeps and counts the same picture once, sent one after another or at once", async () => {
    const org = await orgWithTeam();
    const bytes = png(1_000);
    const answers = await Promise.all([org.member, org.teamAdmin, org.member].map((who) => sendPicture(who, org.teamA, bytes)));
    expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 200, 201]);
    expect((await sendPicture(org.teamAdmin, org.teamA, bytes)).status).toBe(200);
    expect(await usedBytes(org.teamA)).toBe(1_000);
    await runArtifactGc(env, Date.now() + 2 * HOUR);
    expect([await usedBytes(org.teamA), await picturesInR2(org.teamA), await queued()]).toEqual([1_000, 1, 0]);
  });

  it("stops at the owner's space and at a day's pictures", async () => {
    const org = await orgWithTeam();
    await env.DB.prepare("INSERT INTO owner_quotas (owner_id, max_total_bytes, updated_at) VALUES (?1, 100, '2026-12-23T00:00:00.000Z')").bind(org.teamA).run();
    expect((await sendPicture(org.member, org.teamA, png(60))).status).toBe(201);
    expect((await sendPicture(org.member, org.teamA, png(60))).body.error).toBe("quota_exceeded");
    expect(await usedBytes(org.teamA)).toBe(60);
    await env.DB.prepare("DELETE FROM owner_quotas WHERE owner_id = ?1").bind(org.teamA).run();
    // One went up. Of those that come at once, the day has room for the rest only.
    const answers = await Promise.all(Array.from({ length: THEME_PICTURES_PER_DAY + 5 }, () => sendPicture(org.member, org.teamA)));
    expect(answers.filter(({ status }) => status === 201)).toHaveLength(THEME_PICTURES_PER_DAY - 1);
    expect(new Set(answers.filter(({ status }) => status !== 201).map(({ body }) => body.error))).toEqual(new Set(["theme_picture_day_limit"]));
    // Nothing was stored for those that were refused, not even for a while.
    expect(await picturesInR2(org.teamA)).toBe(THEME_PICTURES_PER_DAY);
    expect((await sendPicture(org.teamAdmin, org.teamA)).status).toBe(201);
  });

  it("does not let one person fill a list with pictures no theme uses", async () => {
    const org = await orgWithTeam();
    const { name } = await sendPicture(org.member, org.teamA);
    await env.DB.prepare("UPDATE theme_pictures SET size_bytes = ?2 WHERE list_id = ?1").bind(org.teamA, MAX_UNUSED_BYTES - 10).run();
    const refused = await sendPicture(org.member, org.teamA);
    expect([refused.status, refused.body.error, await picturesInR2(org.teamA)]).toEqual([429, "theme_pictures_unused", 1]);
    expect((await sendPicture(org.teamAdmin, org.teamA)).status).toBe(201);
    // One that a theme uses does not count.
    await submit(org.member, overPicture(name), org.teamA);
    expect((await sendPicture(org.member, org.teamA)).status).toBe(201);
  });

  it("collects bytes that got no row, and never those that have one", async () => {
    const org = await orgWithTeam();
    // The bytes are up, and then the database fails.
    await env.DB.prepare("CREATE TRIGGER lost BEFORE INSERT ON theme_pictures BEGIN SELECT RAISE(ABORT, 'lost'); END").run();
    expect((await sendPicture(org.member, org.teamA)).status).toBe(500);
    await env.DB.prepare("DROP TRIGGER lost").run();
    expect([await picturesInR2(org.teamA), await usedBytes(org.teamA), await queued()]).toEqual([1, 0, 1]);
    await runArtifactGc(env, Date.now());
    expect(await picturesInR2(org.teamA), "an upload may still be on its way").toBe(1);
    await runArtifactGc(env, Date.now() + 2 * HOUR);
    expect([await picturesInR2(org.teamA), await queued()]).toEqual([0, 0]);

    const { status } = await sendPicture(org.member, org.teamA);
    expect(status).toBe(201);
    await env.DB.prepare("INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at) SELECT r2_key, list_id, 'asset', size_bytes, sent_at, sent_at FROM theme_pictures").run();
    // Queued already, it is still taken off the list.
    await runArtifactGc(env, Date.now() + 2 * HOUR);
    expect([await picturesInR2(org.teamA), await queued()]).toEqual([1, 0]);
  });

  it("a picture sent again is not kept longer, and one a theme was just listed with is", async () => {
    const org = await orgWithTeam();
    const again = await sendPicture(org.member, org.teamA);
    const used = await sendPicture(org.member, org.teamA);
    await age(org.teamA, 2 * DAY);
    expect((await sendPicture(org.member, org.teamA, again.bytes)).status).toBe(200);
    const { id } = (await submit(org.member, overPicture(used.name), org.teamA)).body.listing;
    await post(org.member, `/v1/themes/${id}/withdraw`);
    // Queued by a run that did not get further.
    await env.DB.prepare("INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at) SELECT r2_key, list_id, 'asset', size_bytes, sent_at, sent_at FROM theme_pictures WHERE name = ?1").bind(again.name).run();
    await sweepThemePictures(env, Date.now());
    expect(await picturesLeft(org.teamA)).toEqual([used.name]);
    // The sweep came between the picture and its theme: nothing is listed without it.
    const late = await submit(org.member, overPicture(again.name), org.teamA);
    expect([late.status, late.body.error]).toEqual([409, "theme_picture_missing"]);
    expect((await callJson<Answer>("/v1/me/themes", as(org.member))).body.listings.map(({ state }) => state)).toEqual(["withdrawn"]);
  });

  it("lists a theme with all the CSS a theme may have", async () => {
    const org = await orgWithTeam();
    const css = ".a{color:red}\n".repeat(5_000).slice(0, 64 * 1024 - 14).replace(/[^\n]*$/, "");
    expect((await submit(org.teamAdmin, theme({ css }), org.teamA)).status).toBe(201);
    // JSON writes this one six times as long.
    expect((await submit(org.teamAdmin, theme({ css: "\u0001".repeat(64 * 1024) }), org.teamA)).body.error).toBe("theme_too_large");
  });

  it("gets that room without losing a theme that is listed or waits", async () => {
    const org = await orgWithTeam();
    expect((await submit(org.teamAdmin, theme({ css: ".a{color:red}" }), org.teamA)).status).toBe(201);
    expect((await submit(org.member, theme({ css: ".b{color:red}" }), org.teamA)).body.listing.state).toBe("waiting");
    const before = await textsKept();
    // The end of the migration, on a table with rows that listings point at.
    const queries: string[] = env.TEST_MIGRATIONS.find(({ name }) => name === "0008_theme_pictures.sql")?.queries ?? [];
    await env.DB.batch(queries.slice(queries.findIndex((query) => query.includes("defer_foreign_keys"))).map((query) => env.DB.prepare(query)));
    expect(before.length).toBeGreaterThan(1);
    expect(await textsKept()).toEqual(before);
    await expect(env.DB.prepare("DELETE FROM theme_copies").run(), "listings still point at it").rejects.toThrow(/FOREIGN KEY/);
  });

  it("a picture no theme uses goes after a day, with its bytes; one in use or waiting stays", async () => {
    const org = await orgWithTeam();
    const [shown, waiting, removed, withdrawn, unused] = await Promise.all(Array.from({ length: 5 }, () => sendPicture(org.member, org.teamA, png(100))));
    const listed = async (who: Person, name = "") => (await submit(who, overPicture(name), org.teamA)).body.listing.id;
    await listed(org.teamAdmin, shown?.name);
    await listed(org.member, waiting?.name);
    await post(org.teamAdmin, `/v1/themes/${await listed(org.teamAdmin, removed?.name)}/remove`, { reason: "Old" });
    await post(org.member, `/v1/themes/${await listed(org.member, withdrawn?.name)}/withdraw`);
    await sweepThemePictures(env, Date.now());
    expect(await picturesLeft(org.teamA)).toHaveLength(5);
    await sweepThemePictures(env, Date.now() + DAY + 60_000);
    expect(await picturesLeft(org.teamA)).toEqual([shown?.name, waiting?.name, removed?.name].toSorted());
    expect(await usedBytes(org.teamA)).toBe(300);
    await runArtifactGc(env, Date.now() + DAY + 60_000);
    expect([await usedBytes(org.teamA), await picturesInR2(org.teamA)]).toEqual([300, 3]);
    // Sent again, the picture is there again.
    expect((await sendPicture(org.member, org.teamA, unused?.bytes)).status).toBe(201);
    // A list that is gone keeps none.
    await env.DB.prepare("UPDATE owners SET deleted_at = '2026-12-23T00:00:00.000Z' WHERE id = ?1").bind(org.teamA).run();
    await sweepThemePictures(env, Date.now() + 3 * DAY);
    expect(await picturesLeft(org.teamA)).toEqual([]);
  });
});

describe("H1: every list and every reader", () => {
  it("lets in who the table says, and takes no decision from anybody else", async () => {
    const org = await organization();
    const other = await organization();
    await join(org, org.member, org.teamA);
    const former = await person("former");
    await join(org, former, org.teamA);
    await env.DB.prepare("DELETE FROM memberships WHERE person_id = ?1 AND owner_id != ?2").bind(former.sub, former.ownerId).run();
    const nobody = { token: null, device: null } as unknown as Person;
    const readers = { member: org.member, teamAdmin: org.teamAdmin, orgAdmin: org.admin, former, stranger: other.admin, signedOut: nobody };
    const lists = { teamA: org.teamA, teamB: org.teamB, whole: org.ownerId };
    const may: Record<string, string[]> = { teamA: ["member", "teamAdmin", "orgAdmin"], teamB: ["orgAdmin"], whole: ["member", "teamAdmin", "orgAdmin"] };
    const decides: Record<string, string[]> = { teamA: ["teamAdmin", "orgAdmin"], teamB: ["orgAdmin"], whole: ["orgAdmin"] };
    await join(org, org.member, org.teamB);
    const wrong: string[] = [];
    let pairs = 0;
    for (const [list, id] of Object.entries(lists)) {
      for (const [name, reader] of Object.entries(readers)) {
        const pair = `${list} ${name}`;
        const listed = (await submit(org.owner, theme(), id)).body.listing;
        const waiting = (await submit(org.member, theme(), id)).body.listing;
        await newDay();
        const reads = may[list]?.includes(name) || (list === "teamB" && name === "member");
        const got = [(await teamList(reader, id)).status, (await callJson(`/v1/owners/${id}/themes/${listed.id}`, as(reader))).status, (await post(reader, `/v1/themes/${listed.id}/added`)).status];
        if (got.some((status) => (status === 200) !== reads)) wrong.push(`${pair} reads: ${got}`);
        const admin = decides[list]?.includes(name);
        const did = [(await post(reader, `/v1/themes/${waiting.id}/approve`, { hash: waiting.waiting_hash })).status, (await post(reader, `/v1/themes/${listed.id}/remove`, { reason: "x" })).status, (await callJson(`/v1/owners/${id}/themes/waiting`, as(reader))).status];
        if (did.some((status) => (status === 200) !== admin)) wrong.push(`${pair} decides: ${did}`);
        if ((await browse()).status !== 200) wrong.push(`${pair} public`);
        pairs += 1;
      }
    }
    expect([wrong, pairs]).toEqual([[], 18]);
  });

  it("H8: an admin's own theme is up at once, and that is a decision on record too", async () => {
    const org = await organization();
    const { id, hash } = (await submit(org.teamAdmin, theme(), org.teamA)).body.listing;
    const next = (await change(org.teamAdmin, id)).body.listing;
    expect(next.hash).not.toBe(hash);
    await post(org.admin, `/v1/themes/${id}/remove`, { reason: "Old" });
    await post(org.admin, `/v1/themes/${id}/remove`, { reason: "Again" });
    await post(org.teamAdmin, `/v1/themes/${id}/restore`);
    expect((await decisions(id)).map(({ action, who, reason }) => [action, who, reason])).toEqual([
      ["theme.approve", org.teamAdmin.sub, ""],
      ["theme.approve", org.teamAdmin.sub, ""],
      ["theme.remove", org.admin.sub, "Old"],
      ["theme.restore", org.teamAdmin.sub, ""],
    ]);
  });
});

describe("H1: what is shown follows from the state", () => {
  it("reads a stored policy as the rest of the cloud does", async () => {
    const org = await organization();
    const audiences = [undefined, null, [], ["public_link"], ["people", "public_link"], ["public_link", "nobody"], ["public_link", 4], "public_link", { 0: "public_link" }, OPEN.artifact_audiences];
    for (const artifacts of [undefined, null, "on", "off", 1]) {
      for (const artifact_audiences of audiences) {
        const stored = { ...(artifacts === undefined ? {} : { artifacts }), ...(artifact_audiences === undefined ? {} : { artifact_audiences }) };
        await policy(org, stored);
        const open = await env.DB.prepare("SELECT 1 AS open FROM theme_open_orgs WHERE id = ?1").bind(org.id).first();
        expect(open !== null, JSON.stringify(stored)).toBe(linkCounts(publicPolicy(stored as OrgPolicy)));
      }
    }
  });

  it("an organization that turns public links off hides its themes at once, and only they", async () => {
    const org = await organization();
    const free = await person("free");
    await manage(org.member, org.id);
    expect((await submit(org.member)).body.error).toBe("disabled_by_policy");
    await policy(org, OPEN);
    const own = (await submit(org.member, theme({ name: "Inside" }))).body.listing.id;
    await submit(free, theme({ name: "Outside" }));
    const names = async () => (await browse()).body.themes.map((each) => each.card.name).toSorted();
    expect(await names()).toEqual(["Inside", "Outside"]);
    await callJson(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body: { artifact_audiences: ["people", "team", "organization"] } });
    expect(await names()).toEqual(["Outside"]);
    expect((await browse("?q=inside")).body.themes).toEqual([]);
    expect((await callJson<Answer>("/v1/me/themes", as(org.member))).body.listings).toMatchObject([{ id: own, state: "hidden_by_organization" }]);
    await policy(org, OPEN);
    expect(await names()).toEqual(["Inside", "Outside"]);
    await policy(org, {});
    await env.DB.prepare("UPDATE persons SET managed_org_id = NULL WHERE id = ?1").bind(org.member.sub).run();
    expect(await names()).toEqual(["Inside", "Outside"]);
  });

  it("after any sequence of requests, the list holds the version that was allowed, and nothing else", async () => {
    const org = await organization();
    await join(org, org.member, org.teamA);
    await manage(org.member, org.id);
    await policy(org, OPEN);
    let state = Number(import.meta.env.VITE_THEME_SEED ?? 5);
    const roll = (below: number) => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 8) % below;
    let open = true;
    let refusedDecisions = 0;
    for (let run = 0; run < SEQUENCES; run += 1) {
      if (run % 5 === 0) await empty();
      if (!open) await policy(org, OPEN);
      open = true;
      const team = roll(2) === 0;
      const made = (await submit(org.member, theme(), team ? org.teamA : "public")).body.listing;
      const model = { live: team ? null : made.hash, waiting: team ? made.waiting_hash : null, withdrawn: false, removed: false };
      const seen = [made.hash, made.waiting_hash].filter(Boolean) as string[];
      const trail: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const step = ["change", "approve", "reject", "withdraw", "remove", "restore", "report", "policy"][roll(8)] as string;
        if (step === "withdraw" && roll(3) > 0) continue;
        trail.push(step);
        let ok: boolean;
        let status: number;
        if (step === "change") {
          await newDay();
          ok = !model.withdrawn && !model.removed && (team || open);
          const answer = await change(org.member, made.id);
          status = answer.status;
          if (status === 200) seen.push((answer.body.listing.waiting_hash ?? answer.body.listing.hash) as string);
          if (ok && team) model.waiting = seen.at(-1) as string;
          if (ok && !team) model.live = seen.at(-1) as string;
        } else if (step === "approve") {
          const hash = seen[roll(seen.length)] as string;
          const who = roll(3) === 0 ? org.member : org.teamAdmin;
          ok = team && who === org.teamAdmin && model.waiting === hash && !model.withdrawn && !model.removed;
          status = (await post(who, `/v1/themes/${made.id}/approve`, { hash })).status;
          if (who === org.member) refusedDecisions += 1;
          if (ok) { model.live = hash; model.waiting = null; }
        } else if (step === "reject") {
          ok = team && model.waiting !== null;
          status = (await post(org.teamAdmin, `/v1/themes/${made.id}/reject`, { hash: model.waiting ?? seen[0], reason: "No" })).status;
          if (ok) model.waiting = null;
        } else if (step === "withdraw") {
          ok = true;
          status = (await post(org.member, `/v1/themes/${made.id}/withdraw`)).status;
          Object.assign(model, { withdrawn: true, waiting: null });
        } else if (step === "remove" || step === "restore") {
          ok = model.removed === (step === "restore");
          const reason = step === "remove" ? { reason: "No" } : {};
          status = (team ? await post(org.teamAdmin, `/v1/themes/${made.id}/${step}`, reason) : await ops(`/v1/ops/themes/${made.id}`, { action: step, ...reason })).status;
          if (ok) model.removed = step === "remove";
        } else if (step === "report") {
          ok = true;
          status = 200;
          await post(org.admin, `/v1/themes/${made.id}/report`, { reason: "other", detail: "" });
        } else {
          open = !open;
          await policy(org, open ? OPEN : {});
          [ok, status] = [true, 200];
        }
        const why = `${team ? "team" : "public"} ${trail.join(" ")}`;
        expect((status === 200) === ok, `${why}: ${status}`).toBe(true);
        const shown = model.live !== null && !model.withdrawn && !model.removed && (team || open);
        const read = await callJson<Answer>(team ? `/v1/owners/${org.teamA}/themes/${made.id}` : `/v1/themes/${made.id}`, team ? as(org.admin) : {});
        expect(read.status === 200 ? read.body.theme.hash : null, why).toBe(shown ? model.live : null);
      }
    }
    expect(refusedDecisions).toBeGreaterThan(0);
  }, 900_000);

  it("over 10,000 steps, the list holds exactly what the rule says", async () => {
    // The state rule itself, against the triggers. Who may take each step is tested above.
    const org = await organization();
    await manage(org.member, org.id);
    await env.DB.prepare("WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 400) INSERT INTO theme_copies (hash, body, created_at) SELECT printf('%064x', value), '{}', '' FROM n").run();
    let state = 20261223;
    const roll = (below: number) => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) >>> 8) % below;
    interface Model { id: string; list: string; live: boolean; withdrawn: boolean; removed: boolean }
    const models: Model[] = Array.from({ length: 40 }, (_, i) => ({ id: `thl_${i.toString(16).padStart(32, "0")}`, list: i % 4 === 0 ? org.teamA : "public", live: false, withdrawn: false, removed: false }));
    await env.DB.batch(models.map((each) => env.DB.prepare("INSERT INTO theme_listings (id, list_id, author_id, created_at, updated_at) VALUES (?1, ?2, ?3, '', '')").bind(each.id, each.list, org.member.sub)));
    let open = false;
    let color = 0;
    let steps = 0;
    for (let round = 0; round < 100; round += 1) {
      const batch: D1PreparedStatement[] = [];
      for (let i = 0; i < 100; i += 1) {
        const each = models[roll(models.length)] as Model;
        const step = roll(6);
        if (step === 0) { each.live = true; color += 1; batch.push(env.DB.prepare("UPDATE theme_listings SET live_hash = ?2, live_colors = ?3, card = '{}', listed_at = coalesce(listed_at, 'x') WHERE id = ?1").bind(each.id, (1 + roll(400)).toString(16).padStart(64, "0"), String(color))); }
        else if (step === 1) { each.withdrawn = roll(2) === 0; batch.push(env.DB.prepare("UPDATE theme_listings SET withdrawn_at = ?2 WHERE id = ?1").bind(each.id, each.withdrawn ? "x" : null)); }
        else if (step === 2) { each.removed = true; batch.push(env.DB.prepare("UPDATE theme_listings SET removed_at = 'x' WHERE id = ?1").bind(each.id)); }
        else if (step === 3) { each.removed = false; batch.push(env.DB.prepare("UPDATE theme_listings SET removed_at = NULL WHERE id = ?1").bind(each.id)); }
        else if (step === 4) batch.push(env.DB.prepare("UPDATE theme_listings SET updated_at = 'x', rejected_reason = 'x' WHERE id = ?1").bind(each.id));
        else { open = roll(2) === 0; batch.push(env.DB.prepare("UPDATE organizations SET policy = ?2 WHERE id = ?1").bind(org.id, JSON.stringify(open ? OPEN : {}))); }
        steps += 1;
      }
      await env.DB.batch(batch);
      const shown = (await env.DB.prepare("SELECT id FROM theme_listings WHERE shown = 1 ORDER BY id").all<{ id: string }>()).results.map((row) => row.id);
      expect(shown).toEqual(models.filter((each) => each.live && !each.withdrawn && !each.removed && (each.list !== "public" || open)).map((each) => each.id));
    }
    expect(steps).toBe(10_000);
  });
});

/** `count` listed themes, straight into the tables. */
async function fill(count: number, list = "public", from = 0) {
  const { sub } = await person("filler");
  await env.DB.batch([
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO theme_copies (hash, body, created_at) SELECT printf('%064x', i), '{}', '' FROM n`,
    ).bind(from + 1, from + count),
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO theme_listings (id, list_id, author_id, created_at, updated_at) SELECT printf('thl_%032x', (i * 7919) % 1000003), ?3, ?4, printf('%09d', i), '' FROM n`,
    ).bind(from + 1, from + count, list, sub),
    env.DB.prepare(
      `UPDATE theme_listings SET live_hash = printf('%064x', CAST(created_at AS INTEGER)), live_colors = created_at, name = 'Dark ' || created_at || ' storm', dark = 1,
         light = CAST(created_at AS INTEGER) % 3 = 0, card = '{"name":"x"}', listed_at = printf('2026-12-%02dT00:00:00.%03dZ', 1 + CAST(created_at AS INTEGER) / 1000, CAST(created_at AS INTEGER) % 1000),
         adds = CAST(created_at AS INTEGER) % 50, counted = CAST(created_at AS INTEGER) % 50, counted_before = CAST(created_at AS INTEGER) % 7 WHERE live_hash IS NULL`,
    ),
    env.DB.prepare(
      `INSERT INTO theme_names (listing_id, phrase, list_id, light, dark, shown)
       SELECT l.id, p.value || l.created_at || ' storm', l.list_id, l.light, l.dark, l.shown FROM theme_listings l, json_each('["dark ",""]') p WHERE CAST(l.created_at AS INTEGER) > ?1`,
    ).bind(from),
    env.DB.prepare("INSERT INTO theme_names (listing_id, phrase, list_id, light, dark, shown) SELECT l.id, 'storm', l.list_id, l.light, l.dark, l.shown FROM theme_listings l WHERE CAST(l.created_at AS INTEGER) > ?1").bind(from),
  ]);
}

const QUERIES = ["", "sort=added", "mode=light", "mode=dark&sort=added", "q=dark", "q=storm&mode=light"];
const asked = (query: string, after?: string | null) => new Map([...new URLSearchParams(query), ...(after ? [["after", after] as [string, string]] : [])]);

/** The most rows any of a list's first pages reads, for each question. */
const reads = async () => Promise.all(QUERIES.map(async (query) => {
  const first = await readList(env.DB, "public", asked(query));
  expect(first.themes, query).toHaveLength(THEME_PAGE);
  let page = first;
  let most = first.rowsRead;
  // Deep pages too: a marker must not walk the pages before it.
  for (let i = 0; i < 20 && page.next; i += 1) {
    page = await readList(env.DB, "public", asked(query, page.next));
    most = Math.max(most, page.rowsRead);
  }
  return most;
}));

const found = async (q: string) => (await browse(`?q=${encodeURIComponent(q)}`)).body.themes.map((each) => each.card.name);

describe("size and paging", () => {
  it("H3: a page reads as much with 10,000 themes as with 100", async () => {
    await fill(100);
    const small = await reads();
    await fill(9_900, "public", 100);
    const large = await reads();
    large.forEach((rows, i) => {
      expect(rows, `${QUERIES[i]}: ${small.join(" ")} with 100, ${large.join(" ")} with 10,000`).toBeLessThanOrEqual(3 * THEME_PAGE);
      expect(rows / (small[i] as number), QUERIES[i]).toBeLessThanOrEqual(1.1);
    });
  });

  it("H5: every theme once, in every order, while 100 more arrive and a day passes", async () => {
    await fill(1_000);
    await countThemes(env, Date.parse("2026-12-24T01:00:00Z"));
    let from = 1_000;
    for (const query of QUERIES) {
      const before = new Set((await env.DB.prepare(`SELECT id FROM theme_listings WHERE shown = 1 ${query.includes("light") ? "AND light = 1" : ""}`).all<{ id: string }>()).results.map((row) => row.id));
      const got: string[] = [];
      let after: string | null = null;
      let pages = 0;
      do {
        const page: Awaited<ReturnType<typeof readList>> = await readList(env.DB, "public", asked(query, after));
        got.push(...page.themes.map((each) => each.id));
        after = page.next;
        pages += 1;
        if (pages === 5) { await fill(100, "public", from); from += 100; }
        if (pages === 10 && query.includes("sort=added")) {
          await env.DB.prepare("UPDATE theme_listings SET adds = (adds * 31 + 7) % 90").run();
          const { day } = (await env.DB.prepare("SELECT day FROM theme_count_days").first<{ day: string }>()) ?? { day: "" };
          await countThemes(env, Date.parse(`${day}T01:00:00Z`) + 86_400_000);
        }
      } while (after);
      expect(new Set(got).size, `${query} repeats`).toBe(got.length);
      expect([...before].filter((id) => !got.includes(id)), `${query} misses`).toEqual([]);
    }
  });

  it("a page marker older than the counts it names says so", async () => {
    await fill(60);
    await countThemes(env, Date.parse("2027-01-01T01:00:00Z"));
    const { next } = await readList(env.DB, "public", asked("sort=added"));
    await countThemes(env, Date.parse("2027-01-02T01:00:00Z"));
    await countThemes(env, Date.parse("2027-01-03T01:00:00Z"));
    await countThemes(env, Date.parse("2027-01-03T02:00:00Z"));
    expect((await browse(`?sort=added&after=${encodeURIComponent(next ?? "")}`)).status).toBe(410);
  });

  it("refuses a question it does not know", async () => {
    for (const query of ["?sort=old", "?mode=blue", "?after=x", "?after=a%7Cb", "?sort=added&after=a%7Cb%7Cc", `?q=${"x".repeat(101)}`, "?list=team"]) expect((await browse(query)).status, query).toBe(400);
  });

  it("finds a name from any of its words, once", async () => {
    const ada = await person("ada");
    for (const name of ["Tokyo Night Storm", "Dark Darker", "Café, über alles"]) await submit(ada, theme({ name }));
    expect(await found("tokyo")).toEqual(["Tokyo Night Storm"]);
    expect(await found("NIGHT st")).toEqual(["Tokyo Night Storm"]);
    expect(await found("dark")).toEqual(["Dark Darker"]);
    expect(await found("ÜBER")).toEqual(["Café, über alles"]);
    expect(await found("okyo")).toEqual([]);
    expect(await found("%")).toHaveLength(3);
    expect(phrasesOf("Tokyo Night Storm")).toEqual(["tokyo night storm", "night storm", "storm"]);
  });

  it("a renamed theme is found under its new name only", async () => {
    const ada = await person("ada");
    const { id } = (await submit(ada, theme({ name: "Harbor" }))).body.listing;
    await change(ada, id, theme({ name: "Lagoon" }));
    expect((await browse("?q=harbor")).body.themes).toEqual([]);
    expect((await browse("?q=lagoon")).body.themes).toMatchObject([{ id }]);
  });
});

it("uses color roles the app knows", () => expect(THEME_COLOR_ROLES).toContain("canvas"));
