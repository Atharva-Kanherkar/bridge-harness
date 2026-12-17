// @vitest-environment jsdom
// Organization insights (#1437, D5 and D6): who sees the panel, which scopes
// they pick from, Generate now and its outcomes, and a bridge://insights link
// choosing the scope without starting a run.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import { parseInsightLink } from "../insightLinks";
import type { CloudOwner, OrgInsight, UsageListOrgInsightsResult, UsageRunOrgInsightResult } from "../protocol/generated/protocol";
import { chooseOption, selectValue } from "../testing/select";
import { insightTargets, managedOrgOf, OrgInsights, pickScope, scopeOf, withNames, type InsightRequest } from "./OrgInsights";

let container: HTMLDivElement;
let root: Root;

const ORG: CloudOwner = { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "org_admin" };
const ENG: CloudOwner = { id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "team_admin" };
const WEB: CloudOwner = { id: "own_team_web", kind: "team", name: "Web", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "member" };
const MEMBER: CloudOwner = { ...ORG, role: "member" };

const insight = (scope: string, headline: string): OrgInsight => ({
  insightId: `ins_${scope.replace(/\W/g, "")}`,
  scope,
  scopeName: scope === "org" ? "Acme" : "Engineering",
  period: { from: "2026-12-07", to: "2026-12-13" },
  harness: "claude",
  model: "claude-sonnet-5-5",
  report: {
    headline,
    summary: "Person 1 led with 30 sessions; Person 2 started on Codex.",
    highlights: [{ title: "Codex is catching on", detail: "Person 2 ran 12 Codex sessions.", tone: "good" }],
    risks: [{ title: "One never reported", detail: "1 managed person never reported." }],
    recommendations: [{ title: "Raise the plan", why: "2 peaked at 95%.", action: "Ask for Max seats.", target: "Engineering" }],
  },
  names: { "Person 1": { personId: "user_ada", name: "Ada Lovelace" } },
  createdBy: { personId: "user_me", name: "Grace Hopper" },
  createdAt: "2026-12-14T09:00:00.000Z",
});

const listOf = (insights: OrgInsight[], extra: Partial<UsageListOrgInsightsResult> = {}): UsageListOrgInsightsResult => ({
  level: 2,
  mayGenerate: { org: true },
  insights,
  consoleUrl: "https://console.test/org_acme/insights",
  ...extra,
});

const settle = () => act(async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); });

async function show(owners: CloudOwner[], props: { managedOrgId?: string | null; request?: InsightRequest } = {}) {
  vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners });
  await act(async () => { root.render(<OrgInsights managedOrgId={props.managedOrgId ?? null} request={props.request} onError={() => undefined} />); });
  await settle();
}

const button = (text: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === text) as HTMLButtonElement | undefined;
const trigger = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`);

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("who may generate what", () => {
  it("gives org admins the organization and its teams, team admins their teams, a managed member themselves", () => {
    expect(insightTargets([ORG, WEB, ENG], null)).toEqual([
      { orgId: "org_acme", name: "Acme", mode: "admin", scopes: [{ value: "org", label: "Organization" }, { value: "team:own_team_eng", label: "Engineering" }, { value: "team:own_team_web", label: "Web" }] },
    ]);
    expect(insightTargets([MEMBER, ENG, WEB], null)).toEqual([{ orgId: "org_acme", name: "Acme", mode: "admin", scopes: [{ value: "team:own_team_eng", label: "Engineering" }] }]);
    expect(insightTargets([MEMBER, WEB], "org_acme")).toEqual([{ orgId: "org_acme", name: "Acme", mode: "member", scopes: [{ value: "person", label: "Me" }] }]);
    expect(insightTargets([MEMBER, WEB], null)).toEqual([]);
    expect(insightTargets([{ id: "own_person", kind: "person", name: "Me", role: "owner" }], null)).toEqual([]);
  });

  it("gives a team admin every team under theirs, and nothing beside it", () => {
    const sub: CloudOwner = { id: "own_team_api", kind: "team", name: "API", orgId: "org_acme", parentOwnerId: ENG.id, role: "member" };
    const deeper: CloudOwner = { id: "own_team_auth", kind: "team", name: "Auth", orgId: "org_acme", parentOwnerId: sub.id, role: "member" };
    const beside: CloudOwner = { id: "own_team_css", kind: "team", name: "CSS", orgId: "org_acme", parentOwnerId: WEB.id, role: "member" };
    expect(insightTargets([MEMBER, ENG, WEB, sub, deeper, beside], null)[0]?.scopes.map(item => item.label)).toEqual(["API", "Auth", "Engineering"]);
  });

  it("reads the managed organization from the My usage address, and scopes from their values", () => {
    expect(managedOrgOf("https://console.test/org_acme/me")).toBe("org_acme");
    expect(managedOrgOf("https://console.test/org_01H_acme-2/me")).toBe("org_01H_acme-2");
    expect(managedOrgOf("https://console.test/org_acme/people")).toBeNull();
    expect(managedOrgOf(null)).toBeNull();
    expect(scopeOf("org")).toEqual({ kind: "org" });
    expect(scopeOf("team:own_team_eng")).toEqual({ kind: "team", teamId: "own_team_eng" });
    expect(scopeOf("person")).toEqual({ kind: "person" });
  });

  it("parses insight links and drops a scope it cannot read", () => {
    expect(parseInsightLink("bridge://insights/org_acme?scope=team%3Aown_team_eng")).toEqual({ orgId: "org_acme", scope: "team:own_team_eng" });
    expect(parseInsightLink("bridge://insights/org_acme?scope=person")).toEqual({ orgId: "org_acme", scope: "person" });
    expect(parseInsightLink("bridge://insights/org_acme?scope=team%3A..%2Fx")).toEqual({ orgId: "org_acme" });
    expect(parseInsightLink("bridge://insights/org_acme")).toEqual({ orgId: "org_acme" });
    expect(parseInsightLink("bridge://p/0123")).toBeUndefined();
    expect(parseInsightLink("https://bridge.test/insights/org_acme")).toBeUndefined();
  });

  it("keeps the person's pick under the same link, and a new link wins", () => {
    const targets = insightTargets([ORG, ENG], null);
    const link = { orgId: "org_acme", scope: "org", nonce: 1 };
    expect(pickScope(targets, link, { orgId: "org_acme", scope: "team:own_team_eng", nonce: 1 })).toEqual({ orgId: "org_acme", scope: "team:own_team_eng" });
    expect(pickScope(targets, { ...link, nonce: 2 }, { orgId: "org_acme", scope: "team:own_team_eng", nonce: 1 })).toEqual({ orgId: "org_acme", scope: "org" });
    expect(pickScope(targets, undefined, { orgId: "org_acme", scope: "team:own_gone", nonce: undefined })).toEqual({ orgId: "org_acme", scope: "org" });
    expect(pickScope(targets, { orgId: "org_other", scope: "org", nonce: 3 }, null)).toEqual({ orgId: "org_acme", scope: "org" });
    expect(pickScope([], link, null)).toBeNull();
  });

  it("names only the labels it was given a name for", () => {
    expect(withNames("Person 1 and Person 2; Person 10", { "Person 1": { personId: "user_ada", name: "Ada" } })).toBe("Ada and Person 2; Person 10");
  });

  it("names a label however the check accepts it: any case, spacing or leading zeros", () => {
    const names = { "Person 1": { personId: "user_ada", name: "Ada" } };
    expect(withNames("person 1, Person 01, PERSON  1, Person 10, Personnel 1", names)).toBe("Ada, Ada, Ada, Person 10, Personnel 1");
  });
});

describe("OrgInsights", () => {
  it("is hidden from someone who runs no organization and is not managed", async () => {
    const list = vi.spyOn(bridgeApi, "listOrgInsights");
    await show([MEMBER, WEB]);
    expect(container.innerHTML).toBe("");
    expect(list).not.toHaveBeenCalled();
  });

  it("shows an org admin the latest org report with names in place of labels, without running anything", async () => {
    const list = vi.spyOn(bridgeApi, "listOrgInsights").mockResolvedValue(listOf([insight("org", "Sessions up 50%")]));
    const run = vi.spyOn(bridgeApi, "runOrgInsight");
    await show([ORG, ENG]);
    expect(list).toHaveBeenCalledWith({ orgId: "org_acme", scope: { kind: "org" } });
    expect(run).not.toHaveBeenCalled();
    const panel = container.querySelector('section[aria-label="Organization insights"]');
    expect(panel?.querySelector("h3")?.textContent).toBe("Sessions up 50%");
    expect(panel?.textContent).toContain("Ada Lovelace led with 30 sessions; Person 2 started on Codex.");
    expect(panel?.querySelector('[aria-label="Risks"]')?.textContent).toContain("One never reported");
    expect(panel?.querySelector('[aria-label="Recommendations"]')?.textContent).toContain("For Engineering");
    expect(selectValue(trigger("Scope") as HTMLElement)).toBe("org");
    expect(button("Open in console")).toBeDefined();
  });

  it("switches scope through the picker and reads that scope's report", async () => {
    const list = vi.spyOn(bridgeApi, "listOrgInsights").mockImplementation(async ({ scope }) => listOf(scope?.kind === "team" ? [insight("team:own_team_eng", "Engineering steady")] : []));
    await show([ORG, ENG]);
    expect(container.textContent).toContain("No report for this scope yet.");
    await chooseOption(trigger("Scope") as HTMLElement, "team:own_team_eng");
    await settle();
    expect(list).toHaveBeenLastCalledWith({ orgId: "org_acme", scope: { kind: "team", teamId: "own_team_eng" } });
    expect(container.querySelector("h3")?.textContent).toBe("Engineering steady");
  });

  it("generates on click: running, then the new report", async () => {
    vi.spyOn(bridgeApi, "listOrgInsights").mockResolvedValue(listOf([]));
    let answer!: (result: UsageRunOrgInsightResult) => void;
    const run = vi.spyOn(bridgeApi, "runOrgInsight").mockReturnValue(new Promise(resolve => { answer = resolve; }));
    await show([ORG]);
    await act(async () => { button("Generate now")?.click(); });
    expect(run).toHaveBeenCalledWith({ orgId: "org_acme", scope: { kind: "org" } });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Writing the report");
    expect(button("Generate now")?.disabled).toBe(true);
    await act(async () => { answer({ status: "ready", insight: insight("org", "Fresh report") }); });
    await settle();
    expect(container.querySelector("h3")?.textContent).toBe("Fresh report");
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("shows a report it just wrote even when the list could not be read", async () => {
    vi.spyOn(bridgeApi, "listOrgInsights").mockRejectedValue(new Error("offline"));
    vi.spyOn(bridgeApi, "runOrgInsight").mockResolvedValue({ status: "ready", insight: insight("org", "Fresh report") });
    await show([ORG]);
    expect(container.querySelector("h3")).toBeNull();
    await act(async () => { button("Generate now")?.click(); });
    await settle();
    expect(container.querySelector("h3")?.textContent).toBe("Fresh report");
  });

  it("shows a run only under the scope it is writing for", async () => {
    vi.spyOn(bridgeApi, "listOrgInsights").mockResolvedValue(listOf([]));
    vi.spyOn(bridgeApi, "runOrgInsight").mockReturnValue(new Promise(() => undefined));
    await show([ORG, ENG]);
    await act(async () => { button("Generate now")?.click(); });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Writing the report");
    await chooseOption(trigger("Scope") as HTMLElement, "team:own_team_eng");
    await settle();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(button("Generate now")?.disabled, "one run at a time").toBe(true);
    await chooseOption(trigger("Scope") as HTMLElement, "org");
    await settle();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Writing the report");
  });

  it("says why when a run fails or cannot start", async () => {
    vi.spyOn(bridgeApi, "listOrgInsights").mockResolvedValue(listOf([insight("org", "Last week")]));
    const run = vi.spyOn(bridgeApi, "runOrgInsight").mockResolvedValue({ status: "failed", detail: "The model's report was refused twice. These figures are not in the digest: 41." });
    await show([ORG]);
    await act(async () => { button("Generate now")?.click(); });
    await settle();
    expect(container.querySelector('[data-outcome="failed"]')?.textContent).toBe("The insight was not written. The model's report was refused twice. These figures are not in the digest: 41.");
    expect(container.querySelector("h3")?.textContent).toBe("Last week");

    run.mockResolvedValue({ status: "unavailable", detail: "Sign in to Bridge to generate and read org insights." });
    await act(async () => { button("Generate now")?.click(); });
    await settle();
    expect(container.querySelector('[data-outcome="unavailable"]')?.textContent).toBe("Insights can't run right now. Sign in to Bridge to generate and read org insights.");
  });

  it("gives a managed member My insight on their own person scope", async () => {
    const list = vi.spyOn(bridgeApi, "listOrgInsights").mockResolvedValue(listOf([], { mayGenerate: { org: false, teams: [] } }));
    await show([MEMBER, WEB], { managedOrgId: "org_acme" });
    expect(container.querySelector('section[aria-label="My insight"]')).not.toBeNull();
    expect(trigger("Scope")).toBeNull();
    expect(list).toHaveBeenCalledWith({ orgId: "org_acme", scope: { kind: "person" } });
  });

  it("opens on a link's scope and never starts a run", async () => {
    const list = vi.spyOn(bridgeApi, "listOrgInsights").mockResolvedValue(listOf([]));
    const run = vi.spyOn(bridgeApi, "runOrgInsight");
    await show([ORG, ENG], { request: { orgId: "org_acme", scope: "team:own_team_eng", nonce: 1 } });
    expect(selectValue(trigger("Scope") as HTMLElement)).toBe("team:own_team_eng");
    expect(list).toHaveBeenLastCalledWith({ orgId: "org_acme", scope: { kind: "team", teamId: "own_team_eng" } });
    expect(run).not.toHaveBeenCalled();
  });

  it("falls back to the first scope when a link names one the person may not use", async () => {
    vi.spyOn(bridgeApi, "listOrgInsights").mockResolvedValue(listOf([]));
    await show([MEMBER, ENG], { request: { orgId: "org_acme", scope: "org", nonce: 1 } });
    expect(container.querySelector("h2")?.textContent).toBe("Organization insights");
    expect(trigger("Scope")).toBeNull();
    expect(bridgeApi.listOrgInsights).toHaveBeenLastCalledWith({ orgId: "org_acme", scope: { kind: "team", teamId: "own_team_eng" } });
  });
});
