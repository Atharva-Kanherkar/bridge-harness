/**
 * A11 part 1: an organization's admins oversee its shared pages. Catalog
 * (filters, keyset pages, metadata only), unpublish, a sticky takedown with a
 * reason, clearing it, delete, and the org's abuse reports. Checks from
 * `testing/feat-artifacts.md` (A11 part 1 test plan).
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/bytes";
import { callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture, type Org } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("org-artifacts-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

interface CatalogItem {
  id: string;
  owner_id: string;
  owner_kind: string;
  owner_display_name: string | null;
  published_title: string;
  is_published: boolean;
  visibility: string;
  has_public_link: boolean;
  grant_count: number;
  takedown_at: string | null;
  takedown_reason: string | null;
  updated_at: string;
}

const send = <T = Record<string, unknown>>(who: SignedIn, path: string, method: string, body?: unknown) =>
  callJson<T>(path, { method, token: who.token, device: who.device, body });

async function openPolicy(org: Org) {
  const answer = await send(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", { artifact_audiences: ["people", "team", "organization", "public_link"] });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

/** A team page published as `title`, with an artifact. */
async function teamArtifact(org: Org, title: string, owner = org.teamA, who: SignedIn = org.teamAdmin): Promise<string> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, owner, [await wireUpdate(new Page().type(`# ${title}`))])).status).toBe(200);
  const made = await send<{ artifact: { id: string } }>(who, `/v1/pages/${pageId}/artifact`, "POST");
  expect(made.status).toBe(201);
  const id = made.body.artifact.id;
  expect((await publish(who, id, title)).status).toBe(201);
  return id;
}

async function publish(who: SignedIn, artifactId: string, title: string, markdown = `body ${title} ${Math.random()}`) {
  const bytes = new TextEncoder().encode(JSON.stringify({ databases: [], features: [], images: [], markdown, schema: 1, title }));
  const hash = await sha256Hex(bytes);
  const response = await exports.default.fetch(
    new Request(`https://cloud.test/v1/artifacts/${artifactId}/versions/${hash}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${who.token}`,
        "x-bridge-device": who.device,
        "content-type": "application/json",
        "x-bridge-room-seq": "1",
        "x-bridge-title": encodeURIComponent(title),
      },
      body: bytes,
    }),
  );
  const body = (await response.json()) as { error?: string };
  if (response.status === 201) {
    // Compare-and-swap on the current version, as the app does.
    const was = await env.DB.prepare("SELECT current_version FROM artifacts WHERE id = ?1").bind(artifactId).first<{ current_version: string | null }>();
    const current = await send(who, `/v1/artifacts/${artifactId}/current`, "POST", { hash, mode: "manual", expected_current_version: was?.current_version ?? null });
    expect(current.status, JSON.stringify(current.body)).toBe(200);
  }
  return { status: response.status, body };
}

const catalog = (who: SignedIn, org: Org, query = "") => send<{ artifacts: CatalogItem[]; next_after: string | null }>(who, `/v1/organizations/${org.id}/artifacts${query}`, "GET");

async function row(id: string) {
  return env.DB.prepare("SELECT * FROM artifacts WHERE id = ?1").bind(id).first<Record<string, unknown>>();
}

async function auditOf(id: string, action: string) {
  const rows = await env.DB.prepare("SELECT * FROM audit_events WHERE target_id = ?1 AND action = ?2")
    .bind(id, action)
    .all<{ detail: string; actor_person_id: string; actor_device_id: string | null }>();
  return rows.results;
}

describe("access", () => {
  it("lets org owners and admins in, answers a member 404 on lists and 403 on changes, and a stranger 404", async () => {
    const org = await fixture.organization();
    const id = await teamArtifact(org, "Plan");
    const stranger = await fixture.person("stranger");
    expect((await catalog(org.owner, org)).status).toBe(200);
    expect((await catalog(org.admin, org)).status).toBe(200);
    expect((await catalog(org.member, org)).status).toBe(404);
    expect((await catalog(stranger, org)).status).toBe(404);
    expect((await send(org.member, `/v1/organizations/${org.id}/artifact-reports`, "GET")).status).toBe(404);
    const memberTry = await send(org.member, `/v1/organizations/${org.id}/artifacts/${id}/unpublish`, "POST");
    expect([memberTry.status, memberTry.body.error]).toEqual([403, "role_required"]);
    expect((await send(org.teamAdmin, `/v1/organizations/${org.id}/artifacts/${id}/takedown`, "POST", { reason: "x" })).status).toBe(403);
    expect((await send(stranger, `/v1/organizations/${org.id}/artifacts/${id}/unpublish`, "POST")).status).toBe(404);
  });

  it("answers 404 for another organization's artifact on every change", async () => {
    const org = await fixture.organization();
    const other = await fixture.organization();
    const theirs = await teamArtifact(other, "Theirs");
    for (const [path, method, body] of [
      [`artifacts/${theirs}/unpublish`, "POST", undefined],
      [`artifacts/${theirs}/takedown`, "POST", { reason: "spam" }],
      [`artifacts/${theirs}/takedown:clear`, "POST", undefined],
      [`artifacts/${theirs}`, "DELETE", undefined],
    ] as const) {
      expect((await send(org.admin, `/v1/organizations/${org.id}/${path}`, method, body)).status, path).toBe(404);
    }
    expect((await row(theirs))?.takedown_at).toBeNull();
  });
});

describe("catalog", () => {
  it("lists the org's artifacts only, never a member's personal one, with metadata and no token", async () => {
    const org = await fixture.organization();
    await openPolicy(org);
    const team = await teamArtifact(org, "Team plan");
    // A member's personal page: org_id is null, so the console never sees it.
    const personalPage = newPageId();
    expect((await pushPage(org.member, personalPage, org.member.ownerId, [await wireUpdate(new Page().type("# Mine"))])).status).toBe(200);
    const personal = await send<{ artifact: { id: string } }>(org.member, `/v1/pages/${personalPage}/artifact`, "POST");
    expect(personal.status).toBe(201);
    expect((await send(org.teamAdmin, `/v1/artifacts/${team}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    const listed = await catalog(org.admin, org);
    expect(listed.status).toBe(200);
    expect(listed.body.artifacts.map((a) => a.id)).toEqual([team]);
    expect(listed.body.artifacts[0]).toMatchObject({ owner_id: org.teamA, owner_kind: "team", published_title: "Team plan", is_published: true, visibility: "public", has_public_link: true, takedown_at: null });
    expect(JSON.stringify(listed.body)).not.toMatch(/pub_|token|ciphertext/);
  });

  it("governs a managed person's pre-existing artifact, names the person instead of Personal, and tracks publish state", async () => {
    const org = await fixture.organization();
    await env.DB.prepare("UPDATE persons SET name = 'Ben Member' WHERE id = ?1").bind(org.member.sub).run();
    const pageId = newPageId();
    expect((await pushPage(org.member, pageId, org.member.ownerId, [await wireUpdate(new Page().type("# Early"))])).status).toBe(200);
    const made = await send<{ artifact: { id: string } }>(org.member, `/v1/pages/${pageId}/artifact`, "POST");
    expect(made.status).toBe(201);
    const id = made.body.artifact.id;
    expect((await publish(org.member, id, "Early doc")).status).toBe(201);
    // Still a guest's personal artifact: invisible to the org.
    expect((await catalog(org.admin, org)).body.artifacts).toEqual([]);
    // The person becomes managed; artifacts.org_id stays null while owners.org_id moves.
    await env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1").bind(org.member.ownerId, org.id).run();
    const listed = await catalog(org.admin, org);
    expect(listed.status).toBe(200);
    expect(listed.body.artifacts).toHaveLength(1);
    expect(listed.body.artifacts[0]).toMatchObject({
      id,
      owner_id: org.member.ownerId,
      owner_kind: "person",
      owner_display_name: "Ben Member",
      is_published: true,
      visibility: "private",
    });
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${id}/unpublish`, "POST")).status).toBe(200);
    const afterUnpublish = await catalog(org.admin, org);
    expect(afterUnpublish.body.artifacts[0]).toMatchObject({ id, is_published: false, has_public_link: false });
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${id}/takedown`, "POST", { reason: "Managed policy" })).status).toBe(200);
    expect((await row(id))?.takedown_reason).toBe("Managed policy");
    expect((await auditOf(id, "artifact.takedown"))[0]?.actor_device_id).toBe(org.admin.device);
  });

  it("pages seven artifacts three at a time, newest first, with no repeats", async () => {
    const org = await fixture.organization();
    const made: string[] = [];
    for (let i = 0; i < 7; i += 1) made.push(await teamArtifact(org, `Page ${i}`));
    const seen: CatalogItem[] = [];
    let after: string | null = null;
    for (let round = 0; round < 5; round += 1) {
      const page = await catalog(org.admin, org, `?limit=3${after ? `&after=${after}` : ""}`);
      expect(page.status).toBe(200);
      seen.push(...page.body.artifacts);
      after = page.body.next_after;
      if (!after) break;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen.map((a) => a.id)).size).toBe(7);
    const order = seen.map((a) => `${a.updated_at}|${a.id}`);
    expect(order).toEqual(order.toSorted().toReversed());
    expect((await catalog(org.admin, org, "?after=bm90LWEtY3Vyc29y")).status).toBe(400);
    expect((await catalog(org.admin, org, "?limit=101")).status).toBe(400);
  });

  it("narrows by visibility, link, takedown, owner and a literal title search", async () => {
    const org = await fixture.organization();
    await openPolicy(org);
    const plain = await teamArtifact(org, "100% done_plan");
    const linked = await teamArtifact(org, "Linked");
    const other = await teamArtifact(org, "Other team", org.teamB, org.owner);
    expect((await send(org.teamAdmin, `/v1/artifacts/${linked}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${other}/takedown`, "POST", { reason: "Phishing" })).status).toBe(200);
    const ids = async (query: string) => (await catalog(org.admin, org, query)).body.artifacts.map((a) => a.id).toSorted();
    expect(await ids("?visibility=public")).toEqual([linked]);
    expect(await ids("?visibility=shared")).toEqual([other, plain].toSorted());
    expect(await ids("?has_public_link=true")).toEqual([linked]);
    expect(await ids("?takedown=active")).toEqual([other]);
    expect(await ids(`?owner_id=${org.teamB}`)).toEqual([other]);
    expect(await ids("?q=100%25")).toEqual([plain]);
    expect(await ids("?q=e_p")).toEqual([plain]);
    expect(await ids("?q=%25")).toEqual([plain]);
    expect(await ids("?q=_")).toEqual([plain]);
    expect((await catalog(org.admin, org, "?visibility=secret")).status).toBe(400);
    expect((await catalog(org.admin, org, "?owner_id=not-an-owner")).status).toBe(400);
    expect((await catalog(org.admin, org, `?q=${"x".repeat(101)}`)).status).toBe(400);
    // Reject invalid calendar dates in cursors.
    const badDateCursor = btoa(`2026-02-31T00:00:00.000Z|${plain}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect((await catalog(org.admin, org, `?after=${badDateCursor}`)).status).toBe(400);
  });
});

describe("controls", () => {
  it("unpublishes: link and current version gone, the owner may publish again, audit marks the override", async () => {
    const org = await fixture.organization();
    await openPolicy(org);
    const id = await teamArtifact(org, "Plan");
    expect((await send(org.teamAdmin, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${id}/unpublish`, "POST")).status).toBe(200);
    expect(await row(id)).toMatchObject({ current_version: null, public_link_role: null, public_token_hash: null });
    const [entry] = await auditOf(id, "artifact.unpublish");
    expect(entry?.actor_person_id).toBe(org.admin.sub);
    expect(JSON.parse(entry?.detail ?? "{}")).toMatchObject({ actor_role: "org_admin_override" });
    expect((await publish(org.teamAdmin, id, "Plan again")).status).toBe(201);
  });

  it("takes down with a reason: link off, owner refused, a repeat is 409; clearing restores publishing but not the link", async () => {
    const org = await fixture.organization();
    await openPolicy(org);
    const id = await teamArtifact(org, "Plan");
    expect((await send(org.teamAdmin, `/v1/artifacts/${id}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    const path = `/v1/organizations/${org.id}/artifacts/${id}/takedown`;
    expect((await send(org.admin, path, "POST", { reason: "   " })).status).toBe(400);
    expect((await send(org.admin, path, "POST", { reason: "x".repeat(501) })).status).toBe(400);
    expect((await send(org.admin, path, "POST", { reason: "bad\u001b[2Jreason" })).status).toBe(400);
    expect((await send(org.admin, path, "POST", { reason: "  Phishing for logins  " })).status).toBe(200);
    expect(await row(id)).toMatchObject({ takedown_by: org.admin.sub, takedown_reason: "Phishing for logins", public_link_role: null, public_token_hash: null });
    const refused = await publish(org.teamAdmin, id, "Again");
    expect([refused.status, refused.body.error]).toEqual([403, "takedown_active"]);
    const again = await send(org.admin, path, "POST", { reason: "twice" });
    expect([again.status, again.body.error]).toEqual([409, "already_taken_down"]);
    expect(JSON.parse((await auditOf(id, "artifact.takedown"))[0]?.detail ?? "{}")).toMatchObject({ actor_role: "org_admin_override", reason: "Phishing for logins" });

    const clear = `/v1/organizations/${org.id}/artifacts/${id}/takedown:clear`;
    expect((await send(org.owner, clear, "POST")).status).toBe(200);
    expect(await row(id)).toMatchObject({ takedown_at: null, takedown_reason: null, public_link_role: null });
    expect(await auditOf(id, "artifact.takedown_clear")).toHaveLength(1);
    expect((await publish(org.teamAdmin, id, "Back")).status).toBe(201);
    const nothing = await send(org.owner, clear, "POST");
    expect([nothing.status, nothing.body.error]).toEqual([409, "not_taken_down"]);
  });

  it("deletes: soft, usage down, queues preview image, gone from the list", async () => {
    const org = await fixture.organization();
    const id = await teamArtifact(org, "Old");
    const ogHash = "a".repeat(64);
    await env.DB.prepare("UPDATE artifacts SET og_image_hash = ?2 WHERE id = ?1").bind(id, ogHash).run();
    const before = await env.DB.prepare("SELECT artifact_count FROM owner_usage WHERE owner_id = ?1").bind(org.teamA).first<{ artifact_count: number }>();
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${id}`, "DELETE")).status).toBe(200);
    expect((await row(id))?.deleted_at).not.toBeNull();
    const queuedOg = await env.DB.prepare("SELECT kind FROM r2_gc_queue WHERE r2_key = ?1").bind(`artifacts/${id}/og/${ogHash}.png`).first<{ kind: string }>();
    expect(queuedOg?.kind).toBe("og");
    const after = await env.DB.prepare("SELECT artifact_count FROM owner_usage WHERE owner_id = ?1").bind(org.teamA).first<{ artifact_count: number }>();
    expect(after?.artifact_count).toBe((before?.artifact_count ?? 1) - 1);
    expect((await catalog(org.admin, org)).body.artifacts.map((a) => a.id)).not.toContain(id);
    expect(JSON.parse((await auditOf(id, "artifact.delete"))[0]?.detail ?? "{}")).toMatchObject({ actor_role: "org_admin_override" });
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${id}`, "DELETE")).status).toBe(404);
  });
});

async function report(artifactId: string, orgId: string | null, reason: string, minutesAgo: number) {
  const id = `arep_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  await env.DB.prepare(
    `INSERT INTO artifact_reports (id, artifact_id, org_id, reason, detail, reporter_ip_hash, status, created_at)
     VALUES (?1, ?2, ?3, ?4, '', ?5, 'open', ?6)`,
  )
    .bind(id, artifactId, orgId, reason, crypto.randomUUID().replace(/-/g, ""), new Date(Date.now() - minutesAgo * 60_000).toISOString())
    .run();
  return id;
}

describe("reports", () => {

  it("lists by status in pages, dismisses one, and a takedown actions every open report on the artifact", async () => {
    const org = await fixture.organization();
    const bad = await teamArtifact(org, "Bad");
    const fine = await teamArtifact(org, "Fine");
    const r1 = await report(bad, org.id, "phishing", 3);
    const r2 = await report(bad, org.id, "malware", 2);
    const r3 = await report(fine, org.id, "other", 1);
    const base = `/v1/organizations/${org.id}/artifact-reports`;
    const first = await send<{ reports: { id: string }[]; next_after: string | null }>(org.admin, `${base}?limit=2`, "GET");
    expect(first.body.reports.map((r) => r.id)).toEqual([r3, r2]);
    const second = await send<{ reports: { id: string }[]; next_after: string | null }>(org.admin, `${base}?limit=2&after=${first.body.next_after}`, "GET");
    expect(second.body.reports.map((r) => r.id)).toEqual([r1]);
    expect(second.body.next_after).toBeNull();

    expect((await send(org.admin, `${base}/${r3}/resolve`, "POST", { action: "dismiss" })).body).toEqual({ status: "dismissed" });
    expect((await send(org.admin, `${base}/${r1}/resolve`, "POST", { action: "takedown" })).status).toBe(400);
    const took = await send(org.admin, `${base}/${r1}/resolve`, "POST", { action: "takedown", reason: "Phishing" });
    expect(took.body).toEqual({ status: "actioned", taken_down: true });
    const statuses = await env.DB.prepare("SELECT id, status, resolved_by FROM artifact_reports WHERE id IN (?1, ?2, ?3) ORDER BY id").bind(r1, r2, r3).all<{ id: string; status: string; resolved_by: string }>();
    expect(Object.fromEntries(statuses.results.map((r) => [r.id, [r.status, r.resolved_by]]))).toEqual({
      [r1]: ["actioned", org.admin.sub],
      [r2]: ["actioned", org.admin.sub],
      [r3]: ["dismissed", org.admin.sub],
    });
    expect((await row(bad))?.takedown_reason).toBe("Phishing");
    const actioned = await send<{ reports: { id: string }[] }>(org.admin, `${base}?status=actioned`, "GET");
    expect(actioned.body.reports.map((r) => r.id).toSorted()).toEqual([r1, r2].toSorted());
  });

  it("answers 404 for another organization's report", async () => {
    const org = await fixture.organization();
    const other = await fixture.organization();
    const theirs = await report(await teamArtifact(other, "Theirs"), other.id, "other", 1);
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifact-reports/${theirs}/resolve`, "POST", { action: "dismiss" })).status).toBe(404);
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifact-reports`, "GET")).body).toEqual({ reports: [], next_after: null });
  });

  it("refuses already-resolved reports with 409 and handles reports on newly-managed owners and deleted artifacts", async () => {
    const org = await fixture.organization();
    const pageId = newPageId();
    expect((await pushPage(org.member, pageId, org.member.ownerId, [await wireUpdate(new Page().type("# Phish"))])).status).toBe(200);
    const made = await send<{ artifact: { id: string } }>(org.member, `/v1/pages/${pageId}/artifact`, "POST");
    const managedArt = made.body.artifact.id;
    expect((await publish(org.member, managedArt, "Phish")).status).toBe(201);
    // Report filed before the owner became managed (r.org_id IS NULL), plus one after (r.org_id = org.id).
    const preJoin = await report(managedArt, null, "phishing", 5);
    await env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1").bind(org.member.ownerId, org.id).run();
    const postJoin = await report(managedArt, org.id, "malware", 4);

    const base = `/v1/organizations/${org.id}/artifact-reports`;
    const open = await send<{ reports: { id: string; open_on_artifact: number }[] }>(org.admin, base, "GET");
    expect(open.body.reports.map((r) => r.id)).toEqual([postJoin, preJoin]);
    expect(open.body.reports[0]?.open_on_artifact).toBe(2);

    // Dismissing once succeeds; dismissing or taking down the dismissed report again answers 409 without taking down the page.
    expect((await send(org.admin, `${base}/${preJoin}/resolve`, "POST", { action: "dismiss" })).status).toBe(200);
    const repeatDismiss = await send(org.admin, `${base}/${preJoin}/resolve`, "POST", { action: "dismiss" });
    expect([repeatDismiss.status, repeatDismiss.body.error]).toEqual([409, "report_resolved"]);
    const takedownDismissed = await send(org.admin, `${base}/${preJoin}/resolve`, "POST", { action: "takedown", reason: "Too late" });
    expect([takedownDismissed.status, takedownDismissed.body.error]).toEqual([409, "report_resolved"]);
    expect((await row(managedArt))?.takedown_at).toBeNull();

    // Taking down through the open report actually takes down the managed person's artifact even though artifacts.org_id is null.
    const took = await send(org.admin, `${base}/${postJoin}/resolve`, "POST", { action: "takedown", reason: "Phishing" });
    expect([took.status, took.body]).toEqual([200, { status: "actioned", taken_down: true }]);
    expect((await row(managedArt))?.takedown_reason).toBe("Phishing");
    const repeatTakedown = await send(org.admin, `${base}/${postJoin}/resolve`, "POST", { action: "takedown", reason: "Again" });
    expect([repeatTakedown.status, repeatTakedown.body.error]).toEqual([409, "report_resolved"]);

    // Open reports on soft-deleted artifacts leave the open queue and refuse resolve with 404.
    const doomed = await teamArtifact(org, "Doomed");
    const onDoomed = await report(doomed, org.id, "other", 1);
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${doomed}`, "DELETE")).status).toBe(200);
    expect((await send<{ reports: { id: string }[] }>(org.admin, base, "GET")).body.reports).toEqual([]);
    expect((await send(org.admin, `${base}/${onDoomed}/resolve`, "POST", { action: "takedown", reason: "Late" })).status).toBe(404);
  });
});
