// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PromptSearch, SessionListRow, SessionsPage, TelemetryLevel } from "../api";
import { apiFor, byText, choose, cleanup, click, FakeCloud, noReload, ORG, render, type Sent, settle, type } from "../test/harness";
import { SessionsScreen } from "./SessionsScreen";

const BASE = "/v1/organizations/org_1/telemetry";

const row = (id: string, extra: Partial<SessionListRow> = {}): SessionListRow => ({
  person_id: "p_ada",
  session_id: id,
  harness: "claude",
  repo: "acme/api",
  started_at: "2026-12-10T09:30:00.000Z",
  ended_at: "2026-12-10T09:42:00.000Z",
  turns: 4,
  tokens_total: 12_000,
  estimated_microusd: 2_500_000,
  tool_calls: 6,
  tool_failures: 1,
  denials: 2,
  duration_ms: 720_000,
  name: "Ada",
  email: "ada@acme.test",
  teams: [{ team_id: "own_a", name: "Platform" }],
  ...extra,
});

const page = (level: TelemetryLevel, sessions: SessionListRow[], next: string | null = null): SessionsPage => ({
  level,
  sort: "started",
  sessions,
  next_cursor: next,
});

/** A cloud with the filter sources answered; `sessions` answers the list. */
function cloud(sessions: (sent: Sent) => unknown) {
  return new FakeCloud()
    .on(`GET ${BASE}/sessions`, sessions)
    .on(`GET ${BASE}/repositories`, { repositories: [{ repo: "acme/api" }, { repo: "acme/web" }, { repo: null }], next_cursor: null })
    .on(`GET ${BASE}/people`, { people: [{ person_id: "p_ada", name: "Ada", email: "ada@acme.test" }, { person_id: "p_bo", name: "Bo", email: null }] })
    .on(`GET ${BASE}/teams`, { teams: [{ team_id: "own_a", name: "Platform" }], next_cursor: null })
    .on(`GET ${BASE}/access`, { scope: { teams: ["own_a"] }, content: false, totals: "own", self_id: "p_self", level: 3 });
}

const params = (sent: Sent) => Object.fromEntries(new URL(sent.url).searchParams);
const listReads = (fake: FakeCloud) => fake.sent.filter((sent) => sent.path === `${BASE}/sessions`).map(params);

beforeEach(() => {
  window.history.replaceState(null, "", "/org_1/sessions");
});

afterEach(async () => {
  await cleanup();
});

describe("sessions explorer", () => {
  it("lists sessions with tokens beside cost, failures, denials, duration and text, each opening its timeline", async () => {
    const fake = cloud(() => page(3, [row("s_1", { has_text: true }), row("s_2", { person_id: "p_bo", name: "Bo", duration_ms: null, ended_at: null, has_text: false })]));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const table = host.querySelector('table[aria-label="Sessions"]');
    const headers = [...(table?.querySelectorAll("th") ?? [])].map((cell) => cell.textContent);
    expect(headers).toEqual(["Session", "Person", "Turns", "Tokens", "Estimated cost", "Tool calls", "Denied", "Duration", "Text"]);
    const cells = (id: string) => [...(host.querySelector(`tr[data-session="${id}"]`)?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent);
    expect(cells("s_1")).toEqual(["2026-12-10 09:30 UTCClaude, acme/api", "AdaPlatform", "4", "12,000", "$2.50", "6 (1 failed)", "2", "12.0 min", "Captured"]);
    expect(cells("s_2").slice(-2)).toEqual(["Not ended", "None"]);
    expect(host.querySelector('tr[data-session="s_2"] a')?.getAttribute("href")).toBe("/org_1/sessions/s_2?person=p_bo");
  });

  it("labels a session not run in Bridge, read from its transcript (#1540)", async () => {
    const fake = cloud(() => page(3, [row("s_in"), row("s_out", { outside: true, repo: null })]));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const first = (id: string) => host.querySelector(`tr[data-session="${id}"] td`)?.textContent;
    expect(first("s_in")).toBe("2026-12-10 09:30 UTCClaude, acme/api");
    expect(first("s_out")).toBe("2026-12-10 09:30 UTCClaude, no repository, Not run in Bridge");
  });

  it("sends every filter and the sort to the server, and pages with its cursor", async () => {
    const fake = cloud((sent) => (params(sent).cursor ? page(3, [row("s_3")]) : page(3, [row("s_1")], "cursor_2")));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await choose("Person", "Bo");
    await choose("Team", "Platform");
    await choose("Harness", "Codex");
    await choose("Repository", "acme/web");
    await choose("Sort", "Highest cost first");
    const only = [...host.querySelectorAll("label")].find((label) => label.textContent === "Only with text");
    await click(only?.querySelector<HTMLElement>('[data-slot="checkbox"]') ?? host);
    expect(listReads(fake).at(-1)).toMatchObject({ person_id: "p_bo", team: "own_a", harness: "codex", repo: "acme/web", sort: "cost", text: "1", limit: "50" });
    await click(byText("Load more"));
    expect(listReads(fake).at(-1)).toMatchObject({ cursor: "cursor_2", sort: "cost", harness: "codex" });
    expect([...host.querySelectorAll("tr[data-session]")].map((tr) => tr.getAttribute("data-session"))).toEqual(["s_1", "s_3"]);
  });

  it("gives a member their own sessions, with no person or team filter and no names", async () => {
    const fake = cloud(() => page(2, [row("s_1")]));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={{ ...ORG, role: "member" }} selfId="p_ada" reload={noReload} />);
    expect(host.querySelector('[aria-label="Person"]')).toBeNull();
    expect(host.querySelector('[aria-label="Team"]')).toBeNull();
    expect([...host.querySelectorAll("th")].map((cell) => cell.textContent)).not.toContain("Person");
    expect(host.textContent).toContain("Your own agent sessions.");
    expect(fake.count(`GET ${BASE}/people`)).toBe(0);
  });

  it("says what the level leaves out, and offers neither search nor text below Prompts", async () => {
    const fake = cloud(() => page(1, [row("s_1")]));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.textContent).toContain("This organization records Usage, so prompts are not recorded, nor tools and approvals.");
    expect(host.querySelector('[role="search"]')).toBeNull();
    expect(host.textContent).not.toContain("Only with text");
    expect([...host.querySelectorAll("th")].map((cell) => cell.textContent)).not.toContain("Text");
  });

  it("searches prompts only when asked, says searches are recorded, and marks matches as text", async () => {
    const answer = (cursor?: string): PromptSearch => ({
      q: "billing",
      total: 2,
      results: [
        {
          event_id: cursor ? "e_2" : "e_1",
          session_id: cursor ? "s_2" : "s_1",
          person_id: "p_ada",
          at: "2026-12-10T09:31:00.000Z",
          name: "Ada",
          email: null,
          snippet: [
            { text: "fix the <b>", match: false },
            { text: "billing", match: true },
            { text: " worker", match: false },
          ],
        },
      ],
      next_cursor: cursor ? null : "more_1",
    });
    const fake = cloud(() => page(3, [row("s_1")])).on(`GET ${BASE}/search`, (sent: Sent) => answer(params(sent).cursor));
    const host = await render(<SessionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.textContent).toContain("Every search is recorded in the audit log.");
    const input = host.querySelector<HTMLInputElement>("#prompt-search");
    if (!input) throw new Error("no search box");
    await type(input, "billing");
    expect(fake.count(`GET ${BASE}/search`)).toBe(0);
    await act(async () => host.querySelector<HTMLFormElement>('[role="search"]')?.requestSubmit());
    await settle();
    expect(fake.count(`GET ${BASE}/search`)).toBe(1);
    expect(params(fake.sent.find((sent) => sent.path === `${BASE}/search`) as Sent)).toMatchObject({ q: "billing" });
    expect(host.textContent).toContain('2 prompts match "billing".');
    const result = host.querySelector('[aria-label="Matching prompts"] li');
    expect(result?.querySelector("mark")?.textContent).toBe("billing");
    expect(result?.querySelector("b")).toBeNull();
    expect(result?.textContent).toContain("fix the <b>billing worker");
    expect(result?.querySelector("a")?.getAttribute("href")).toBe("/org_1/sessions/s_1?person=p_ada");
    await click(byText("More matches"));
    expect(fake.count(`GET ${BASE}/search`)).toBe(2);
    expect(host.querySelectorAll('[aria-label="Matching prompts"] li')).toHaveLength(2);
  });
});
