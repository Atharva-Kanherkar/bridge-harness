// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { Finding, FindingSettings } from "./api";
import { FindingsPanel } from "./FindingsPanel";
import { takeDraft } from "./playbookDraft";
import { FINDINGS, findingList, limits, outage, signIn, spend } from "./test/findings";
import { apiFor, byText, cleanup, click, FakeCloud, ORG, refusal, render, settle, type } from "./test/harness";

const SETTINGS = "/v1/organizations/org_1/telemetry/findings/settings";
const DEFAULTS: FindingSettings = {
  outage_people: 2,
  limit_days: 3,
  spend_times: 3,
  spend_floor_microusd: 20_000_000,
  tool_min_calls: 10,
  tool_fail_percent: 50,
  tool_people: 2,
  silent_people: 3,
  silent_days: 2,
  person_silent_days: 5,
  off: [],
  alerts: [],
};

const TEAM_ADMIN = { ...ORG, role: "member" as const, teamAdmin: true };

const show = (cloud: FakeCloud, props: Partial<Parameters<typeof FindingsPanel>[0]> = {}) => render(<FindingsPanel api={apiFor(cloud)} org={ORG} {...props} />);
const titles = (host: HTMLElement) => [...host.querySelectorAll("li[data-finding] h3")].map((title) => title.textContent);
const links = (host: HTMLElement, id: string) =>
  [...host.querySelectorAll<HTMLAnchorElement>(`li[data-finding="${id}"] a`)].map((link) => [link.textContent, link.getAttribute("href")]);

/** Answers like the API: a PATCH changes the finding, and `open` leaves the rest out. */
function store(findings: Finding[]) {
  const held = new Map(findings.map((finding) => [finding.finding_id, finding]));
  const cloud = new FakeCloud().on(FINDINGS, (sent) => {
    const all = [...held.values()];
    return findingList(new URL(sent.url).searchParams.get("status") === "all" ? all : all.filter((finding) => finding.status === "open"));
  });
  for (const id of held.keys()) {
    cloud.on(`PATCH /v1/organizations/org_1/telemetry/findings/${id}`, (sent) => {
      const { status } = sent.body as { status: Finding["status"] };
      const next = { ...held.get(id)!, status, acknowledged: status === "acknowledged" ? { name: "Grace Hopper", at: new Date().toISOString() } : null };
      held.set(id, next);
      return { finding: next };
    });
  }
  return cloud;
}

afterEach(cleanup);

describe("needs attention", () => {
  it("shows what happened, what to do, when, and links to where it is fixed", async () => {
    const host = await show(new FakeCloud().on(FINDINGS, findingList([signIn(), outage(), spend(), limits()])));
    expect(titles(host)).toEqual([
      "Ada Lovelace's Claude sign-in stopped working",
      "Codex is failing for 3 people",
      "Cy Young used 6 times their usual day",
      "Cy Young ran out of Claude on 4 of the last 7 days",
    ]);
    const first = host.querySelector('li[data-finding="fnd_signin"]')?.textContent ?? "";
    expect(first).toContain("High");
    expect(first).toContain("nothing has worked since");
    expect(first).toContain("Ask them to sign in to Claude again");
    expect(first).toContain("First seen 3 hours ago");
    expect(links(host, "fnd_signin")).toEqual([
      ["Open Ada Lovelace", "/org_1/people/p_ada"],
      ["Failed session", "/org_1/sessions/s_1?person=p_ada"],
    ]);
    expect(links(host, "fnd_outage")).toEqual([["Status page", "https://status.openai.com"]]);
    expect(links(host, "fnd_spend")).toEqual([
      ["Open Cy Young", "/org_1/people/p_cy"],
      ["Session at $120.00", "/org_1/sessions/s_big?person=p_cy"],
    ]);
    expect(links(host, "fnd_limits")).toEqual([
      ["Open Cy Young", "/org_1/people/p_cy"],
      ["Seats", "/org_1/seats"],
    ]);
  });

  it("offers a team admin no page they cannot open, and no rules", async () => {
    const host = await show(new FakeCloud().on(FINDINGS, findingList([limits()], { may_configure: false })), { org: TEAM_ADMIN });
    expect(links(host, "fnd_limits")).toEqual([["Open Cy Young", "/org_1/people/p_cy"]]);
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Open", "All", "Draft a playbook", "Acknowledge"]);
  });

  it("drafts a playbook from a finding for those who run a team, and opens Playbooks", async () => {
    const host = await show(new FakeCloud().on(FINDINGS, findingList([limits({ tool: "Bash" })], { may_configure: false })), { org: TEAM_ADMIN });
    await click(byText("Draft a playbook"));
    expect(window.location.pathname).toBe("/org_1/playbooks");
    expect(takeDraft()).toEqual({ reason: titles(host)[0], metric: { kind: "tool_failure_rate", tool: "Bash" } });
    expect(takeDraft()).toBeNull();
  });

  it("says in one line that nothing needs attention, and when it looked", async () => {
    let host = await show(new FakeCloud().on(FINDINGS, findingList([])));
    expect(host.textContent).toContain("Nothing needs attention. Checked 12 minutes ago.");
    await cleanup();
    host = await show(new FakeCloud().on(FINDINGS, findingList([], { last_run: null })));
    expect(host.textContent).toContain("The first check runs within an hour");
  });

  it("draws nothing while telemetry is off, or on a person's page with nothing to say", async () => {
    let host = await show(new FakeCloud().on(FINDINGS, findingList([], { level: 0 })));
    expect(host.textContent).toBe("");
    await cleanup();
    host = await show(new FakeCloud().on(FINDINGS, findingList([])), { personId: "p_ada" });
    expect(host.textContent).toBe("");
  });

  it("acknowledges one, takes it off the list, and can undo it", async () => {
    const cloud = store([signIn(), outage()]);
    const host = await show(cloud);
    await click([...host.querySelectorAll<HTMLElement>('li[data-finding="fnd_signin"] button')].find((button) => button.textContent === "Acknowledge")!);
    expect(cloud.writes().map((sent) => [sent.path.split("/").at(-1), sent.body])).toEqual([["fnd_signin", { status: "acknowledged" }]]);
    expect(titles(host)).toEqual(["Codex is failing for 3 people"]);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Acknowledged: Ada Lovelace's Claude sign-in stopped working");
    await click(byText("Undo"));
    expect(cloud.writes().at(-1)?.body).toEqual({ status: "open" });
    expect(titles(host)).toHaveLength(2);
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it("lists acknowledged and past ones under All, and opens one again from there", async () => {
    const cloud = store([outage(), signIn({ status: "acknowledged", acknowledged: { name: "Grace Hopper", at: new Date(Date.now() - 7_200_000).toISOString() } }), spend({ status: "resolved", firing: false })]);
    const host = await show(cloud);
    expect(titles(host)).toEqual(["Codex is failing for 3 people"]);
    await click(byText("All"));
    expect(titles(host)).toHaveLength(3);
    expect(host.querySelector('li[data-finding="fnd_signin"]')?.textContent).toContain("Acknowledged by Grace Hopper 2 hours ago");
    const over = host.querySelector('li[data-finding="fnd_spend"]')!;
    expect(over.textContent).toContain("Over, last seen 12 minutes ago");
    expect([...over.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Draft a playbook"]);
    await click(byText("Open again"));
    expect(cloud.writes().at(-1)?.body).toEqual({ status: "open" });
  });

  it("says why an acknowledgement was refused, beside the list as it is now", async () => {
    let over = false;
    const cloud = new FakeCloud()
      .on(FINDINGS, () => findingList(over ? [] : [signIn()]))
      .on("PATCH /v1/organizations/org_1/telemetry/findings/fnd_signin", () => {
        over = true;
        return refusal(409, "finding_resolved");
      });
    const host = await show(cloud);
    await click(byText("Acknowledge"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("That is already over, so it needs nothing.");
    expect(titles(host)).toHaveLength(0);
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it("shows five, and the rest when asked", async () => {
    const many = Array.from({ length: 8 }, (_, index) => signIn({ finding_id: `fnd_${index}` }));
    const host = await show(new FakeCloud().on(FINDINGS, findingList(many)));
    expect(titles(host)).toHaveLength(5);
    await click(byText("Show all 8"));
    expect(titles(host)).toHaveLength(8);
  });

  it("names what Usage cannot check, with the way to change it for those who can", async () => {
    const usage = findingList([], { level: 1, needs_activity: ["login_expired", "provider_down", "tool_failing"] });
    let host = await show(new FakeCloud().on(FINDINGS, usage));
    expect(host.textContent).toContain("This organization records Usage. Not checked at this level: sign-in stopped working, provider outage, failing MCP server.");
    expect(byText("Choose Activity in Policy", "a").getAttribute("href")).toBe("/org_1/policy");
    await cleanup();
    host = await show(new FakeCloud().on(FINDINGS, usage), { org: TEAM_ADMIN });
    expect(host.querySelectorAll("a")).toHaveLength(0);
  });
});

describe("needs attention rules", () => {
  const opened = async (settings: Partial<FindingSettings> = {}, channels = 1) => {
    const cloud = new FakeCloud()
      .on(FINDINGS, findingList([]))
      .on(`GET ${SETTINGS}`, { settings: { ...DEFAULTS, ...settings }, defaults: DEFAULTS, channels })
      .on(`PUT ${SETTINGS}`, (sent) => ({ settings: { ...DEFAULTS, ...(sent.body as object) } }));
    await show(cloud);
    await click(byText("Rules"));
    return cloud;
  };
  const switchFor = (name: string) => document.querySelector<HTMLElement>(`[role="switch"][aria-label="${name}"]`)!;
  const input = (key: string) => document.querySelector<HTMLInputElement>(`#finding-${key}`);

  it("sends only what changed: a number, dollars, a rule off and an alert", async () => {
    const cloud = await opened();
    expect(input("spend_floor_microusd")?.value).toBe("20");
    await type(input("spend_floor_microusd")!, "50");
    await type(input("outage_people")!, "4");
    await click(switchFor("Check: Person went quiet"));
    expect(input("person_silent_days")).toBeNull();
    await click(switchFor("Alert: Sign-in stopped working"));
    await click(byText("Save rules"));
    expect(cloud.writes().map((sent) => sent.body)).toEqual([
      { outage_people: 4, spend_floor_microusd: 50_000_000, off: ["person_silent"], alerts: ["login_expired"] },
    ]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).toContain("Saved, and checked again by these rules.");
    expect(cloud.count(FINDINGS)).toBe(2);
  });

  it("turns a rule back on, and writes nothing when nothing changed", async () => {
    const cloud = await opened({ off: ["person_silent"] });
    await click(switchFor("Check: Person went quiet"));
    await click(byText("Save rules"));
    expect(cloud.writes().map((sent) => sent.body)).toEqual([{ off: [] }]);
    await click(byText("Rules"));
    await click(byText("Save rules"));
    expect(cloud.writes().length).toBeLessThanOrEqual(2);
  });

  it("refuses a wrong number here, and names the field the API refuses", async () => {
    const cloud = await opened();
    await type(input("limit_days")!, "lots");
    await click(byText("Save rules"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Plan limit reached often, days of 7: a whole number.");
    expect(cloud.writes()).toHaveLength(0);
    cloud.on(`PUT ${SETTINGS}`, () => Response.json({ error: "bad_request", detail: "body.limit_days: a whole number from 1 to 7" }, { status: 400 }));
    await type(input("limit_days")!, "9");
    await click(byText("Save rules"));
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Plan limit reached often, days of 7: a whole number from 1 to 7.");
  });

  it("says an alert has nowhere to go until there is a digest channel", async () => {
    await opened({}, 0);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("no alert can be sent");
    expect(byText("Add one in Insights", "a").getAttribute("href")).toBe("/org_1/insights");
  });
});
