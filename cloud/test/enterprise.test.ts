/**
 * Slice O2: enterprise sign-in. WorkOS webhooks (signature, replay, order),
 * directory groups and users, SSO-managed people, offboarding, domains, the
 * Admin Portal link, and refusals of hand edits to what the directory owns.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { markerId } from "../src/webhooks";
import {
  callJson,
  change,
  count,
  directoryRowCount,
  FakeWorkOS,
  makeKey,
  pull,
  push,
  signIn,
  type SignedIn,
  type SigningKey,
} from "./helpers";
import { deliver, eventId, signedRequest, WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
let fake: WorkosDirectoryFake;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

interface Person extends SignedIn {
  sub: string;
}

async function person(prefix = "user"): Promise<Person> {
  const sub = next(prefix);
  const signed = await signIn(key, sub, `${next("device")}_mac`);
  return { ...signed, sub };
}

interface Org {
  id: string;
  ownerId: string;
  workosId: string;
  admin: Person;
}

async function organization(): Promise<Org> {
  const admin = await person("admin");
  const created = await callJson<{
    organization: { id: string; workos_organization_id: string };
    owner: { id: string };
  }>("/v1/organizations", {
    method: "POST",
    token: admin.token,
    device: admin.device,
    body: { name: "Acme" },
  });
  expect(created.status).toBe(201);
  return {
    id: created.body.organization.id,
    ownerId: created.body.owner.id,
    workosId: created.body.organization.workos_organization_id,
    admin,
  };
}

beforeAll(async () => {
  key = await makeKey("kid-enterprise");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  fake = new WorkosDirectoryFake();
  fake.install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const domainData = (org: Org, domain: string, state: string) => ({
  object: "organization_domain",
  id: next("org_domain"),
  organization_id: org.workosId,
  domain,
  state,
});

async function domains(orgId: string) {
  const { results } = await env.DB.prepare(
    "SELECT domain, verified_at FROM organization_domains WHERE org_id = ?1 ORDER BY domain",
  )
    .bind(orgId)
    .all<{ domain: string; verified_at: string | null }>();
  return results;
}

describe("webhook endpoint", () => {
  it("refuses every delivery when no webhook secret is set", async () => {
    const request = await signedRequest(JSON.stringify({ id: eventId(), event: "dsync.activated", data: {} }));
    const response = await worker.fetch(request, { ...env, WORKOS_WEBHOOK_SECRET: undefined });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "webhooks_unavailable" });
  });

  it("changes nothing for a bad signature", async () => {
    const org = await organization();
    const before = await directoryRowCount();
    const data = domainData(org, "acme.test", "verified");
    for (const options of [
      { secret: "whsec_wrong" },
      { signedBody: JSON.stringify({ tampered: true }) },
      { header: null },
      { header: "garbage" },
      { header: "t=abc, v1=00" },
      { header: `t=${Date.now()}` },
    ]) {
      const answer = await deliver("organization_domain.verified", data, options);
      expect(answer, JSON.stringify(options)).toEqual({ status: 401, body: { error: "bad_signature" } });
    }
    expect(await directoryRowCount()).toBe(before);
    expect(await domains(org.id)).toEqual([]);
  });

  it("changes nothing for a signature older or newer than five minutes", async () => {
    const org = await organization();
    const before = await directoryRowCount();
    const data = domainData(org, "acme.test", "verified");
    for (const at of [Date.now() - 6 * 60 * 1000, Date.now() + 6 * 60 * 1000]) {
      const answer = await deliver("organization_domain.verified", data, { at });
      expect(answer).toEqual({ status: 401, body: { error: "stale_signature" } });
    }
    expect(await directoryRowCount()).toBe(before);
  });

  it("refuses a body that is not an event, and one over 1 MiB", async () => {
    for (const body of ["[]", "not json", JSON.stringify({ id: "nope", event: "x.y", data: {} })]) {
      const response = await worker.fetch(await signedRequest(body), env);
      expect(response.status, body).toBe(400);
    }
    const huge = JSON.stringify({ id: eventId(), event: "dsync.activated", data: { pad: "x".repeat(1024 * 1024) } });
    expect((await worker.fetch(await signedRequest(huge), env)).status).toBe(413);
  });

  it("ignores events it does not act on and organizations it does not know", async () => {
    const before = await directoryRowCount();
    expect(await deliver("user.updated", { id: "user_x" })).toEqual({
      status: 200,
      body: { received: true, ignored: true },
    });
    expect(
      await deliver("organization_domain.verified", {
        organization_id: "org_unknown",
        domain: "nobody.test",
        state: "verified",
      }),
    ).toEqual({ status: 200, body: { received: true, ignored: true } });
    expect(await directoryRowCount()).toBe(before);
  });

  it("handles a repeated event id once", async () => {
    const org = await organization();
    const id = eventId();
    const first = await deliver("organization_domain.verified", domainData(org, "acme.test", "verified"), { id });
    expect(first).toEqual({ status: 200, body: { received: true } });
    const after = await directoryRowCount();
    expect(await count("audit_events", "id = ?1", markerId(id))).toBe(1);

    // The same delivery again, and the same id carrying different data.
    const again = await deliver("organization_domain.verified", domainData(org, "acme.test", "verified"), { id });
    const altered = await deliver("organization_domain.deleted", domainData(org, "acme.test", "verified"), { id });
    for (const answer of [again, altered]) {
      expect(answer).toEqual({ status: 200, body: { received: true, duplicate: true } });
    }
    expect(await directoryRowCount()).toBe(after);
    expect((await domains(org.id)).map((row) => row.domain)).toEqual(["acme.test"]);
  });
});

describe("organization domains", () => {
  it("fills domains from WorkOS and never takes one verified elsewhere", async () => {
    const acme = await organization();
    const other = await organization();
    const name = `${next("acme").replace("_", "-")}.test`;

    await deliver("organization_domain.created", domainData(acme, name.toUpperCase(), "pending"));
    expect(await domains(acme.id)).toEqual([{ domain: name, verified_at: null }]);

    await deliver("organization_domain.verified", domainData(acme, name, "verified"));
    expect((await domains(acme.id))[0]?.verified_at).not.toBeNull();

    // Another organization claims the same domain: listed, never verified.
    await deliver("organization_domain.verified", domainData(other, name, "verified"));
    expect(await domains(other.id)).toEqual([]);
    await deliver("organization_domain.created", domainData(other, name, "pending"));
    expect(await domains(other.id)).toEqual([{ domain: name, verified_at: null }]);

    await deliver("organization_domain.verification_failed", {
      reason: "domain_verification_period_expired",
      organization_domain: domainData(acme, name, "failed"),
    });
    expect(await domains(acme.id)).toEqual([{ domain: name, verified_at: null }]);

    await deliver("organization_domain.deleted", domainData(acme, name, "verified"));
    expect(await domains(acme.id)).toEqual([]);
  });
});

// ---------------------------------------------------------------- directory

interface Member extends Person {
  email: string;
}

/** A person who signed in to Bridge and is an AuthKit user in the org's WorkOS organization. */
async function employee(org: Org, prefix = "emp"): Promise<Member> {
  const who = await person(prefix);
  const email = `${who.sub}@acme.test`;
  fake.addUser(who.sub, email);
  fake.addMembership(who.sub, org.workosId);
  return { ...who, email };
}

const group = (org: Org, id: string, name = "Ops") => ({
  object: "directory_group",
  id,
  idp_id: `idp_${id}`,
  directory_id: "directory_test",
  organization_id: org.workosId,
  name,
});

const directoryUser = (org: Org, email: string, state = "active") => ({
  object: "directory_user",
  id: `directory_user_${email.replace(/[^a-z0-9]/g, "")}`,
  directory_id: "directory_test",
  organization_id: org.workosId,
  email,
  state,
});

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60 * 1000).toISOString();

async function userAdded(org: Org, who: Member, groupId: string, createdAt?: string) {
  return deliver(
    "dsync.group.user_added",
    { directory_id: "directory_test", user: directoryUser(org, who.email), group: group(org, groupId) },
    createdAt ? { createdAt } : {},
  );
}

async function userRemoved(org: Org, who: Member, groupId: string, createdAt?: string) {
  return deliver(
    "dsync.group.user_removed",
    { directory_id: "directory_test", user: directoryUser(org, who.email), group: group(org, groupId) },
    createdAt ? { createdAt } : {},
  );
}

async function teamOf(org: Org, groupId: string) {
  return env.DB.prepare(
    "SELECT id, name, deleted_at FROM owners WHERE org_id = ?1 AND directory_group_id = ?2 ORDER BY created_at",
  )
    .bind(org.id, groupId)
    .all<{ id: string; name: string; deleted_at: string | null }>();
}

async function me(who: Person) {
  return callJson<{
    person: { id: string; managed_org_id: string | null };
    owners: { id: string; kind: string; org_id: string | null }[];
  }>("/v1/me", { token: who.token, device: who.device });
}

async function memberships(personId: string, orgId: string) {
  const { results } = await env.DB.prepare(
    `SELECT o.kind, m.role, m.source FROM memberships m JOIN owners o ON o.id = m.owner_id
     WHERE m.person_id = ?1 AND o.org_id = ?2 ORDER BY o.kind`,
  )
    .bind(personId, orgId)
    .all<{ kind: string; role: string; source: string }>();
  return results;
}

async function teamIdOf(org: Org, groupId: string): Promise<string> {
  const team = (await teamOf(org, groupId)).results[0];
  if (!team) throw new Error("no team for that group");
  return team.id;
}

function storeOf(ownerId: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(ownerId));
}

describe("directory groups", () => {
  it("map to teams: created once, renamed, archived with their records kept", async () => {
    const org = await organization();
    const groupId = next("directory_group");
    expect((await deliver("dsync.group.created", group(org, groupId))).status).toBe(200);
    expect((await deliver("dsync.group.created", group(org, groupId))).status).toBe(200);
    let teams = (await teamOf(org, groupId)).results;
    expect(teams.map((team) => [team.name, team.deleted_at])).toEqual([["Ops", null]]);
    const teamId = await teamIdOf(org, groupId);

    await deliver("dsync.group.updated", group(org, groupId, "Operations"));
    teams = (await teamOf(org, groupId)).results;
    expect(teams.map((team) => team.name)).toEqual(["Operations"]);

    const ana = await employee(org, "ana");
    expect((await userAdded(org, ana, groupId)).status).toBe(200);
    expect(
      (await push(org.admin, [change({ collection: "taste_rule", id: "ops-rule" })], teamId)).status,
    ).toBe(200);

    await deliver("dsync.group.deleted", group(org, groupId, "Operations"));
    teams = (await teamOf(org, groupId)).results;
    expect(teams[0]?.deleted_at).not.toBeNull();
    expect(await count("memberships", "owner_id = ?1", teamId)).toBe(0);
    expect((await me(ana)).body.owners.map((owner) => owner.id)).not.toContain(teamId);
    expect(await pull(ana, "", teamId)).toEqual({ status: 404, body: { error: "not_found" } });
    // Archived, not emptied: the company's records stay in the team's store.
    const kept = await storeOf(teamId).pull(0, 10);
    expect("records" in kept ? kept.records.map((record) => record.id) : kept).toEqual(["ops-rule"]);
    expect(await count("audit_events", "action = 'team.archive' AND target_id = ?1", teamId)).toBe(1);
  });
});

describe("directory users", () => {
  it("join a team on user_added and lose it on user_removed", async () => {
    const org = await organization();
    const groupId = next("directory_group");
    const ana = await employee(org, "ana");

    expect(await userAdded(org, ana, groupId)).toEqual({ status: 200, body: { received: true } });
    const teamId = await teamIdOf(org, groupId);
    expect(await memberships(ana.sub, org.id)).toEqual([
      { kind: "org", role: "member", source: "directory" },
      { kind: "person", role: "member", source: "manual" },
      { kind: "team", role: "member", source: "directory" },
    ]);
    const mine = await me(ana);
    expect(mine.body.person.managed_org_id).toBe(org.id);
    expect(mine.body.owners.map((owner) => owner.id)).toEqual(
      expect.arrayContaining([org.ownerId, teamId, ana.ownerId]),
    );
    expect((await pull(ana, "", teamId)).status).toBe(200);

    expect(await userRemoved(org, ana, groupId)).toEqual({ status: 200, body: { received: true } });
    expect(await pull(ana, "", teamId)).toEqual({ status: 404, body: { error: "not_found" } });
    expect((await pull(ana, "", org.ownerId)).status).toBe(200);
  });

  it("asks WorkOS to retry a user it cannot match yet, and writes nothing", async () => {
    const org = await organization();
    const stranger = await person("stranger");
    const before = await directoryRowCount();
    // Same email as nobody in WorkOS, then a WorkOS user outside the organization.
    const nobody = { ...stranger, email: `${stranger.sub}@acme.test` };
    expect(await userAdded(org, nobody, next("directory_group"))).toEqual({
      status: 503,
      body: { error: "person_unknown" },
    });
    fake.addUser(stranger.sub, nobody.email);
    expect((await userAdded(org, nobody, next("directory_group"))).status).toBe(503);
    expect(await directoryRowCount()).toBe(before);
  });

  it("offboarding ends Factory access at once: no decision answers and no evidence links", async () => {
    const org = await organization();
    const ana = await employee(org, "ana");
    await userAdded(org, ana, next("directory_group"));
    const asAdmin = { token: org.admin.token, device: org.admin.device };
    const cards = ["dec_one", "dec_two"].map((id) => ({
      id,
      run_id: "run_offboard",
      kind: "release",
      question: "Ship it?",
      options: ["approve", "reject"],
      required_approvers: [],
      codeowners: [],
      created_at: new Date(Date.now() - 60_000).toISOString(),
    }));
    const synced = await callJson(`/v1/owners/${org.ownerId}/factory/sync`, {
      method: "POST",
      ...asAdmin,
      body: { runs: [{ id: "run_offboard", title: "Ship", stage: "build", overlay: "running", spent_cents: 0 }], decisions: cards },
    });
    expect(synced.status).toBe(200);
    const bytes = new TextEncoder().encode("exit: 0\n");
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const uploaded = await worker.fetch(
      new Request(`https://cloud.test/v1/owners/${org.ownerId}/evidence/${digest}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${org.admin.token}`,
          "x-bridge-device": org.admin.device,
          "content-type": "text/plain",
          "x-bridge-evidence-kind": "log",
        },
        body: bytes,
      }),
      env,
    );
    expect(uploaded.status).toBe(201);
    const act = (who: Person, id: string, verb: string, body: Record<string, unknown> = {}) =>
      callJson<{ error?: string }>(`/v1/owners/${org.ownerId}/factory/decisions/${id}/${verb}`, {
        method: "POST",
        token: who.token,
        device: who.device,
        body,
      });
    const link = (who: Person) =>
      callJson<{ error?: string }>(`/v1/owners/${org.ownerId}/evidence/${digest}/link`, {
        method: "POST",
        token: who.token,
        device: who.device,
      });
    // While employed, Ana answers and opens evidence.
    expect((await act(ana, "dec_one", "resolve", { answer: "approve" })).status).toBe(200);
    expect((await link(ana)).status).toBe(200);

    await deliver("dsync.user.updated", directoryUser(org, ana.email, "inactive"));

    // Her old device and session are revoked; in a new session she is outside the owner.
    expect((await act(ana, "dec_two", "resolve", { answer: "approve" })).status).toBe(401);
    expect((await link(ana)).status).toBe(401);
    const again = { ...(await signIn(key, ana.sub, `${next("device")}_mac`, next("session"))), sub: ana.sub };
    const until = new Date(Date.now() + 3_600_000).toISOString();
    for (const [verb, body] of [["resolve", { answer: "approve" }], ["snooze", { until }], ["escalate", {}]] as const) {
      expect(await act(again, "dec_two", verb, body), verb).toEqual({ status: 404, body: { error: "not_found" } });
    }
    expect(await link(again)).toEqual({ status: 404, body: { error: "not_found" } });
    const open = await env.DB.prepare("SELECT answer FROM factory_decisions WHERE id = ?1").bind("dec_two").first<{ answer: string | null }>();
    expect(open?.answer ?? null).toBeNull();
  });

  it("offboard a managed person: memberships, devices and their own cloud copy go", async () => {
    const org = await organization();
    const groupId = next("directory_group");
    const ana = await employee(org, "ana");
    expect(await push(ana, [change({ id: "theme" })])).toMatchObject({ status: 200 });
    await userAdded(org, ana, groupId);
    // Their own space is inside the company now, and still not the admin's.
    expect(
      (await env.DB.prepare("SELECT org_id FROM owners WHERE id = ?1").bind(ana.ownerId).first())?.org_id,
    ).toBe(org.id);
    expect(await pull(org.admin, "", ana.ownerId)).toEqual({ status: 404, body: { error: "not_found" } });
    expect(
      (await callJson(`/v1/owners/${ana.ownerId}/members`, { token: org.admin.token, device: org.admin.device }))
        .status,
    ).toBe(404);

    expect(
      await deliver("dsync.user.updated", directoryUser(org, ana.email, "inactive")),
    ).toEqual({ status: 200, body: { received: true } });

    expect(await memberships(ana.sub, org.id)).toEqual([]);
    expect(await count("devices", "person_id = ?1 AND revoked_at IS NULL", ana.sub)).toBe(0);
    expect(
      (await env.DB.prepare("SELECT deleted_at FROM owners WHERE id = ?1").bind(ana.ownerId).first())?.deleted_at,
    ).not.toBeNull();
    expect(
      (await env.DB.prepare("SELECT managed_org_id FROM persons WHERE id = ?1").bind(ana.sub).first())
        ?.managed_org_id,
    ).toBeNull();
    expect(await storeOf(ana.ownerId).pull(0, 10)).toEqual({ gone: true });
    expect(await me(ana)).toEqual({ status: 401, body: { error: "device_revoked" } });
    for (const action of ["person.offboard", "owner.delete", "device.revoke"]) {
      expect(await count("audit_events", "org_id = ?1 AND action = ?2", org.id, action), action).toBeGreaterThan(0);
    }
  });

  it("offboard a guest without touching their own owner or devices", async () => {
    const org = await organization();
    const guest = await person("guest");
    const email = `${guest.sub}@gmail.test`;
    fake.addUser(guest.sub, email);
    await env.DB.prepare(
      "INSERT INTO memberships (owner_id, person_id, role, source, created_at) VALUES (?1, ?2, 'member', 'manual', ?3)",
    )
      .bind(org.ownerId, guest.sub, new Date().toISOString())
      .run();
    expect(await push(guest, [change({ id: "guest-theme" })])).toMatchObject({ status: 200 });

    await deliver("dsync.user.deleted", directoryUser(org, email, "inactive"));

    expect(await memberships(guest.sub, org.id)).toEqual([]);
    const own = await me(guest);
    expect(own.status).toBe(200);
    expect(own.body.owners.map((owner) => [owner.id, owner.org_id])).toEqual([[guest.ownerId, null]]);
    expect((await pull(guest)).body).toMatchObject({ records: [{ id: "guest-theme" }] });
  });

  it("follow AuthKit membership events: managed when active, offboarded when inactive or deleted", async () => {
    const org = await organization();
    const ana = await person("ana");
    const ben = await person("ben");
    for (const who of [ana, ben]) {
      await deliver("organization_membership.created", {
        object: "organization_membership",
        id: next("om"),
        user_id: who.sub,
        organization_id: org.workosId,
        status: "active",
        directory_managed: true,
      });
      expect(await memberships(who.sub, org.id)).toEqual([
        { kind: "org", role: "member", source: "directory" },
        { kind: "person", role: "member", source: "manual" },
      ]);
    }
    await deliver("organization_membership.updated", {
      id: next("om"),
      user_id: ana.sub,
      organization_id: org.workosId,
      status: "inactive",
      directory_managed: true,
    });
    await deliver("organization_membership.deleted", {
      id: next("om"),
      user_id: ben.sub,
      organization_id: org.workosId,
      status: "active",
    });
    expect(await memberships(ana.sub, org.id)).toEqual([]);
    expect(await memberships(ben.sub, org.id)).toEqual([]);
    expect(await count("devices", "person_id IN (?1, ?2) AND revoked_at IS NULL", ana.sub, ben.sub)).toBe(0);
  });

  it("make a person managed when they sign in through the organization's SSO", async () => {
    const acme = await organization();
    const globex = await organization();
    const ana = await person("ana");
    const sso = (org: Org, who: Person) =>
      deliver("authentication.sso_succeeded", {
        type: "sso",
        status: "succeeded",
        user_id: who.sub,
        email: `${who.sub}@acme.test`,
        sso: { connection_id: "conn_test", organization_id: org.workosId, session_id: "session_x" },
      });

    expect(await sso(acme, ana)).toEqual({ status: 200, body: { received: true } });
    const mine = await me(ana);
    expect(mine.body.person.managed_org_id).toBe(acme.id);
    expect(mine.body.owners.find((owner) => owner.kind === "person")?.org_id).toBe(acme.id);

    // Already managed by Acme: Globex's SSO does not take them over.
    await sso(globex, ana);
    expect((await me(ana)).body.person.managed_org_id).toBe(acme.id);
    expect(
      (await env.DB.prepare("SELECT org_id FROM owners WHERE id = ?1").bind(ana.ownerId).first())?.org_id,
    ).toBe(acme.id);

    // Someone managed before their first Bridge call gets their own space inside the company.
    const cy = "user_first_call_" + next("cy");
    await sso(acme, { sub: cy } as Person);
    const first = await me(await signIn(key, cy, `${next("device")}_mac`).then((s) => ({ ...s, sub: cy })));
    expect(first.body.owners.find((owner) => owner.kind === "person")?.org_id).toBe(acme.id);
  });

  it("ignore an older event that arrives after a newer one", async () => {
    const org = await organization();
    const groupId = next("directory_group");
    const ana = await employee(org, "ana");
    await userAdded(org, ana, groupId, at(30));
    const teamId = await teamIdOf(org, groupId);

    // Removed at -10, then a late add from -20: stays removed.
    await userRemoved(org, ana, groupId, at(10));
    expect(await userAdded(org, ana, groupId, at(20))).toEqual({ status: 200, body: { received: true } });
    expect(await count("memberships", "owner_id = ?1 AND person_id = ?2", teamId, ana.sub)).toBe(0);

    // Offboarded at -5, then a late add to another group from -8: stays out.
    await deliver("dsync.user.deleted", directoryUser(org, ana.email, "inactive"), { createdAt: at(5) });
    fake.addMembership(ana.sub, org.workosId);
    await userAdded(org, ana, next("directory_group"), at(8));
    expect(await memberships(ana.sub, org.id)).toEqual([]);

    // A newer group removal never hides an older offboarding.
    const ben = await employee(org, "ben");
    await userAdded(org, ben, groupId, at(30));
    await userRemoved(org, ben, groupId, at(2));
    await deliver("dsync.user.updated", directoryUser(org, ben.email, "suspended"), { createdAt: at(4) });
    expect(await memberships(ben.sub, org.id)).toEqual([]);
  });
});

// ---------------------------------------------------------------- admin

describe("Admin Portal link", () => {
  it("gives org owners and admins a link for their IT team, and no one else", async () => {
    const org = await organization();
    const path = `/v1/organizations/${org.id}/admin_portal`;
    const ask = (who: Person, body: unknown) =>
      callJson<Record<string, unknown>>(path, { method: "POST", token: who.token, device: who.device, body });

    const answer = await ask(org.admin, { intent: "sso" });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ link: expect.stringMatching(/^https:\/\/setup\.workos\.test\//), expires_in_seconds: 300 });
    expect(fake.portalRequests.at(-1)).toEqual({ organization: org.workosId, intent: "sso" });
    for (const intent of ["dsync", "domain_verification"]) {
      expect((await ask(org.admin, { intent })).status, intent).toBe(200);
    }

    const audit = await env.DB.prepare(
      "SELECT detail FROM audit_events WHERE org_id = ?1 AND action = 'admin_portal.link' ORDER BY at",
    )
      .bind(org.id)
      .all<{ detail: string }>();
    expect(audit.results.map((row) => JSON.parse(row.detail))).toEqual([
      { intent: "sso" },
      { intent: "dsync" },
      { intent: "domain_verification" },
    ]);

    for (const body of [{ intent: "audit_logs" }, { intent: "sso", extra: 1 }, {}]) {
      expect((await ask(org.admin, body)).status, JSON.stringify(body)).toBe(400);
    }

    const ana = await employee(org, "ana");
    await userAdded(org, ana, next("directory_group"));
    expect(await ask(ana, { intent: "sso" })).toEqual({ status: 403, body: { error: "role_required" } });
    const outsider = await person("outsider");
    expect(await ask(outsider, { intent: "sso" })).toEqual({ status: 404, body: { error: "not_found" } });

    fake.failNext = true;
    const failed = await ask(org.admin, { intent: "sso" });
    expect(failed).toEqual({ status: 502, body: { error: "workos_error" } });
    expect(JSON.stringify(failed.body)).not.toContain("secret upstream");
  });
});

const as = (who: Person) => ({ token: who.token, device: who.device });

describe("hand edits to what the directory owns", () => {
  it("are refused with directory_managed and change nothing", async () => {
    const org = await organization();
    const groupId = next("directory_group");
    const ana = await employee(org, "ana");
    await userAdded(org, ana, groupId);
    const teamId = await teamIdOf(org, groupId);
    const admin = org.admin;
    const before = await directoryRowCount();

    const refusals = [
      await callJson(`/v1/owners/${teamId}/members/${ana.sub}`, { method: "PATCH", ...as(admin), body: { role: "team_admin" } }),
      await callJson(`/v1/owners/${teamId}/members/${ana.sub}`, { method: "DELETE", ...as(admin) }),
      await callJson(`/v1/owners/${org.ownerId}/members/${ana.sub}`, { method: "PATCH", ...as(admin), body: { role: "org_admin" } }),
      await callJson(`/v1/owners/${org.ownerId}/members/${ana.sub}`, { method: "DELETE", ...as(admin) }),
      await callJson(`/v1/owners/${teamId}/leave`, { method: "POST", ...as(ana) }),
      await callJson(`/v1/owners/${org.ownerId}/leave`, { method: "POST", ...as(ana) }),
      await callJson(`/v1/organizations/${org.id}/teams/${teamId}`, { method: "PATCH", ...as(admin), body: { name: "Renamed" } }),
      await callJson(`/v1/organizations/${org.id}/teams/${teamId}?cascade=true`, { method: "DELETE", ...as(admin) }),
      await callJson(`/v1/organizations/${org.id}/teams`, {
        method: "POST",
        ...as(admin),
        body: { name: "Child", parent_owner_id: teamId },
      }),
      await callJson(`/v1/organizations/${org.id}/invitations`, {
        method: "POST",
        ...as(admin),
        body: { email: "new@acme.test", team_owner_id: teamId },
      }),
    ];
    for (const [index, answer] of refusals.entries()) {
      expect(answer.status, String(index)).toBe(409);
      expect(answer.body, String(index)).toMatchObject({ error: "directory_managed" });
    }
    expect(await directoryRowCount()).toBe(before);
  });

  it("leave a manual membership in a hand-made team editable", async () => {
    const org = await organization();
    const team = await callJson<{ team: { id: string } }>(`/v1/organizations/${org.id}/teams`, {
      method: "POST",
      token: org.admin.token,
      device: org.admin.device,
      body: { name: "Hand made" },
    });
    expect(team.status).toBe(201);
    const renamed = await callJson(`/v1/organizations/${org.id}/teams/${team.body.team.id}`, {
      method: "PATCH",
      token: org.admin.token,
      device: org.admin.device,
      body: { name: "Still hand made" },
    });
    expect(renamed.status).toBe(200);
  });
});
