// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Insight, InsightList, InsightSettingsView } from "../api";
import type { OrgView } from "../Console";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, noReload, ORG, refusal, render, type, type Sent } from "../test/harness";
import { GENERATE_HINT, groupByPeriod, InsightsScreen, mayGenerate, periodText, withNames } from "./InsightsScreen";

const BASE = "/v1/organizations/org_1/insights";
const SETTINGS = `${BASE}/settings`;

const insight = (id: string, extra: Partial<Insight> = {}): Insight => ({
  insight_id: id,
  scope: "org",
  scope_name: "Acme",
  period: { from: "2026-12-07", to: "2026-12-13" },
  harness: "claude",
  model: "claude-sonnet-5-5",
  report: {
    headline: "Sessions up 20% on 120",
    summary: "Person 1 led with 40 sessions; Person 2 started using Codex.",
    highlights: [
      { title: "Codex adoption", detail: "Person 2 ran 12 Codex sessions.", tone: "good" },
      { title: "Pressure", detail: "Platform hit limits on 3 days.", tone: "watch" },
    ],
    risks: [{ title: "Two people never reported", detail: "2 of 10 managed people never reported." }],
    recommendations: [{ title: "Move Platform to Max", why: "Platform hit limits on 3 days.", action: "Open a seat request for Platform.", target: "Platform" }],
  },
  names: { "Person 1": { person_id: "p_ada", name: "Ada Lovelace" } },
  created_by: { person_id: "p_self", name: "Grace Hopper" },
  created_at: "2026-12-14T09:00:05.000Z",
  ...extra,
});

const TEAM = insight("ins_team", {
  scope: "team:own_platform",
  scope_name: "Platform",
  report: { headline: "Platform steady at 40", summary: "Nothing changed.", highlights: [], risks: [], recommendations: [] },
  names: {},
});

const OLDER = insight("ins_old", { period: { from: "2026-11-30", to: "2026-12-06" }, report: { ...insight("x").report, headline: "Quiet week, 80 sessions" } });

const listOf = (insights: Insight[], extra: Partial<InsightList> = {}): InsightList => ({
  level: 1,
  may_generate: { org: true, teams: null },
  insights,
  next_cursor: null,
  ...extra,
});

const settingsOf = (extra: Partial<InsightSettingsView> = {}): InsightSettingsView => ({
  channels: [],
  last_failure: null,
  choices: {
    people: [
      { person_id: "p_ada", name: "Ada Lovelace", email: "ada@acme.test" },
      { person_id: "p_ben", name: "Ben Ng", email: null },
    ],
  },
  ...extra,
});

const TEAM_ADMIN: OrgView = { ...ORG, role: "member", teamAdmin: true };

const show = (fake: FakeCloud, org: OrgView = ORG) => render(<InsightsScreen api={apiFor(fake)} org={org} selfId="p_self" reload={noReload} />);
const articles = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("article[data-insight]")];
const writes = (fake: FakeCloud) => fake.writes().map((sent: Sent) => ({ method: sent.method, path: sent.path, body: sent.body }));
const slackInput = () => document.getElementById("digest-slack") as HTMLInputElement;
const hint = (host: HTMLElement) => host.querySelector("[data-generate]")?.textContent ?? null;

beforeEach(() => {
  window.history.replaceState(null, "", "/org_1/insights");
});

afterEach(async () => {
  await cleanup();
});

describe("insights helpers", () => {
  it("writes a period in words, within and across years", () => {
    expect(periodText({ from: "2026-12-07", to: "2026-12-13" })).toBe("Dec 7 to Dec 13, 2026");
    expect(periodText({ from: "2026-12-28", to: "2027-01-03" })).toBe("Dec 28, 2026 to Jan 3, 2027");
    expect(periodText({ from: "2026-12-07", to: "2026-12-07" })).toBe("Dec 7, 2026");
  });

  it("names only the labels the reader may see, whole words only", () => {
    const names = { "Person 1": { person_id: "p_ada", name: "Ada" }, "Person 2": { person_id: "p_ben", name: null } };
    expect(withNames("Person 1 and Person 2 and Person 3; Person 10", names)).toBe("Ada and Person 2 and Person 3; Person 10");
    // However the check accepts a label: any case, spacing or leading zeros.
    expect(withNames("person 1, Person 01, PERSON  1, Personnel 1", names)).toBe("Ada, Ada, Ada, Personnel 1");
  });

  it("groups reports by period once, however the list interleaves them", () => {
    const custom = insight("ins_custom", { period: { from: "2026-12-01", to: "2026-12-13" } });
    const groups = groupByPeriod([insight("ins_org"), custom, TEAM]);
    expect(groups.map((group) => [group.key, group.insights.map((item) => item.insight_id)])).toEqual([
      ["2026-12-07..2026-12-13", ["ins_org", "ins_team"]],
      ["2026-12-01..2026-12-13", ["ins_custom"]],
    ]);
  });

  it("knows who may generate: the org, any team, or some of theirs", () => {
    expect(mayGenerate(listOf([]))).toBe(true);
    expect(mayGenerate(listOf([], { may_generate: { org: false, teams: ["own_platform"] } }))).toBe(true);
    expect(mayGenerate(listOf([], { may_generate: { org: false, teams: [] } }))).toBe(false);
  });
});

describe("insights screen", () => {
  it("groups reports by period, newest first, with every section and names in place of labels", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([insight("ins_org"), TEAM, OLDER])).on(`GET ${SETTINGS}`, settingsOf());
    const host = await show(fake);
    expect([...host.querySelectorAll("section[data-period] > h3")].map((node) => node.textContent)).toEqual(["Dec 7 to Dec 13, 2026", "Nov 30 to Dec 6, 2026"]);
    expect(articles(host).map((node) => node.dataset.insight)).toEqual(["ins_org", "ins_team", "ins_old"]);
    const first = articles(host)[0];
    expect(first.querySelector("h3")?.textContent).toBe("Sessions up 20% on 120");
    expect(first.textContent).toContain("Organization: Acme");
    expect(first.textContent).toContain("Ada Lovelace led with 40 sessions; Person 2 started using Codex.");
    expect(first.textContent).not.toContain("Person 1");
    expect([...first.querySelectorAll('[aria-label="Highlights"] li')].map((node) => [node.getAttribute("data-tone"), node.textContent])).toEqual([
      ["good", "GoodCodex adoptionPerson 2 ran 12 Codex sessions."],
      ["watch", "WatchPressurePlatform hit limits on 3 days."],
    ]);
    expect(first.querySelector('[aria-label="Risks"]')?.textContent).toBe("Two people never reported2 of 10 managed people never reported.");
    expect(first.querySelector('[aria-label="Recommendations"]')?.textContent).toBe(
      "Move Platform to MaxWhy: Platform hit limits on 3 days.Do: Open a seat request for Platform.For Platform",
    );
    expect(first.querySelector("footer")?.textContent).toContain("Written by claude-sonnet-5-5 on claude for Grace Hopper, 2026-12-14.");
    // A report with nothing to highlight shows no empty sections.
    expect(articles(host)[1].querySelector('[aria-label="Highlights"]')).toBeNull();
    expect(articles(host)[1].textContent).toContain("Team: Platform");
    expect(hint(host)).toBe(GENERATE_HINT);
    // A browser cannot open Bridge, so nothing links to it.
    expect(host.querySelector('a[href^="bridge:"]')).toBeNull();
  });

  it("filters by scope through the API and keeps the other scopes on offer", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, (sent: Sent) => (new URL(sent.url).searchParams.get("scope") === "team:own_platform" ? listOf([TEAM]) : listOf([insight("ins_org"), TEAM])))
      .on(`GET ${SETTINGS}`, settingsOf());
    const host = await show(fake);
    await choose("Scope", "Platform (Team)");
    expect(fake.sent.filter((sent) => sent.path === BASE).map((sent) => new URL(sent.url).search)).toEqual(["", "?scope=team%3Aown_platform"]);
    expect(articles(host).map((node) => node.dataset.insight)).toEqual(["ins_team"]);
    await choose("Scope", "Acme (Organization)");
    expect(new URL(fake.sent.at(-1)?.url ?? "").searchParams.get("scope")).toBe("org");
  });

  it("loads older insights from the cursor and appends them", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, (sent: Sent) => (new URL(sent.url).searchParams.get("cursor") === "c_next" ? listOf([OLDER]) : listOf([insight("ins_org")], { next_cursor: "c_next" })))
      .on(`GET ${SETTINGS}`, settingsOf());
    const host = await show(fake);
    await click(byText("Load older insights"));
    expect(articles(host).map((node) => node.dataset.insight)).toEqual(["ins_org", "ins_old"]);
    expect(host.textContent).not.toContain("Load older insights");
  });

  it("lets older insights load again after the filter changed mid-page", async () => {
    let answer!: (list: InsightList) => void;
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, (sent: Sent) =>
        new URL(sent.url).searchParams.get("cursor") === "c_next" ? new Promise<InsightList>((resolve) => { answer = resolve; }) : listOf([insight("ins_org"), TEAM], { next_cursor: "c_next" }),
      )
      .on(`GET ${SETTINGS}`, settingsOf());
    await show(fake);
    await click(byText("Load older insights"));
    expect(byText<HTMLButtonElement>("Load older insights").disabled).toBe(true);
    await choose("Scope", "Platform (Team)");
    answer(listOf([OLDER]));
    expect(byText<HTMLButtonElement>("Load older insights").disabled).toBe(false);
  });

  it("says when there is nothing yet, and when telemetry is off", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([], { level: 0 })).on(`GET ${SETTINGS}`, settingsOf());
    const host = await show(fake);
    expect(host.textContent).toContain("Agent telemetry is off, so there are no figures to report on.");
    expect(host.textContent).toContain("No insights yet. Generate one in Bridge, under Usage.");
  });

  it("lets a team admin read and generate for their teams, without the digest channels", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([TEAM], { may_generate: { org: false, teams: ["own_platform"] } }));
    const host = await show(fake, TEAM_ADMIN);
    expect(fake.count(`GET ${SETTINGS}`)).toBe(0);
    expect(host.querySelector('section[aria-label="Weekly digest"]')).toBeNull();
    expect(hint(host)).toBe(GENERATE_HINT);
  });

  it("says nothing about generating to a reader who may generate nothing", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([], { may_generate: { org: false, teams: [] } }));
    const host = await show(fake, { ...ORG, role: "member" });
    expect(hint(host)).toBeNull();
    expect(host.textContent).toContain("No insights yet. An admin generates them in Bridge.");
  });

  it("shows where the digest goes and its last failure", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([])).on(
      `GET ${SETTINGS}`,
      settingsOf({
        channels: [
          { channel_id: "ch_aaaaaaaaaaaa", kind: "slack", hint: "hooks.slack.com/…XYZ1" },
          { channel_id: "ch_bbbbbbbbbbbb", kind: "email", people: ["p_ada", "p_ben"] },
        ],
        last_failure: { at: "2026-12-14T09:01:00.000Z", channel_id: "ch_aaaaaaaaaaaa", kind: "slack", error: "Slack answered 404." },
      }),
    );
    const host = await show(fake);
    expect([...host.querySelectorAll('[aria-label="Digest goes to"] li')].map((node) => node.textContent)).toEqual(["Slack hooks.slack.com/…XYZ1", "Email Ada Lovelace, Ben Ng"]);
    expect(host.querySelector("[data-failure]")?.textContent).toBe("Last digest failed on 2026-12-14: Slack answered 404.");
  });

  it("saves the digest channels, keeping stored ones by id, and shows a new webhook's secret once", async () => {
    const saved = { channels: [], last_failure: null, signing_secrets: [] as { channel_id: string; secret: string }[] };
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, listOf([]))
      .on(`GET ${SETTINGS}`, settingsOf({ channels: [{ channel_id: "ch_aaaaaaaaaaaa", kind: "slack", hint: "hooks.slack.com/…XYZ1" }] }))
      .on(`PUT ${SETTINGS}`, () => ({
        ...saved,
        channels: [
          { channel_id: "ch_aaaaaaaaaaaa", kind: "slack", hint: "hooks.slack.com/…XYZ1" },
          { channel_id: "ch_cccccccccccc", kind: "webhook", hint: "hooks.acme.test/…" },
          { channel_id: "ch_dddddddddddd", kind: "email", people: ["p_ada"] },
        ],
        signing_secrets: [{ channel_id: "ch_cccccccccccc", secret: "whsec_not_a_real_secret" }],
      }));
    const host = await show(fake);
    await click(byText("Edit channels"));
    await type(document.getElementById("digest-webhook") as HTMLInputElement, "https://hooks.acme.test/bridge");
    await click(inDialog("Add webhook"));
    await click(inDialog("Add email"));
    await click(inDialog("Save channels"));
    expect(writes(fake)).toEqual([
      {
        method: "PUT",
        path: SETTINGS,
        body: { channels: [{ channel_id: "ch_aaaaaaaaaaaa" }, { kind: "webhook", url: "https://hooks.acme.test/bridge" }, { kind: "email", people: ["p_ada"] }] },
      },
    ]);
    expect(document.querySelector("[data-secret]")?.textContent).toBe("whsec_not_a_real_secret");
    expect(document.body.textContent).toContain("hooks.acme.test/…");
    await click(byText("Done"));
    expect(host.textContent).toContain("Saved where the weekly digest goes.");
    expect(fake.count(`GET ${SETTINGS}`)).toBe(2);
  });

  it("keeps unchanged email recipients on their channel, so pending deliveries survive an edit", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, listOf([]))
      .on(`GET ${SETTINGS}`, settingsOf({ channels: [{ channel_id: "ch_bbbbbbbbbbbb", kind: "email", people: ["p_ada"] }] }))
      .on(`PUT ${SETTINGS}`, () => ({ channels: [], last_failure: null, signing_secrets: [] }));
    await show(fake);
    await click(byText("Edit channels"));
    await type(slackInput(), "https://hooks.slack.com/services/T/B/C");
    await click(inDialog("Add Slack"));
    await click(inDialog("Save channels"));
    expect(writes(fake)[0]?.body).toEqual({ channels: [{ kind: "slack", url: "https://hooks.slack.com/services/T/B/C" }, { channel_id: "ch_bbbbbbbbbbbb" }] });
  });

  it("removes only the draft asked, even after an earlier one went", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([])).on(`GET ${SETTINGS}`, settingsOf());
    await show(fake);
    await click(byText("Edit channels"));
    for (const url of ["https://hooks.slack.com/services/T/B/X", "https://hooks.slack.com/services/T/B/Y"]) {
      await type(slackInput(), url);
      await click(inDialog("Add Slack"));
    }
    await click(inDialog("Remove"));
    await type(slackInput(), "https://hooks.slack.com/services/T/B/Y");
    await click(inDialog("Add Slack"));
    const drafts = () => [...document.querySelectorAll('[aria-label="Digest channels"] [data-channel="slack"]')].map((node) => node.textContent);
    expect(drafts()).toHaveLength(2);
    await click(inDialog("Remove"));
    expect(drafts()).toHaveLength(1);
  });

  it("keeps the dialog open with the reason when saving is refused", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, listOf([]))
      .on(`GET ${SETTINGS}`, settingsOf())
      .on(`PUT ${SETTINGS}`, () => refusal(503, "insight_secrets_unavailable"));
    await show(fake);
    await click(byText("Edit channels"));
    await type(document.getElementById("digest-slack") as HTMLInputElement, "https://hooks.slack.com/services/T/B/C");
    await click(inDialog("Add Slack"));
    await click(inDialog("Save channels"));
    expect(document.querySelector('[data-slot="dialog-popup"] [role="alert"]')?.textContent).toBe(
      "Slack and webhook digests are not set up on this Bridge Cloud yet. Use email for now.",
    );
  });

  it("caps the digest at five channels", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([])).on(`GET ${SETTINGS}`, settingsOf());
    await show(fake);
    await click(byText("Edit channels"));
    for (let i = 0; i < 6; i += 1) {
      await type(slackInput(), `https://hooks.slack.com/services/T/B/${i}`);
      await click(inDialog("Add Slack"));
    }
    expect(document.querySelectorAll('[aria-label="Digest channels"] li[data-channel]').length).toBe(5);
    expect(document.querySelector('[data-slot="dialog-popup"] [role="alert"]')?.textContent).toBe("The digest goes to at most 5 channels.");
  });
});
