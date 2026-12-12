// The People list and person page reads (#1430), through the Worker: who is
// listed, the status each person gets, billing kept apart, "not measured"
// plan pressure, sorting and paging, and the same scope rules as every read.

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-telemetry-people");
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

const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY_MS - 60_000).toISOString();

async function patchPolicy(org: Org, body: Record<string, unknown>) {
  const response = await call(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: org.owner.token, device: org.owner.device, body });
  expect(response.status).toBe(200);
}

async function send(who: Person, events: Record<string, unknown>[]) {
  const sent = await callJson("/v1/telemetry:ingest", {
    method: "POST",
    token: who.token,
    device: who.device,
    body: { schema: 1, events: events.map((event) => ({ event_id: crypto.randomUUID(), ...event })) },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
}

/** A session that called a model `turns` times, `daysAgo` days back. */
function session(id: string, daysAgo: number, harness: string, billing: string, turns: number, extra: Record<string, unknown> = {}) {
  const at = ago(daysAgo);
  return [
    { kind: "session.started", at, session_id: id, harness, billing_mode: billing },
    ...Array.from({ length: turns }, () => ({
      kind: "turn.usage",
      at,
      session_id: id,
      harness,
      billing_mode: billing,
      model: harness === "codex" ? "gpt-5.5" : "opus",
      tokens: { output: 100 },
      cost: billing === "api_key" ? { reported_microusd: 1000 } : { estimated_microusd: 3000 },
      ...extra,
    })),
  ];
}

interface World {
  org: Org;
  codex: Person;
  claude: Person;
  quiet: Person;
  gone: Person;
  never: Person;
  guest: Person;
  parentAdmin: Person;
}

/**
 * Capture at Activity. Codex is on team B with API-key Codex usage today.
 * Claude is in Parent with subscription Claude usage and a 7-day reading.
 * Quiet is in Sub (inside Parent) with only a chat minute and a session with
 * no model call in the last 14 days. Gone last worked 20 days ago and signed
 * out. Never is managed and signed in but sent nothing. Guest is unmanaged.
 */
async function world(): Promise<World> {
  const org = await organization();
  const codex = await person("codex");
  const claude = await person("claude");
  const quiet = await person("quiet");
  const gone = await person("gone");
  const never = await person("never");
  const guest = await person("guest");
  const parentAdmin = await person("parentadmin");
  for (const who of [codex, claude, quiet, gone, never, guest, parentAdmin]) await join(org, who, org.ownerId);
  await join(org, codex, org.teamB);
  await join(org, claude, org.parent);
  await join(org, quiet, org.sub);
  await join(org, never, org.teamA);
  await join(org, parentAdmin, org.parent, "team_admin");
  for (const who of [org.owner, org.admin, org.teamAdmin, org.member, codex, claude, quiet, gone, never, parentAdmin]) {
    await manage(who, org.id);
  }
  await patchPolicy(org, { telemetry_level: 2 });
  await send(codex, session("c1", 0, "codex", "api_key", 2));
  await send(codex, [{ kind: "session.started", at: ago(1), session_id: "c2", harness: "codex", billing_mode: "api_key" }]);
  await send(claude, [
    ...session("k1", 0, "claude", "subscription", 1),
    ...session("k2", 3, "claude", "subscription", 1),
    { kind: "quota.reading", at: ago(0), harness: "claude", quota: { window: "7d", used_percent: 92 } },
    { kind: "tool.completed", at: ago(0), session_id: "k1", harness: "claude", tool: { name: "Bash", kind: "builtin", success: true, duration_ms: 50 } },
  ]);
  await send(quiet, [
    ...session("q1", 20, "codex", "api_key", 1),
    { kind: "presence.minute", at: ago(2), harness: "claude" },
    { kind: "session.started", at: ago(2), session_id: "q2", harness: "claude" },
  ]);
  await send(gone, session("g1", 20, "codex", "api_key", 1));
  await env.DB.prepare("UPDATE devices SET revoked_at = ?2 WHERE person_id = ?1").bind(gone.sub, new Date().toISOString()).run();
  return { org, codex: codex, claude: claude, quiet: quiet, gone: gone, never: never, guest: guest, parentAdmin: parentAdmin };
}

interface HarnessCell {
  harness: string | null;
  sessions: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  peak_7d: number | null;
  five_hour_hits: number | null;
}

interface Row {
  person_id: string;
  name: string | null;
  teams: { team_id: string; name: string }[];
  signed_in: boolean;
  managed: boolean;
  status: string;
  active_days: number;
  sessions: number;
  top_model: string | null;
  by_harness: HarnessCell[];
}

interface List {
  level: number;
  total: number;
  sort: string;
  dir: string;
  harnesses: { harness: string | null; api_key: boolean; subscription: boolean }[];
  people: Row[];
  next_cursor: string | null;
}

async function list(w: World, who: Person, query = "") {
  const answer = await callJson<List>(`/v1/organizations/${w.org.id}/telemetry/people${query}`, { token: who.token, device: who.device });
  return answer;
}

const ids = (rows: Row[]) => rows.map((row) => row.person_id);
const sorted = (...people: Person[]) => people.map((who) => who.sub).toSorted();

describe("the People list (#1430)", () => {
  it("lists every managed person with the status the last 14 days give them", async () => {
    const w = await world();
    const { org } = w;
    const answer = await list(w, org.owner);
    expect(answer.status).toBe(200);
    const body = answer.body;
    const by = new Map(body.people.map((row) => [row.person_id, row]));
    expect(body.total).toBe(10);
    expect(ids(body.people).toSorted()).toEqual(
      sorted(org.owner, org.admin, org.teamAdmin, org.member, w.codex, w.claude, w.quiet, w.gone, w.never, w.parentAdmin),
    );
    // The guest is in the organization but never captured, so never listed.
    expect(by.has(w.guest.sub)).toBe(false);

    expect(by.get(w.codex.sub)).toMatchObject({ status: "active", sessions: 1, active_days: 1, top_model: "gpt-5.5", signed_in: true });
    expect(by.get(w.claude.sub)).toMatchObject({ status: "active", sessions: 2, active_days: 2, top_model: "opus" });
    expect(by.get(w.quiet.sub)).toMatchObject({ status: "quiet", sessions: 1 });
    expect(by.get(w.gone.sub)).toMatchObject({ status: "not_reporting", signed_in: false });
    expect(by.get(w.never.sub)).toMatchObject({ status: "never_reported", signed_in: true, managed: true, sessions: 0, by_harness: [] });
    expect(by.get(org.owner.sub)?.status).toBe("never_reported");

    expect(by.get(w.codex.sub)?.teams.map((team) => team.team_id)).toEqual([org.teamB]);
    expect(by.get(w.never.sub)?.teams.map((team) => team.name)).toEqual(["A"]);
    expect(body.level).toBe(2);
  });

  it("keeps billed and API-equivalent apart, and says a harness with no reading was not measured", async () => {
    const w = await world();
    const body = (await list(w, w.org.owner)).body;
    const by = new Map(body.people.map((row) => [row.person_id, row]));
    expect(body.harnesses).toEqual([
      { harness: "claude", api_key: false, subscription: true },
      { harness: "codex", api_key: true, subscription: false },
    ]);
    expect(by.get(w.codex.sub)?.by_harness).toEqual([
      expect.objectContaining({
        harness: "codex",
        sessions: 1,
        tokens: 200,
        billed_microusd: 2000,
        api_equivalent_microusd: null,
        peak_7d: null,
        five_hour_hits: null,
      }),
    ]);
    expect(by.get(w.claude.sub)?.by_harness).toEqual([
      expect.objectContaining({ harness: "claude", tokens: 200, billed_microusd: null, api_equivalent_microusd: 6000, peak_7d: 92, five_hour_hits: null }),
    ]);
  });

  it("sorts on the server and pages with a cursor bound to the sort", async () => {
    const w = await world();
    const owner = w.org.owner;
    const first = (await list(w, owner)).body;
    expect(first.sort).toBe("active_days");
    expect(first.dir).toBe("desc");
    expect(ids(first.people).slice(0, 2)).toEqual([w.claude.sub, w.codex.sub]);

    const byTokens = (await list(w, owner, "?sort=tokens:codex")).body;
    expect(ids(byTokens.people).slice(0, 3)).toEqual([w.codex.sub, ...sorted(w.gone, w.quiet)]);
    // No Codex usage sorts last whichever the direction.
    const ascending = (await list(w, owner, "?sort=tokens:codex&dir=asc")).body;
    expect(ids(ascending.people).slice(0, 3)).toEqual([...sorted(w.gone, w.quiet), w.codex.sub]);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `?sort=name&limit=4${cursor ? `&cursor=${cursor}` : ""}`;
      const page: List = (await list(w, owner, query)).body;
      seen.push(...ids(page.people));
      cursor = page.next_cursor;
      pages += 1;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen.toSorted()).toEqual(ids(first.people).toSorted());
    expect(new Set(seen).size).toBe(10);

    const page = (await list(w, owner, "?sort=name&limit=4")).body;
    expect((await list(w, owner, `?sort=sessions&limit=4&cursor=${page.next_cursor}`)).status).toBe(400);
    expect((await list(w, owner, "?sort=cost")).status).toBe(400);
    expect((await list(w, owner, "?sort=tokens:no%20such")).status).toBe(400);
    expect((await list(w, owner, "?dir=up")).status).toBe(400);
  });

  it("narrows to a team and every team inside it, within the caller's scope", async () => {
    const w = await world();
    const { org } = w;
    const parent = (await list(w, org.owner, `?team=${org.parent}`)).body;
    expect(ids(parent.people).toSorted()).toEqual(sorted(w.claude, w.quiet, w.parentAdmin));

    const teamAdmin = (await list(w, w.parentAdmin)).body;
    expect(ids(teamAdmin.people).toSorted()).toEqual(sorted(w.claude, w.quiet, w.parentAdmin));
    expect((await list(w, w.parentAdmin, `?team=${org.sub}`)).body.people.map((row) => row.person_id)).toEqual([w.quiet.sub]);
    expect((await list(w, w.parentAdmin, `?team=${org.teamA}`)).status).toBe(404);

    const member = await list(w, org.member);
    expect(ids(member.body.people)).toEqual([org.member.sub]);
    expect((await list(w, org.member, `?team=${org.teamA}`)).status).toBe(404);
    expect((await list(w, w.guest)).status).toBe(404);
  });

  it("hides out-of-scope team memberships on other rows for team admins", async () => {
    const w = await world();
    await join(w.org, w.claude, w.org.teamA);
    await join(w.org, w.parentAdmin, w.org.teamB);
    const ownerView = new Map((await list(w, w.org.owner)).body.people.map((row) => [row.person_id, row]));
    expect(ownerView.get(w.claude.sub)?.teams.map((team) => team.team_id).toSorted()).toEqual([w.org.parent, w.org.teamA].toSorted());

    const teamAdminView = new Map((await list(w, w.parentAdmin)).body.people.map((row) => [row.person_id, row]));
    expect(teamAdminView.get(w.claude.sub)?.teams.map((team) => team.team_id)).toEqual([w.org.parent]);
    expect(teamAdminView.get(w.parentAdmin.sub)?.teams.map((team) => team.team_id).toSorted()).toEqual([w.org.parent, w.org.teamB].toSorted());
  });
});

describe("the person read (#1430)", () => {
  it("gives the page its sections and the organization's level", async () => {
    const w = await world();
    const answer = await callJson<Record<string, unknown>>(
      `/v1/organizations/${w.org.id}/telemetry/people/${encodeURIComponent(w.claude.sub)}`,
      { token: w.org.owner.token, device: w.org.owner.device },
    );
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      level: 2,
      kpis: { sessions: 2, turns: 2, tokens: 200, billed_microusd: null, api_equivalent_microusd: 6000, active_days: 2 },
      tools: [{ kind: "builtin", name: "Bash", calls: 1, failures: 0, outcomes: 1, mean_duration_ms: 50 }],
      pressure: [{ harness: "claude", measured: true, five_hour_hits: null }],
    });
    const never = await callJson<Record<string, unknown>>(
      `/v1/organizations/${w.org.id}/telemetry/people/${encodeURIComponent(w.never.sub)}`,
      { token: w.org.owner.token, device: w.org.owner.device },
    );
    expect(never.status).toBe(200);
    expect(never.body).toMatchObject({ kpis: { sessions: 0, turns: 0, tokens: null }, trend: [], tools: [], pressure: [] });
  });

  it("lists only sessions that called a model when asked", async () => {
    const w = await world();
    const read = (query: string) =>
      callJson<{ sessions: { session_id: string }[] }>(`/v1/organizations/${w.org.id}/telemetry/sessions?person_id=${w.codex.sub}${query}`, {
        token: w.org.owner.token,
        device: w.org.owner.device,
      });
    expect((await read("")).body.sessions.map((row) => row.session_id)).toEqual(["c1", "c2"]);
    expect((await read("&called_model=1")).body.sessions.map((row) => row.session_id)).toEqual(["c1"]);
    expect((await read("&called_model=yes")).status).toBe(400);
  });
});
