// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { Decision, MyDecisions, Seat } from "../api";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, refusal, render, type } from "../test/harness";
import { requestText, SeatRequests } from "./SeatRequests";

const BASE = "/v1/organizations/org_1/decisions";
const USD = 1_000_000;

const seat: Seat = {
  seat_id: "seat_ada",
  person_id: "p_ada",
  harness: "claude",
  plan: "pro",
  plan_label: null,
  monthly_microusd: 20 * USD,
  billing_source: "company_card",
  payment_ref: null,
  started_on: "2026-09-01",
  ended_on: null,
  approved_by: null,
  note: null,
  created_at: "2026-09-01T00:00:00.000Z",
  updated_at: "2026-09-01T00:00:00.000Z",
};

const request = (id: string, extra: Partial<Decision> = {}): Decision => ({
  decision_id: id,
  seat_id: "seat_ada",
  person_id: "p_ada",
  harness: "claude",
  kind: "change",
  evidence: {},
  reason_text: "Hitting the weekly limit",
  status: "pending",
  source: "request",
  plan: "max5x",
  plan_label: null,
  monthly_microusd: 100 * USD,
  created_at: "2026-12-11T10:00:00.000Z",
  updated_at: "2026-12-11T10:00:00.000Z",
  decided_by: null,
  decided_at: null,
  comment: null,
  seat,
  ...extra,
});

const PLANS = { claude: ["pro", "max5x", "max20x", "other"], codex: ["chatgpt_plus", "chatgpt_pro", "other"], cursor: ["other"], other: ["other"] };
const mine = (extra: Partial<MyDecisions> = {}): MyDecisions => ({ seats: [seat], requests: [], plans: PLANS, ...extra });

const show = (fake: FakeCloud) => render(<SeatRequests api={apiFor(fake)} orgId="org_1" />);
const row = (host: HTMLElement, id: string) => [...(host.querySelector(`tr[data-request="${id}"]`)?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent);
const input = (id: string) => document.getElementById(id) as HTMLInputElement;

afterEach(cleanup);

describe("seat requests on My usage", () => {
  it("lists their seats and requests with status and comment, and withdraws an open one", async () => {
    let requests = [request("dec_open"), request("dec_done", { status: "dismissed", comment: "Next quarter", created_at: "2026-11-02T10:00:00.000Z" })];
    const fake = new FakeCloud()
      .on(`GET ${BASE}/mine`, () => mine({ requests }))
      .on(`POST ${BASE}/dec_open:withdraw`, () => {
        requests = [{ ...request("dec_open"), status: "withdrawn" }, requests[1] as Decision];
        return { decision: requests[0] };
      });
    const host = await show(fake);
    expect([...host.querySelectorAll('[aria-label="Your seats"] li')].map((item) => item.textContent)).toEqual(["Claude Pro, $20.00 a month, since 2026-09-01"]);
    expect(row(host, "dec_open")).toEqual(["2026-12-11", "Claude on Max 5x", "Hitting the weekly limit", "Waiting", "Withdraw"]);
    expect(row(host, "dec_done")).toEqual(["2026-11-02", "Claude on Max 5x", "Hitting the weekly limit", "DismissedNext quarter", ""]);
    await click(byText("Withdraw"));
    expect(fake.writes().map((sent) => [sent.path, sent.body])).toEqual([[`${BASE}/dec_open:withdraw`, {}]]);
    expect(host.textContent).toContain("Withdrew your request: Claude on Max 5x.");
    expect(row(host, "dec_open")[3]).toBe("Withdrawn");
  });

  it("asks for a new seat on a harness they lack, with a reason, and shows a refusal", async () => {
    let pending = false;
    const fake = new FakeCloud()
      .on(`GET ${BASE}/mine`, () => mine())
      .on(`POST ${BASE}/requests`, (sent) => (pending ? refusal(409, "decision_pending") : (pending = true) && { decision: request("dec_new", { kind: "new_seat", harness: "codex", seat_id: null, seat: null, plan: "chatgpt_pro", ...(sent.body as object) }) }));
    const host = await show(fake);
    await click(byText("Request a change"));
    // They have a Claude seat, so the form starts on the first harness they do not have.
    expect(document.querySelector('[role="dialog"] [aria-label="Harness"]')?.textContent).toBe("Codex");
    await click(inDialog("Send request"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Say why, so an admin can decide.");
    await choose("Plan", "ChatGPT Pro");
    await type(input("request-reason"), "Reviews on the Codex app");
    await click(inDialog("Send request"));
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ kind: "new_seat", harness: "codex", plan: "chatgpt_pro", plan_label: null, reason: "Reviews on the Codex app" }]);
    expect(host.textContent).toContain("Sent your request: A Codex seat on ChatGPT Pro.");
    await click(byText("Request a change"));
    await type(input("request-reason"), "Again");
    await click(inDialog("Send request"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("You already have an open request for this harness. Withdraw it first.");
  });

  it("asks for another plan on a seat, never the one it is on, and to end a seat", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}/mine`, () => mine()).on(`POST ${BASE}/requests`, (sent) => ({ decision: request("dec_x", sent.body as Partial<Decision>) }));
    await show(fake);
    await click(byText("Request a change"));
    await choose("What you need", "Another plan for a seat");
    const trigger = document.querySelector<HTMLElement>('[role="dialog"] [aria-label="Plan"]');
    await click(trigger as HTMLElement);
    const offered = [...document.querySelectorAll('[role="option"]')].map((item) => item.textContent);
    expect(offered).toContain("Max 5x");
    expect(offered).not.toContain("Pro");
    await choose("Plan", "Max 20x");
    await type(input("request-reason"), "Heavy agent weeks");
    await click(inDialog("Send request"));
    await click(byText("Request a change"));
    await choose("What you need", "End a seat");
    expect(document.querySelector('[role="dialog"] [aria-label="Plan"]')).toBeNull();
    await type(input("request-reason"), "Moving to design");
    await click(inDialog("Send request"));
    expect(fake.writes().map((sent) => sent.body)).toEqual([
      { kind: "change", seat_id: "seat_ada", plan: "max20x", plan_label: null, reason: "Heavy agent weeks" },
      { kind: "cancel", seat_id: "seat_ada", reason: "Moving to design" },
    ]);
  });

  it("offers only a new seat to someone with none, and names an other plan", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}/mine`, () => mine({ seats: [] })).on(`POST ${BASE}/requests`, (sent) => ({ decision: request("dec_y", { ...(sent.body as Partial<Decision>), seat: null, seat_id: null }) }));
    const host = await show(fake);
    expect(host.textContent).toContain("You have no paid agent seat here yet.");
    await click(byText("Request a change"));
    const what = document.querySelector<HTMLElement>('[role="dialog"] [aria-label="What you need"]');
    await click(what as HTMLElement);
    expect([...document.querySelectorAll('[role="option"]')].map((item) => item.textContent)).toEqual(["A new seat"]);
    await choose("What you need", "A new seat");
    await choose("Harness", "Cursor");
    await type(input("request-reason"), "Tab completion");
    await click(inDialog("Send request"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Name the plan, such as Cursor Business.");
    await type(input("request-plan-label"), "Cursor Ultra");
    await click(inDialog("Send request"));
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ kind: "new_seat", harness: "cursor", plan: "other", plan_label: "Cursor Ultra", reason: "Tab completion" }]);
  });

  it("words every request kind", () => {
    expect(requestText({ kind: "new_seat", harness: "other", plan: "other", plan_label: "Aider Pro" })).toBe("A seat on Aider Pro");
    expect(requestText({ kind: "cancel", harness: "claude", plan: null, plan_label: null })).toBe("End the Claude seat");
  });
});
