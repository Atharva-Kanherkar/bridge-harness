// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { PersonRow } from "../api";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, ORG, refusal, render, type } from "../test/harness";
import { act } from "react";
import { DIRECTORY_NOTE, MANAGED_NOTE, PeopleScreen } from "./PeopleScreen";

const row = (id: string, name: string, extra: Partial<PersonRow> = {}): PersonRow => ({
  person_id: id,
  email: `${name.toLowerCase()}@acme.test`,
  name,
  role: "member",
  source: "manual",
  managed: false,
  directory_managed: false,
  created_at: "2026-12-01T00:00:00.000Z",
  teams: [],
  ...extra,
});

const PEOPLE = [
  row("p_self", "Ada", { role: "org_owner" }),
  row("p_bob", "Bob", { teams: [{ owner_id: "t_a", name: "Platform", role: "team_admin", source: "manual", directory_managed: false }] }),
  row("p_cy", "Cy", { source: "directory", directory_managed: true }),
];

function cloud() {
  return new FakeCloud()
    .on("GET /v1/organizations/org_1/people", { people: PEOPLE })
    .on("GET /v1/organizations/org_1/teams", {
      teams: [{ id: "t_a", name: "Platform", parent_owner_id: ORG.ownerId, directory_managed: false }],
    });
}

const rowOf = (name: string) => [...document.querySelectorAll("li")].find((li) => li.textContent?.startsWith(name))!;

afterEach(cleanup);

describe("people", () => {
  it("lists each person with role and teams", async () => {
    await render(<PeopleScreen api={apiFor(cloud())} org={ORG} selfId="p_self" />);
    expect(rowOf("Bob").textContent).toContain("Platform (Team admin)");
    expect(rowOf("Ada").textContent).toContain("Owner");
  });

  it("changes a role and removes someone with one request each", async () => {
    const fake = cloud()
      .on("PATCH /v1/owners/own_org1/members/p_bob", { member: { role: "org_admin" } })
      .on("DELETE /v1/owners/own_org1/members/p_bob", { removed: true });
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    await choose("Role for Bob", "Admin");
    await click([...rowOf("Bob").querySelectorAll("button")].find((b) => b.textContent === "Remove")!);
    await click(inDialog("Remove"));
    expect(fake.writes().map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["PATCH", "/v1/owners/own_org1/members/p_bob", { role: "org_admin" }],
      ["DELETE", "/v1/owners/own_org1/members/p_bob", undefined],
    ]);
  });

  it("gives a directory-owned person and the caller no role change or remove, and says why", async () => {
    await render(<PeopleScreen api={apiFor(cloud())} org={ORG} selfId="p_self" />);
    for (const name of ["Cy", "Ada"]) {
      expect(rowOf(name).querySelector(`[aria-label="Role for ${name}"]`)).toBeNull();
      expect([...rowOf(name).querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Remove");
    }
    expect(rowOf("Cy").textContent).toContain(DIRECTORY_NOTE);
  });

  it("lets a role change but not a removal for someone the company's sign-in manages", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/people", { people: [...PEOPLE, row("p_dee", "Dee", { managed: true })] })
      .on("GET /v1/organizations/org_1/teams", { teams: [] })
      .on("PATCH /v1/owners/own_org1/members/p_dee", { member: { role: "org_admin" } });
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    expect([...rowOf("Dee").querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Remove");
    expect(rowOf("Dee").textContent).toContain(MANAGED_NOTE);
    await choose("Role for Dee", "Admin");
    expect(fake.writes().map((sent) => [sent.method, sent.path])).toEqual([["PATCH", "/v1/owners/own_org1/members/p_dee"]]);
  });

  it("offers an org admin no Owner role and leaves an owner's row alone", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/people", { people: [row("p_ann", "Ann", { role: "org_owner" }), ...PEOPLE.slice(1)] })
      .on("GET /v1/organizations/org_1/teams", { teams: [] });
    await render(<PeopleScreen api={apiFor(fake)} org={{ ...ORG, role: "org_admin" }} selfId="p_self" />);
    expect(rowOf("Ann").querySelector('[aria-label="Role for Ann"]')).toBeNull();
    expect([...rowOf("Ann").querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Remove");
    const trigger = document.querySelector<HTMLElement>('[aria-label="Role for Bob"]');
    await act(async () => trigger?.click());
    const options = [...document.querySelectorAll('[role="option"]')].map((item) => item.textContent);
    expect(options).toEqual(["Admin", "Member"]);
  });

  it("invites with the fields chosen and says it was sent", async () => {
    const fake = cloud().on("POST /v1/organizations/org_1/invitations", { invitation: { email: "dee@acme.test" } });
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    await click(byText("Invite"));
    await type(document.querySelector<HTMLInputElement>("#invite-email")!, "dee@acme.test");
    await choose("Role in the organization", "Admin");
    await choose("Team", "Platform");
    await choose("Role in the team", "Team admin");
    await click(inDialog("Send invitation"));
    expect(fake.writes().map((sent) => sent.body)).toEqual([
      { email: "dee@acme.test", role: "org_admin", team_owner_id: "t_a", team_role: "team_admin" },
    ]);
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Invitation sent to dee@acme.test");
  });

  it("shows a refusal in words on the row", async () => {
    const fake = cloud().on("PATCH /v1/owners/own_org1/members/p_bob", refusal(409, "last_org_owner"));
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" />);
    await choose("Role for Bob", "Owner");
    expect(rowOf("Bob").querySelector('[role="alert"]')?.textContent).toBe(
      "The organization needs an owner. Make someone else an owner first.",
    );
  });
});
