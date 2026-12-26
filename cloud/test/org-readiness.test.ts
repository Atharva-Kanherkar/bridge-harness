/**
 * Slice C5: a whole organization on the C1 tables, with no table or column
 * change. One organization, Region East with Store 12 inside it, Marketing, a
 * person in two teams, an org admin with no team, a locked organization rule,
 * and an outsider who must see nothing.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMembership,
  createTeam,
  newOwnerId,
  removeMembership,
  type Actor,
} from "../src/directory";
import type { Env } from "../src/env";
import worker from "../src/index";
import { SCHEMA, type OwnerStore } from "../src/owner-store";
import {
  carriesWorkflowGrants,
  sharedRefusalFor,
  withoutWorkflowGrants,
  type Change,
} from "../src/validate";
import {
  callJson,
  change,
  CLIENT_ID,
  count,
  FakeWorkOS,
  makeKey,
  pull,
  push,
  signIn,
  type MeBody,
  type SignedIn,
  type SigningKey,
} from "./helpers";
import { manage, orgFixture } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
let unique = 0;
/** Storage is shared within a file, so every test builds its own organization. */
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

beforeAll(async () => {
  key = await makeKey("kid_org");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish(CLIENT_ID, key);
  workos.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = "2026-12-01T00:00:00.000Z";
const NOT_FOUND = { status: 404, body: { error: "not_found" } };
const ROLE_REQUIRED = { status: 403, body: { error: "role_required" } };

interface Person extends SignedIn {
  sub: string;
}

interface Org {
  orgId: string;
  orgOwner: string;
  regionEast: string;
  marketing: string;
  store12: string;
  ana: Person;
  ben: Person;
  cy: Person;
  dee: Person;
  eve: Person;
  /** Dee, acting from the admin side with no device. */
  admin: Actor;
}

async function person(name: string): Promise<Person> {
  const sub = next(`user_${name}`);
  return { sub, ...(await signIn(key, sub, next(`dev_${name}`))) };
}

const rule = (id: string, body: string, base_rev = 0) =>
  change({ collection: "taste_rule", id, scope_key: "account", payload: { kind: "prefer", body }, base_rev });

function store(ownerId: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(ownerId));
}

/** Set `locked` on a record, as organization policy (O3) will. */
async function lock(ownerId: string, recordId: string): Promise<void> {
  await runInDurableObject(store(ownerId), (_instance: OwnerStore, state) => {
    state.storage.sql.exec("UPDATE records SET locked = 1 WHERE id = ?", recordId);
  });
}

function applied(response: { status: number; body: { results: Record<string, unknown>[] } }) {
  expect(response.status).toBe(200);
  return response.body.results.map((result) => result.status);
}

/**
 * The fixture. The organization and its own owner are inserted directly (no
 * endpoint creates them here); teams and memberships go through the
 * directory functions O1's endpoints will call, so their checks are what is
 * proven.
 */
async function buildOrg(): Promise<Org> {
  const [ana, ben, cy, dee, eve] = await Promise.all(
    ["ana", "ben", "cy", "dee", "eve"].map((name) => person(name)),
  );
  if (!ana || !ben || !cy || !dee || !eve) throw new Error("fixture people");
  const orgId = next("org");
  const orgOwner = newOwnerId();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO organizations (id, name, created_at) VALUES (?1, 'Franchise', ?2)").bind(orgId, NOW),
    env.DB.prepare(
      "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, 'org', 'Franchise', ?2, ?3)",
    ).bind(orgOwner, orgId, NOW),
    env.DB.prepare(
      "INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'org_admin', 'manual', ?3)",
    ).bind(orgOwner, dee.sub, NOW),
  ]);
  const admin: Actor = { personId: dee.sub, deviceId: null };
  const team = async (name: string, parent: string) => {
    const id = await createTeam(env.DB, { orgId, parentOwnerId: parent, name }, admin, NOW);
    if (!id) throw new Error(`team ${name} refused`);
    return id;
  };
  const regionEast = await team("Region East", orgOwner);
  const marketing = await team("Marketing", orgOwner);
  const store12 = await team("Store 12", regionEast);

  const join = (ownerId: string, who: Person, role: "member" | "team_admin") =>
    addMembership(env.DB, { ownerId, personId: who.sub, role, source: "manual" }, admin, NOW);
  for (const who of [ana, ben, cy]) expect(await join(orgOwner, who, "member")).toBe(true);
  expect(await join(store12, ana, "member")).toBe(true);
  expect(await join(store12, ben, "member")).toBe(true);
  expect(await join(marketing, ben, "team_admin")).toBe(true);
  expect(await join(marketing, cy, "member")).toBe(true);

  expect(applied(await push(dee, [rule("org-locked", "never log secrets"), rule("org-open", "prefer early returns")], orgOwner))).toEqual(["applied", "applied"]);
  await lock(orgOwner, "org-locked");
  expect(applied(await push(dee, [rule("region-rule", "region east style")], regionEast))).toEqual(["applied"]);
  expect(applied(await push(dee, [rule("marketing-rule", "plain words in copy")], marketing))).toEqual(["applied"]);
  expect(applied(await push(dee, [rule("store12-rule", "store 12 style")], store12))).toEqual(["applied"]);
  for (const who of [ana, ben, cy]) {
    expect(applied(await push(who, [rule(`${who.sub}-rule`, "my own taste")]))).toEqual(["applied"]);
  }
  return { orgId, orgOwner, regionEast, marketing, store12, ana, ben, cy, dee, eve, admin };
}

const ids = (response: { body: { records: { id: string }[] } }) => response.body.records.map((r) => r.id);

async function me(who: Person) {
  return callJson<MeBody>("/v1/me", { token: who.token, device: who.device });
}

const del = (who: Person, ownerId: string) =>
  callJson(`/v1/owners/${ownerId}`, { method: "DELETE", token: who.token, device: who.device });

async function auditRows(orgId: string) {
  const { results } = await env.DB.prepare(
    `SELECT org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail
     FROM audit_events WHERE org_id = ?1 ORDER BY rowid`,
  )
    .bind(orgId)
    .all<{
      org_id: string;
      actor_person_id: string;
      actor_device_id: string | null;
      action: string;
      target_kind: string;
      target_id: string;
      detail: string;
    }>();
  return results;
}

describe("an organization on the C1 tables", () => {
  it("gives Eve, the outsider, 404 everywhere and nothing in /me", async () => {
    const org = await buildOrg();
    const { eve } = org;
    const others = [org.orgOwner, org.regionEast, org.marketing, org.store12, org.ana.ownerId, org.ben.ownerId, org.cy.ownerId];
    for (const ownerId of others) {
      expect(await pull(eve, "", ownerId), ownerId).toEqual(NOT_FOUND);
      expect(await push(eve, [rule("intrusion", "x")], ownerId), ownerId).toEqual(NOT_FOUND);
      expect(await del(eve, ownerId), ownerId).toEqual(NOT_FOUND);
    }
    const mine = await me(eve);
    expect(mine.body.owners.map((o) => o.id)).toEqual([eve.ownerId]);
    expect(await count("audit_events", "actor_person_id = ?1", eve.sub)).toBe(0);
  });

  it("lets members pull their organization and their own teams only", async () => {
    const org = await buildOrg();
    const { ana, ben, cy } = org;

    const anaOrg = await callJson<{ records: { id: string; locked: boolean }[] }>(
      `/v1/owners/${org.orgOwner}/records`,
      { token: ana.token, device: ana.device },
    );
    expect(anaOrg.body.records.map((r) => [r.id, r.locked])).toEqual([
      ["org-locked", true],
      ["org-open", false],
    ]);
    expect(ids(await pull(ana, "", org.store12))).toEqual(["store12-rule"]);
    expect(await pull(ana, "", org.marketing)).toEqual(NOT_FOUND);
    // Being in Store 12 does not reach Region East, the team it sits in.
    expect(await pull(ana, "", org.regionEast)).toEqual(NOT_FOUND);

    expect(ids(await pull(ben, "", org.store12))).toEqual(["store12-rule"]);
    expect(ids(await pull(ben, "", org.marketing))).toEqual(["marketing-rule"]);
    expect(await pull(cy, "", org.store12)).toEqual(NOT_FOUND);

    const roles = (await me(ben)).body.owners.map((o) => [o.id, o.kind, o.role]);
    expect(roles.toSorted()).toEqual(
      [
        [ben.ownerId, "person", "member"],
        [org.orgOwner, "org", "member"],
        [org.store12, "team", "member"],
        [org.marketing, "team", "team_admin"],
      ].toSorted(),
    );
  });

  it("lets Dee, an org admin, read and write org and team owners but not a person's own", async () => {
    const org = await buildOrg();
    const { dee, ana } = org;
    for (const ownerId of [org.orgOwner, org.regionEast, org.marketing, org.store12]) {
      expect((await pull(dee, "", ownerId)).status, ownerId).toBe(200);
    }
    expect(applied(await push(dee, [rule("org-open", "prefer guard clauses", 1)], org.orgOwner))).toEqual(["applied"]);
    expect(applied(await push(dee, [rule("store12-rule", "store 12 style, revised", 1)], org.store12))).toEqual(["applied"]);

    // Ana's own owner, and one the company manages for her inside the
    // organization: an admin reaches neither (rule 5).
    const managed = newOwnerId();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO owners (id, kind, name, org_id, created_at) VALUES (?1, 'person', 'Ana (managed)', ?2, ?3)",
      ).bind(managed, org.orgId, NOW),
      env.DB.prepare(
        "INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'manual', ?3)",
      ).bind(managed, ana.sub, NOW),
    ]);
    expect(applied(await push(ana, [rule("managed-rule", "mine at work")], managed))).toEqual(["applied"]);
    for (const ownerId of [ana.ownerId, managed]) {
      expect(await pull(dee, "", ownerId), ownerId).toEqual(NOT_FOUND);
      expect(await push(dee, [rule("admin-was-here", "x")], ownerId), ownerId).toEqual(NOT_FOUND);
      expect(await del(dee, ownerId), ownerId).toEqual(NOT_FOUND);
    }
    // Ana's write to the managed owner is inside the organization, so audited.
    expect(await count("audit_events", "target_id = ?1 AND actor_person_id = ?2", managed, ana.sub)).toBe(1);
    // A team is not deleted through the personal route.
    expect(await del(dee, org.store12)).toEqual({ status: 403, body: { error: "not_personal" } });
    // /me lists her own memberships, not every team she can manage.
    expect((await me(dee)).body.owners.map((o) => [o.kind, o.role]).toSorted()).toEqual(
      [
        ["org", "org_admin"],
        ["person", "member"],
      ],
    );
  });

  it("keeps a team in its parent's organization and refuses a parent from another", async () => {
    const org = await buildOrg();
    const { results } = await env.DB.prepare(
      `SELECT t.name, t.org_id, p.org_id AS parent_org FROM owners t JOIN owners p ON p.id = t.parent_owner_id
       WHERE t.id IN (?1, ?2, ?3) ORDER BY t.name`,
    )
      .bind(org.regionEast, org.marketing, org.store12)
      .all<{ name: string; org_id: string; parent_org: string }>();
    expect(results).toEqual([
      { name: "Marketing", org_id: org.orgId, parent_org: org.orgId },
      { name: "Region East", org_id: org.orgId, parent_org: org.orgId },
      { name: "Store 12", org_id: org.orgId, parent_org: org.orgId },
    ]);

    const other = await buildOrg();
    const ownersBefore = await count("owners");
    const auditBefore = await count("audit_events");
    const refused = [
      // A parent in another organization.
      { orgId: org.orgId, parentOwnerId: other.regionEast },
      { orgId: other.orgId, parentOwnerId: org.store12 },
      // A person's own owner is never a parent.
      { orgId: org.orgId, parentOwnerId: org.ana.ownerId },
    ];
    for (const input of refused) {
      expect(await createTeam(env.DB, { ...input, name: "Rogue" }, org.admin, NOW)).toBeNull();
    }
    expect(await count("owners")).toBe(ownersBefore);
    expect(await count("audit_events")).toBe(auditBefore);
  });

  it("refuses a team membership for someone outside the organization", async () => {
    const org = await buildOrg();
    const { eve } = org;
    const membershipsBefore = await count("memberships");
    const auditBefore = await count("audit_events");
    const add = (ownerId: string, personId: string, role: "member" | "team_admin" | "org_admin") =>
      addMembership(env.DB, { ownerId, personId, role, source: "manual" }, org.admin, NOW);

    expect(await add(org.store12, eve.sub, "member")).toBe(false);
    expect(await add(org.marketing, eve.sub, "team_admin")).toBe(false);
    // Roles must fit the owner.
    expect(await add(org.orgOwner, eve.sub, "team_admin")).toBe(false);
    expect(await add(org.store12, org.ana.sub, "org_admin")).toBe(false);
    // No one joins a person's own owner.
    expect(await add(org.ana.ownerId, org.ben.sub, "member")).toBe(false);
    expect(await count("memberships")).toBe(membershipsBefore);
    expect(await count("audit_events")).toBe(auditBefore);
    expect(await pull(eve, "", org.store12)).toEqual(NOT_FOUND);

    // Once she is in the organization, the same team membership is allowed.
    expect(await add(org.orgOwner, eve.sub, "member")).toBe(true);
    expect(await add(org.store12, eve.sub, "member")).toBe(true);
    expect(ids(await pull(eve, "", org.store12))).toEqual(["store12-rule"]);
  });

  it("stops a member pushing to the organization and a team admin pushing outside their team", async () => {
    const org = await buildOrg();
    const { ana, ben, cy } = org;
    expect(await push(ana, [rule("org-open", "members cannot", 1)], org.orgOwner)).toEqual(ROLE_REQUIRED);
    expect(await push(ana, [rule("store12-rule", "nor here", 1)], org.store12)).toEqual(ROLE_REQUIRED);
    expect(await push(cy, [rule("marketing-rule", "nor here", 1)], org.marketing)).toEqual(ROLE_REQUIRED);

    expect(applied(await push(ben, [rule("marketing-rule", "plainer words", 1)], org.marketing))).toEqual(["applied"]);
    // Admin of Marketing, plain member of Store 12, nothing in Region East.
    expect(await push(ben, [rule("store12-rule", "ben was here", 1)], org.store12)).toEqual(ROLE_REQUIRED);
    expect(await push(ben, [rule("region-rule", "ben was here", 1)], org.regionEast)).toEqual(NOT_FOUND);

    const orgRecords = await pull(org.dee, "", org.orgOwner);
    expect(orgRecords.body.records.map((r) => [r.id, r.rev])).toEqual([
      ["org-locked", 1],
      ["org-open", 1],
    ]);
    expect((await pull(org.dee, "", org.store12)).body.records.map((r) => r.rev)).toEqual([1]);
  });

  it("refuses a push over the locked organization rule, even from an org admin", async () => {
    const org = await buildOrg();
    const pushed = await push(org.dee, [rule("org-locked", "loosened", 1)], org.orgOwner);
    expect(pushed.body.results).toEqual([
      { status: "refused", collection: "taste_rule", id: "org-locked", reason: "locked" },
    ]);
  });

  it("leaves one audit row for every write to an owner inside the organization", async () => {
    const org = await buildOrg();
    const { ben, dee } = org;
    // The fixture's own writes: three teams, seven memberships, four pushes.
    const setup = await auditRows(org.orgId);
    expect(setup.map((row) => row.action)).toEqual([
      "team.create",
      "team.create",
      "team.create",
      ...Array(7).fill("membership.add"),
      ...Array(4).fill("records.push"),
    ]);

    const expectOneMore = async (write: () => Promise<unknown>) => {
      const before = (await auditRows(org.orgId)).length;
      await write();
      const after = await auditRows(org.orgId);
      expect(after).toHaveLength(before + 1);
      return after.at(-1);
    };

    const deePush = await expectOneMore(() => push(dee, [rule("org-open", "audited", 1)], org.orgOwner));
    expect(deePush).toMatchObject({
      org_id: org.orgId,
      actor_person_id: dee.sub,
      actor_device_id: dee.device,
      action: "records.push",
      target_kind: "owner",
      target_id: org.orgOwner,
    });
    expect(JSON.parse(deePush?.detail ?? "{}")).toEqual({
      changes: [{ collection: "taste_rule", id: "org-open", rev: 2, deleted: false }],
    });
    // No payload text in the audit trail.
    expect(deePush?.detail).not.toContain("audited");

    const benPush = await expectOneMore(() =>
      push(ben, [rule("marketing-rule", "x", 1), { ...rule("marketing-rule-2", "y"), deleted: true, payload: null }], org.marketing),
    );
    expect(benPush).toMatchObject({ actor_person_id: ben.sub, action: "records.push", target_id: org.marketing });

    const team = await expectOneMore(() =>
      createTeam(env.DB, { orgId: org.orgId, parentOwnerId: org.regionEast, name: "Store 14" }, org.admin, NOW),
    );
    expect(team).toMatchObject({ actor_person_id: dee.sub, actor_device_id: null, action: "team.create" });

    const added = await expectOneMore(() =>
      addMembership(env.DB, { ownerId: org.store12, personId: org.cy.sub, role: "member", source: "manual" }, org.admin, NOW),
    );
    expect(added).toMatchObject({ action: "membership.add", target_id: org.store12 });
    expect(JSON.parse(added?.detail ?? "{}")).toEqual({ person_id: org.cy.sub, role: "member", source: "manual" });

    const removed = await expectOneMore(() =>
      removeMembership(env.DB, { ownerId: org.store12, personId: org.cy.sub }, org.admin, NOW),
    );
    expect(removed).toMatchObject({ action: "membership.remove", target_id: org.store12 });

    // Nothing that wrote nothing is audited: a stale push, a refused one, a
    // role refusal, a push to an owner outside any organization.
    const before = (await auditRows(org.orgId)).length;
    await push(dee, [rule("org-open", "stale", 1)], org.orgOwner);
    await push(dee, [rule("org-locked", "locked", 1)], org.orgOwner);
    await push(org.ana, [rule("org-open", "member", 2)], org.orgOwner);
    await push(org.ana, [rule("mine", "personal")]);
    expect(await auditRows(org.orgId)).toHaveLength(before);
    expect(await count("audit_events", "target_id = ?1", org.ana.ownerId)).toBe(0);
  });

  it("retries the audit row until D1 takes it, and writes it once", async () => {
    const org = await buildOrg();
    const stub = store(org.orgOwner);
    // D1 refuses writes from the owner's store for a while.
    await runInDurableObject(stub, (instance: OwnerStore) => {
      const target = instance as unknown as { env: Env };
      target.env = {
        ...target.env,
        DB: {
          prepare: () => {
            throw new Error("D1 unavailable");
          },
        } as unknown as D1Database,
      };
    });
    const before = (await auditRows(org.orgId)).length;
    expect(applied(await push(org.dee, [rule("org-open", "while D1 was down", 1)], org.orgOwner))).toEqual(["applied"]);
    expect(await auditRows(org.orgId)).toHaveLength(before);
    const waiting = await runInDurableObject(stub, async (_instance: OwnerStore, state) => ({
      queued: [...state.storage.kv.list({ prefix: "audit:" })].length,
      alarm: await state.storage.getAlarm(),
    }));
    expect(waiting.queued).toBe(1);
    expect(waiting.alarm).toEqual(expect.any(Number));

    await runInDurableObject(stub, (instance: OwnerStore) => {
      (instance as unknown as { env: Env }).env = env;
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const after = await auditRows(org.orgId);
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({ action: "records.push", actor_person_id: org.dee.sub });
    expect(await runInDurableObject(stub, (_i: OwnerStore, state) => [...state.storage.kv.list({ prefix: "audit:" })].length)).toBe(0);
    // Nothing left to retry, and no second copy.
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect(await auditRows(org.orgId)).toHaveLength(before + 1);
  });

  it("makes Ben's next pull of Marketing a 404 once he is removed from it", async () => {
    const org = await buildOrg();
    const { ben } = org;
    expect((await pull(ben, "", org.marketing)).status).toBe(200);

    expect(await removeMembership(env.DB, { ownerId: org.marketing, personId: ben.sub }, org.admin, NOW)).toBe(true);
    expect(await pull(ben, "", org.marketing)).toEqual(NOT_FOUND);
    expect(await push(ben, [rule("marketing-rule", "after leaving", 1)], org.marketing)).toEqual(NOT_FOUND);
    expect((await me(ben)).body.owners.map((o) => o.id)).not.toContain(org.marketing);
    // His other memberships and his own owner are untouched.
    expect((await pull(ben, "", org.store12)).status).toBe(200);
    expect((await pull(ben, "", org.orgOwner)).status).toBe(200);
    expect(ids(await pull(ben))).toEqual([`${ben.sub}-rule`]);
    // A second removal finds nothing and audits nothing.
    const audited = (await auditRows(org.orgId)).length;
    expect(await removeMembership(env.DB, { ownerId: org.marketing, personId: ben.sub }, org.admin, NOW)).toBe(false);
    expect(await auditRows(org.orgId)).toHaveLength(audited);
  });

  it("ends a person's team memberships when they leave the organization", async () => {
    const org = await buildOrg();
    const { ana } = org;
    expect(await removeMembership(env.DB, { ownerId: org.orgOwner, personId: ana.sub }, org.admin, NOW)).toBe(true);
    expect(await count("memberships", "person_id = ?1", ana.sub)).toBe(1);
    expect((await me(ana)).body.owners.map((o) => o.id)).toEqual([ana.ownerId]);
    expect(await pull(ana, "", org.store12)).toEqual(NOT_FOUND);
    expect(ids(await pull(ana))).toEqual([`${ana.sub}-rule`]);
  });
});

const workflow = (id: string, extra: Record<string, unknown> = {}, base_rev = 0) =>
  change({
    collection: "workflow",
    id,
    scope_key: "account",
    payload: { name: "Post standup", steps: [{ tool: "mcp__slack__post" }], ...extra },
    base_rev,
  });

const refusedGrants = (id: string) => ({
  status: 200,
  body: { results: [{ status: "refused", collection: "workflow", id, reason: "workflow_grants_not_shared" }] },
});

const grantRefusal = (payload: unknown, overrides: Partial<Change> = {}) =>
  sharedRefusalFor(change({ collection: "workflow", payload, ...overrides }));

describe("workflow grants in an organization (T3)", () => {

  it("refuses a team workflow push that carries always_allow or alwaysAllow, and stores nothing", async () => {
    const org = await buildOrg();
    const { ben } = org;
    const before = (await pull(ben, "", org.marketing)).body.records.length;
    expect(await push(ben, [workflow("wf-snake", { always_allow: ["mcp__slack__post"] })], org.marketing)).toEqual(
      refusedGrants("wf-snake"),
    );
    expect(await push(ben, [workflow("wf-camel", { alwaysAllow: ["mcp__slack__post"] })], org.marketing)).toEqual(
      refusedGrants("wf-camel"),
    );
    // A malformed value is still a claim to grants.
    expect(await push(ben, [workflow("wf-odd", { always_allow: "mcp__slack__post" })], org.marketing)).toEqual(
      refusedGrants("wf-odd"),
    );
    expect((await pull(ben, "", org.marketing)).body.records).toHaveLength(before);
  });

  it("refuses only the change with grants in a mixed push", async () => {
    const org = await buildOrg();
    const pushed = await push(
      org.ben,
      [workflow("wf-bad", { always_allow: ["mcp__slack__post"] }), workflow("wf-good"), rule("mk-rule", "fine")],
      org.marketing,
    );
    expect(applied(pushed)).toEqual(["refused", "applied", "applied"]);
    expect(ids(await pull(org.ben, "", org.marketing))).toEqual(
      expect.arrayContaining(["wf-good", "mk-rule"]),
    );
    expect(ids(await pull(org.ben, "", org.marketing))).not.toContain("wf-bad");
  });

  it("refuses the same push to the organization's own owner, even from an org admin", async () => {
    const org = await buildOrg();
    expect(await push(org.dee, [workflow("wf-org", { always_allow: ["mcp__slack__post"] })], org.orgOwner)).toEqual(
      refusedGrants("wf-org"),
    );
  });

  it("applies a team workflow whose grants are empty, null or absent", async () => {
    const org = await buildOrg();
    const pushed = await push(
      org.ben,
      [
        workflow("wf-empty", { always_allow: [] }),
        workflow("wf-empty-camel", { alwaysAllow: [] }),
        workflow("wf-null", { always_allow: null }),
        workflow("wf-absent"),
      ],
      org.marketing,
    );
    expect(applied(pushed)).toEqual(["applied", "applied", "applied", "applied"]);
  });

  it("never refuses a team workflow tombstone", async () => {
    const org = await buildOrg();
    expect(applied(await push(org.ben, [workflow("wf-gone")], org.marketing))).toEqual(["applied"]);
    const tombstone = { ...workflow("wf-gone", { always_allow: ["mcp__slack__post"] }, 1), deleted: true };
    expect(applied(await push(org.ben, [tombstone], org.marketing))).toEqual(["applied"]);
  });

  it("keeps a person's own grants in personal sync", async () => {
    const org = await buildOrg();
    const { ana } = org;
    const pushed = await push(ana, [
      workflow("wf-mine", { always_allow: ["mcp__slack__post"] }),
      workflow("wf-mine-camel", { alwaysAllow: ["mcp__slack__post"] }),
    ]);
    expect(applied(pushed)).toEqual(["applied", "applied"]);
    const mine = (await pull(ana)).body.records.find((r) => r.id === "wf-mine");
    expect(mine?.payload).toMatchObject({ always_allow: ["mcp__slack__post"] });
  });

  it("holds no other collection to the rule", async () => {
    const org = await buildOrg();
    const other = change({
      collection: "taste_rule",
      id: "tr-grants",
      scope_key: "account",
      payload: { kind: "prefer", body: "x", always_allow: ["mcp__slack__post"] },
    });
    expect(applied(await push(org.ben, [other], org.marketing))).toEqual(["applied"]);
  });

  it("names grants by any present value other than [] or null, in either spelling", () => {
    for (const grantKey of ["always_allow", "alwaysAllow"]) {
      expect(grantRefusal({ [grantKey]: ["t"] })).toBe("workflow_grants_not_shared");
      expect(grantRefusal({ [grantKey]: {} })).toBe("workflow_grants_not_shared");
      expect(grantRefusal({ [grantKey]: "" })).toBe("workflow_grants_not_shared");
      expect(grantRefusal({ [grantKey]: false })).toBe("workflow_grants_not_shared");
      expect(grantRefusal({ [grantKey]: 0 })).toBe("workflow_grants_not_shared");
      expect(grantRefusal({ [grantKey]: [] })).toBeNull();
      expect(grantRefusal({ [grantKey]: null })).toBeNull();
      expect(grantRefusal({ [grantKey]: ["t"] }, { deleted: true })).toBeNull();
      expect(grantRefusal({ [grantKey]: ["t"] }, { collection: "workflows" })).toBeNull();
    }
    expect(grantRefusal({ name: "x" })).toBeNull();
    expect(grantRefusal([["always_allow"]])).toBeNull();
    expect(grantRefusal("always_allow")).toBeNull();
    expect(grantRefusal(null)).toBeNull();
    expect(carriesWorkflowGrants({ always_allow: [], alwaysAllow: ["t"] })).toBe(true);
    expect(withoutWorkflowGrants({ a: 1, always_allow: ["t"], alwaysAllow: ["t"] })).toEqual({ a: 1 });
  });
});

/** SHA-256, hex. */
async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("agent telemetry between organizations (#1426)", () => {
  const { organization } = orgFixture(() => key);

  // Creating an organization through the API talks to WorkOS's directory.
  beforeEach(() => {
    const workos = new FakeWorkOS();
    workos.publish(CLIENT_ID, key);
    workos.install();
    new WorkosDirectoryFake().install(workos);
  });

  it("answers 404 for every read of another organization, guessed ids included, and never opens its store", async () => {
    const a = await organization();
    const b = await organization();
    // Org B has telemetry: a managed member sent a session.
    const raised = await callJson(`/v1/organizations/${b.id}/policy`, {
      method: "PATCH",
      token: b.owner.token,
      device: b.owner.device,
      body: { telemetry_level: 2 },
    });
    expect(raised.status).toBe(200);
    await manage(b.member, b.id);
    const sent = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      token: b.member.token,
      device: b.member.device,
      body: {
        schema: 1,
        events: [{ event_id: crypto.randomUUID(), kind: "session.started", at: new Date().toISOString(), session_id: "s_b" }],
      },
    });
    expect(sent.status).toBe(202);

    // Every store the Worker addresses while org A's owner and admin try org B's paths.
    const opened: string[] = [];
    const namespace = env.ORG_TELEMETRY;
    const watched = {
      ...env,
      ORG_TELEMETRY: {
        idFromName: (name: string) => {
          opened.push(name);
          return namespace.idFromName(name);
        },
        get: (id: DurableObjectId) => namespace.get(id),
      },
    } as unknown as Env;
    const paths = [
      "overview",
      "people",
      `people/${b.member.sub}`,
      "sessions",
      "sessions/s_b",
      `sessions/s_b?person_id=${b.member.sub}`,
      "teams",
      "repositories",
    ];
    for (const who of [a.owner, a.admin]) {
      for (const path of paths) {
        const response = await worker.fetch(
          new Request(`https://cloud.test/v1/organizations/${b.id}/telemetry/${path}`, {
            headers: { authorization: `Bearer ${who.token}`, "x-bridge-device": who.device },
          }),
          watched,
        );
        expect({ status: response.status, body: await response.json() }, path).toEqual(NOT_FOUND);
      }
    }
    expect(opened).toEqual([]);
    // Org A's own paths read org A's store only.
    const own = await worker.fetch(
      new Request(`https://cloud.test/v1/organizations/${a.id}/telemetry/overview`, {
        headers: { authorization: `Bearer ${a.owner.token}`, "x-bridge-device": a.owner.device },
      }),
      watched,
    );
    expect(own.status).toBe(200);
    expect(opened).toEqual([a.id]);
  });
});

describe("the schema C5 proves", () => {
  // Pinned to main before C5. A change here is the finding C5 exists to
  // produce: post it on the epic before changing these values.
  const DIRECTORY_MIGRATIONS = [
    { name: "0001_directory.sql", sha256: "1974f1f07a9865605ceab2a56024efd3d7098496404181bf63d05f83fbefd5c5" },
    // The artifacts contract (docs/artifacts.md): additive, 0001 unchanged.
    { name: "0002_artifacts.sql", sha256: "e863b9c4ea2d1583e65c4b6b7915926017a1891a708f5594b33682286544052c" },
    // Sharing (A3): invite links an owner can copy again. Additive.
    { name: "0003_artifact_sharing.sql", sha256: "d866a5c8785430ddb74251adc0e9ead3974207c3acfe1bbd626d72cfd9a7f600" },
    // Ingest keys (Team Dashboard 18): one new table. Additive.
    { name: "0004_ingest_keys.sql", sha256: "53bc6be3e98b60fea2f2979cfac65dc81d46e9ea28fd667ab2537d258a65d6a5" },
    // Quotas (A12): per-owner pending upload index. Additive.
    { name: "0005_owner_assets_pending_owner.sql", sha256: "4237ca03f98c6057a4e953dc79a1a575169a46714067a0400914a6dcb0535061" },
    // Lists of themes: seven new tables, a view, and triggers on persons and organizations. Additive.
    { name: "0006_theme_lists.sql", sha256: "af483e8f8474a8d8546ce519dcca2e5b7616af35cd6bc92cf731506d36557251" },
    // The name of a listed theme's author: one nullable column. Additive.
    { name: "0007_theme_authors.sql", sha256: "596f5252a0e257388b5a2635c2a3f94fdf512af79ae4421359daec2a3621231d" },
    // Pictures on a team's list of themes: two new tables and a view, and the texts' own table again with room for CSS.
    { name: "0008_theme_pictures.sql", sha256: "41c47f9e9c4c73448ff62328f2ac5ad68cca56d150f6132966474536601bbb94" },
  ];
  const OWNER_STORE_SCHEMA_SHA256 = "00cd7f40455f9c03fc7a188f2cdd2de7dc4be2a2407eed83ae793e7ebe380ab9";

  it("is byte-identical to C1 and C3's migrations", async () => {
    expect(JSON.parse(env.MIGRATION_DIGESTS)).toEqual(DIRECTORY_MIGRATIONS);
    expect(env.TEST_MIGRATIONS.map((migration) => migration.name)).toEqual([
      "0001_directory.sql",
      "0002_artifacts.sql",
      "0003_artifact_sharing.sql",
      "0004_ingest_keys.sql",
      "0005_owner_assets_pending_owner.sql",
      "0006_theme_lists.sql",
      "0007_theme_authors.sql",
      "0008_theme_pictures.sql",
    ]);
    expect(await sha256(SCHEMA.join("\n"))).toBe(OWNER_STORE_SCHEMA_SHA256);

    const directory = await env.DB.prepare(
      `SELECT type, name FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'
       ORDER BY type, name`,
    ).all<{ type: string; name: string }>();
    expect(directory.results.map((row) => `${row.type}:${row.name}`)).toEqual([
      "index:artifact_access_requests_pending",
      "index:artifact_access_requests_requester",
      "index:artifact_assets_owner_sha",
      "index:artifact_email_invites_email",
      "index:artifact_email_invites_inviter",
      "index:artifact_email_invites_open",
      "index:artifact_grants_principal",
      "index:artifact_reports_dedupe",
      "index:artifact_reports_org_status",
      "index:artifacts_deleted",
      "index:artifacts_one_live_per_page",
      "index:artifacts_org_public",
      "index:artifacts_org_updated",
      "index:artifacts_owner_updated",
      "index:artifacts_public_token",
      "index:artifacts_retention",
      "index:audit_events_org_at",
      "index:cloud_pages_owner",
      "index:devices_person",
      "index:devices_session",
      "index:ingest_keys_org",
      "index:memberships_person",
      "index:organization_domains_verified",
      "index:owner_assets_pending_exp",
      "index:owner_assets_pending_owner",
      "index:owners_directory_group",
      "index:owners_one_org_owner",
      "index:owners_org",
      "index:persons_managed_org",
      "index:r2_gc_queue_due",
      "index:theme_listings_added",
      "index:theme_listings_added_dark",
      "index:theme_listings_added_light",
      "index:theme_listings_author",
      "index:theme_listings_before",
      "index:theme_listings_before_dark",
      "index:theme_listings_before_light",
      "index:theme_listings_new",
      "index:theme_listings_new_dark",
      "index:theme_listings_new_light",
      "index:theme_listings_one_of_a_kind",
      "index:theme_listings_waiting",
      "index:theme_names_all",
      "index:theme_names_dark",
      "index:theme_names_light",
      "index:theme_pictures_person",
      "index:theme_reports_open",
      "table:artifact_access_requests",
      "table:artifact_assets",
      "table:artifact_email_invites",
      "table:artifact_grants",
      "table:artifact_reports",
      "table:artifacts",
      "table:audit_events",
      "table:cloud_pages",
      "table:devices",
      "table:ingest_keys",
      "table:memberships",
      "table:organization_domains",
      "table:organizations",
      "table:owner_assets",
      "table:owner_quotas",
      "table:owner_usage",
      "table:owners",
      "table:persons",
      "table:r2_gc_queue",
      "table:theme_adds",
      "table:theme_copies",
      "table:theme_count_days",
      "table:theme_listings",
      "table:theme_names",
      "table:theme_picture_days",
      "table:theme_pictures",
      "table:theme_reports",
      "table:theme_submissions",
      "trigger:audit_events_no_delete",
      "trigger:audit_events_no_update",
      "trigger:theme_adds_count",
      "trigger:theme_listings_insert",
      "trigger:theme_listings_managed",
      "trigger:theme_listings_policy",
      "trigger:theme_listings_state",
      "view:theme_open_orgs",
      "view:theme_pictures_used",
    ]);

    // A live store that took writes, audited ones included, still has only
    // the C1 tables: the audit queue is Durable Object KV, not a table.
    const org = await buildOrg();
    const objects = await runInDurableObject(store(org.orgOwner), (_instance: OwnerStore, state) =>
      state.storage.sql
        .exec<{ type: string; name: string }>(
          `SELECT type, name FROM sqlite_master
           WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name`,
        )
        .toArray()
        .map((row) => `${row.type}:${row.name}`),
    );
    expect(objects).toEqual(["index:records_seq", "table:blobs", "table:records"]);
  });
});
