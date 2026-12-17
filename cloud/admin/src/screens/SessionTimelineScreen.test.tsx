// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionListRow, TelemetryLevel, TimelineEvent, TimelinePage } from "../api";
import { apiFor, byText, cleanup, click, FakeCloud, noReload, ORG, render, type Sent } from "../test/harness";
import { costLabel, FAILURES, groupByTurn } from "./SessionTimelineScreen";
import { SessionsScreen } from "./SessionsScreen";

const SESSION = "/v1/organizations/org_1/telemetry/sessions/s_1";

const session: SessionListRow = {
  person_id: "p_ada",
  session_id: "s_1",
  harness: "claude",
  repo: "acme/api",
  started_at: "2026-12-10T09:30:00.000Z",
  ended_at: "2026-12-10T09:42:00.000Z",
  turns: 2,
  tokens_total: 300,
  estimated_microusd: 30_000,
  tool_calls: 1,
  tool_failures: 1,
  denials: 1,
  duration_ms: 720_000,
  name: "Ada",
  email: "ada@acme.test",
  teams: [],
};

let n = 0;
const ev = (kind: TimelineEvent["kind"], second: number, extra: Partial<TimelineEvent> = {}): TimelineEvent => ({
  event_id: `e_${(n += 1)}`,
  kind,
  at: `2026-12-10T09:30:${String(second).padStart(2, "0")}.000Z`,
  ...extra,
});

/** A session at Transcripts: a prompt, a failed tool, a denial, a reply, the turn's usage, a pull request, then a second turn. */
function events(): TimelineEvent[] {
  n = 0;
  return [
    ev("session.started", 0),
    ev("prompt", 1, { turn_id: "t1", has_text: true }),
    ev("tool.completed", 2, { turn_id: "t1", tool: { name: "Bash", kind: "builtin", success: false, duration_ms: 40, error_class: "exit_code" } }),
    ev("approval.decided", 3, { turn_id: "t1", approval: { decision: "deny", tool: "Bash" } }),
    ev("reply", 4, { turn_id: "t1", has_text: true }),
    ev("turn.usage", 9, { turn_id: "t1", model: "opus", billing_mode: "subscription", tokens: { output: 100, cache_read: 50 }, cost: { estimated_microusd: 10_000 } }),
    ev("pr.linked", 10, { turn_id: "t1", pr: { repo: "acme/api", number: 12, state: "open" } }),
    ev("prompt", 20, { turn_id: "t2", has_text: false }),
    ev("turn.usage", 25, { turn_id: "t2", model: "sonnet", billing_mode: "api_key", tokens: { output: 150 }, cost: { reported_microusd: 20_000 } }),
    ev("session.ended", 30),
  ];
}

const head = (level: TelemetryLevel, content: boolean, rows: TimelineEvent[], next: string | null = null): TimelinePage => ({
  level,
  content,
  events: rows,
  next_cursor: next,
});

function cloud(timeline: (sent: Sent) => TimelinePage) {
  return new FakeCloud()
    .on(`GET ${SESSION}`, { level: 4, session })
    .on(`GET ${SESSION}/events`, timeline)
    .on(`GET ${SESSION}/text`, (sent: Sent) => {
      const id = new URL(sent.url).searchParams.get("event_id");
      return { event_id: id, kind: "prompt", text: `text of ${id}` };
    });
}

const turnHeaders = (host: HTMLElement) => [...host.querySelectorAll("li > section > header")].map((header) => header.textContent);

beforeEach(() => {
  window.history.replaceState(null, "", "/org_1/sessions/s_1?person=p_ada");
});

afterEach(async () => {
  await cleanup();
});

describe("session timeline", () => {
  it("groups events by turn, with model, tokens, cost named by how it is paid, and duration", async () => {
    const fake = cloud(() => head(4, true, events()));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.querySelector("h1")?.textContent).toBe("Claude session");
    expect(host.textContent).toContain("Ada, acme/api, started 2026-12-10 09:30 UTC.");
    expect(fake.sent.find((sent) => sent.path === `${SESSION}/events`)?.url).toContain("person_id=p_ada");
    expect(turnHeaders(host)).toEqual([
      "Turn 1opus150 tokensAPI-equivalent $0.019.0 s",
      "Turn 2sonnet150 tokensBilled $0.025.0 s",
    ]);
    const firstTurn = host.querySelector('section[aria-label="Turn 1"]');
    expect(firstTurn?.textContent).toContain("BashbuiltinFailed40 msexit_code");
    expect(firstTurn?.textContent).toContain("ApprovalDeniedBash");
    expect(firstTurn?.textContent).toContain("Pull requestacme/api#12, open");
    expect(host.textContent).toContain("Session started");
    expect(host.textContent).toContain("Session ended");
  });

  it("shows a failed turn and why, in words for every reason the API takes", async () => {
    const failed = [
      ev("turn.usage", 1, { turn_id: "t1", model: "opus", billing_mode: "subscription", tokens: { output: 0 } }),
      ev("turn.failed", 1, { turn_id: "t1", failure: { reason: "auth" } }),
      ev("turn.failed", 5, { turn_id: "t2", failure: {} }),
    ];
    const host = await render(<SessionsScreen api={apiFor(cloud(() => head(2, false, failed)))} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.querySelector('section[aria-label="Turn 1"]')?.textContent).toContain("Turn failedSign-in stopped working");
    expect(host.querySelector('section[aria-label="Turn 2"]')?.textContent).toContain("Turn failedReason not known");
    const source = readFileSync(path.resolve(__dirname, "../../../src/failure-reasons.ts"), "utf8");
    const block = /export const FAILURE_REASONS = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? "";
    expect(Object.keys(FAILURES)).toEqual([...block.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]));
  });

  it("says in its header when the session was not run in Bridge (#1540)", async () => {
    const fake = cloud(() => head(4, true, events())).on(`GET ${SESSION}`, { level: 4, session: { ...session, outside: true } });
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.textContent).toContain("Ada, acme/api, started 2026-12-10 09:30 UTC. Not run in Bridge: read from its transcript.");
  });

  it("keeps text collapsed until asked, reads it with one request, and hides it without another", async () => {
    const fake = cloud(() => head(4, true, events()));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.textContent).toContain("Opening text is recorded in the audit log.");
    expect(fake.count(`GET ${SESSION}/text`)).toBe(0);
    expect(host.querySelector("pre")).toBeNull();
    const shows = [...host.querySelectorAll("button")].filter((button) => button.textContent === "Show text");
    expect(shows).toHaveLength(2);
    // The second turn's prompt holds no text: no control, nothing to read.
    expect(host.querySelector('section[aria-label="Turn 2"]')?.textContent).toContain("PromptNo text");
    await click(shows[0] as HTMLButtonElement);
    expect(fake.count(`GET ${SESSION}/text`)).toBe(1);
    const read = fake.sent.find((sent) => sent.path === `${SESSION}/text`);
    expect(Object.fromEntries(new URL(read?.url ?? "https://x").searchParams)).toEqual({ event_id: "e_2", person_id: "p_ada" });
    expect(host.querySelector("pre")?.textContent).toBe("text of e_2");
    await click(byText("Hide text"));
    expect(host.querySelector("pre")).toBeNull();
    await click(shows[0] as HTMLButtonElement);
    expect(host.querySelector("pre")?.textContent).toBe("text of e_2");
    expect(fake.count(`GET ${SESSION}/text`)).toBe(1);
  });

  it("shows no text rows or controls to someone who may not read them", async () => {
    const shown = events().filter((event) => !["prompt", "reply", "tool.io"].includes(event.kind));
    const fake = cloud(() => head(4, false, shown));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Show text");
    expect(host.querySelector('ol[aria-label="Timeline"]')?.textContent).not.toMatch(/Prompt|Reply|Tool output/);
    expect(host.textContent).toContain("Prompts and replies are shown only to people the policy lets read them.");
  });

  it("says what Usage leaves out", async () => {
    const usage = events().filter((event) => ["session.started", "turn.usage", "session.ended"].includes(event.kind));
    const fake = cloud(() => head(1, false, usage));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.textContent).toContain("This organization records Usage: turns and usage only. Tools, approvals and prompts are not recorded at this level.");
    expect(host.querySelector('a[href="/org_1/policy"]')?.textContent).toBe("Change it in Policy");
    // A turn with only its usage visible has no span: no "0 ms", and no empty body under the header.
    expect(turnHeaders(host)).toEqual(["Turn 1opus150 tokensAPI-equivalent $0.01", "Turn 2sonnet150 tokensBilled $0.02"]);
    expect(host.querySelector("li > section > ol")).toBeNull();
    expect([...host.querySelectorAll("li > section > header")].map((header) => header.className.includes("border-b"))).toEqual([false, false]);
  });

  it("loads more events, and a turn split across pages stays one group", async () => {
    const all = events();
    const fake = cloud((sent) => (new URL(sent.url).searchParams.get("cursor") === "c_2" ? head(4, true, all.slice(4)) : head(4, true, all.slice(0, 4), "c_2")));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(turnHeaders(host)).toEqual(["Turn 1No usage reportedNot measured tokensCost not measured2.0 s"]);
    await click(byText("Load more events"));
    expect(turnHeaders(host)).toEqual([
      "Turn 1opus150 tokensAPI-equivalent $0.019.0 s",
      "Turn 2sonnet150 tokensBilled $0.025.0 s",
    ]);
    expect(host.querySelectorAll('section[aria-label="Turn 1"] li')).toHaveLength(5);
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("Load more events");
  });
});

describe("grouping and cost", () => {
  it("keeps one group per turn in the order each first appears", () => {
    const rows = events();
    const groups = groupByTurn([rows[1], rows[7], rows[2]].filter((row): row is TimelineEvent => row !== undefined));
    expect(groups.map((group) => [group.turn, group.events.map((event) => event.event_id)])).toEqual([
      ["t1", ["e_2", "e_3"]],
      ["t2", ["e_8"]],
    ]);
  });

  it("names a mixed or unknown payer as estimated, and no reported cost as not measured", () => {
    const paid = (billing: TimelineEvent["billing_mode"], cost?: number) =>
      ev("turn.usage", 1, { billing_mode: billing, ...(cost === undefined ? {} : { cost: { estimated_microusd: cost } }) });
    expect(costLabel([paid("api_key", 1_000_000), paid("subscription", 1_000_000)])).toBe("Estimated $2.00");
    expect(costLabel([paid("local", 500_000)])).toBe("Estimated $0.50");
    expect(costLabel([paid("api_key")])).toBe("Cost not measured");
    expect(costLabel([])).toBe("Cost not measured");
  });
});
