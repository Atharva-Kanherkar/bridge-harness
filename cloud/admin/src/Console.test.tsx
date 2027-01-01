// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AREAS } from "./areas";
import type { Me } from "./api";
import { Console, consoleOrgs, firstOrg, SCREENS, screensFor } from "./Console";
import { emptyBoard, peopleList, personUsage } from "./test/boards";
import { apiFor, byText, cleanup, click, FakeCloud, inDialog, refusal, render, type } from "./test/harness";

const person = { id: "p_ada", email: "ada@acme.test", name: "Ada" };
const org = (id: string, name: string, role: string) => ({ id: `own_${id}`, kind: "org", name, org_id: id, role });

function cloudWith(owners: object[]) {
  return new FakeCloud()
    .on("GET /v1/me", { person, owners: [{ id: "own_p", kind: "person", name: "Ada", org_id: null, role: "member" }, ...owners] })
    .on("GET /v1/organizations/org_1/teams", { teams: [] })
    .on("GET /v1/organizations/org_1/people", { people: [] })
    .on("GET /v1/organizations/org_1/telemetry/overview", emptyBoard())
    .on("GET /v1/organizations/org_1/telemetry/teams", { teams: [], next_cursor: null })
    .on("GET /v1/organizations/org_2/telemetry/overview", emptyBoard())
    .on("GET /v1/organizations/org_2/telemetry/teams", { teams: [], next_cursor: null });
}

/** My usage's reads, for a person with nothing sent yet. */
function usageCloud(cloud: FakeCloud): FakeCloud {
  return cloud
    .on("GET /v1/organizations/org_1/telemetry/access", { scope: "self", content: false, totals: "own", self_id: "p_ada", level: 1 })
    .on("GET /v1/organizations/org_1/telemetry/people/p_ada", personUsage())
    .on("GET /v1/organizations/org_1/telemetry/sessions", { sessions: [], next_cursor: null })
    .on("GET /v1/organizations/org_1/decisions/mine", { seats: [], requests: [], plans: {} });
}

const linksOf = (host: HTMLElement, nav: string) => [...host.querySelectorAll(`nav[aria-label="${nav}"] a`)].map((link) => link.textContent);
/** The places in the sidebar. */
const navLabels = (host: HTMLElement) => linksOf(host, "Console");
/** Every address the sidebar's places and the open place's tabs lead to. */
const navPaths = (host: HTMLElement) => [...host.querySelectorAll("nav a")].map((link) => link.getAttribute("href"));
const currentPlace = (host: HTMLElement) => host.querySelector('nav[aria-label="Console"] a[aria-current="page"]')?.textContent;
const currentTab = (host: HTMLElement) => host.querySelector('nav:not([aria-label="Console"]) a[aria-current="page"]')?.textContent;
const switcher = () => document.querySelector<HTMLElement>('[aria-label^="Organization: "]')!;
const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Organizations"] [role^="menuitem"]')];

beforeEach(() => window.history.replaceState(null, "", "/"));
afterEach(cleanup);

describe("console shell", () => {
  it("offers to create an organization when this person administers none, and asks for nothing else", async () => {
    const cloud = cloudWith([]);
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(host.querySelector("h1")?.textContent).toBe("Create an organization");
    expect(host.querySelector<HTMLInputElement>("#org-name")).not.toBeNull();
    expect(byText<HTMLButtonElement>("Create organization").disabled).toBe(true);
    expect(host.textContent).not.toContain("You're in");
    expect(cloud.sent.map((sent) => `${sent.method} ${sent.path}`)).toEqual(["GET /v1/me"]);
  });

  it("opens the organization to a member it does not manage, without the usage it never records", async () => {
    // Invited by email: the organization does not manage them, and they admin no team in it.
    const cloud = cloudWith([org("org_1", "Acme", "member")]);
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/teams");
    expect(navLabels(host)).toEqual(["Guidance", "Organization", "Settings"]);
    expect(linksOf(host, "Organization")).toEqual(["Members", "Teams"]);
    expect(cloud.sent.some((sent) => sent.path.includes("/telemetry/"))).toBe(false);
    for (const slug of ["sessions", "me", "overview", "seats"]) {
      window.history.replaceState(null, "", `/org_1/${slug}`);
      await cleanup();
      await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
      expect(window.location.pathname, slug).toBe("/org_1/teams");
    }
  });

  it("opens My usage for a member the organization manages, with everything that is theirs to read beside it", async () => {
    const cloud = usageCloud(
      new FakeCloud().on("GET /v1/me", { person: { ...person, managed_org_id: "org_1" }, owners: [org("org_1", "Acme", "member")] }),
    );
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/me");
    expect(host.querySelector("h1")?.textContent).toBe("My usage");
    expect(navLabels(host)).toEqual(["Usage", "Budgets", "Insights", "Guidance", "Organization", "Settings", "My usage"]);
    expect(screensFor({ id: "org_1", ownerId: "own_org_1", name: "Acme", role: "member", managed: true }).map((screen) => screen.slug)).toEqual([
      "sessions",
      "repositories",
      "outcomes",
      "budgets",
      "insights",
      "playbooks",
      "me",
      "teams",
      "members",
      "policy",
      "rules",
      "skills",
      "settings",
    ]);
  });

  it("sends a team admin from an admin screen to Overview", async () => {
    window.history.replaceState(null, "", "/org_1/audit");
    const cloud = usageCloud(
      cloudWith([org("org_1", "Acme", "member"), { id: "own_t", kind: "team", name: "Platform", org_id: "org_1", role: "team_admin" }]),
    );
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/overview");
    expect(navLabels(host)).toEqual(["Overview", "Usage", "Budgets", "Insights", "Guidance", "Organization", "Settings", "My usage"]);
    expect(cloud.count("GET /v1/organizations/org_1/audit")).toBe(0);
  });

  it("keeps Seats from team admins and members, and sends them home from its route", async () => {
    const teamAdmin = usageCloud(
      cloudWith([org("org_1", "Acme", "member"), { id: "own_t", kind: "team", name: "Platform", org_id: "org_1", role: "team_admin" }]),
    );
    const member = usageCloud(
      new FakeCloud().on("GET /v1/me", { person: { ...person, managed_org_id: "org_1" }, owners: [org("org_1", "Acme", "member")] }),
    );
    for (const [cloud, home] of [
      [teamAdmin, "/org_1/overview"],
      [member, "/org_1/me"],
    ] as const) {
      window.history.replaceState(null, "", "/org_1/seats");
      const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
      expect(window.location.pathname).toBe(home);
      expect(navLabels(host)).not.toContain("Spend");
      expect(navPaths(host)).not.toContain("/org_1/seats");
      expect(navPaths(host)).not.toContain("/org_1/decisions");
      expect(cloud.count("GET /v1/organizations/org_1/seats")).toBe(0);
      expect(cloud.count("GET /v1/organizations/org_1/decisions")).toBe(0);
      await cleanup();
    }
  });

  it("keeps Team usage from a member until totals are shared, and the admins' screens always", async () => {
    for (const path of ["/org_1/teams-usage", "/org_1/teams-usage/own_t", "/org_1/ingest-keys", "/org_1/sign-in", "/org_1/artifacts", "/org_1/audit"]) {
      const cloud = usageCloud(
        new FakeCloud().on("GET /v1/me", { person: { ...person, managed_org_id: "org_1" }, owners: [org("org_1", "Acme", "member")] }),
      );
      window.history.replaceState(null, "", path);
      const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
      expect(window.location.pathname, path).toBe("/org_1/me");
      expect(navPaths(host)).not.toContain(path);
      expect(cloud.sent.some((sent) => sent.path.includes("/team-usage") || sent.path.includes("/audit") || sent.path.includes("/ingest"))).toBe(false);
      await cleanup();
    }
  });

  it("opens the People list and a person's page for those who run the organization's telemetry", async () => {
    window.history.replaceState(null, "", "/org_1/people");
    const cloud = cloudWith([org("org_1", "Acme", "org_admin")])
      .on("GET /v1/organizations/org_1/telemetry/people", peopleList([]))
      .on("GET /v1/organizations/org_1/telemetry/people/p_bo", personUsage({ person: { id: "p_bo", name: "Bo", email: "bo@acme.test" } }))
      .on("GET /v1/organizations/org_1/telemetry/sessions", { sessions: [], next_cursor: null });
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/people");
    expect(host.querySelector("h1")?.textContent).toBe("People");
    expect(currentPlace(host)).toBe("Usage");
    expect(currentTab(host)).toBe("People");
    expect(linksOf(host, "Usage")).toEqual(["People", "Teams", "Repositories", "Sessions", "Outcomes"]);
    await cleanup();

    window.history.replaceState(null, "", "/org_1/people/p_bo");
    const page = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(page.querySelector("h1")?.textContent).toBe("Bo");
    expect(currentPlace(page)).toBe("Usage");
    expect(currentTab(page)).toBe("People");
  });

  it("sends a member who opens People or a person's page to My usage", async () => {
    const cloud = usageCloud(
      new FakeCloud().on("GET /v1/me", { person: { ...person, managed_org_id: "org_1" }, owners: [org("org_1", "Acme", "member")] }),
    );
    for (const path of ["/org_1/people", "/org_1/people/p_bo"]) {
      window.history.replaceState(null, "", path);
      await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
      expect(window.location.pathname, path).toBe("/org_1/me");
      await cleanup();
    }
    expect(cloud.count("GET /v1/organizations/org_1/telemetry/people/p_bo")).toBe(0);
  });

  it("offers Overview and Team usage to a member only when the organization shares team or org totals", async () => {
    const member = (totals: string) =>
      usageCloud(
        new FakeCloud()
          .on("GET /v1/me", { person: { ...person, managed_org_id: "org_1" }, owners: [org("org_1", "Acme", "member")] })
          .on("GET /v1/organizations/org_1/telemetry/overview", emptyBoard(1, { top: null, pressure: null, coverage: null })),
      ).on("GET /v1/organizations/org_1/telemetry/access", { scope: "self", content: false, totals, self_id: "p_ada", level: 1 });

    window.history.replaceState(null, "", "/org_1/overview");
    let host = await render(<Console api={apiFor(member("org_totals"))} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/overview");
    expect(navLabels(host)).toEqual(["Overview", "Usage", "Budgets", "Insights", "Guidance", "Organization", "Settings", "My usage"]);
    await cleanup();

    window.history.replaceState(null, "", "/org_1/overview");
    host = await render(<Console api={apiFor(member("own"))} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/me");
    expect(navLabels(host)).toEqual(["Usage", "Budgets", "Insights", "Guidance", "Organization", "Settings", "My usage"]);
  });

  it("creates an organization with the trimmed name and opens it", async () => {
    let created = false;
    const cloud = new FakeCloud()
      .on("GET /v1/me", () => ({
        person,
        owners: [{ id: "own_p", kind: "person", name: "Ada", org_id: null, role: "member" }, ...(created ? [org("org_new", "Acme Labs", "org_owner")] : [])],
      }))
      .on("POST /v1/organizations", () => {
        created = true;
        return Response.json({ organization: { id: "org_new", name: "Acme Labs" }, owner: org("org_new", "Acme Labs", "org_owner") }, { status: 201 });
      })
      .on("GET /v1/organizations/org_new/teams", { teams: [] })
      .on("GET /v1/organizations/org_new/people", { people: [] });
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    await type(host.querySelector<HTMLInputElement>("#org-name")!, "  Acme Labs  ");
    await click(byText("Create organization"));
    expect(cloud.writes().map((sent) => [sent.path, sent.body])).toEqual([["/v1/organizations", { name: "Acme Labs" }]]);
    expect(cloud.count("GET /v1/me")).toBe(2);
    expect(window.location.pathname).toBe("/org_new/teams");
    expect(host.querySelector("h1")?.textContent).toBe("Teams");
    expect(host.textContent).toContain("Acme Labs");
  });

  it("keeps the name and explains a refusal", async () => {
    const cloud = cloudWith([]).on("POST /v1/organizations", refusal(503, "workos_unavailable"));
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    await type(host.querySelector<HTMLInputElement>("#org-name")!, "Acme Labs");
    await click(byText("Create organization"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Bridge Cloud cannot create organizations yet. Its WorkOS connection is not set up.",
    );
    expect(host.querySelector<HTMLInputElement>("#org-name")?.value).toBe("Acme Labs");
    expect(byText<HTMLButtonElement>("Create organization").disabled).toBe(false);
    expect(window.location.pathname).toBe("/");
    expect(cloud.count("GET /v1/me")).toBe(1);
  });

  it("does not send a blank name", async () => {
    const cloud = cloudWith([]);
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    await type(host.querySelector<HTMLInputElement>("#org-name")!, "   ");
    const button = byText<HTMLButtonElement>("Create organization");
    expect(button.disabled).toBe(true);
    await click(button);
    expect(cloud.writes()).toEqual([]);
    expect(host.querySelector<HTMLInputElement>("#org-name")?.maxLength).toBe(100);
  });

  it("sends one request however many times the button is pressed", async () => {
    let answer: (value: Response) => void = () => {};
    const cloud = cloudWith([]).on("POST /v1/organizations", () => new Promise<Response>((resolve) => (answer = resolve)));
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    await type(host.querySelector<HTMLInputElement>("#org-name")!, "Acme Labs");
    const button = byText<HTMLButtonElement>("Create organization");
    await click(button);
    await click(button);
    expect(cloud.count("POST /v1/organizations")).toBe(1);
    expect(button.disabled).toBe(true);
    answer(refusal(500, "internal"));
  });

  it("opens the one organization this person administers", async () => {
    const cloud = cloudWith([org("org_1", "Acme", "org_admin")]);
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/overview");
    expect(host.querySelector("h1")?.textContent).toBe("Overview");
    expect(currentPlace(host)).toBe("Overview");
    expect(navLabels(host)).toEqual(["Overview", "Usage", "Spend", "Insights", "Guidance", "Organization", "Settings", "My usage"]);
    // One screen in the place, so there are no tabs to choose from.
    expect(currentTab(host)).toBeUndefined();
  });

  it("places every screen once, so none is without a way in", () => {
    const placed = AREAS.flatMap((area) => area.screens.map((screen) => screen.slug));
    expect([...placed].sort()).toEqual(SCREENS.map((screen) => screen.slug).sort());
  });

  it("offers a picker of every organization this person is in", async () => {
    const cloud = cloudWith([org("org_1", "Acme", "org_owner"), org("org_2", "Globex", "org_admin"), org("org_3", "Initech", "member")]);
    window.history.replaceState(null, "", "/org_1/teams");
    await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(switcher().textContent).toBe("Acme");
    await click(switcher());
    expect(menuItems().map((item) => item.textContent)).toEqual(["Acme", "Globex", "Initech", "New organization"]);
    await click(menuItems()[1]!);
    expect(window.location.pathname).toBe("/org_2/overview");
    expect(switcher().textContent).toBe("Globex");
  });

  it("opens an organization this person runs before one they only read, and the one that manages them before any other", async () => {
    const older = org("org_1", "Acme", "member");
    await render(<Console api={apiFor(cloudWith([older, org("org_2", "Globex", "org_owner")]))} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_2/overview");

    const opens = (owners: ReturnType<typeof org>[], managedBy: string | null) =>
      firstOrg(consoleOrgs({ person: { ...person, managed_org_id: managedBy }, owners } as unknown as Me))?.id;
    const member = org("org_2", "Globex", "member");
    expect(opens([older, member], "org_2")).toBe("org_2");
    expect(opens([older, member], null)).toBe("org_1");
    expect(opens([older, { ...org("own_t", "Platform", "team_admin"), kind: "team", org_id: "org_2" }, member], "org_1")).toBe("org_2");
    expect(opens([], null)).toBeUndefined();
  });

  it("offers New organization to an admin, and Cancel sends nothing", async () => {
    let created = false;
    const owners = () => [
      { id: "own_p", kind: "person", name: "Ada", org_id: null, role: "member" },
      org("org_1", "Acme", "org_admin"),
      ...(created ? [org("org_new", "Globex", "org_owner")] : []),
    ];
    const cloud = new FakeCloud()
      .on("GET /v1/me", () => ({ person, owners: owners() }))
      .on("GET /v1/organizations/org_1/teams", { teams: [] })
      .on("GET /v1/organizations/org_1/people", { people: [] })
      .on("GET /v1/organizations/org_1/telemetry/overview", emptyBoard())
      .on("GET /v1/organizations/org_1/telemetry/teams", { teams: [], next_cursor: null })
      .on("POST /v1/organizations", () => {
        created = true;
        return Response.json({ organization: { id: "org_new", name: "Globex" }, owner: org("org_new", "Globex", "org_owner") }, { status: 201 });
      })
      .on("GET /v1/organizations/org_new/teams", { teams: [] })
      .on("GET /v1/organizations/org_new/people", { people: [] });
    await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/overview");

    await click(switcher());
    await click(byText("New organization", '[role="menuitem"]'));
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("New organization");
    await click(inDialog("Cancel"));
    expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
    expect(cloud.writes()).toEqual([]);

    await click(switcher());
    await click(byText("New organization", '[role="menuitem"]'));
    await type(document.querySelector<HTMLInputElement>("#org-name")!, "Globex");
    await click(inDialog("Create organization"));
    expect(cloud.writes().map((sent) => [sent.path, sent.body])).toEqual([["/v1/organizations", { name: "Globex" }]]);
    expect(window.location.pathname).toBe("/org_new/teams");
    expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
    expect(switcher().textContent).toBe("Globex");
  });
});
