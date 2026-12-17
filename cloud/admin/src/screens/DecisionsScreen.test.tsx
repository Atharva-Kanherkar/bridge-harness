// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Decision, DecisionList, DecisionRunReport, Seat } from "../api";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, noReload, ORG, refusal, render, type, type Sent } from "../test/harness";
import { DecisionsScreen, proposalText } from "./DecisionsScreen";

const BASE = "/v1/organizations/org_1/decisions";
const USD = 1_000_000;

const seat = (extra: Partial<Seat> = {}): Seat => ({
  seat_id: "seat_ada",
  person_id: "p_ada",
  harness: "claude",
  plan: "pro",
  plan_label: null,
  monthly_microusd: 20 * USD,
  billing_source: "company_card",
  payment_ref: "PO-1",
  started_on: "2026-09-01",
  ended_on: null,
  approved_by: null,
  note: null,
  created_at: "2026-09-01T00:00:00.000Z",
  updated_at: "2026-09-01T00:00:00.000Z",
  ...extra,
});

const decision = (id: string, extra: Partial<Decision> = {}): Decision => ({
  decision_id: id,
  seat_id: "seat_ada",
  person_id: "p_ada",
  harness: "claude",
  kind: "upgrade",
  evidence: { weekly_peaks: [96, 92, null, 94], peak_weeks: 3, cap_hits_30d: 2, rate_limit_days_30d: null, active_days_30d: 22, ratio_from: 1 },
  reason_text: "Reached 90% of the weekly limit in 3 of the last 4 weeks, on 22 days of the last 30. Max 5x is the next plan up.",
  status: "pending",
  source: "rule",
  plan: "max5x",
  plan_label: null,
  monthly_microusd: 100 * USD,
  created_at: "2026-12-10T04:00:00.000Z",
  updated_at: "2026-12-10T04:00:00.000Z",
  decided_by: null,
  decided_at: null,
  comment: null,
  seat: seat(),
  ...extra,
});

const report = (extra: Partial<DecisionRunReport> = {}): DecisionRunReport => ({
  at: "2026-12-12T04:00:00.000Z",
  today: "2026-12-12",
  dry_run: false,
  seats: 5,
  proposed: [],
  created: 1,
  updated: 2,
  expired: 0,
  skipped_counts: { not_seen: 1, stalled: 0, cooldown: 1 },
  skipped: [
    { seat_id: "seat_ben", person_id: "p_ben", harness: "codex", reason: "not_seen" },
    { seat_id: "seat_cy", person_id: "p_cy", harness: "claude", reason: "cooldown" },
  ],
  ...extra,
});

const PEOPLE = { p_ada: { name: "Ada Lovelace", email: "ada@acme.test" }, p_ben: { name: "Ben Ng", email: null }, p_cy: { name: null, email: "cy@acme.test" } };

const list = (status: "open" | "history", decisions: Decision[], lastRun: DecisionRunReport | null = report()): DecisionList => ({
  status,
  today: "2026-12-12",
  decisions,
  last_run: lastRun,
  people: PEOPLE,
});

/** A cloud answering the open and history lists by query. */
function cloudWith(open: () => Decision[], history: () => Decision[] = () => [], lastRun: DecisionRunReport | null = report()) {
  return new FakeCloud().on(`GET ${BASE}`, (sent: Sent) => (new URL(sent.url).searchParams.get("status") === "history" ? list("history", history(), lastRun) : list("open", open(), lastRun)));
}

const show = (fake: FakeCloud) => render(<DecisionsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
const row = (host: HTMLElement, id: string) => [...(host.querySelector(`tr[data-decision="${id}"]`)?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent);
const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const writes = (fake: FakeCloud) => fake.writes().map((sent) => ({ method: sent.method, path: sent.path.split("?")[0], query: new URL(sent.url).search, body: sent.body }));

beforeEach(() => {
  window.history.replaceState(null, "", "/org_1/decisions");
});

afterEach(async () => {
  await cleanup();
});

describe("plan decisions", () => {
  it("lists open items with the person, seat, proposal, reason, evidence and source, and the last run with every skip", async () => {
    const request = decision("dec_req", {
      kind: "new_seat",
      source: "request",
      seat_id: null,
      seat: null,
      person_id: "p_ben",
      harness: "codex",
      plan: "chatgpt_plus",
      monthly_microusd: null,
      evidence: {},
      reason_text: "Need it for code reviews",
      status: "held",
    });
    const warning = decision("dec_budget", { kind: "budget_warning", person_id: null, harness: null, seat_id: null, seat: null, plan: null, monthly_microusd: null, evidence: { seats_monthly_microusd: 850 * USD, budget_month_microusd: 1000 * USD, percent: 85 }, reason_text: "Open seats cost $850.00 a month, 85% of the organization's $1,000.00 budget." });
    const host = await show(cloudWith(() => [decision("dec_up"), request, warning]));
    expect(host.querySelector("h1")?.textContent).toBe("Plan decisions");
    expect([...host.querySelectorAll('table[aria-label="Open decisions"] thead th')].map((cell) => cell.textContent)).toEqual(["Person", "Seat", "Proposal", "Why", "Source", "Made", "Actions"]);
    expect(row(host, "dec_up")).toEqual([
      "Ada Lovelace",
      "Claude Pro$20.00 a month",
      "UpgradeUpgrade to Max 5x at $100.00 a month",
      "Reached 90% of the weekly limit in 3 of the last 4 weeks, on 22 days of the last 30. Max 5x is the next plan up.EvidenceWeekly peaks (%)96, 92, none, 94Weeks at the threshold35-hour limit hits, 30 days2Rate-limited days, 30 daysNot measuredActive days, last 3022",
      "Rule",
      "2026-12-10",
      "ApproveHoldDismiss",
    ]);
    // A held request has no Hold; the seat it asks for does not exist yet.
    expect(row(host, "dec_req")).toEqual(["Ben Ng", "No Codex seat yet", "New seatHeldNew Codex seat on ChatGPT Plus", "Need it for code reviews", "Request", "2026-12-10", "ApproveDismiss"]);
    expect(row(host, "dec_budget").slice(0, 3)).toEqual(["The organization", "All open seats", "Budget warningReview seat spend"]);
    expect(row(host, "dec_budget")[6]).toBe("AcknowledgeHoldDismiss");
    const last = host.querySelector('[data-run="last"]')?.textContent ?? "";
    expect(last).toContain("Last run 2026-12-12 04:00 UTC judged 5 seats: 1 new, 2 updated, 0 expired.");
    expect(last).toContain("Skipped 2: 1 never seen on that harness, 1 started or decided in the last 30 days.");
    expect([...host.querySelectorAll('[aria-label="Skipped seats"] li')].map((item) => item.textContent)).toEqual([
      "Ben Ng, Codex: never seen on that harness",
      "cy@acme.test, Claude: started or decided in the last 30 days",
    ]);
    expect(byText<HTMLButtonElement>("Open (3)", '[role="tab"]')).toBeTruthy();
  });

  it("names a person whose agent data was deleted as Deleted person", async () => {
    const host = await show(cloudWith(() => [decision("dec_gone", { person_id: "deleted_0123456789abcdef" })]));
    expect(row(host, "dec_gone")[0]).toBe("Deleted person");
  });

  it("says when the rules have not run and nothing waits", async () => {
    const host = await show(cloudWith(() => [], () => [], null));
    expect(host.textContent).toContain("The rules have not run yet.");
    expect(host.textContent).toContain("Nothing to decide.");
  });

  it("approves an upgrade with the plan and price changed, from a day, and reloads", async () => {
    let open = [decision("dec_up")];
    const fake = cloudWith(() => open).on(`POST ${BASE}/dec_up:approve`, () => {
      open = [];
      return { decision: { ...decision("dec_up"), status: "approved" }, ended: seat({ ended_on: "2026-12-20" }), seat: seat({ seat_id: "seat_new", plan: "max20x" }) };
    });
    const host = await show(fake);
    await click(byText("Approve"));
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Approve: Upgrade to Max 5x at $100.00 a month");
    expect(input("decision-price").value).toBe("100");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("The organization's latest price on this plan");
    // Another plan clears the proposal's price and its hint; the proposed plan brings them back.
    await choose("Plan", "Max 20x");
    expect(input("decision-price").value).toBe("");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("What the organization pays each month for this seat.");
    await choose("Plan", "Max 5x");
    expect(input("decision-price").value).toBe("100");
    await choose("Plan", "Max 20x");
    await click(inDialog("Approve"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Enter a monthly price in dollars");
    await type(input("decision-price"), "200");
    await type(input("decision-day"), "2026-08-01");
    await click(inDialog("Approve"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("The date must be on or after 2026-09-01.");
    await type(input("decision-day"), "2026-12-20");
    await type(input("decision-comment"), "Agreed in the team sync");
    await click(inDialog("Approve"));
    expect(writes(fake)).toEqual([
      {
        method: "POST",
        path: `${BASE}/dec_up:approve`,
        query: "",
        body: { plan: "max20x", plan_label: null, monthly_microusd: 200 * USD, billing_source: "company_card", on: "2026-12-20", comment: "Agreed in the team sync" },
      },
    ]);
    expect(host.textContent).toContain("Approved: Ada Lovelace has a Max 20x seat from 2026-12-20.");
    expect(host.textContent).toContain("Nothing to decide.");
  });

  it("ends a seat for a cancel, acknowledges a budget warning, and shows a refusal in the dialog", async () => {
    const cancel = decision("dec_cancel", { kind: "cancel", plan: null, monthly_microusd: null, reason_text: "No Claude sessions in the last 30 days." });
    const warning = decision("dec_budget", { kind: "budget_warning", person_id: null, harness: null, seat_id: null, seat: null, plan: null, monthly_microusd: null, evidence: {} });
    const fake = cloudWith(() => [cancel, warning])
      .on(`POST ${BASE}/dec_cancel:approve`, () => refusal(409, "seat_ended"))
      .on(`POST ${BASE}/dec_budget:approve`, { decision: { ...warning, status: "approved" }, ended: null, seat: null });
    const host = await show(fake);
    await click(byText("Approve"));
    expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("End Ada Lovelace's Claude seat?");
    expect(document.getElementById("decision-price")).toBeNull();
    await type(input("decision-day"), "2026-12-31");
    await click(inDialog("End seat"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("That seat has already ended.");
    await click(inDialog("Cancel"));
    await click(byText("Acknowledge"));
    expect(document.getElementById("decision-day")).toBeNull();
    await click(inDialog("Acknowledge"));
    expect(writes(fake)).toEqual([
      { method: "POST", path: `${BASE}/dec_cancel:approve`, query: "", body: { on: "2026-12-31", comment: null } },
      { method: "POST", path: `${BASE}/dec_budget:approve`, query: "", body: { comment: null } },
    ]);
    expect(host.textContent).toContain("Acknowledged the budget warning.");
  });

  it("holds a pending item and dismisses one with a comment; History shows the outcome", async () => {
    let open = [decision("dec_up")];
    let history: Decision[] = [];
    const fake = cloudWith(
      () => open,
      () => history,
    )
      .on(`POST ${BASE}/dec_up:hold`, () => {
        open = [{ ...decision("dec_up"), status: "held" }];
        return { decision: open[0] };
      })
      .on(`POST ${BASE}/dec_up:dismiss`, () => {
        history = [{ ...decision("dec_up"), status: "dismissed", comment: "Next quarter", decided_at: "2026-12-12T09:00:00.000Z" }];
        open = [];
        return { decision: history[0] };
      });
    const host = await show(fake);
    await click(byText("Hold"));
    expect(row(host, "dec_up")[2]).toBe("UpgradeHeldUpgrade to Max 5x at $100.00 a month");
    expect(host.textContent).toContain("Held: Ada Lovelace, upgrade to max 5x at $100.00 a month.");
    await click(byText("Dismiss"));
    await type(input("dismiss-comment"), "Next quarter");
    await click(inDialog("Dismiss"));
    expect(writes(fake).map((sent) => [sent.path, sent.body])).toEqual([
      [`${BASE}/dec_up:hold`, {}],
      [`${BASE}/dec_up:dismiss`, { comment: "Next quarter" }],
    ]);
    await click(byText("History (1)", '[role="tab"]'));
    expect(row(host, "dec_up").slice(5)).toEqual(["2026-12-12", "DismissedNext quarter"]);
  });

  it("previews a run in a dialog and applies it with Run rules", async () => {
    const preview = report({
      dry_run: true,
      proposed: [{ kind: "cancel", seat_id: "seat_ada", person_id: "p_ada", harness: "claude", plan: null, monthly_microusd: null, reason_text: "No Claude sessions in the last 30 days.", action: "create" }],
      expired: 1,
    });
    const fake = cloudWith(() => []).on(`POST ${BASE}:run`, (sent: Sent) =>
      new URL(sent.url).searchParams.get("dry_run") === "1" ? { report: preview, people: PEOPLE } : { report: report({ created: 1, updated: 0, expired: 1 }), people: PEOPLE },
    );
    const host = await show(fake);
    await click(byText("Check now"));
    const dialog = document.querySelector('[role="dialog"]')?.textContent ?? "";
    expect(dialog).toContain("Would judge 5 seats: 1 new, 0 updated, 1 expired.");
    expect([...document.querySelectorAll('[aria-label="Would propose"] li')].map((item) => item.textContent)).toEqual(["Ada Lovelace: End the seat. No Claude sessions in the last 30 days."]);
    await click(inDialog("Run rules"));
    expect(writes(fake).map((sent) => sent.query)).toEqual(["?dry_run=1", ""]);
    expect(host.textContent).toContain("Ran the rules: 1 new, 0 updated, 1 expired.");
  });

  it("reads and saves the settings, naming a field the server refuses", async () => {
    const settings = {
      time_zone: "UTC",
      upgrade_peak_percent: 90,
      upgrade_peak_weeks: 3,
      upgrade_cap_hits: 6,
      upgrade_rate_limit_days: 6,
      upgrade_active_days: 15,
      downgrade_min_monthly_microusd: 100 * USD,
      downgrade_peak_percent: 80,
      cancel_active_days: 4,
      budget_warning_percent: 80,
    };
    let refuse = true;
    const fake = cloudWith(() => [])
      .on(`GET ${BASE}/settings`, { settings })
      .on(`PUT ${BASE}/settings`, (sent: Sent) =>
        refuse ? Response.json({ error: "bad_request", detail: "body.time_zone: an IANA time zone, such as Europe/Berlin" }, { status: 400 }) : { settings: sent.body },
      );
    const host = await show(fake);
    await click(byText("Settings"));
    expect(input("setting-time_zone").value).toBe("UTC");
    expect(input("setting-downgrade_min_monthly_microusd").value).toBe("100");
    await type(input("setting-time_zone"), "Mars/Base");
    await type(input("setting-upgrade_peak_weeks"), "two");
    await click(inDialog("Save settings"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Upgrade: weeks at that peak, of the last 4: a whole number.");
    await type(input("setting-upgrade_peak_weeks"), "2");
    await click(inDialog("Save settings"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Time zone: an IANA time zone, such as Europe/Berlin");
    refuse = false;
    await type(input("setting-time_zone"), "Asia/Tokyo");
    await click(inDialog("Save settings"));
    expect(fake.writes().at(-1)?.body).toEqual({ ...settings, time_zone: "Asia/Tokyo", upgrade_peak_weeks: 2 });
    expect(host.textContent).toContain("Saved the rules' settings.");
  });

  it("words every proposal kind", () => {
    const base = { harness: "claude", plan: "max5x", plan_label: null, monthly_microusd: null };
    expect(proposalText({ ...base, kind: "upgrade", plan: null })).toBe("Upgrade (no plan above; pick one)");
    expect(proposalText({ ...base, kind: "downgrade", plan: "pro", monthly_microusd: 20 * USD })).toBe("Downgrade to Pro at $20.00 a month");
    expect(proposalText({ ...base, kind: "change" })).toBe("Change to Max 5x");
    expect(proposalText({ ...base, kind: "new_seat", harness: "cursor", plan: "other", plan_label: "Cursor Ultra" })).toBe("New Cursor seat on Cursor Ultra");
  });
});
