/**
 * Slice O3: organization policy, locked rules, and the audit log (read,
 * filter, page, export), plus the guarantees that keep the log honest: a fixed
 * list of actions and no path that edits or deletes a row.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_ACTIONS, csvCell } from "../src/audit";
import { addMembership, createTeam } from "../src/directory";
import { call, callJson, FakeWorkOS, makeKey, signIn, type SignedIn, type SigningKey } from "./helpers";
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
  events: { id: string; at: string; action: string; actor_person_id: string | null; detail: Record<string, unknown> }[];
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

    for (const bad of ["?action=records.delete", "?actor=a%20b", "?from=yesterday", "?limit=0", "?limit=201", "?after=nope", "?extra=1"]) {
      expect((await readLog(org, org.owner, bad)).status, bad).toBe(400);
    }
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
    for (const risky of ["=SUM(A1)", "+1", "-1", "@cmd"]) expect(csvCell(risky)).toBe(`'${risky}`);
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
