// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { PersonUsage, SessionRow } from "../api";
import { noLedgers, personUsage } from "../test/boards";
import { FINDINGS, findingList, signIn } from "../test/findings";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, noReload, ORG, render } from "../test/harness";
import { PersonUsageScreen, toolGroups } from "./PersonUsageScreen";

const BO = { id: "p_bo", name: "Bo", email: "bo@acme.test" };

/** Bo: Claude on a subscription with plan readings, Codex on an API key with none, at Activity. */
function bo(overrides: Partial<PersonUsage> = {}): PersonUsage {
  return personUsage({
    level: 2,
    person: BO,
    kpis: {
      sessions: 4,
      turns: 20,
      tokens: 9000,
      billed_microusd: 1_500_000,
      api_equivalent_microusd: 6_000_000,
      active_minutes: 95,
      unpriced_turns: 0,
      active_days: 3,
      ledgers: noLedgers({ bridge_microusd: 7_500_000, all_microusd: 7_500_000 }),
    },
    trend: [
      { day: "2026-12-08", harness: "claude", sessions: 2, turns: 12, tokens: 6000, billed_microusd: null, api_equivalent_microusd: 6_000_000, active_minutes: 60 },
      { day: "2026-12-09", harness: "codex", sessions: 2, turns: 8, tokens: 3000, billed_microusd: 1_500_000, api_equivalent_microusd: null, active_minutes: 35 },
    ],
    models: [
      { model: "opus", harness: "claude", turns: 12, tokens: 6000, billed_microusd: null, api_equivalent_microusd: 6_000_000 },
      { model: "gpt-5.5", harness: "codex", turns: 8, tokens: 3000, billed_microusd: 1_500_000, api_equivalent_microusd: null },
    ],
    tools: [
      { kind: "builtin", server: null, name: "Bash", calls: 10, failures: 1, outcomes: 10, mean_duration_ms: 420 },
      { kind: "mcp", server: "linear", name: "search", calls: 4, failures: 0, outcomes: 4, mean_duration_ms: 1500 },
      { kind: "mcp", server: "github", name: "pr_view", calls: 2, failures: 2, outcomes: 2, mean_duration_ms: null },
      { kind: "skill", server: null, name: "review", calls: 1, failures: 0, outcomes: 0, mean_duration_ms: null },
      { kind: "subagent", server: null, name: null, calls: 3, failures: 0, outcomes: 3, mean_duration_ms: 90_000 },
    ],
    pressure: [
      {
        harness: "claude",
        measured: true,
        daily: [
          { day: "2026-12-07", peak_7d: 95, peak_5h: 100 },
          { day: "2026-12-08", peak_7d: 80, peak_5h: 40 },
        ],
        weekly: [
          { week: "2026-11-30", peak_7d: 95 },
          { week: "2026-12-07", peak_7d: 80 },
        ],
        five_hour_hits: 2,
        hit_days: [{ day: "2026-12-07", hits: 2 }],
      },
      { harness: "codex", measured: false, daily: [], weekly: [], five_hour_hits: null, hit_days: [] },
    ],
    quota: [
      { harness: "claude", window: "7d", used_percent: 81, resets_at: "2026-12-12T09:00:00.000Z", plan: "max", at: "2026-12-10T09:00:00.000Z" },
    ],
    ...overrides,
  });
}

const session = (id: string): SessionRow => ({
  person_id: "p_bo",
  session_id: id,
  harness: "claude",
  repo: "acme/api",
  started_at: "2026-12-08T09:30:00.000Z",
  ended_at: null,
  turns: 6,
  tokens_total: 3000,
  estimated_microusd: 120_000,
  tool_calls: 5,
  tool_failures: 1,
  denials: 0,
});

function cloud(usage = bo()) {
  return new FakeCloud()
    .on("GET /v1/organizations/org_1/telemetry/people/p_bo", usage)
    .on(FINDINGS, findingList([]))
    .on("GET /v1/organizations/org_1/telemetry/sessions", (sent) =>
      sent.url.includes("cursor=")
        ? { sessions: [session("s_3")], next_cursor: null }
        : { sessions: [session("s_1"), session("s_2")], next_cursor: "next_1" },
    );
}

const section = (host: HTMLElement, label: string) => host.querySelector(`[aria-label="${label}"]`)?.textContent ?? "";

afterEach(cleanup);

describe("person page", () => {
  it("lists what needs attention about this person, with no link back to the page it is on", async () => {
    const fake = cloud().on(FINDINGS, findingList([signIn({ person: { person_id: "p_bo", name: "Bo" } })]));
    const host = await render(<PersonUsageScreen api={apiFor(fake)} org={ORG} personId="p_bo" selfId="p_ada" reload={noReload} />);
    const panel = host.querySelector('section[aria-label="Needs attention"]')!;
    expect([...panel.querySelectorAll("a")].map((link) => link.textContent)).toEqual(["Failed session"]);
    expect([...panel.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Open", "All", "Draft a playbook", "Acknowledge"]);
    expect(new URL(fake.sent.find((sent) => sent.path.endsWith("/findings"))!.url).searchParams.get("person")).toBe("p_bo");
  });

  it("shows the key figures, with tokens beside billed and API-equivalent kept apart", async () => {
    const host = await render(<PersonUsageScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    expect(host.querySelector("h1")?.textContent).toBe("Bo");
    const figures = section(host, "Key figures");
    for (const shown of ["Sessions4", "Turns20", "Tokens9,000", "Billed spend$1.50API keys", "API-equivalent value$6.00Subscriptions at list price, not billed", "Active minutes95", "Active days3"]) {
      expect(figures).toContain(shown);
    }
    const harness = [...host.querySelectorAll('[aria-label="By harness"] tbody tr')].map((row) => row.textContent);
    expect(harness[0]).toBe("Claude2126,000None$6.0060");
    expect(harness[1]).toBe("Codex283,000$1.50None35");
    expect(section(host, "Models")).toContain("opus");
    expect(section(host, "Cost ledgers")).toBe("Bridge ledger$7.50Agents run in BridgeAll agents ledger$7.50Nothing ran outside Bridge");
  });

  it("switches the daily trend between figures", async () => {
    const host = await render(<PersonUsageScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    const chart = () => host.querySelector('[aria-label="Daily trend"] svg')?.getAttribute("aria-label");
    expect(chart()).toBe("Sessions by day, stacked by harness. Highest day 2.");
    await click(byText("Tokens", '[aria-label="Trend metric"] button'));
    expect(chart()).toBe("Tokens by day, stacked by harness. Highest day 6,000.");
    await click(byText("Billed spend", '[aria-label="Trend metric"] button'));
    expect(chart()).toBe("Billed spend by day, stacked by harness. Highest day $1.50.");
  });

  it("groups tools into built-in, MCP by server, skills and subagents, with success and duration", async () => {
    const host = await render(<PersonUsageScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    const groups = [...host.querySelectorAll('[aria-label="Tools"] tbody')].map((body) => body.getAttribute("aria-label"));
    expect(groups).toEqual(["Built-in", "MCP · github", "MCP · linear", "Skills", "Subagents"]);
    const row = (group: string) => [...host.querySelectorAll(`[aria-label="${group}"] tr`)].slice(1).map((tr) => tr.textContent);
    expect(row("Built-in")).toEqual(["Bash1090%420 ms"]);
    expect(row("MCP · github")).toEqual(["pr_view20%Not measured"]);
    expect(row("Skills")).toEqual(["review1Not measuredNot measured"]);
    expect(row("Subagents")).toEqual(["Unnamed subagent3100%1.5 min"]);
    expect(toolGroups([{ kind: null, server: null, name: "x", calls: 1, failures: 0, outcomes: 0, mean_duration_ms: null }])[0]?.label).toBe("Other");
  });

  it("says tool activity starts at Activity when the organization records less", async () => {
    const host = await render(
      <PersonUsageScreen api={apiFor(cloud(bo({ level: 1, tools: [] })))} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />,
    );
    expect(section(host, "Tools")).toContain("Tool activity is recorded from the Activity level. Acme records Usage.");
  });

  it("shows plan pressure per harness, and Not measured for a harness that sent no readings, never 0%", async () => {
    const host = await render(<PersonUsageScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    const claude = section(host, "Claude plan pressure");
    expect(claude).toContain("7-day peak95%");
    expect(claude).toContain("5-hour limit hits2");
    expect(claude).toContain("Week of 2026-11-30: 95%");
    expect(claude).toContain("Latest: Claude, 7d: 81% used, resets 2026-12-12 09:00 UTC");
    const codex = section(host, "Codex plan pressure");
    expect(codex).toContain("Not measured. Codex sent no plan readings in this range.");
    expect(codex).not.toContain("0%");
  });

  it("labels a session not run in Bridge beside its harness (#1540)", async () => {
    const fake = cloud().on("GET /v1/organizations/org_1/telemetry/sessions", { sessions: [{ ...session("s_1"), outside: true }, session("s_2")], next_cursor: null });
    const host = await render(<PersonUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    const harness = [...host.querySelectorAll('[aria-label="Sessions"] tbody tr')].map((row) => row.querySelectorAll("td")[1]?.textContent);
    expect(harness).toEqual(["Claude, Not run in Bridge", "Claude"]);
  });

  it("lists sessions that called a model, a page at a time", async () => {
    const fake = cloud();
    const host = await render(<PersonUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    expect(host.querySelectorAll('[aria-label="Sessions"] tbody tr')).toHaveLength(2);
    expect(host.querySelector('[aria-label="Sessions"] tbody tr')?.textContent).toBe("2026-12-08 09:30Claudeacme/api63,000$0.125 (1 failed)0");
    await click(byText("Load more sessions"));
    expect(host.querySelectorAll('[aria-label="Sessions"] tbody tr')).toHaveLength(3);
    const reads = fake.sent.filter((sent) => sent.path.endsWith("/sessions")).map((sent) => Object.fromEntries(new URL(sent.url).searchParams));
    expect(reads[0]).toMatchObject({ person_id: "p_bo", called_model: "1", limit: "20" });
    expect(reads[1]).toMatchObject({ cursor: "next_1" });
  });

  it("reads again for another range", async () => {
    const fake = cloud();
    await render(<PersonUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    await choose("Range", "Last 90 days");
    const reads = fake.sent.filter((sent) => sent.path.endsWith("/people/p_bo")).map((sent) => new URL(sent.url).searchParams);
    expect(reads).toHaveLength(2);
    const days = (params: URLSearchParams) =>
      (Date.parse(`${params.get("to")}T00:00:00Z`) - Date.parse(`${params.get("from")}T00:00:00Z`)) / 86_400_000 + 1;
    expect(days(reads[0]!)).toBe(30);
    expect(days(reads[1]!)).toBe(90);
  });

  it("links back to the list, to each session's timeline, and to membership only for org owners and admins", async () => {
    let host = await render(<PersonUsageScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    const sessions = ["/org_1/sessions/s_1?person=p_bo", "/org_1/sessions/s_2?person=p_bo"];
    expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["/org_1/people", "/org_1/members", ...sessions]);
    await cleanup();
    host = await render(
      <PersonUsageScreen api={apiFor(cloud())} org={{ ...ORG, role: "member", teamAdmin: true }} selfId="p_self" reload={noReload} personId="p_bo" />,
    );
    expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["/org_1/people", ...sessions]);
  });

  it("renders latest quota readings even when their harness is absent from pressure, avoids duplicating email without a name, and puts unknown MCP servers last", async () => {
    const usage = bo({
      person: { id: "p_bo", name: null, email: "bo@acme.test" },
      pressure: [],
      quota: [{ harness: "claude", window: "7d", used_percent: 64, resets_at: null, plan: "max", at: "2026-11-20T09:00:00.000Z" }],
    });
    const host = await render(<PersonUsageScreen api={apiFor(cloud(usage))} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    expect(host.querySelector("h1")?.textContent).toBe("bo@acme.test");
    expect(host.textContent).not.toContain("bo@acme.test. Agent work");
    expect(section(host, "Claude plan pressure")).toContain("Latest: Claude, 7d: 64% used");

    const labels = toolGroups([
      { kind: "mcp", server: null, name: "orphan", calls: 1, failures: 0, outcomes: 0, mean_duration_ms: null },
      { kind: "mcp", server: "alpha", name: "run", calls: 1, failures: 0, outcomes: 0, mean_duration_ms: null },
    ]).map((group) => group.label);
    expect(labels).toEqual(["MCP · alpha", "MCP · Unknown server"]);
  });

  it("ignores a stale Load more sessions response after the range changes", async () => {
    let finishMore!: (value: { sessions: SessionRow[]; next_cursor: string | null }) => void;
    let firstLoads = 0;
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/telemetry/people/p_bo", bo())
      .on(FINDINGS, findingList([]))
      .on("GET /v1/organizations/org_1/telemetry/sessions", (sent) => {
        if (sent.url.includes("cursor=next_1")) {
          return new Promise((resolve) => {
            finishMore = resolve;
          });
        }
        firstLoads += 1;
        return firstLoads === 1
          ? { sessions: [session("s_1")], next_cursor: "next_1" }
          : { sessions: [session("s_90")], next_cursor: null };
      });
    const host = await render(<PersonUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    byText("Load more sessions").click();
    await Promise.resolve();
    await choose("Range", "Last 90 days");
    finishMore({ sessions: [session("s_stale")], next_cursor: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.querySelectorAll('[aria-label="Sessions"] tbody tr')).toHaveLength(1);
    expect(host.querySelector('[aria-label="Reading sessions"]')).toBeNull();
  });

  it("lets an org owner delete the person's agent data after confirming, then shows the empty page", async () => {
    let deleted = false;
    const fake = cloud()
      .on("GET /v1/organizations/org_1/telemetry/people/p_bo", () => (deleted ? personUsage({ person: BO }) : bo()))
      .on("DELETE /v1/organizations/org_1/telemetry/people/p_bo", () => {
        deleted = true;
        return { deleted: { events: 40, bodies: 5, rollup_rows: 9 }, tombstone: "deleted_00ff", scope: "all", pending: false };
      });
    const host = await render(<PersonUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    await click(byText("Delete agent data"));
    expect(document.body.textContent).toContain("Delete Bo's agent data?");
    expect(document.body.textContent).toContain("Their seats and plan decisions stay, shown as Deleted person.");
    expect(fake.writes()).toHaveLength(0);
    await click(inDialog("Delete agent data"));
    expect(fake.writes().map((sent) => `${sent.method} ${sent.path}`)).toEqual(["DELETE /v1/organizations/org_1/telemetry/people/p_bo"]);
    expect(host.textContent).toContain("Deleted 40 recorded events and every total built from them.");
    expect(host.textContent).toContain("Nothing recorded for this person in this range.");
  });

  it("says when seats, budgets or decisions were tombstoned with zero events or rollups", async () => {
    const fake = cloud(personUsage({ person: BO }))
      .on("DELETE /v1/organizations/org_1/telemetry/people/p_bo", () => ({
        deleted: { events: 0, bodies: 0, rollup_rows: 0 },
        tombstone: "deleted_00ff",
        scope: "all",
        pending: false,
      }));
    const host = await render(<PersonUsageScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} personId="p_bo" />);
    await click(byText("Delete agent data"));
    await click(inDialog("Delete agent data"));
    expect(host.textContent).toContain("Moved their seats, budgets and plan decisions to Deleted person.");
  });

  it("offers deletion to org owners only", async () => {
    for (const role of ["org_admin", "member"] as const) {
      const host = await render(<PersonUsageScreen api={apiFor(cloud())} org={{ ...ORG, role }} selfId="p_self" reload={noReload} personId="p_bo" />);
      expect(host.textContent).not.toContain("Delete agent data");
      await cleanup();
    }
  });
});
