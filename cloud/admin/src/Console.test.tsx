// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Console } from "./Console";
import { apiFor, cleanup, FakeCloud, render } from "./test/harness";

const person = { id: "p_ada", email: "ada@acme.test", name: "Ada" };
const org = (id: string, name: string, role: string) => ({ id: `own_${id}`, kind: "org", name, org_id: id, role });

function cloudWith(owners: object[]) {
  return new FakeCloud()
    .on("GET /v1/me", { person, owners: [{ id: "own_p", kind: "person", name: "Ada", org_id: null, role: "member" }, ...owners] })
    .on("GET /v1/organizations/org_1/teams", { teams: [] })
    .on("GET /v1/organizations/org_1/people", { people: [] });
}

beforeEach(() => window.history.replaceState(null, "", "/"));
afterEach(cleanup);

describe("console shell", () => {
  it("tells a member or team admin it is for organization admins, and asks for nothing else", async () => {
    const cloud = cloudWith([org("org_1", "Acme", "member"), { id: "own_t", kind: "team", name: "Platform", org_id: "org_1", role: "team_admin" }]);
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(host.textContent).toContain("This console is for organization admins");
    expect(host.textContent).not.toContain("Acme");
    expect(cloud.sent.map((sent) => `${sent.method} ${sent.path}`)).toEqual(["GET /v1/me"]);
  });

  it("opens the one organization this person administers", async () => {
    const cloud = cloudWith([org("org_1", "Acme", "org_admin")]);
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    expect(window.location.pathname).toBe("/org_1/teams");
    expect(host.querySelector("h1")?.textContent).toBe("Teams");
    expect(host.querySelector('[aria-label="Organization"]')).toBeNull();
    expect(host.querySelector('nav a[aria-current="page"]')?.textContent).toBe("Teams");
  });

  it("offers a picker when this person administers several organizations", async () => {
    const cloud = cloudWith([org("org_1", "Acme", "org_owner"), org("org_2", "Globex", "org_admin"), org("org_3", "Initech", "member")]);
    window.history.replaceState(null, "", "/org_1/teams");
    const host = await render(<Console api={apiFor(cloud)} email="ada@acme.test" onSignOut={() => {}} />);
    const picker = host.querySelector<HTMLElement>('[aria-label="Organization"]');
    expect(picker?.textContent).toContain("Acme");
    picker?.click();
  });
});
