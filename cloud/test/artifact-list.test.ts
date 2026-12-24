/**
 * A5: the lists behind Notes' Shared section. `mine` is what the caller owns,
 * administers or made in a space of theirs; `shared_with_me` is what their
 * team, their organization or a counting grant reaches, published and live. Each row is the view `GET /v1/artifacts/:id` gives that caller.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LIST_PAGE_ROWS } from "../src/artifact-list";
import { callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { join, orgFixture, type Org } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("list-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

interface Row {
  id: string;
  title: string;
  owner_id: string;
  grants: unknown[];
  pending_invites: unknown[];
  access_requests: unknown[];
  viewer_role: string;
  current_version: string | null;
}

type List = { artifacts: Row[]; next_cursor: string | null; error?: string };

const HASH = "a".repeat(64);

function send<T>(who: SignedIn, path: string, method = "GET", body?: unknown) {
  return callJson<T & { error?: string }>(path, { method, token: who.token, device: who.device, ...(body === undefined ? {} : { body }) });
}

const list = (who: SignedIn, query: string) => send<List>(who, `/v1/artifacts?${query}`);

async function ids(who: SignedIn, filter: string): Promise<string[]> {
  const answer = await list(who, `filter=${filter}`);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body.artifacts.map((row) => row.id).toSorted();
}

async function artifactFor(who: SignedIn, ownerId = who.ownerId): Promise<string> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, ownerId, [await wireUpdate(new Page().type("# Plan"))])).status).toBe(200);
  const made = await send<{ artifact: { id: string } }>(who, `/v1/pages/${pageId}/artifact`, "POST");
  expect(made.status).toBe(201);
  return made.body.artifact.id;
}

async function publish(artifactId: string) {
  await env.DB.prepare("UPDATE artifacts SET current_version = ?2, last_published_at = ?3 WHERE id = ?1")
    .bind(artifactId, HASH, new Date().toISOString())
    .run();
}

async function grant(who: SignedIn, artifactId: string, kind: string, principal: string, role: string) {
  const answer = await send(who, `/v1/artifacts/${artifactId}/grants/${kind}/${encodeURIComponent(principal)}`, "PUT", { role });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

describe("GET /v1/artifacts", () => {
  let org: Org;
  beforeEach(async () => {
    org = await fixture.organization();
  });

  it("lists mine, published or not, including what an org or team admin administers", async () => {
    const draft = await artifactFor(org.teamAdmin);
    const team = await artifactFor(org.teamAdmin, org.teamA);
    await publish(team);
    expect(await ids(org.teamAdmin, "mine")).toEqual([draft, team].toSorted());
    // The org admin runs team A, not the team admin's own pages.
    expect(await ids(org.admin, "mine")).toEqual([team]);
    expect(await ids(org.member, "mine")).toEqual([]);
    const owned = (await list(org.teamAdmin, "filter=mine")).body.artifacts.find((row) => row.id === team);
    expect(owned?.viewer_role).toBe("owner");
  });

  it("lists published artifacts shared through a person, team or organization grant, as a non-owner sees them", async () => {
    const byPerson = await artifactFor(org.teamAdmin, org.teamA);
    const byTeam = await artifactFor(org.teamAdmin, org.teamA);
    const byOrg = await artifactFor(org.teamAdmin, org.teamA);
    await join(org, org.member, org.teamB);
    await grant(org.teamAdmin, byPerson, "person", org.member.sub, "viewer");
    await grant(org.teamAdmin, byTeam, "team", org.teamB, "editor");
    await grant(org.teamAdmin, byOrg, "organization", org.id, "commenter");
    // Nothing is listed before it is published.
    expect(await ids(org.member, "shared_with_me")).toEqual([]);
    for (const id of [byPerson, byTeam, byOrg]) await publish(id);
    const answer = await list(org.member, "filter=shared_with_me");
    expect(answer.status).toBe(200);
    const rows = new Map(answer.body.artifacts.map((row) => [row.id, row]));
    expect([...rows.keys()].toSorted()).toEqual([byPerson, byTeam, byOrg].toSorted());
    expect(rows.get(byPerson)?.viewer_role).toBe("viewer");
    expect(rows.get(byTeam)?.viewer_role).toBe("editor");
    expect(rows.get(byOrg)?.viewer_role).toBe("commenter");
    for (const row of rows.values()) {
      expect([row.grants, row.pending_invites, row.access_requests]).toEqual([[], [], []]);
      expect(row.current_version).toBe(HASH);
    }
    // The owner's own list never repeats as shared with them.
    expect(await ids(org.teamAdmin, "shared_with_me")).not.toContain(byPerson);
  });

  it("lists a team page for the member who made it and for teammates, with no grant", async () => {
    const mate = await fixture.person("mate");
    const outsider = await fixture.person("outsider");
    for (const who of [mate, outsider]) await join(org, who, org.ownerId);
    await join(org, org.member, org.teamA);
    await join(org, mate, org.teamA);
    await join(org, outsider, org.teamB);
    const page = await artifactFor(org.member, org.teamA);
    // A draft is its maker's and the admins' alone.
    expect(await ids(org.member, "mine")).toEqual([page]);
    expect(await ids(mate, "shared_with_me")).toEqual([]);
    await publish(page);

    expect(await ids(org.member, "mine")).toEqual([page]);
    expect(await ids(org.member, "shared_with_me")).toEqual([]);
    expect(await ids(mate, "mine")).toEqual([]);
    const seen = (await list(mate, "filter=shared_with_me")).body.artifacts;
    expect(seen.map((row) => [row.id, row.viewer_role])).toEqual([[page, "editor"]]);
    for (const admin of [org.teamAdmin, org.admin, org.owner]) {
      expect(await ids(admin, "mine")).toEqual([page]);
      expect(await ids(admin, "shared_with_me")).toEqual([]);
    }
    for (const filter of ["mine", "shared_with_me"]) expect(await ids(outsider, filter)).toEqual([]);

    // Sharing it with the team as well lists it once.
    await grant(org.teamAdmin, page, "team", org.teamA, "commenter");
    expect(await ids(org.member, "shared_with_me")).toEqual([]);
    expect(await ids(mate, "shared_with_me")).toEqual([page]);
  });

  it("lists an organization's own page for its members", async () => {
    const page = await artifactFor(org.admin, org.ownerId);
    await publish(page);
    const seen = (await list(org.member, "filter=shared_with_me")).body.artifacts;
    expect(seen.map((row) => [row.id, row.viewer_role])).toEqual([[page, "viewer"]]);
    expect(await ids(org.member, "mine")).toEqual([]);
  });

  it("drops a team page that is taken down, or whose reader or maker left the team", async () => {
    const mate = await fixture.person("mate");
    await join(org, mate, org.ownerId);
    await join(org, mate, org.teamA);
    await join(org, org.member, org.teamA);
    const page = await artifactFor(org.member, org.teamA);
    const taken = await artifactFor(org.member, org.teamA);
    for (const id of [page, taken]) await publish(id);
    await env.DB.prepare("UPDATE artifacts SET takedown_at = ?2, takedown_reason = 'x' WHERE id = ?1").bind(taken, new Date().toISOString()).run();
    expect(await ids(mate, "shared_with_me")).toEqual([page]);
    for (const who of [mate, org.member]) {
      expect((await send(org.teamAdmin, `/v1/owners/${org.teamA}/members/${who.sub}`, "DELETE")).status).toBe(200);
      for (const filter of ["mine", "shared_with_me"]) expect(await ids(who, filter)).toEqual([]);
    }
    // A grant still reaches the one who made it: now it is shared with them.
    await grant(org.teamAdmin, page, "person", org.member.sub, "viewer");
    expect(await ids(org.member, "mine")).toEqual([]);
    expect(await ids(org.member, "shared_with_me")).toEqual([page]);
  });

  it("never spends an admin's shared rows on pages they administer", async () => {
    await join(org, org.teamAdmin, org.teamB);
    const other = await artifactFor(org.admin, org.teamB);
    await publish(other);
    for (let index = 0; index < 3; index += 1) {
      const own = await artifactFor(org.teamAdmin, org.teamA);
      await grant(org.teamAdmin, own, "organization", org.id, "viewer");
      await publish(own);
    }
    const first = await list(org.teamAdmin, "filter=shared_with_me&limit=1");
    expect(first.body.artifacts.map((row) => row.id)).toEqual([other]);
    expect(first.body.next_cursor).toBeNull();
  });

  it("drops a taken-down, deleted or policy-suspended share", async () => {
    const taken = await artifactFor(org.teamAdmin, org.teamA);
    const deleted = await artifactFor(org.teamAdmin, org.teamA);
    const suspended = await artifactFor(org.teamAdmin, org.teamA);
    for (const id of [taken, deleted, suspended]) {
      await grant(org.teamAdmin, id, "person", org.member.sub, "viewer");
      await publish(id);
    }
    expect(await ids(org.member, "shared_with_me")).toEqual([taken, deleted, suspended].toSorted());
    await env.DB.prepare("UPDATE artifacts SET takedown_at = ?2, takedown_reason = 'x' WHERE id = ?1").bind(taken, new Date().toISOString()).run();
    expect((await send(org.teamAdmin, `/v1/artifacts/${deleted}`, "DELETE")).status).toBe(200);
    expect(await ids(org.member, "shared_with_me")).toEqual([suspended]);
    const policy = await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", { artifact_audiences: ["team", "organization"] });
    expect(policy.status, JSON.stringify(policy.body)).toBe(200);
    expect(await ids(org.member, "shared_with_me")).toEqual([]);
  });

  it("pages newest first, breaks ties by id, and builds at most 50 rows a page", async () => {
    const owner = await fixture.person("many");
    const reader = await fixture.person("reader");
    const pageIds = Array.from({ length: LIST_PAGE_ROWS + 1 }, () => newPageId());
    const stamp = "2026-12-01T00:00:00.000Z";
    const made = pageIds.map((_, index) => `art_list${index.toString().padStart(20, "0")}`);
    await env.DB.batch(
      pageIds.flatMap((pageId, index) => [
        env.DB.prepare("INSERT INTO cloud_pages (page_id, owner_id, org_id, created_by, created_at) VALUES (?1, ?2, NULL, ?3, ?4)").bind(
          pageId,
          owner.ownerId,
          owner.sub,
          stamp,
        ),
        env.DB.prepare(
          `INSERT INTO artifacts (id, page_id, owner_id, published_title, current_version, created_by, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
        ).bind(made[index], pageId, owner.ownerId, `Page ${index}`, HASH, owner.sub, stamp, index < 2 ? "2026-12-02T00:00:00.000Z" : stamp),
        env.DB.prepare(
          "INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, 'person', ?2, 'viewer', ?3, ?4)",
        ).bind(made[index], reader.sub, owner.sub, stamp),
      ]),
    );
    const first = await list(reader, "filter=shared_with_me&limit=200");
    expect(first.status).toBe(200);
    expect(first.body.artifacts).toHaveLength(LIST_PAGE_ROWS);
    // The two newest first, the larger id ahead on a tie.
    expect(first.body.artifacts.slice(0, 3).map((row) => row.id)).toEqual([made[1], made[0], made[LIST_PAGE_ROWS]]);
    expect(first.body.next_cursor).not.toBeNull();
    const second = await list(reader, `filter=shared_with_me&limit=200&cursor=${encodeURIComponent(first.body.next_cursor ?? "")}`);
    expect(second.body.artifacts.map((row) => row.id)).toEqual([made[2]]);
    expect(second.body.next_cursor).toBeNull();
    const small = await list(reader, "filter=shared_with_me&limit=2");
    expect(small.body.artifacts.map((row) => row.id)).toEqual([made[1], made[0]]);
    const after = await list(reader, `filter=shared_with_me&limit=2&cursor=${encodeURIComponent(small.body.next_cursor ?? "")}`);
    expect(after.body.artifacts[0]?.id).toBe(made[LIST_PAGE_ROWS]);
  });

  it("refuses a bad filter, limit, cursor or parameter", async () => {
    for (const query of [
      "",
      "filter=page",
      "filter=mine&limit=0",
      "filter=mine&limit=201",
      "filter=mine&limit=x",
      "filter=mine&cursor=junk",
      "filter=mine&cursor=2026-12-01T00:00:00.000Z|art_short",
      "filter=mine&page_id=x",
      "filter=mine&filter=mine",
    ]) {
      expect((await list(org.member, query)).status, query).toBe(400);
    }
  });
});
