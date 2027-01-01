// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { PersonRow } from "../api";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, MEMBER, noReload, ORG, refusal, render, settle, type } from "../test/harness";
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
    .on("GET /v1/organizations/org_1/invitations", { invitations: [] })
    .on("GET /v1/organizations/org_1/teams", {
      teams: [{ id: "t_a", name: "Platform", parent_owner_id: ORG.ownerId, directory_managed: false }],
    });
}

const rowOf = (name: string) => [...document.querySelectorAll("li")].find((li) => li.textContent?.startsWith(name))!;

afterEach(cleanup);

describe("people", () => {
  it("lists each person with role and teams", async () => {
    await render(<PeopleScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} />);
    expect(rowOf("Bob").textContent).toContain("Platform (Team admin)");
    expect(rowOf("Ada").textContent).toContain("Owner");
  });

  it("changes a role and removes someone with one request each", async () => {
    const fake = cloud()
      .on("PATCH /v1/owners/own_org1/members/p_bob", { member: { role: "org_admin" } })
      .on("DELETE /v1/owners/own_org1/members/p_bob", { removed: true });
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await choose("Role for Bob", "Admin");
    await click([...rowOf("Bob").querySelectorAll("button")].find((b) => b.textContent === "Remove")!);
    await click(inDialog("Remove"));
    expect(fake.writes().map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["PATCH", "/v1/owners/own_org1/members/p_bob", { role: "org_admin" }],
      ["DELETE", "/v1/owners/own_org1/members/p_bob", undefined],
    ]);
  });

  it("gives a directory-owned person and the caller no role change or remove, and says why", async () => {
    await render(<PeopleScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} />);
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
      .on("GET /v1/organizations/org_1/invitations", { invitations: [] })
      .on("PATCH /v1/owners/own_org1/members/p_dee", { member: { role: "org_admin" } });
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect([...rowOf("Dee").querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Remove");
    expect(rowOf("Dee").textContent).toContain(MANAGED_NOTE);
    await choose("Role for Dee", "Admin");
    expect(fake.writes().map((sent) => [sent.method, sent.path])).toEqual([["PATCH", "/v1/owners/own_org1/members/p_dee"]]);
  });

  it("offers an org admin no Owner role and leaves an owner's row alone", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/people", { people: [row("p_ann", "Ann", { role: "org_owner" }), ...PEOPLE.slice(1)] })
      .on("GET /v1/organizations/org_1/teams", { teams: [] })
      .on("GET /v1/organizations/org_1/invitations", { invitations: [] });
    await render(<PeopleScreen api={apiFor(fake)} org={{ ...ORG, role: "org_admin" }} selfId="p_self" reload={noReload} />);
    expect(rowOf("Ann").querySelector('[aria-label="Role for Ann"]')).toBeNull();
    expect([...rowOf("Ann").querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Remove");
    const trigger = document.querySelector<HTMLElement>('[aria-label="Role for Bob"]');
    await act(async () => trigger?.click());
    const options = [...document.querySelectorAll('[role="option"]')].map((item) => item.textContent);
    expect(options).toEqual(["Admin", "Member"]);
  });

  it("invites with the fields chosen and says it was sent", async () => {
    const fake = cloud().on("POST /v1/organizations/org_1/invitations", { invitation: { email: "dee@acme.test" } });
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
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
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await choose("Role for Bob", "Owner");
    expect(rowOf("Bob").querySelector('[role="alert"]')?.textContent).toBe(
      "The organization needs an owner. Make someone else an owner first.",
    );
  });
  it("lists pending invitations and resends one", async () => {
    const invitations = [
      { id: "inv_2", email: "eve@acme.test", role: "org_admin", team_owner_id: "t_a", team_name: "Platform", team_role: "team_admin", invited_by: "p_self", created_at: "2026-12-02T10:00:00.000Z" },
      { id: "inv_1", email: "fay@acme.test", role: "member", team_owner_id: null, team_name: null, team_role: null, invited_by: "p_self", created_at: "2026-12-01T10:00:00.000Z" },
    ];
    const fake = cloud()
      .on("GET /v1/organizations/org_1/invitations", { invitations })
      .on("POST /v1/organizations/org_1/invitations/inv_1/resend", { invitation: { id: "inv_1", email: "fay@acme.test" } });
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const pending = () => [...document.querySelectorAll('[aria-label="Pending invitations"] > li')];
    expect(pending().map((li) => li.textContent)).toEqual([
      expect.stringContaining("eve@acme.testAdmin, Platform (Team admin). Sent 2026-12-02"),
      expect.stringContaining("fay@acme.testMember. Sent 2026-12-01"),
    ]);
    await click([...pending()[1]!.querySelectorAll("button")].find((b) => b.textContent === "Resend")!);
    expect(fake.writes().map((sent) => [sent.method, sent.path])).toEqual([["POST", "/v1/organizations/org_1/invitations/inv_1/resend"]]);
    expect(pending()[1]!.textContent).toContain("Sent again to fay@acme.test.");
  });

  it("cancels an invitation after asking, and has no section without any", async () => {
    let invitations = [
      { id: "inv_1", email: "fay@acme.test", role: "member", team_owner_id: null, team_name: null, team_role: null, invited_by: "p_self", created_at: "2026-12-01T10:00:00.000Z" },
    ];
    const fake = cloud()
      .on("GET /v1/organizations/org_1/invitations", () => ({ invitations }))
      .on("DELETE /v1/organizations/org_1/invitations/inv_1", () => {
        invitations = [];
        return { revoked: true };
      });
    await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await click(byText("Cancel"));
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("Cancel the invitation to fay@acme.test?");
    expect(fake.writes()).toHaveLength(0);
    await click(inDialog("Cancel invitation"));
    expect(fake.writes().map((sent) => [sent.method, sent.path])).toEqual([["DELETE", "/v1/organizations/org_1/invitations/inv_1"]]);
    expect(document.querySelector('[aria-label="Pending invitations"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Pending invitations");
  });

  describe("search", () => {
    const box = () => document.querySelector<HTMLInputElement>("#members-search")!;
    const names = () => [...document.querySelectorAll('[aria-label="People"] > li')].map((li) => li.querySelector("span")?.textContent);
    const said = () => document.querySelector('[role="search"] [aria-live="polite"]')?.textContent;
    const find = async (text: string) => {
      await type(box(), text);
      await settle();
    };

    it("finds people by name or email, in any case, inside a labelled search", async () => {
      await render(<PeopleScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} />);
      expect(document.querySelector('[role="search"]')?.getAttribute("aria-label")).toBe("Search members");
      expect(document.querySelector('label[for="members-search"]')?.textContent).toBe("Find people");
      expect(said()).toBe("");
      await find("  BOB ");
      expect(names()).toEqual(["Bob"]);
      expect(said()).toBe("1 of 3 people");
      await find("acme.test");
      expect(names()).toEqual(["Ada", "Bob", "Cy"]);
      await find("cy@");
      expect(names()).toEqual(["Cy"]);
    });

    it("says when nobody matches, and Escape brings everyone back", async () => {
      await render(<PeopleScreen api={apiFor(cloud())} org={ORG} selfId="p_self" reload={noReload} />);
      await find("zed");
      expect(document.querySelector('[aria-label="People"]')).toBeNull();
      expect(said()).toBe("Nobody matches “zed”.");
      await act(async () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      await settle();
      expect(box().value).toBe("");
      expect(names()).toEqual(["Ada", "Bob", "Cy"]);
    });

    it("narrows pending invitations by email too", async () => {
      const invitations = ["bob.two", "fay"].map((name, index) => ({
        id: `inv_${index}`, email: `${name}@acme.test`, role: "member", team_owner_id: null, team_name: null, team_role: null, invited_by: "p_self", created_at: "2026-12-01T10:00:00.000Z",
      }));
      await render(<PeopleScreen api={apiFor(cloud().on("GET /v1/organizations/org_1/invitations", { invitations }))} org={ORG} selfId="p_self" reload={noReload} />);
      const pending = () => [...document.querySelectorAll('[aria-label="Pending invitations"] > li span')].map((span) => span.textContent);
      await find("bob");
      expect(names()).toEqual(["Bob"]);
      expect(pending()).toEqual(["bob.two@acme.test"]);
      expect(said()).toBe("1 of 3 people, 1 pending invitation");
      await find("fay");
      expect(document.querySelector('[aria-label="People"]')).toBeNull();
      expect(said()).toBe("0 of 3 people, 1 pending invitation");
      expect(pending()).toEqual(["fay@acme.test"]);
      await find("acme");
      expect(said()).toBe("3 of 3 people, 2 pending invitations");
    });

    it("keeps the search while someone found is edited or removed", async () => {
      let people = [...PEOPLE, row("p_bo", "Bo")];
      const fake = cloud()
        .on("GET /v1/organizations/org_1/people", () => ({ people }))
        .on("PATCH /v1/owners/own_org1/members/p_bob", { member: { role: "org_admin" } })
        .on("DELETE /v1/owners/own_org1/members/p_bob", () => {
          people = people.filter((person) => person.person_id !== "p_bob");
          return { removed: true };
        });
      await render(<PeopleScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
      await find("bo");
      expect(names()).toEqual(["Bob", "Bo"]);
      await choose("Role for Bob", "Admin");
      expect(names()).toEqual(["Bob", "Bo"]);
      await click(byText("Remove"));
      await click(inDialog("Remove"));
      expect(box().value).toBe("bo");
      expect(names()).toEqual(["Bo"]);
      expect(said()).toBe("1 of 3 people");
    });
  });

  it("shows a member who is here and in which teams, and changes nothing", async () => {
    const people = [
      { person_id: "p_self", email: "ada@acme.test", name: "Ada", role: "member" as const, teams: [] },
      { person_id: "p_bob", email: "bob@acme.test", name: "Bob", role: "org_admin" as const, teams: [{ owner_id: "t_a", name: "Platform", role: "member" as const }] },
    ];
    const fake = new FakeCloud().on("GET /v1/organizations/org_1/people", { people }).on("GET /v1/organizations/org_1/teams", { teams: [] });
    const host = await render(<PeopleScreen api={apiFor(fake)} org={MEMBER} selfId="p_self" reload={noReload} />);
    expect(rowOf("Bob").textContent).toContain("Platform (Member)");
    expect(rowOf("Bob").textContent).toContain("Admin");
    expect(host.querySelectorAll("main button, li button, li a, header button")).toHaveLength(0);
    expect(fake.count("GET /v1/organizations/org_1/invitations")).toBe(0);
  });
});
