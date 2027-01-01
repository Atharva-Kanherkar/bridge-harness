// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BudgetList, BudgetStatus } from "../api";
import type { OrgView } from "../Console";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, MEMBER, noReload, ORG, render, type, type Sent } from "../test/harness";
import { BudgetsScreen, budgetDollars, thresholdList } from "./BudgetsScreen";

const BASE = "/v1/organizations/org_1/budgets";
const USD = 1_000_000;

const days = (totals: number[]) => totals.map((total, index) => ({ day: `2026-12-${String(index + 1).padStart(2, "0")}`, total_microusd: total }));

const budget = (id: string, extra: Partial<BudgetStatus> = {}): BudgetStatus => ({
  budget_id: id,
  target_kind: "person",
  target_id: "p_ada",
  target_name: "Ada Lovelace",
  month_microusd: 50 * USD,
  thresholds: [50, 80, 100],
  channels: [],
  last_failure: null,
  can_edit: true,
  month: "2026-12",
  spent: { api_key_microusd: 41 * USD, seats_microusd: 0, total_microusd: 41 * USD, unpriced_turns: 0 },
  percent: 82,
  forecast_microusd: 70 * USD,
  fired: [50, 80],
  sent: [],
  days: days([5, 12, 20, 33, 41].map((value) => value * USD)),
  ...extra,
});

const listOf = (budgets: BudgetStatus[], extra: Partial<BudgetList> = {}): BudgetList => ({
  month: "2026-12",
  today: "2026-12-05",
  level: 1,
  may_create: { org: true, team: true, person: true },
  budgets,
  people: { p_ada: { name: "Ada Lovelace", email: "ada@acme.test" }, p_ben: { name: "Ben Ng", email: null } },
  choices: {
    people: [
      { person_id: "p_ada", name: "Ada Lovelace", email: "ada@acme.test" },
      { person_id: "p_ben", name: "Ben Ng", email: null },
    ],
    teams: [{ id: "own_platform", name: "Platform" }],
  },
  ...extra,
});

const ORG_BUDGET = budget("bud_org", {
  target_kind: "org",
  target_id: "org_1",
  target_name: "Acme",
  month_microusd: 1000 * USD,
  spent: { api_key_microusd: 90 * USD, seats_microusd: 200 * USD, total_microusd: 290 * USD, unpriced_turns: 3 },
  percent: 29,
  forecast_microusd: 1200 * USD,
  fired: [],
  days: days([60, 120, 180, 240, 290].map((value) => value * USD)),
  channels: [
    { channel_id: "ch_aaaaaaaaaaaa", kind: "slack", hint: "hooks.slack.com/…XYZ1" },
    { channel_id: "ch_bbbbbbbbbbbb", kind: "email", people: ["p_ada", "p_ben"] },
  ],
  last_failure: { at: "2026-12-04T10:00:00.000Z", channel_id: "ch_bbbbbbbbbbbb", kind: "email", error: "Email is not set up." },
});

const show = (fake: FakeCloud, org: OrgView = ORG) => render(<BudgetsScreen api={apiFor(fake)} org={org} selfId="p_self" reload={noReload} />);
const cells = (host: HTMLElement, id: string) => [...(host.querySelector(`tr[data-budget="${id}"]`)?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent);
const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const writes = (fake: FakeCloud) => fake.writes().map((sent: Sent) => ({ method: sent.method, path: sent.path, body: sent.body }));

beforeEach(() => {
  window.history.replaceState(null, "", "/org_1/budgets");
});

afterEach(async () => {
  await cleanup();
});

describe("budgets", () => {
  it("lists each budget with spend, forecast, thresholds and masked channels, and charts the first", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([ORG_BUDGET, budget("bud_ada")]));
    const host = await show(fake);
    expect([...host.querySelectorAll('table[aria-label="Budgets"] thead th')].map((cell) => cell.textContent)).toEqual([
      "Budget for",
      "Monthly budget",
      "Spent",
      "Used",
      "Forecast",
      "Alerts",
      "Alerts go to",
      "Actions",
    ]);
    expect(cells(host, "bud_org")).toEqual([
      "AcmeOrganization",
      "$1,000.00",
      "$290.00$90.00 API keys, $200.00 seats3 unpriced turns not counted",
      "29%",
      "$1,200.00over budget",
      "50%80%100%",
      "Slack hooks.slack.com/…XYZ1Email Ada Lovelace, Ben NgLast alert failed on 2026-12-04: Email is not set up.",
      "EditArchive",
    ]);
    expect(cells(host, "bud_ada").slice(0, 6)).toEqual(["Ada LovelacePerson", "$50.00", "$41.00$41.00 API keys, $0.00 seats", "82%", "$70.00over budget", "50% reached80% reached100%"]);
    expect(host.querySelector('tr[data-budget="bud_ada"] a')?.getAttribute("href")).toBe("/org_1/people/p_ada");
    expect(host.textContent).toContain("for December 2026");
    expect(host.textContent).not.toMatch(/equivalent value counts/i);

    const chart = host.querySelector('svg[role="img"]');
    expect(chart?.getAttribute("aria-label")).toContain("$290.00 spent so far of a $1,000.00 budget; forecast $1,200.00");
    expect([...(chart?.querySelectorAll("[data-line]") ?? [])].map((line) => line.getAttribute("data-line"))).toEqual(["budget", "forecast", "spent"]);
    await choose("Chart", "Ada Lovelace (Person)");
    expect(host.querySelector('svg[role="img"]')?.getAttribute("aria-label")).toContain("$41.00 spent so far of a $50.00 budget");
    expect(host.querySelector("h2")?.textContent).toBe("December 2026: Ada Lovelace");
  });

  it("says sent only for a threshold a channel took, and reached for the rest", async () => {
    const delivered = budget("bud_ben", {
      target_id: "p_ben",
      target_name: "Ben Ng",
      channels: [{ channel_id: "ch_cccccccccccc", kind: "webhook", hint: "hooks.example.com/…a9f2" }],
      fired: [50, 80],
      sent: [80],
    });
    const host = await show(new FakeCloud().on(`GET ${BASE}`, listOf([delivered])));
    expect(cells(host, "bud_ben")[5]).toBe("50% reached80% sent100%");
  });

  it("sets a person budget with email and a webhook, then shows the signing secret once", async () => {
    let listed = listOf([]);
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, () => listed)
      .on(`POST ${BASE}`, () => {
        listed = listOf([budget("bud_new")]);
        return {
          budget: { ...budget("bud_new"), channels: [{ channel_id: "ch_cccccccccccc", kind: "webhook", hint: "hooks.example.com/…9f2c" }, { channel_id: "ch_dddddddddddd", kind: "email", people: ["p_ada"] }] },
          signing_secrets: [{ channel_id: "ch_cccccccccccc", secret: "whsec_onetime" }],
        };
      });
    const host = await show(fake);
    expect(host.textContent).toContain("No budgets yet.");
    await click(byText("New budget"));
    await choose("For", "A person");
    // The email picker starts on the first person, never on placeholder text (muted text fails contrast in dark).
    const emailPicker = document.querySelector<HTMLElement>('[role="dialog"] [role="combobox"][aria-label="Email someone"]');
    expect(emailPicker?.textContent).not.toBe("");
    expect(emailPicker?.textContent).not.toContain("Everyone is added");
    // Two pickers list the same people; pick the email first, so the person picker is the only one offering Ada.
    await choose("Email someone", "Ada Lovelace");
    await click(inDialog("Add email"));
    await choose("Person", "Ada Lovelace");
    await type(input("budget-amount"), "50");
    await type(input("budget-thresholds"), "80, 100");
    await type(input("budget-webhook"), "https://hooks.example.com/bridge/9f2c");
    await click(inDialog("Add webhook"));
    expect([...document.querySelectorAll('[aria-label="Alert channels"] li')].map((item) => item.getAttribute("data-channel"))).toEqual(["email", "webhook"]);
    await click(inDialog("Set budget"));
    expect(writes(fake)).toEqual([
      {
        method: "POST",
        path: BASE,
        body: {
          target_kind: "person",
          target_id: "p_ada",
          month_microusd: 50 * USD,
          thresholds: [80, 100],
          channels: [{ kind: "webhook", url: "https://hooks.example.com/bridge/9f2c" }, { kind: "email", people: ["p_ada"] }],
        },
      },
    ]);
    expect(document.querySelector("[data-secret]")?.textContent).toBe("whsec_onetime");
    expect(document.body.textContent).toContain("hooks.example.com/…9f2c");
    await click(inDialog("Done"));
    expect(document.querySelector("[data-secret]")).toBeNull();
    expect(host.textContent).toContain("Set the budget for Ada Lovelace: $50.00 a month.");
    expect(host.querySelector('tr[data-budget="bud_new"]')).not.toBeNull();
    expect(fake.count(`GET ${BASE}`)).toBe(2);
  });

  it("keeps a stored channel, drops a removed one, and changes the amount", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, listOf([ORG_BUDGET]))
      .on(`PATCH ${BASE}/bud_org`, { budget: ORG_BUDGET, signing_secrets: [] });
    await show(fake);
    await click(byText("Edit"));
    expect(document.querySelector('[data-slot="dialog-popup"] h2')?.textContent).toBe("Edit the budget for Acme");
    expect(input("budget-amount").value).toBe("1000");
    await click(document.querySelector('[aria-label="Remove Ben Ng"]') as HTMLElement);
    await type(input("budget-amount"), "1,500");
    await click(inDialog("Save budget"));
    expect(writes(fake)).toEqual([
      {
        method: "PATCH",
        path: `${BASE}/bud_org`,
        body: { month_microusd: 1500 * USD, thresholds: [50, 80, 100], channels: [{ channel_id: "ch_aaaaaaaaaaaa" }, { kind: "email", people: ["p_ada"] }] },
      },
    ]);
  });

  it("shows the server's reason in the form", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, listOf([]))
      .on(`POST ${BASE}`, () => Response.json({ error: "bad_request", detail: "body.channels[0].url: an https URL on a public host name, at most 2048 characters" }, { status: 400 }));
    await show(fake);
    await click(byText("New budget"));
    await type(input("budget-amount"), "100");
    await type(input("budget-webhook"), "https://intranet/x");
    await click(inDialog("Add webhook"));
    await click(inDialog("Set budget"));
    expect(document.querySelector('[data-slot="dialog-popup"] [role="alert"]')?.textContent).toBe(
      "Alerts go to: an https URL on a public host name, at most 2048 characters",
    );
  });

  it("checks the amount and thresholds before sending", async () => {
    expect([budgetDollars("50"), budgetDollars("$1,250.50"), budgetDollars("0"), budgetDollars("abc")]).toEqual([50 * USD, 1250.5 * USD, null, null]);
    expect([thresholdList("100, 50"), thresholdList("80,80"), thresholdList("0"), thresholdList("1,2,3,4,5,6")]).toEqual([[50, 100], null, null, null]);
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([]));
    await show(fake);
    await click(byText("New budget"));
    await click(inDialog("Set budget"));
    expect(document.querySelector('[data-slot="dialog-popup"] [role="alert"]')?.textContent).toContain("Enter a monthly budget");
    await type(input("budget-amount"), "10");
    await type(input("budget-thresholds"), "80, 250");
    await click(inDialog("Set budget"));
    expect(document.querySelector('[data-slot="dialog-popup"] [role="alert"]')?.textContent).toContain("1 to 5 different percentages");
    expect(fake.writes()).toEqual([]);
  });

  it("archives a budget after asking", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}`, listOf([budget("bud_ada")]))
      .on(`POST ${BASE}/bud_ada:archive`, { budget: { ...budget("bud_ada"), archived_at: "2026-12-05T00:00:00.000Z" } });
    const host = await show(fake);
    await click(byText("Archive"));
    expect(document.body.textContent).toContain("Archive the budget for Ada Lovelace?");
    await click(inDialog("Archive"));
    expect(writes(fake)).toEqual([{ method: "POST", path: `${BASE}/bud_ada:archive`, body: undefined }]);
    expect(host.textContent).toContain("Archived the budget for Ada Lovelace. Its alerts stopped.");
  });

  it("offers a team admin person budgets only, and no edit on their team's budget", async () => {
    const team = budget("bud_team", { target_kind: "team", target_id: "own_platform", target_name: "Platform", can_edit: false });
    const fake = new FakeCloud().on(
      `GET ${BASE}`,
      listOf([team, budget("bud_ada")], { may_create: { org: false, team: false, person: true }, choices: { people: listOf([]).choices.people, teams: [] } }),
    );
    const host = await show(fake, { ...ORG, role: "member", teamAdmin: true });
    expect(cells(host, "bud_team").at(-1)).toBe("");
    expect(host.querySelector('tr[data-budget="bud_team"] a')?.getAttribute("href")).toBe("/org_1/teams-usage/own_platform");
    await click(byText("New budget"));
    const trigger = document.querySelector<HTMLElement>('[aria-label="For"]');
    await click(trigger as HTMLElement);
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(["A person"]);
  });

  it("shows a team admin a budget that only covers them, without claiming it alerts nobody", async () => {
    const whole = budget("bud_org", { target_kind: "org", target_id: "org_1", target_name: "Acme", can_edit: false, channels: undefined, last_failure: undefined, sent: undefined, spent: { total_microusd: 41 * USD, unpriced_turns: 0 } });
    const around = { ...whole, budget_id: "bud_around", target_kind: "team" as const, target_id: "own_parent", target_name: "Parent" };
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([whole, around], { may_create: { org: false, team: false, person: true } }));
    const host = await show(fake, { ...ORG, role: "member", teamAdmin: true });
    for (const id of ["bud_org", "bud_around"]) {
      expect(cells(host, id)[6]).toBe("Shown to those who manage it");
      expect(cells(host, id)[7]).toBe("");
      expect(host.querySelector(`tr[data-budget="${id}"] a`)).toBeNull();
    }
  });

  it("says when telemetry is off and still lists budgets", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([budget("bud_ada", { spent: { api_key_microusd: 0, seats_microusd: 0, total_microusd: 0, unpriced_turns: 0 }, percent: 0, fired: [] })], { level: 0 }));
    const host = await show(fake);
    expect(host.textContent).toContain("Agent telemetry is off");
    expect(host.querySelector('a[href="/org_1/policy"]')?.textContent).toBe("Turn it on in Policy");
    expect(host.querySelector('tr[data-budget="bud_ada"]')).not.toBeNull();
  });

  it("shows a member where their budgets stand, with nothing to change and nobody alerted by name", async () => {
    const { channels: _, last_failure: __, sent: ___, ...covering } = budget("bud_mine", { can_edit: false, spent: { total_microusd: 41 * USD, unpriced_turns: 0 } });
    const fake = new FakeCloud().on(`GET ${BASE}`, listOf([covering], { may_create: { org: false, team: false, person: false }, people: {}, choices: { people: [], teams: [] } }));
    const host = await show(fake, MEMBER);
    expect([...host.querySelectorAll("thead th")].map((cell) => cell.textContent)).toEqual(["Budget for", "Monthly budget", "Spent", "Used", "Forecast", "Alerts"]);
    expect(cells(host, "bud_mine")[2]).toBe("$41.00");
    expect(cells(host, "bud_mine")[5]).toBe("50% reached80% reached100%");
    expect(host.querySelector(`tr[data-budget="bud_mine"] a`)).toBeNull();
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).not.toContain("New budget");
  });
});
