/**
 * Slice O3: organization policy, locked rules, and the audit log (read,
 * filter, page, export), plus the guarantees that keep the log honest: a fixed
 * list of actions and no path that edits or deletes a row.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_ACTIONS, csvCell } from "../src/audit";
import { addMembership, createTeam } from "../src/directory";
import { call, callJson, change, FakeWorkOS, makeKey, pull, push, signIn, type SignedIn, type SigningKey } from "./helpers";
import README from "../README.md?raw";
import { WorkosDirectoryFake } from "./workos-fake";

// Vite inlines these at build time, so the scans below read the shipped source.
const SOURCES = import.meta.glob("../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

let key: SigningKey;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;
const now = () => new Date().toISOString();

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
  owner: Person;
  admin: Person;
  teamAdmin: Person;
  member: Person;
  teamId: string;
}

/** An organization with an owner, an org admin, a team admin and a member. */
async function organization(): Promise<Org> {
  const owner = await person("owner");
  const created = await callJson<{ organization: { id: string }; owner: { id: string } }>("/v1/organizations", {
    method: "POST",
    token: owner.token,
    device: owner.device,
    body: { name: "Acme" },
  });
  expect(created.status).toBe(201);
  const id = created.body.organization.id;
  const ownerId = created.body.owner.id;
  const actor = { personId: owner.sub, deviceId: owner.device };
  const teamId = await createTeam(env.DB, { orgId: id, parentOwnerId: ownerId, name: "Platform" }, actor, now());
  if (!teamId) throw new Error("no team");
  const admin = await person("admin");
  const teamAdmin = await person("teamadmin");
  const member = await person("member");
  for (const [who, role] of [
    [admin, "org_admin"],
    [teamAdmin, "member"],
    [member, "member"],
  ] as const) {
    await addMembership(env.DB, { ownerId, personId: who.sub, role, source: "manual" }, actor, now());
  }
  await addMembership(env.DB, { ownerId: teamId, personId: teamAdmin.sub, role: "team_admin", source: "manual" }, actor, now());
  return { id, ownerId, owner, admin, teamAdmin, member, teamId };
}

interface AuditPage {
  events: {
    id: string;
    at: string;
    action: string;
    actor_person_id: string | null;
    target_id: string | null;
    detail: Record<string, unknown>;
  }[];
  next_after: string | null;
}

function readLog(org: Org, who: Person, query = "") {
  return callJson<AuditPage>(`/v1/organizations/${org.id}/audit${query}`, { token: who.token, device: who.device });
}

/** Write `n` audit rows straight to D1, one millisecond apart, oldest first. */
async function seed(orgId: string, n: number, base = Date.parse("2026-01-01T00:00:00Z"), action = "records.push") {
  const statements = [];
  for (let i = 0; i < n; i += 1) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO audit_events (id, org_id, actor_person_id, actor_device_id, action, target_kind, target_id, detail, at)
         VALUES (?1, ?2, 'seed_person', 'seed_device', ?3, 'owner', 'own_seed', ?4, ?5)`,
      ).bind(`aud_seed_${orgId.slice(-8)}_${i.toString().padStart(6, "0")}`, orgId, action, `{"n":${i}}`, new Date(base + i).toISOString()),
    );
  }
  for (let i = 0; i < statements.length; i += 500) await env.DB.batch(statements.slice(i, i + 500));
}

beforeAll(async () => {
  key = await makeKey("kid-policy-audit");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("audit log", () => {
  it("is read by the org owner and org admin only; a team admin, a member and an outsider get 404", async () => {
    const org = await organization();
    const outsider = await person("outsider");
    for (const who of [org.owner, org.admin]) {
      const page = await readLog(org, who);
      expect(page.status).toBe(200);
      expect(page.body.events.map((event) => event.action)).toContain("organization.create");
    }
    for (const who of [org.teamAdmin, org.member, outsider]) {
      expect((await readLog(org, who)).status).toBe(404);
      const exported = await call(`/v1/organizations/${org.id}/audit/export`, { token: who.token, device: who.device });
      expect(exported.status).toBe(404);
    }
  });

  it("filters by actor, action and time, refuses a bad filter, and pages every row once, newest first", async () => {
    const org = await organization();
    await seed(org.id, 120);
    const all: string[] = [];
    let after: string | null = null;
    do {
      const page: { status: number; body: AuditPage } = await readLog(
        org,
        org.admin,
        `?actor=seed_person&limit=50${after ? `&after=${after}` : ""}`,
      );
      expect(page.status).toBe(200);
      all.push(...page.body.events.map((event) => event.id));
      after = page.body.next_after;
    } while (after);
    expect(all).toHaveLength(120);
    expect(new Set(all).size).toBe(120);
    expect(all[0]).toMatch(/_000119$/);
    expect(all.at(-1)).toMatch(/_000000$/);

    const window = await readLog(org, org.owner, "?from=2026-01-01T00:00:00.010Z&to=2026-01-01T00:00:00.020Z");
    expect(window.body.events.map((event) => event.detail.n)).toEqual([19, 18, 17, 16, 15, 14, 13, 12, 11, 10]);

    const whole = await readLog(org, org.owner, "?actor=seed_person&limit=200&from=2026-01-01T00:00:00Z&to=2026-01-01T00:00:01Z");
    expect(whole.body.events).toHaveLength(120);

    const created = await readLog(org, org.owner, "?action=organization.create");
    expect(created.body.events).toHaveLength(1);
    expect(created.body.events[0]?.actor_person_id).toBe(org.owner.sub);

    for (const bad of [
      "?action=records.delete",
      "?actor=a%20b",
      "?from=yesterday",
      "?from=2026-02-31T00:00:00Z",
      "?limit=0",
      "?limit=201",
      "?after=nope",
      `?after=${btoa("2026-02-31T00:00:00.000Z|aud_0123456789").replace(/=+$/, "")}`,
      "?extra=1",
    ]) {
      expect((await readLog(org, org.owner, bad)).status, bad).toBe(400);
    }
    expect((await readLog(org, org.owner, "?actor=user-with-hyphen.1")).status).toBe(200);
  });

  it("exports 10,000 rows as JSON Lines and CSV, streamed, newest first, and audits each export", async () => {
    const org = await organization();
    await seed(org.id, 10_000);
    const before = (await readLog(org, org.owner, "?action=audit.export")).body.events.length;

    const jsonl = await call(`/v1/organizations/${org.id}/audit/export?format=jsonl&actor=seed_person`, {
      token: org.admin.token,
      device: org.admin.device,
    });
    expect(jsonl.status).toBe(200);
    expect(jsonl.headers.get("content-type")).toContain("application/x-ndjson");
    expect(jsonl.headers.get("content-disposition")).toContain("attachment");
    const reader = jsonl.body?.getReader();
    if (!reader) throw new Error("no body");
    let chunks = 0;
    let text = "";
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks += 1;
      text += decoder.decode(value, { stream: true });
    }
    expect(chunks).toBeGreaterThan(1);
    const lines = text.trim().split("\n").map((line) => JSON.parse(line) as { id: string; at: string; detail: { n: number } });
    expect(lines).toHaveLength(10_000);
    expect(lines[0]?.detail.n).toBe(9999);
    expect(lines.at(-1)?.detail.n).toBe(0);
    for (let i = 1; i < lines.length; i += 1) {
      const [newer, older] = [lines[i - 1], lines[i]];
      if (!newer || !older) throw new Error("gap");
      expect(newer.at > older.at || (newer.at === older.at && newer.id > older.id)).toBe(true);
    }

    const csv = await call(`/v1/organizations/${org.id}/audit/export?format=csv`, {
      token: org.owner.token,
      device: org.owner.device,
    });
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const rows = (await csv.text()).trim().split("\r\n");
    expect(rows[0]).toBe("id,at,action,actor_person_id,actor_device_id,target_kind,target_id,detail");
    // Every seeded row, the org's own rows, and both exports (this one first, newest).
    expect(rows.length).toBeGreaterThan(10_001);
    expect(rows[1]).toContain(",audit.export,");
    expect(rows.find((row) => row.includes("_009999"))).toContain('"{""n"":9999}"');

    const exports = (await readLog(org, org.owner, "?action=audit.export")).body.events;
    expect(exports).toHaveLength(before + 2);
    expect(exports.map((event) => event.detail.format)).toEqual(["csv", "jsonl"]);
    expect(exports[1]?.detail.filters).toEqual({ actor: "seed_person" });

    expect((await call(`/v1/organizations/${org.id}/audit/export?format=xml`, { token: org.owner.token, device: org.owner.device })).status).toBe(400);
  });

  it("quotes CSV cells and keeps a spreadsheet from reading one as a formula", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('say "hi", then go')).toBe('"say ""hi"", then go"');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    for (const risky of ["=SUM(A1)", "+1", "-1", "@cmd", "\t=1+1", " =HYPERLINK(1)"]) {
      expect(csvCell(risky)).toBe(`'${risky}`);
    }
    expect(csvCell("\r=1+1")).toBe(`"'\r=1+1"`);
  });

  it("writes only actions on the documented list, and every listed action is documented", () => {
    const listed = new Set<string>(AUDIT_ACTIONS);
    const written = new Set<string>();
    for (const [file, source] of Object.entries(SOURCES)) {
      if (file.endsWith("/audit.ts")) {
        // The list itself; its own export row is checked below.
        written.add("audit.export");
        continue;
      }
      // SQL literals in statements that insert into audit_events.
      for (const statement of source.split(/`/).filter((text) => /INSERT INTO audit_events/.test(text))) {
        for (const match of statement.matchAll(/'([a-z_]+\.[a-z_]+)'/g)) written.add(match[1] as string);
      }
      // Actions handed to the audit helpers or queued by the record store.
      for (const match of source.matchAll(/action:\s*([^,\n}]+)/g)) {
        for (const literal of (match[1] as string).matchAll(/"([a-z_]+\.[a-z_]+)"/g)) written.add(literal[1] as string);
      }
      // Actions picked in a helper call: auditEach(..., "x.y", ...), audit("x.y"), and the like.
      for (const match of source.matchAll(/audit\w*\([^)]*?"([a-z_]+\.[a-z_]+)"/g)) written.add(match[1] as string);
    }
    expect(written.size).toBeGreaterThan(15);
    for (const action of written) expect(listed.has(action), `${action} is written but not on AUDIT_ACTIONS`).toBe(true);
    for (const action of AUDIT_ACTIONS) expect(README, `${action} is not in cloud/README.md`).toContain(`\`${action}\``);
  });

  it("has no code path that updates or deletes an audit row", () => {
    for (const [file, source] of Object.entries(SOURCES)) {
      expect(source, file).not.toMatch(/UPDATE\s+audit_events/i);
      expect(source, file).not.toMatch(/DELETE\s+FROM\s+audit_events/i);
      expect(source, file).not.toMatch(/REPLACE\s+INTO\s+audit_events/i);
    }
    expect(Object.keys(SOURCES).length).toBeGreaterThan(10);
  });
});

interface PolicyView {
  version: 1;
  collections_allowed: string[] | null;
  about_me_memory: "allowed" | "off";
  personal_sync: "allowed" | "off";
  share_needs_team_admin: boolean;
  telemetry_level: number;
  telemetry_scope: { repositories: string[] | null };
  telemetry_member_visibility: string;
  telemetry_content_readers: string;
  telemetry_retention_days: number;
  telemetry_self_delete: boolean;
  artifacts: "on" | "off";
  artifact_audiences: string[];
  artifact_people_outside_org: boolean;
  artifact_agent_publish: string;
  artifact_agent_comments: string;
  artifact_retention_days_private: number | null;
  artifact_retention_days_shared: number | null;
  [cloud: `cloud_${string}`]: unknown;
}

const DEFAULT_POLICY: PolicyView = {
  version: 1,
  collections_allowed: null,
  about_me_memory: "allowed",
  personal_sync: "allowed",
  share_needs_team_admin: false,
  telemetry_level: 0,
  telemetry_scope: { repositories: null },
  // What a new organization starts with; an absent key reads as "own".
  telemetry_member_visibility: "org_totals",
  telemetry_content_readers: "org_admins",
  telemetry_retention_days: 180,
  telemetry_self_delete: false,
  artifacts: "on",
  artifact_audiences: ["people", "team", "organization"],
  artifact_people_outside_org: false,
  artifact_agent_publish: "ask",
  artifact_agent_comments: "owner_approve",
  artifact_retention_days_private: null,
  artifact_retention_days_shared: null,
  cloud_use: "everyone",
  cloud_use_teams: [],
  cloud_setup: "everyone",
  cloud_keys: "everyone",
  cloud_sites: "everyone",
  cloud_groups: "everyone",
  cloud_large_computers: "everyone",
  cloud_personal_keys: "on",
  cloud_blocked_sites: [],
};

/** What a `policy.update` row holds: the policy without its telemetry keys. */
function syncPart(policy: PolicyView): Record<string, unknown> {
  return Object.fromEntries(Object.entries(policy).filter(([name]) => !name.startsWith("telemetry_")));
}

function readPolicy(org: Org, who: Person) {
  return callJson<{ policy: PolicyView }>(`/v1/organizations/${org.id}/policy`, { token: who.token, device: who.device });
}

function writePolicy(org: Org, who: Person, body: unknown) {
  return callJson<{ policy: PolicyView; error?: string }>(`/v1/organizations/${org.id}/policy`, {
    method: "PATCH",
    token: who.token,
    device: who.device,
    body,
  });
}

async function storedPolicy(orgId: string): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare("SELECT policy FROM organizations WHERE id = ?1").bind(orgId).first<{ policy: string }>();
  return JSON.parse(row?.policy ?? "{}") as Record<string, unknown>;
}

describe("policy", () => {
  it("policy_read_defaults_and_roles: any member reads the defaults; anyone else gets 404", async () => {
    const org = await organization();
    for (const who of [org.owner, org.admin, org.teamAdmin, org.member]) {
      const read = await readPolicy(org, who);
      expect(read.status).toBe(200);
      expect(read.body.policy).toEqual(DEFAULT_POLICY);
    }
    const outsider = await person("outsider");
    expect((await readPolicy(org, outsider)).status).toBe(404);
    const malformed = await call("/v1/organizations/org_nope/policy", { token: org.owner.token, device: org.owner.device });
    expect(malformed.status).toBe(404);
  });

  it("policy_write_validates_and_audits", async () => {
    const org = await organization();
    // Internal keys a policy write must leave alone.
    await env.DB.prepare(
      `UPDATE organizations SET policy = json_set(policy,
         '$.pending_invites', json(?2), '$.team_share_approval', json(?3)) WHERE id = ?1`,
    )
      .bind(org.id, JSON.stringify([{ invitation_id: "inv_keep", email: "keep@example.net" }]), JSON.stringify({ [org.teamId]: true }))
      .run();

    const tooMany = Array.from({ length: 33 }, (_, i) => `c${i.toString().padStart(2, "0")}`);
    for (const bad of [
      { nope: 1 },
      { collections_allowed: "memory" },
      { collections_allowed: ["Memory"] },
      { collections_allowed: [1] },
      { collections_allowed: ["memory", "memory"] },
      { collections_allowed: tooMany },
      { personal_sync: "on" },
      { about_me_memory: false },
      { share_needs_team_admin: "yes" },
      { version: 2 },
      [],
    ]) {
      expect((await writePolicy(org, org.owner, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    for (const who of [org.member, org.teamAdmin]) {
      const refused = await writePolicy(org, who, { personal_sync: "off" });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe("role_required");
    }
    expect((await writePolicy(org, await person("outsider"), { personal_sync: "off" })).status).toBe(404);

    const first = await writePolicy(org, org.owner, { collections_allowed: ["taste_rule", "settings"], personal_sync: "off" });
    expect(first.status).toBe(200);
    expect(first.body.policy).toEqual({ ...DEFAULT_POLICY, collections_allowed: ["settings", "taste_rule"], personal_sync: "off" });
    const second = await writePolicy(org, org.admin, { about_me_memory: "off" });
    expect(second.body.policy.about_me_memory).toBe("off");
    expect(second.body.policy.personal_sync).toBe("off");
    // Unchanged, and the same set in another order: no row.
    expect((await writePolicy(org, org.admin, { about_me_memory: "off" })).status).toBe(200);
    expect((await writePolicy(org, org.admin, { collections_allowed: ["taste_rule", "settings"] })).status).toBe(200);
    expect((await writePolicy(org, org.admin, {})).body.policy).toEqual(second.body.policy);

    const rows = (await readLog(org, org.owner, "?action=policy.update")).body.events;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.actor_person_id).toBe(org.admin.sub);
    expect(rows[0]?.detail).toEqual({ before: syncPart(first.body.policy), after: syncPart(second.body.policy) });
    expect(rows[1]?.actor_person_id).toBe(org.owner.sub);
    expect(rows[1]?.detail).toEqual({ before: syncPart(DEFAULT_POLICY), after: syncPart(first.body.policy) });

    const raw = await storedPolicy(org.id);
    expect(raw.pending_invites).toEqual([{ invitation_id: "inv_keep", email: "keep@example.net" }]);
    expect(raw.team_share_approval).toEqual({ [org.teamId]: true });
    expect((await readPolicy(org, org.member)).body.policy).toEqual(second.body.policy);
    expect(JSON.stringify((await readPolicy(org, org.member)).body)).not.toMatch(/pending_invites|team_share_approval|inv_keep/);
  });

  it("an agent's approved change is audited as the person, stamped via bridge-org and the chat (#1554)", async () => {
    const org = await organization();
    const write = (headers: Record<string, string>, body: unknown) =>
      callJson<{ policy: Record<string, unknown> }>(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: org.admin.token, device: org.admin.device, headers, body });
    const bads: Record<string, string>[] = [{ "x-bridge-via": "someone-else", "x-bridge-chat": "chat-1" }, { "x-bridge-via": "bridge-org" }, { "x-bridge-via": "bridge-org", "x-bridge-chat": "no spaces" }, { "x-bridge-chat": "chat-1" }];
    for (const bad of bads) {
      expect((await write(bad, { personal_sync: "off" })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await readLog(org, org.owner, "?action=policy.update")).body.events).toHaveLength(0);
    const stamped = await write({ "x-bridge-via": "bridge-org", "x-bridge-chat": "chat-0123" }, { personal_sync: "off" });
    expect(stamped.status).toBe(200);
    const [row] = (await readLog(org, org.owner, "?action=policy.update")).body.events;
    expect(row?.actor_person_id).toBe(org.admin.sub);
    expect(row?.detail).toMatchObject({ via: "bridge-org", chat_id: "chat-0123" });
    // A person's own change carries no stamp.
    expect((await write({}, { about_me_memory: "off" })).status).toBe(200);
    const [own] = (await readLog(org, org.owner, "?action=policy.update")).body.events;
    expect(own?.detail).not.toHaveProperty("via");
  });

  it("refuses a policy PATCH when x-bridge-if-policy no longer matches", async () => {
    const org = await organization();
    const patch = (who: typeof org.admin, body: unknown, headers: Record<string, string> = {}) =>
      callJson<{ policy?: PolicyView; error?: string }>(`/v1/organizations/${org.id}/policy`, {
        method: "PATCH",
        token: who.token,
        device: who.device,
        headers,
        body,
      });

    // Approval read saw telemetry_level 0; a second admin saved 1; stamped PATCH for 2 must not overwrite 1.
    expect((await readPolicy(org, org.admin)).body.policy.telemetry_level).toBe(0);
    expect((await patch(org.owner, { telemetry_level: 1 })).status).toBe(200);

    const stale = await patch(
      org.admin,
      { telemetry_level: 2 },
      {
        "x-bridge-via": "bridge-org",
        "x-bridge-chat": "chat-race",
        "x-bridge-if-policy": JSON.stringify({ telemetry_level: 0 }),
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("policy_moved");
    expect((await readPolicy(org, org.owner)).body.policy.telemetry_level).toBe(1);
    expect((await readLog(org, org.owner, "?action=policy.telemetry_changed")).body.events).toHaveLength(1);

    // Even when the target already equals the patch value, a stale precondition is refused.
    const alreadyMoved = await patch(
      org.admin,
      { telemetry_level: 1 },
      { "x-bridge-if-policy": JSON.stringify({ telemetry_level: 0 }) },
    );
    expect(alreadyMoved.status).toBe(409);
    expect(alreadyMoved.body.error).toBe("policy_moved");

    // An unrelated key changing still allows a matching precondition to apply.
    expect((await patch(org.owner, { artifacts: "off" })).status).toBe(200);
    const ok = await patch(
      org.admin,
      { telemetry_level: 2 },
      {
        "x-bridge-via": "bridge-org",
        "x-bridge-chat": "chat-race",
        "x-bridge-if-policy": JSON.stringify({ telemetry_level: 1 }),
      },
    );
    expect(ok.status).toBe(200);
    expect(ok.body.policy?.telemetry_level).toBe(2);
    expect(ok.body.policy?.artifacts).toBe("off");

    // Malformed precondition headers are rejected with 400 and leave the policy intact.
    for (const bad of ["", "not-json", "{}", JSON.stringify({ no_such_key: 1 })]) {
      expect((await patch(org.admin, { telemetry_level: 3 }, { "x-bridge-if-policy": bad })).status, bad).toBe(400);
    }
    expect((await readPolicy(org, org.owner)).body.policy.telemetry_level).toBe(2);
  });

  it("me_carries_policy_on_org_owners", async () => {
    const org = await organization();
    type MeOwner = { id: string; kind: string; policy?: PolicyView };
    const me = async () =>
      (await callJson<{ owners: MeOwner[] }>("/v1/me", { token: org.teamAdmin.token, device: org.teamAdmin.device })).body.owners;
    const before = await me();
    expect(before.find((owner) => owner.id === org.ownerId)?.policy).toEqual(DEFAULT_POLICY);
    await writePolicy(org, org.admin, { collections_allowed: ["taste_rule"] });
    const after = await me();
    expect(after.find((owner) => owner.id === org.ownerId)?.policy?.collections_allowed).toEqual(["taste_rule"]);
    for (const listed of after.filter((owner) => owner.kind !== "org")) expect(listed).not.toHaveProperty("policy");
    expect(after.some((owner) => owner.kind === "team")).toBe(true);
  });

  it("share_needs_team_admin_is_the_team_default: a team without its own setting follows the policy", async () => {
    const org = await organization();
    const teams = () =>
      callJson<{ teams: { id: string; name: string; share_requires_approval: boolean }[] }>(
        `/v1/organizations/${org.id}/teams`,
        { token: org.member.token, device: org.member.device },
      );
    const makeTeam = async (name: string, body: Record<string, unknown>) => {
      const made = await callJson<{ team: { id: string; share_requires_approval: boolean } }>(
        `/v1/organizations/${org.id}/teams`,
        { method: "POST", token: org.admin.token, device: org.admin.device, body: { name, ...body } },
      );
      expect(made.status).toBe(201);
      return made.body.team;
    };
    const open = await makeTeam("Open", { share_requires_approval: false });
    const follows = await makeTeam("Follows", {});
    expect(follows.share_requires_approval).toBe(false);
    const actor = { personId: org.owner.sub, deviceId: org.owner.device };
    for (const teamId of [org.teamId, open.id]) {
      await addMembership(env.DB, { ownerId: teamId, personId: org.member.sub, role: "member", source: "manual" }, actor, now());
    }

    await writePolicy(org, org.admin, { share_needs_team_admin: true });
    const listed = new Map((await teams()).body.teams.map((team) => [team.id, team.share_requires_approval]));
    expect(listed.get(org.teamId)).toBe(true);
    expect(listed.get(follows.id)).toBe(true);
    expect(listed.get(open.id)).toBe(false);
    expect((await makeTeam("Later", {})).share_requires_approval).toBe(true);

    await push(org.member, [
      change({ collection: "taste_rule", id: "tr_share", scope_key: "account", payload: { kind: "prefer", body: "Short tests" } }),
    ]);
    const share = (teamId: string) =>
      callJson<{ error?: string }>(`/v1/owners/${teamId}/records:share`, {
        method: "POST",
        token: org.member.token,
        device: org.member.device,
        body: { collection: "taste_rule", record_id: "tr_share" },
      });
    const blocked = await share(org.teamId);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toBe("approval_required");
    expect((await share(open.id)).status).toBe(201);

    // A team's own false outranks the default.
    const patched = await callJson(`/v1/organizations/${org.id}/teams/${org.teamId}`, {
      method: "PATCH",
      token: org.teamAdmin.token,
      device: org.teamAdmin.device,
      body: { share_requires_approval: false },
    });
    expect(patched.status).toBe(200);
    expect((await teams()).body.teams.find((team) => team.id === org.teamId)?.share_requires_approval).toBe(false);
    expect((await share(org.teamId)).status).toBe(201);
  });
});

/** Make `who` managed by `org`, as an SSO sign-in or the directory would: their own owner moves inside it. */
async function manage(org: Org, who: Person) {
  await env.DB.batch([
    env.DB.prepare("UPDATE persons SET managed_org_id = ?2 WHERE id = ?1").bind(who.sub, org.id),
    env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1 AND kind = 'person'").bind(who.ownerId, org.id),
  ]);
}

const rule = (id: string) =>
  change({ collection: "taste_rule", id, scope_key: "account", payload: { kind: "prefer", body: `Rule ${id}` } });
const memory = (id: string) => change({ collection: "memory", id, scope_key: "account", payload: { text: `Note ${id}` } });
const outcome = (result: Record<string, unknown> | undefined) => result?.reason ?? result?.status;

describe("policy enforcement", () => {
  it("collections_allowed_refuses_pushes_and_shares", async () => {
    const org = await organization();
    await manage(org, org.member);
    const guest = org.teamAdmin;
    expect((await writePolicy(org, org.owner, { collections_allowed: ["taste_rule", "settings"] })).status).toBe(200);

    const team = await push(guest, [memory("m1"), rule("t1"), memory("m2"), change({ collection: "BAD", id: "x" })], org.teamId);
    expect(team.status).toBe(200);
    expect(team.body.results.map(outcome)).toEqual([
      "policy_collections_allowed",
      "applied",
      "policy_collections_allowed",
      "invalid_collection",
    ]);
    expect(team.body.results.map((result) => result.id)).toEqual(["m1", "t1", "m2", "x"]);
    const own = await push(org.member, [rule("t2"), memory("m3")]);
    expect(own.body.results.map(outcome)).toEqual(["applied", "policy_collections_allowed"]);
    expect((await push(org.admin, [memory("m4")], org.ownerId)).body.results.map(outcome)).toEqual([
      "policy_collections_allowed",
    ]);
    // Only refusals: the store is never asked, the answer still comes back.
    expect((await push(org.member, [memory("m5")])).body.results.map(outcome)).toEqual(["policy_collections_allowed"]);
    // A guest's own owner sits outside the organization.
    expect((await push(guest, [memory("m6")])).body.results.map(outcome)).toEqual(["applied"]);

    const teamRecords = (await pull(guest, "", org.teamId)).body.records.map((record) => record.id);
    expect(teamRecords).toEqual(["t1"]);
    const pushed = (await readLog(org, org.owner, "?action=records.push")).body.events;
    expect(pushed.map((event) => event.detail)).toEqual(
      expect.arrayContaining([{ changes: [{ collection: "taste_rule", id: "t1", rev: 1, deleted: false }] }]),
    );

    const share = (collection: string, recordId: string) =>
      callJson<{ error?: string }>(`/v1/owners/${org.teamId}/records:share`, {
        method: "POST",
        token: guest.token,
        device: guest.device,
        body: { collection, record_id: recordId },
      });
    const refused = await share("memory", "m6");
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe("policy_collections_allowed");
    await push(guest, [rule("t3")]);
    expect((await share("taste_rule", "t3")).status).toBe(201);
  });

  it("personal_sync_off_refuses_managed_owner_only", async () => {
    const org = await organization();
    await manage(org, org.member);
    await addMembership(
      env.DB,
      { ownerId: org.teamId, personId: org.member.sub, role: "member", source: "manual" },
      { personId: org.owner.sub, deviceId: org.owner.device },
      now(),
    );
    expect((await push(org.member, [rule("before")])).body.results.map(outcome)).toEqual(["applied"]);
    await writePolicy(org, org.admin, { personal_sync: "off" });

    expect((await push(org.member, [rule("t1"), change()])).body.results.map(outcome)).toEqual([
      "policy_personal_sync",
      "policy_personal_sync",
    ]);
    expect((await pull(org.member)).body).toEqual({ records: [], next_after: 0, has_more: false });
    expect((await pull(org.member, "?after=7")).body).toEqual({ records: [], next_after: 7, has_more: false });
    expect((await pull(org.member, "?limit=0")).status).toBe(400);
    const shareBlocked = await callJson<{ error?: string }>(`/v1/owners/${org.teamId}/records:share`, {
      method: "POST",
      token: org.member.token,
      device: org.member.device,
      body: { collection: "taste_rule", record_id: "before" },
    });
    expect(shareBlocked.status).toBe(403);
    expect(shareBlocked.body.error).toBe("policy_personal_sync");

    // The guest's own owner, and the team the managed person reads, carry on.
    const guest = org.teamAdmin;
    expect((await push(guest, [rule("g1")])).body.results.map(outcome)).toEqual(["applied"]);
    expect((await pull(guest)).body.records.map((record) => record.id)).toContain("g1");
    await push(guest, [rule("team1")], org.teamId);
    expect((await pull(org.member, "", org.teamId)).body.records.map((record) => record.id)).toEqual(["team1"]);
  });

  it("about_me_memory_off_refuses_memory_only", async () => {
    const org = await organization();
    await manage(org, org.member);
    await writePolicy(org, org.owner, { about_me_memory: "off" });
    expect((await push(org.member, [memory("m1"), rule("t1"), change()])).body.results.map(outcome)).toEqual([
      "policy_about_me_memory",
      "applied",
      "applied",
    ]);
    expect((await push(org.teamAdmin, [memory("m2")])).body.results.map(outcome)).toEqual(["applied"]);
    expect((await push(org.teamAdmin, [memory("m3")], org.teamId)).body.results.map(outcome)).toEqual(["applied"]);
  });

  it("remove_records_tombstones_forbidden_and_audits", async () => {
    const org = await organization();
    await manage(org, org.member);
    const guest = org.teamAdmin;
    await push(guest, [memory("team_m"), rule("team_t")], org.teamId);
    await push(org.admin, [memory("org_m"), rule("org_t")], org.ownerId);
    expect((await lock(org.admin, org.ownerId, "org_m", "lock", "memory")).status).toBe(200);
    await push(org.member, [memory("own_m"), rule("own_t")]);
    await push(guest, [memory("guest_m")]);
    await writePolicy(org, org.owner, { collections_allowed: ["taste_rule"] });
    // Setting the policy deleted nothing.
    expect((await pull(guest, "", org.teamId)).body.records.filter((record) => record.deleted)).toEqual([]);

    const remove = (who: Person) =>
      callJson<{ removed: Record<string, number>; error?: string }>(`/v1/organizations/${org.id}/policy/remove_records`, {
        method: "POST",
        token: who.token,
        device: who.device,
      });
    expect((await remove(org.member)).status).toBe(403);
    expect((await remove(await person("outsider"))).status).toBe(404);

    const first = await remove(org.admin);
    expect(first.status).toBe(200);
    expect(first.body.removed).toEqual({ memory: 3 });
    const team = (await pull(guest, "", org.teamId)).body.records;
    expect(team.find((record) => record.id === "team_m")).toMatchObject({ deleted: true, rev: 2, payload: null });
    expect(team.find((record) => record.id === "team_t")).toMatchObject({ deleted: false, rev: 1 });
    const memorySeq = team.find((record) => record.id === "team_m")?.seq ?? 0;
    expect(memorySeq).toBeGreaterThan(team.find((record) => record.id === "team_t")?.seq ?? Infinity);
    expect((await pull(org.member)).body.records.find((record) => record.id === "own_m")?.deleted).toBe(true);
    expect((await pull(guest)).body.records.find((record) => record.id === "guest_m")?.deleted).toBe(false);
    // A locked org record removed by policy clears its lock so it can be recreated once re-allowed.
    const orgTombstone = (await pull(org.admin, "", org.ownerId)).body.records.find((record) => record.id === "org_m");
    expect(orgTombstone).toMatchObject({ deleted: true, locked: false, rev: 3, payload: null });

    await writePolicy(org, org.owner, { personal_sync: "off" });
    expect((await remove(org.owner)).body.removed).toEqual({ taste_rule: 1 });

    // Re-allowing memory lets org_m be recreated cleanly instead of staying permanently locked.
    await writePolicy(org, org.owner, { collections_allowed: null });
    expect((await push(org.admin, [{ ...memory("org_m"), base_rev: 3 }], org.ownerId)).body.results.map(outcome)).toEqual([
      "applied",
    ]);

    const rows = (await readLog(org, org.owner, "?action=policy.remove_records")).body.events;
    expect(rows.map((event) => (event.detail as { removed: unknown }).removed)).toEqual([{ taste_rule: 1 }, { memory: 3 }]);
    expect(rows.map((event) => event.actor_person_id)).toEqual([org.owner.sub, org.admin.sub]);
  });
});

function lock(who: Person, ownerId: string, recordId: string, verb: "lock" | "unlock" = "lock", collection = "taste_rule") {
  return callJson<{ record: { collection: string; id: string; rev: number; seq: number; locked: boolean }; error?: string }>(
    `/v1/owners/${ownerId}/records/${collection}/${encodeURIComponent(recordId)}/${verb}`,
    { method: "POST", token: who.token, device: who.device },
  );
}

describe("locked records", () => {
  it("lock_unlock_org_records_only", async () => {
    const org = await organization();
    await push(org.admin, [rule("org_t"), rule("org:dotted.id")], org.ownerId);
    const before = (await pull(org.member, "", org.ownerId)).body.records.find((record) => record.id === "org_t");

    const locked = await lock(org.admin, org.ownerId, "org_t");
    expect(locked.status).toBe(200);
    expect(locked.body.record).toMatchObject({ collection: "taste_rule", id: "org_t", rev: 2, locked: true });
    expect(locked.body.record.seq).toBeGreaterThan(before?.seq ?? Infinity);
    const again = await lock(org.owner, org.ownerId, "org_t");
    expect(again.body.record).toEqual(locked.body.record);
    expect((await lock(org.admin, org.ownerId, "org:dotted.id")).body.record.locked).toBe(true);

    const pulled = (await pull(org.member, "", org.ownerId)).body.records.find((record) => record.id === "org_t");
    expect(pulled).toMatchObject({ locked: true, rev: 2, deleted: false });
    expect(pulled?.payload).toEqual({ kind: "prefer", body: "Rule org_t" });

    // Nobody pushes over a lock, org owner and admin included; a push cannot clear it.
    for (const who of [org.admin, org.owner]) {
      const edit = await push(who, [{ ...rule("org_t"), base_rev: 2 }], org.ownerId);
      expect(edit.body.results.map(outcome)).toEqual(["locked"]);
      expect((await push(who, [{ ...rule("org_t"), base_rev: 2, deleted: true }], org.ownerId)).body.results.map(outcome)).toEqual([
        "locked",
      ]);
    }

    for (const who of [org.member, org.teamAdmin]) {
      const refused = await lock(who, org.ownerId, "org_t", "unlock");
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe("role_required");
    }
    expect((await lock(await person("outsider"), org.ownerId, "org_t")).status).toBe(404);

    await push(org.teamAdmin, [rule("team_t")], org.teamId);
    for (const who of [org.admin, org.teamAdmin]) {
      const refused = await lock(who, org.teamId, "team_t");
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe("lock_org_only");
    }
    await push(org.member, [rule("own_t")]);
    expect((await lock(org.member, org.member.ownerId, "own_t")).body.error).toBe("lock_org_only");

    expect((await lock(org.admin, org.ownerId, "missing")).status).toBe(404);
    expect((await lock(org.admin, org.ownerId, "org_t", "lock", "memory")).status).toBe(404);
    expect((await lock(org.admin, org.ownerId, "org_t", "lock", "BAD")).status).toBe(404);
    await push(org.admin, [rule("gone_t")], org.ownerId);
    await push(org.admin, [{ ...rule("gone_t"), base_rev: 1, deleted: true }], org.ownerId);
    expect((await lock(org.admin, org.ownerId, "gone_t")).status).toBe(404);

    const unlocked = await lock(org.admin, org.ownerId, "org_t", "unlock");
    expect(unlocked.body.record).toMatchObject({ rev: 3, locked: false });
    expect((await push(org.admin, [{ ...rule("org_t"), base_rev: 3 }], org.ownerId)).body.results.map(outcome)).toEqual([
      "applied",
    ]);

    const rows = (await readLog(org, org.owner)).body.events.filter((event) => event.action.startsWith("record."));
    expect(rows.map((event) => [event.action, event.detail, event.actor_person_id])).toEqual([
      ["record.unlock", { collection: "taste_rule", record_id: "org_t" }, org.admin.sub],
      ["record.lock", { collection: "taste_rule", record_id: "org:dotted.id" }, org.admin.sub],
      ["record.lock", { collection: "taste_rule", record_id: "org_t" }, org.admin.sub],
    ]);
    expect(rows.every((event) => event.target_id === org.ownerId)).toBe(true);
  });
});
