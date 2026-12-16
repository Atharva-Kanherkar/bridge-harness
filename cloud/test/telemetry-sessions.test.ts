// The sessions explorer and the session timeline (#1432), through the Worker:
// what every role sees at every level, the audit row behind every read of
// text, prompt search and its scope, filters and sorts, and paging a long
// session.

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-telemetry-sessions");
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

const MINUTE = 60_000;
const at = (start: number, offsetMs: number) => new Date(start + offsetMs).toISOString();

async function patchPolicy(org: Org, body: Record<string, unknown>) {
  const response = await call(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: org.owner.token, device: org.owner.device, body });
  expect(response.status).toBe(200);
}

async function send(who: Person, batch: Record<string, unknown>[]) {
  for (let from = 0; from < batch.length; from += 500) {
    const sent = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      token: who.token,
      device: who.device,
      body: { schema: 1, events: batch.slice(from, from + 500).map((event) => ({ event_id: crypto.randomUUID(), ...event })) },
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  }
}

interface Shape {
  harness?: string;
  repo?: string;
  words?: string;
  /** Estimated cost of the one turn; absent leaves it unknown. */
  cost?: number;
  /** Minutes from start to end; absent never ends. */
  minutes?: number;
  startedMinutesAgo?: number;
}

/** A session with a prompt, a failed tool call, a denial, a reply, tool output, a turn and a pull request. */
function fullSession(id: string, shape: Shape = {}) {
  const start = Date.now() - (shape.startedMinutesAgo ?? 30) * MINUTE;
  const base = { session_id: id, harness: shape.harness ?? "claude", repo: shape.repo ?? "acme/api" };
  const turn = { ...base, turn_id: `${id}_t1` };
  return [
    { kind: "session.started", at: at(start, 0), ...base },
    { kind: "prompt", at: at(start, 1000), ...turn, text: `${shape.words ?? "deploy the billing worker"} prompt` },
    {
      kind: "tool.completed",
      at: at(start, 2000),
      ...turn,
      tool: { name: "Bash", kind: "builtin", success: false, duration_ms: 40, error_class: "exit_code" },
    },
    { kind: "approval.decided", at: at(start, 3000), ...turn, approval: { decision: "deny", tool: "Bash" } },
    { kind: "reply", at: at(start, 4000), ...turn, text: `${shape.words ?? "deploy the billing worker"} reply` },
    { kind: "tool.io", at: at(start, 5000), ...turn, text: "ls output" },
    {
      kind: "turn.usage",
      at: at(start, 6000),
      ...turn,
      model: "opus",
      billing_mode: "subscription",
      tokens: { output: 100 },
      ...(shape.cost === undefined ? {} : { cost: { estimated_microusd: shape.cost } }),
    },
    { kind: "pr.linked", at: at(start, 7000), ...turn, pr: { repo: "acme/api", number: 12, state: "open" } },
    { kind: "turn.failed", at: at(start, 8000), ...turn, failure: { reason: "usage_limit" } },
    ...(shape.minutes === undefined ? [] : [{ kind: "session.ended", at: at(start, shape.minutes * MINUTE), ...base }]),
  ];
}

/** Time order of a full session's kinds. */
const ORDER = ["session.started", "prompt", "tool.completed", "approval.decided", "reply", "tool.io", "turn.usage", "pr.linked", "turn.failed", "session.ended"];

function kindsAt(level: number, content: boolean): string[] {
  const shown = new Set(["session.started", "turn.usage", "session.ended"]);
  if (level >= 2) for (const kind of ["tool.completed", "approval.decided", "pr.linked", "turn.failed"]) shown.add(kind);
  if (content && level >= 3) shown.add("prompt");
  if (content && level >= 4) for (const kind of ["reply", "tool.io"]) shown.add(kind);
  return ORDER.filter((kind) => shown.has(kind));
}

interface World {
  org: Org;
  /** In team B. */
  bMember: Person;
  /** An org member the organization does not manage. */
  guest: Person;
  /** Another organization's owner. */
  outsider: Person;
  /** Who sent a full session `s_<label>`, by label. */
  authors: Record<string, Person>;
  /** The prompt, reply and tool output event ids of each author's session. */
  ids: Record<string, { prompt: string; reply: string; toolIo: string }>;
}

/**
 * Owner, org admin, team admin of A, member (in A), a member of B, a guest
 * and an outsider. Captured at Transcripts, so everything is stored; each
 * test then reads at the level it needs.
 */
async function world(): Promise<World> {
  const org = await organization();
  const bMember = await person("bmember");
  const guest = await person("guest");
  for (const who of [bMember, guest]) await join(org, who, org.ownerId);
  await join(org, org.member, org.teamA);
  await join(org, bMember, org.teamB);
  for (const who of [org.owner, org.admin, org.teamAdmin, org.member, bMember]) await manage(who, org.id);
  await patchPolicy(org, { telemetry_level: 4 });
  const authors = { teamadmin: org.teamAdmin, member: org.member, bmember: bMember, admin: org.admin };
  for (const [label, who] of Object.entries(authors)) await send(who, fullSession(`s_${label}`, { minutes: 5, cost: 1000 }));
  const ids: World["ids"] = {};
  for (const [label, who] of Object.entries(authors)) {
    const timeline = await events(org, org.owner, `s_${label}`, who);
    const id = (kind: string) => timeline.body.events.find((row) => row.kind === kind)?.event_id ?? "";
    ids[label] = { prompt: id("prompt"), reply: id("reply"), toolIo: id("tool.io") };
  }
  const outsider = (await organization()).owner;
  return { org, bMember, guest, outsider, authors, ids };
}

interface EventRow {
  event_id: string;
  kind: string;
  at: string;
  has_text?: boolean;
  tool?: unknown;
  [field: string]: unknown;
}

interface EventsBody {
  level: number;
  content: boolean;
  events: EventRow[];
  next_cursor: string | null;
}

const enc = encodeURIComponent;

function events(org: Org, viewer: Person, sessionId: string, of: Person, query = "") {
  return callJson<EventsBody>(`/v1/organizations/${org.id}/telemetry/sessions/${enc(sessionId)}/events?person_id=${enc(of.sub)}${query}`, {
    token: viewer.token,
    device: viewer.device,
  });
}

function text(org: Org, viewer: Person, sessionId: string, of: Person, eventId: string) {
  return call(`/v1/organizations/${org.id}/telemetry/sessions/${enc(sessionId)}/text?event_id=${enc(eventId)}&person_id=${enc(of.sub)}`, {
    token: viewer.token,
    device: viewer.device,
  });
}

interface SearchBody {
  total: number;
  results: { event_id: string; session_id: string; person_id: string; name: string | null; snippet: { text: string; match: boolean }[] }[];
  next_cursor: string | null;
}

function search(org: Org, viewer: Person, q: string, query = "") {
  return call(`/v1/organizations/${org.id}/telemetry/search?q=${enc(q)}${query}`, { token: viewer.token, device: viewer.device });
}

interface AuditRow {
  actor_person_id: string;
  action: string;
  target_kind: string;
  target_id: string;
  detail: string;
}

async function auditRows(org: Org, action: string): Promise<AuditRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT actor_person_id, action, target_kind, target_id, detail FROM audit_events WHERE org_id = ?1 AND action = ?2 ORDER BY at, id",
  )
    .bind(org.id, action)
    .all<AuditRow>();
  return results;
}

describe("the session timeline, text and search, every role at every level", () => {
  it("shows what the level allows, text only to content readers, and audits every read", async () => {
    const w = await world();
    const { org, authors } = w;
    const everyone = Object.keys(authors);
    const viewers: { label: string; who: Person; scope: string[]; reads: (readers: string) => boolean }[] = [
      { label: "org owner", who: org.owner, scope: everyone, reads: () => true },
      { label: "org admin", who: org.admin, scope: everyone, reads: () => true },
      { label: "team admin", who: org.teamAdmin, scope: ["teamadmin", "member"], reads: (readers) => readers === "org_and_team_admins" },
      { label: "member", who: org.member, scope: ["member"], reads: () => false },
      { label: "guest", who: w.guest, scope: [], reads: () => false },
      { label: "another organization's owner", who: w.outsider, scope: [], reads: () => false },
    ];
    let opened = 0;
    let searched = 0;
    for (const readers of ["org_admins", "org_and_team_admins"]) {
      await patchPolicy(org, { telemetry_content_readers: readers });
      for (const level of [1, 2, 3, 4]) {
        await patchPolicy(org, { telemetry_level: level });
        for (const viewer of viewers) {
          for (const [label, author] of Object.entries(authors)) {
            const where = `${viewer.label} reading ${label} at level ${level}, ${readers}`;
            const inScope = viewer.scope.includes(label);
            const content = inScope && level >= 3 && (author.sub === viewer.who.sub || viewer.reads(readers));
            const timeline = await events(org, viewer.who, `s_${label}`, author);
            expect(timeline.status, where).toBe(inScope ? 200 : 404);
            if (inScope) {
              expect(timeline.body.content, where).toBe(content);
              expect(timeline.body.events.map((row) => row.kind), where).toEqual(kindsAt(level, content));
              for (const row of timeline.body.events) {
                expect(row, where).not.toHaveProperty("text");
                if (["prompt", "reply", "tool.io"].includes(row.kind)) expect(row.has_text, where).toBe(true);
                else expect(row, where).not.toHaveProperty("has_text");
              }
            }
            const id = w.ids[label];
            if (!id) throw new Error(label);
            for (const [kind, eventId, needs] of [
              ["prompt", id.prompt, 3],
              ["reply", id.reply, 4],
              ["tool.io", id.toolIo, 4],
            ] as const) {
              const read = await text(org, viewer.who, `s_${label}`, author, eventId);
              const allowed = content && level >= needs;
              expect(read.status, `${where}: ${kind}`).toBe(allowed ? 200 : 404);
              if (allowed) {
                opened += 1;
                expect(read.headers.get("cache-control"), where).toBe("no-store");
                const body = (await read.json()) as { kind: string; text: string };
                expect(body.kind, where).toBe(kind);
                expect(body.text, where).toBe(kind === "tool.io" ? "ls output" : `deploy the billing worker ${kind}`);
              }
            }
          }
          const found = await search(org, viewer.who, "billing");
          const searchable = viewer.scope.length > 0 && level >= 3;
          const where = `${viewer.label} searching at level ${level}, ${readers}`;
          expect(found.status, where).toBe(searchable ? 200 : 404);
          if (searchable) {
            searched += 1;
            const body = (await found.json()) as SearchBody;
            const readable = viewer.scope.filter((label) => authors[label]?.sub === viewer.who.sub || viewer.reads(readers));
            expect(body.results.map((row) => row.person_id).toSorted(), where).toEqual(
              readable.map((label) => authors[label]?.sub).toSorted(),
            );
            expect(body.total, where).toBe(readable.length);
          }
        }
      }
    }
    // Exactly one row per text that left, none for a refusal; one per search.
    expect(opened).toBeGreaterThan(40);
    expect(searched).toBeGreaterThan(10);
    expect((await auditRows(org, "telemetry.content_viewed")).length).toBe(opened);
    expect((await auditRows(org, "telemetry.content_searched")).length).toBe(searched);
  });
});

describe("reading text (#1424 rule 7)", () => {
  it("writes one row naming the viewer, the person and the session, and none when refused", async () => {
    const w = await world();
    const { org } = w;
    const id = w.ids.member;
    if (!id) throw new Error("no ids");
    const read = await text(org, org.owner, "s_member", org.member, id.prompt);
    expect(read.status).toBe(200);
    expect(await auditRows(org, "telemetry.content_viewed")).toEqual([
      {
        actor_person_id: org.owner.sub,
        action: "telemetry.content_viewed",
        target_kind: "person",
        target_id: org.member.sub,
        detail: JSON.stringify({ session_id: "s_member", event_id: id.prompt, kind: "prompt" }),
      },
    ]);
    // A team admin without content rights, an event of another session, another person's session id.
    expect((await text(org, org.teamAdmin, "s_member", org.member, id.prompt)).status).toBe(404);
    expect((await text(org, org.owner, "s_bmember", w.bMember, id.prompt)).status).toBe(404);
    expect((await text(org, org.owner, "s_member", w.bMember, id.prompt)).status).toBe(404);
    // A turn has no text.
    const timeline = await events(org, org.owner, "s_member", org.member);
    const turn = timeline.body.events.find((row) => row.kind === "turn.usage");
    expect((await text(org, org.owner, "s_member", org.member, turn?.event_id ?? "")).status).toBe(404);
    expect(await auditRows(org, "telemetry.content_viewed")).toHaveLength(1);
  });

  it("opens and finds a prompt kept in R2 like an inline one", async () => {
    const w = await world();
    const { org } = w;
    const long = `${"context ".repeat(500)}flamingo`;
    await send(org.member, [{ kind: "prompt", at: new Date(Date.now() - MINUTE).toISOString(), session_id: "s_long", text: long }]);
    const timeline = await events(org, org.owner, "s_long", org.member);
    const prompt = timeline.body.events.find((row) => row.kind === "prompt");
    const read = await text(org, org.owner, "s_long", org.member, prompt?.event_id ?? "");
    expect(read.status).toBe(200);
    expect(((await read.json()) as { text: string }).text).toBe(long);
    const found = (await (await search(org, org.owner, "flamingo")).json()) as SearchBody;
    expect(found.results.map((row) => row.session_id)).toEqual(["s_long"]);
    expect(found.results[0]?.snippet.filter((part) => part.match)).toEqual([{ text: "flamingo", match: true }]);
  });

  it("hides text when the level drops and shows it again when it rises, deleting nothing", async () => {
    const w = await world();
    const { org } = w;
    const id = w.ids.member;
    if (!id) throw new Error("no ids");
    const memberRow = async () => (await listed(org, org.owner, `person_id=${enc(org.member.sub)}`)).body.sessions[0];
    await patchPolicy(org, { telemetry_level: 1 });
    expect(await memberRow()).not.toHaveProperty("has_text");
    expect((await text(org, org.owner, "s_member", org.member, id.prompt)).status).toBe(404);
    expect((await search(org, org.owner, "billing")).status).toBe(404);
    await patchPolicy(org, { telemetry_level: 3 });
    expect(await memberRow()).toMatchObject({ has_text: true });
    expect((await text(org, org.owner, "s_member", org.member, id.prompt)).status).toBe(200);
  });
});

describe("prompt search", () => {
  it("writes one row per query and per page, with the words and how many matched", async () => {
    const w = await world();
    const { org } = w;
    const first = await search(org, org.owner, "billing worker", "&limit=2");
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const page = (await first.json()) as SearchBody;
    expect(page.total).toBe(4);
    expect(page.results).toHaveLength(2);
    expect(page.results[0]?.snippet).toEqual([
      { text: "deploy the ", match: false },
      { text: "billing", match: true },
      { text: " ", match: false },
      { text: "worker", match: true },
      { text: " prompt", match: false },
    ]);
    const second = (await (await search(org, org.owner, "billing worker", `&limit=2&cursor=${page.next_cursor}`)).json()) as SearchBody;
    expect(second.results).toHaveLength(2);
    expect(second.next_cursor).toBeNull();
    expect(new Set([...page.results, ...second.results].map((row) => row.session_id)).size).toBe(4);
    const none = (await (await search(org, org.owner, "nowhere")).json()) as SearchBody;
    expect(none).toMatchObject({ total: 0, results: [] });
    const rows = await auditRows(org, "telemetry.content_searched");
    expect(rows.map((row) => [row.actor_person_id, row.target_kind, row.target_id])).toEqual([
      [org.owner.sub, "organization", org.id],
      [org.owner.sub, "organization", org.id],
      [org.owner.sub, "organization", org.id],
    ]);
    expect(rows.map((row) => JSON.parse(row.detail) as { q: string; hits: number })).toEqual([
      expect.objectContaining({ q: "billing worker", hits: 4 }),
      expect.objectContaining({ q: "billing worker", hits: 4 }),
      expect.objectContaining({ q: "nowhere", hits: 0 }),
    ]);
  });

  it("never finds a secret the device replaced, by its value or any piece of it", async () => {
    const w = await world();
    const { org } = w;
    // The device sends what `secret_interception::sanitize` leaves of "use sk-proj-AbCdEf1234567890XYZ to call the api".
    await send(org.member, [
      { kind: "prompt", at: new Date(Date.now() - MINUTE).toISOString(), session_id: "s_secret", text: "use [secret:sec_4f9a2b] to call the api" },
    ]);
    for (const q of ["sk-proj-AbCdEf1234567890XYZ", "AbCdEf1234567890XYZ", "proj", "sk"]) {
      const found = (await (await search(org, org.owner, q)).json()) as SearchBody;
      expect(found.total, q).toBe(0);
    }
    const found = (await (await search(org, org.owner, "call the api")).json()) as SearchBody;
    expect(found.results.map((row) => row.session_id)).toEqual(["s_secret"]);
  });

  it("reads FTS syntax as words to find, never as a query", async () => {
    const w = await world();
    const { org } = w;
    for (const q of ['billing"', "NEAR(billing worker)", "body:billing", "billing OR zzz", "-billing", "^billing", "{body}: billing", "billing*"]) {
      const found = await search(org, org.owner, q);
      expect(found.status, q).toBe(200);
      const body = (await found.json()) as SearchBody;
      // "billing" alone matches all four; every other form needs a word no prompt has, except the plain quote and star.
      expect(body.total, q).toBe(['billing"', "billing*", "-billing", "^billing"].includes(q) ? 4 : 0);
    }
    // SQLite stops reading a query at a NUL; it only separates words here.
    const nul = (await (await search(org, org.owner, "billing\u0000worker")).json()) as SearchBody;
    expect(nul.total).toBe(4);
  });
});

describe("a long session", () => {
  it("comes back over pages, every one of its 2,100 events once and in order", async () => {
    const w = await world();
    const { org } = w;
    const start = Date.now() - 60 * MINUTE;
    await send(org.member, [
      { kind: "session.started", at: at(start, 0), session_id: "s_long", harness: "claude" },
      ...Array.from({ length: 2099 }, (_, index) => ({
        kind: "turn.usage",
        at: at(start, (index + 1) * 10),
        session_id: "s_long",
        turn_id: `t${index}`,
        harness: "claude",
        tokens: { output: 1 },
      })),
    ]);
    for (const [limit, pages] of [
      ["", 5],
      ["&limit=1000", 3],
    ] as const) {
      const seen: EventRow[] = [];
      let cursor: string | null = null;
      let count = 0;
      do {
        const page: { status: number; body: EventsBody } = await events(org, org.owner, "s_long", org.member, `${limit}${cursor ? `&cursor=${cursor}` : ""}`);
        expect(page.status).toBe(200);
        seen.push(...page.body.events);
        cursor = page.body.next_cursor;
        count += 1;
      } while (cursor);
      expect(count, limit).toBe(pages);
      expect(seen).toHaveLength(2100);
      expect(new Set(seen.map((row) => row.event_id)).size).toBe(2100);
      expect(seen.map((row) => row.at)).toEqual(seen.map((row) => row.at).toSorted());
    }
  });
});

interface ListRow {
  session_id: string;
  person_id: string;
  name: string | null;
  teams: { team_id: string; name: string }[];
  duration_ms: number | null;
  estimated_microusd: number | null;
  has_text?: boolean;
}

async function listed(org: Org, viewer: Person, query = "") {
  return callJson<{ sessions: ListRow[]; next_cursor: string | null; sort: string; level: number }>(
    `/v1/organizations/${org.id}/telemetry/sessions?${query}`,
    { token: viewer.token, device: viewer.device },
  );
}
const ids = (rows: ListRow[]) => rows.map((row) => row.session_id);

describe("the sessions list", () => {

  it("filters on person, team, harness, repository and text on the server", async () => {
    const w = await world();
    const { org } = w;
    await join(org, org.member, org.teamB);
    await send(w.bMember, fullSession("s_codex", { harness: "codex", repo: "Acme/Web", startedMinutesAgo: 10 }));
    expect(ids((await listed(org, org.owner, "harness=codex")).body.sessions)).toEqual(["s_codex"]);
    expect(ids((await listed(org, org.owner, "repo=acme/web")).body.sessions)).toEqual(["s_codex"]);
    expect(ids((await listed(org, org.owner, `team=${org.teamA}`)).body.sessions).toSorted()).toEqual(["s_member", "s_teamadmin"]);
    expect(ids((await listed(org, org.owner, `person_id=${enc(w.bMember.sub)}`)).body.sessions).toSorted()).toEqual(["s_bmember", "s_codex"]);
    // A team admin may not read others' text: "with text" keeps only their own.
    expect(ids((await listed(org, org.teamAdmin, "text=1")).body.sessions)).toEqual(["s_teamadmin"]);
    expect((await listed(org, org.teamAdmin, `team=${org.teamB}`)).status).toBe(404);
    expect((await listed(org, org.member, `team=${org.teamA}`)).status).toBe(404);
    // Names and teams; a team admin sees only the teams in their scope.
    const asOwner = (await listed(org, org.owner, `person_id=${enc(org.member.sub)}`)).body.sessions[0];
    expect(asOwner?.teams.map((team) => team.team_id).toSorted()).toEqual([org.teamA, org.teamB].toSorted());
    const asTeamAdmin = (await listed(org, org.teamAdmin, `person_id=${enc(org.member.sub)}`)).body.sessions[0];
    expect(asTeamAdmin?.teams.map((team) => team.team_id)).toEqual([org.teamA]);
    expect(asTeamAdmin).not.toHaveProperty("has_text");
    expect(asOwner).toMatchObject({ has_text: true, duration_ms: 5 * MINUTE });
  });

  it("sorts by cost and duration, largest first with unknowns last, and binds the cursor to its sort", async () => {
    const org = await organization();
    await manage(org.member, org.id);
    await patchPolicy(org, { telemetry_level: 1 });
    await send(org.member, [
      ...fullSession("cheap_short", { cost: 100, minutes: 1, startedMinutesAgo: 50 }),
      ...fullSession("dear_long", { cost: 9000, minutes: 40, startedMinutesAgo: 60 }),
      ...fullSession("unknown_open", { startedMinutesAgo: 5 }),
      ...fullSession("mid_mid", { cost: 500, minutes: 10, startedMinutesAgo: 40 }),
    ]);
    const all = async (sort: string) => {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { status: number; body: { sessions: ListRow[]; next_cursor: string | null } } = await listed(
          org,
          org.owner,
          `sort=${sort}&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
        );
        expect(page.status).toBe(200);
        seen.push(...ids(page.body.sessions));
        cursor = page.body.next_cursor;
      } while (cursor);
      return seen;
    };
    expect(await all("started")).toEqual(["unknown_open", "mid_mid", "cheap_short", "dear_long"]);
    expect(await all("cost")).toEqual(["dear_long", "mid_mid", "cheap_short", "unknown_open"]);
    expect(await all("duration")).toEqual(["dear_long", "mid_mid", "cheap_short", "unknown_open"]);
    const first = await listed(org, org.owner, "sort=cost&limit=1");
    const crossed = await listed(org, org.owner, `sort=duration&cursor=${first.body.next_cursor}`);
    expect(crossed).toEqual({ status: 400, body: expect.objectContaining({ detail: "query.cursor: from another sort" }) });
  });
});

describe("bad requests", () => {
  it("name the field", async () => {
    const w = await world();
    const { org } = w;
    const get = async (path: string) => {
      const answer = await callJson<{ detail?: string }>(`/v1/organizations/${org.id}/telemetry/${path}`, {
        token: org.owner.token,
        device: org.owner.device,
      });
      return [answer.status, answer.body.detail];
    };
    const session = `sessions/s_member`;
    const of = `person_id=${enc(org.member.sub)}`;
    expect(await get(`${session}/events?${of}&limit=1001`)).toEqual([400, "query.limit: 1 to 1000"]);
    expect(await get(`${session}/events?${of}&cursor=nope`)).toEqual([400, "query.cursor: not a cursor from this list"]);
    expect(await get(`${session}/events?${of}&bogus=1`)).toEqual([400, "query: unknown parameter"]);
    expect(await get(`${session}/text?${of}`)).toEqual([400, "query.event_id: an event id"]);
    expect(await get(`${session}/text?${of}&event_id=not-an-id`)).toEqual([400, "query.event_id: an event id"]);
    expect(await get("search?q=")).toEqual([400, "query.q: 1 to 200 characters"]);
    expect(await get(`search?q=${"a".repeat(201)}`)).toEqual([400, "query.q: 1 to 200 characters"]);
    expect(await get(`search?q=${enc('" * :')}`)).toEqual([400, "query.q: at least one word"]);
    expect(await get("sessions?sort=bogus")).toEqual([400, "query.sort: one of started, cost, duration"]);
    expect(await get("sessions?repo=nope")).toEqual([400, "query.repo: owner/name"]);
    expect(await get("sessions?text=2")).toEqual([400, "query.text: 1, or leave it out"]);
  });
});

/** A small seeded generator, so a failing case can be replayed. */
function random(seed: number) {
  let state = seed >>> 0;
  return (max: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
  };
}

describe("fuzzing the search input", () => {
  const PIECES = ['"', "*", ":", "(", ")", "^", "-", "+", "{", "}", "NEAR", "AND", "OR", "NOT", "body", "event_id", " ", "\t", "\u0002", "\u0003", "billing", "wörker", "日本", "😀", "'", ";", "\\", "%", "\u0000"];

  it("answers any query with 200 or a 400 naming q, never an FTS error", async () => {
    const w = await world();
    for (let seed = 1; seed <= 300; seed += 1) {
      const next = random(seed);
      let q = "";
      for (let index = 0, count = 1 + next(8); index < count; index += 1) q += PIECES[next(PIECES.length)];
      const answer = await search(w.org, w.org.owner, q);
      expect([200, 400], `seed ${seed}: ${JSON.stringify(q)}`).toContain(answer.status);
      if (answer.status === 400) {
        expect(((await answer.json()) as { detail: string }).detail, `seed ${seed}`).toMatch(/^query\.q: /);
      }
    }
  });

  it("splits any snippet into parts that spell it without the markers", async () => {
    const { snippetParts } = await import("../src/telemetry-read");
    for (let seed = 1; seed <= 2000; seed += 1) {
      const next = random(seed);
      let snippet = "";
      for (let index = 0, count = next(12); index < count; index += 1) snippet += PIECES[next(PIECES.length)];
      const parts = snippetParts(snippet);
      expect(parts.map((part) => part.text).join(""), `seed ${seed}`).toBe(snippet.replaceAll("\u0002", "").replaceAll("\u0003", ""));
      for (const part of parts) expect(part.text, `seed ${seed}`).not.toBe("");
    }
  });
});
