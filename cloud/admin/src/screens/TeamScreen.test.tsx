// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PersonRow, Team } from "../api";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, MEMBER, noReload, ORG, refusal, render, type } from "../test/harness";
import { DIRECTORY_TEAM_NOTE } from "./TeamScreen";
import { TeamsScreen } from "./TeamsScreen";

const team = (id: string, name: string, extra: Partial<Team> = {}): Team => ({
  id,
  name,
  org_id: ORG.id,
  parent_owner_id: ORG.ownerId,
  share_requires_approval: false,
  telemetry_level: null,
  directory_managed: false,
  created_at: "2026-12-01T00:00:00.000Z",
  ...extra,
});

const membership = (ownerId: string, name: string, role: "team_admin" | "member", directory = false) => ({
  owner_id: ownerId,
  name,
  role,
  source: directory ? "directory" : "manual",
  directory_managed: directory,
});

const person = (id: string, name: string, teams: PersonRow["teams"] = []): PersonRow => ({
  person_id: id,
  email: `${name.toLowerCase()}@acme.test`,
  name,
  role: "member",
  source: "manual",
  managed: false,
  directory_managed: false,
  created_at: "2026-12-01T00:00:00.000Z",
  teams,
});

const TEAMS = [
  team("t_east", "Region East"),
  team("t_store", "Store 12", { parent_owner_id: "t_east" }),
  team("t_data", "Data", { directory_managed: true }),
];

const PEOPLE = [
  person("p_ada", "Ada", [membership("t_east", "Region East", "team_admin")]),
  person("p_bo", "Bo", [membership("t_east", "Region East", "member"), membership("t_data", "Data", "member", true)]),
  person("p_cy", "Cy"),
  person("p_dee", "Dee"),
];

function cloud(people: PersonRow[] = PEOPLE, telemetryLevel = 3) {
  return new FakeCloud()
    .on("GET /v1/organizations/org_1/teams", { teams: TEAMS })
    .on("GET /v1/organizations/org_1/people", { people })
    .on("GET /v1/organizations/org_1/policy", { policy: { telemetry_level: telemetryLevel } });
}

const open = (teamId: string) => window.history.replaceState(null, "", `/${ORG.id}/teams/${teamId}`);
const screen = (fake: FakeCloud) => render(<TeamsScreen api={apiFor(fake)} org={ORG} selfId="p_ada" reload={noReload} />);
const rowOf = (name: string) => [...document.querySelectorAll('[aria-label="Members"] > li')].find((li) => li.textContent?.startsWith(name));
const heading = () => document.querySelector("h1")?.textContent;

beforeEach(() => open("t_east"));
afterEach(async () => {
  await cleanup();
  window.history.replaceState(null, "", "/");
});

describe("a team's page", () => {
  it("opens a team from the list", async () => {
    window.history.replaceState(null, "", `/${ORG.id}/teams`);
    await screen(cloud());
    await click(byText("Region East", "a"));
    expect(window.location.pathname).toBe(`/${ORG.id}/teams/t_east`);
    expect(heading()).toBe("Region East");
    expect(document.body.textContent).toContain(`In ${ORG.name}. 2 members.`);
    expect([...document.querySelectorAll('[aria-label="Teams inside"] a')].map((a) => a.textContent)).toEqual(["Store 12"]);
    await click(byText("Store 12", "a"));
    expect(heading()).toBe("Store 12");
    expect(document.body.textContent).toContain("Inside Region East. 0 members.");
    await click(byText("← Teams", "a"));
    expect(window.location.pathname).toBe(`/${ORG.id}/teams`);
    expect(heading()).toBe("Teams");
  });

  it("shows members and changes a team role", async () => {
    const fake = cloud().on("PATCH /v1/owners/t_east/members/p_bo", { member: { role: "team_admin" } });
    await screen(fake);
    expect(rowOf("Ada")?.textContent).toContain("ada@acme.test");
    expect(rowOf("Bo")).toBeDefined();
    expect(rowOf("Cy")).toBeUndefined();
    await choose("Team role for Bo", "Team admin");
    expect(fake.writes().map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["PATCH", "/v1/owners/t_east/members/p_bo", { role: "team_admin" }],
    ]);
    expect(rowOf("Bo")?.querySelector('[aria-label="Team role for Bo"]')?.textContent).toContain("Team admin");
  });

  it("removes a member after asking", async () => {
    const fake = cloud().on("DELETE /v1/owners/t_east/members/p_bo", { removed: true });
    await screen(fake);
    await click([...(rowOf("Bo")?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Remove")!);
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("Remove Bo from Region East?");
    expect(fake.writes()).toHaveLength(0);
    await click(inDialog("Remove"));
    expect(fake.writes().map((sent) => [sent.method, sent.path])).toEqual([["DELETE", "/v1/owners/t_east/members/p_bo"]]);
    expect(rowOf("Bo")).toBeUndefined();
  });

  it("adds people and keeps the rest on a refusal", async () => {
    let added = 0;
    const fake = cloud().on("POST /v1/organizations/org_1/teams/t_east/members", (sent) => {
      const body = sent.body as { person_id: string };
      if (body.person_id === "p_dee" && added === 1) {
        added += 1;
        return refusal(409, "already_member");
      }
      added += 1;
      return { member: {} };
    });
    await screen(fake);
    await click(byText("Add people"));
    const rows = () => [...document.querySelectorAll<HTMLElement>('[aria-label="People to add"] > li')];
    const options = () => rows().map((li) => li.querySelector<HTMLElement>('[role="checkbox"]')!);
    const names = () => rows().map((li) => li.querySelector("label span")?.textContent);
    // Only people not in the team, by name.
    expect(names()).toEqual(["Cy", "Dee"]);
    await type(document.querySelector<HTMLInputElement>("#add-people-filter")!, "de");
    expect(names()).toEqual(["Dee"]);
    await type(document.querySelector<HTMLInputElement>("#add-people-filter")!, "");
    await click(options()[0]!);
    await click(options()[1]!);
    await choose("Role in the team", "Team admin");
    await click(inDialog("Add 2 people"));
    const popup = document.querySelector('[data-slot="dialog-popup"]');
    expect(popup?.textContent).toContain("Added Cy.");
    expect(popup?.textContent).toContain("Dee was not added. They are already in this team.");
    // Cy is done; Dee stays picked, so trying again sends only Dee.
    expect(names()).toEqual(["Dee"]);
    expect(options()[0]?.getAttribute("aria-checked")).toBe("true");
    await click(inDialog("Add 1 person"));
    expect(fake.writes().map((sent) => sent.body)).toEqual([
      { person_id: "p_cy", role: "team_admin" },
      { person_id: "p_dee", role: "team_admin" },
      { person_id: "p_dee", role: "team_admin" },
    ]);
    expect(document.querySelector('[data-slot="dialog-popup"]')).toBeNull();
    // The page reads the team again.
    expect(fake.count("GET /v1/organizations/org_1/people")).toBe(2);
  });

  it("says when nobody is left to add, and Cancel sends nothing", async () => {
    const everyone = PEOPLE.map((row) => ({ ...row, teams: [...row.teams, membership("t_east", "Region East", "member")] }));
    const fake = cloud(everyone.map((row, index) => (index < 2 ? PEOPLE[index]! : row)));
    await screen(fake);
    await click(byText("Add people"));
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain(
      "Everyone in the organization is already in this team.",
    );
    await click(inDialog("Cancel"));
    expect(fake.writes()).toHaveLength(0);
  });

  it("turns share approval on, and back off on a refusal", async () => {
    let answer: unknown = { team: { ...TEAMS[0], share_requires_approval: true } };
    const fake = cloud().on("PATCH /v1/organizations/org_1/teams/t_east", () => answer);
    await screen(fake);
    const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await click(toggle());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    answer = refusal(403, "role_required");
    await click(toggle());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).toContain("Your role in this organization does not allow that.");
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ share_requires_approval: true }, { share_requires_approval: false }]);
  });

  it("says when the team is gone", async () => {
    open("t_gone");
    const fake = cloud();
    await screen(fake);
    expect(document.body.textContent).toContain("This team is not here any more.");
    expect(fake.sent).toHaveLength(3);
    expect(new Set(fake.sent.map((sent) => `${sent.method} ${sent.path}`))).toEqual(
      new Set([
        "GET /v1/organizations/org_1/people",
        "GET /v1/organizations/org_1/teams",
        "GET /v1/organizations/org_1/policy",
      ]),
    );
  });

  it("a directory team is read only", async () => {
    open("t_data");
    await screen(cloud());
    expect(document.body.textContent).toContain(DIRECTORY_TEAM_NOTE);
    const labels = [...document.querySelectorAll("button")].map((button) => button.textContent);
    for (const label of ["Rename", "Delete", "Add people", "Remove"]) expect(labels).not.toContain(label);
    expect(document.querySelector('[aria-label="Team role for Bo"]')).toBeNull();
    expect(document.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
    // How much it records is the organization's call, not the directory's.
    expect(document.querySelector('[aria-label="Most this team records"]')).not.toBeNull();
  });

  it("caps what the team records, offering only levels up to the organization's", async () => {
    const fake = cloud(PEOPLE, 2).on("PATCH /v1/organizations/org_1/teams/t_east", (sent) => ({
      team: { ...TEAMS[0], telemetry_level: (sent.body as { telemetry_level: number | null }).telemetry_level },
    }));
    await screen(fake);
    expect(document.body.textContent).toContain("The organization records Activity.");
    const trigger = document.querySelector<HTMLElement>('[aria-label="Most this team records"]')!;
    expect(trigger.textContent).toContain("Follow the organization");
    await act(async () => trigger.click());
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => option.textContent);
    expect(options).toEqual(["Follow the organization", "Off", "Usage", "Activity"]);
    await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await choose("Most this team records", "Usage");
    await choose("Most this team records", "Follow the organization");
    expect(fake.writes().map((sent) => sent.body)).toEqual([{ telemetry_level: 1 }, { telemetry_level: null }]);
  });

  it("leaves the ceiling out for anyone but an org owner or admin, and when the policy cannot be read", async () => {
    const member = { ...ORG, role: "member" as const };
    const fake = cloud();
    await render(<TeamsScreen api={apiFor(fake)} org={member} selfId="p_ada" reload={noReload} />);
    expect(document.querySelector('[aria-label="Most this team records"]')).toBeNull();
    expect(fake.count("GET /v1/organizations/org_1/policy")).toBe(0);
    await cleanup();
    open("t_east");
    const failing = cloud().on("GET /v1/organizations/org_1/policy", refusal(500, "internal"));
    await screen(failing);
    expect(heading()).toBe("Region East");
    expect(document.querySelector('[aria-label="Most this team records"]')).toBeNull();
  });

  it("renames, then deletes and opens the list", async () => {
    const fake = cloud()
      .on("PATCH /v1/organizations/org_1/teams/t_east", { team: { ...TEAMS[0], name: "Region North" } })
      .on("DELETE /v1/organizations/org_1/teams/t_east", { deleted_owner_ids: ["t_east", "t_store"] });
    await screen(fake);
    await click(byText("Rename"));
    const input = document.querySelector<HTMLInputElement>("#team-name")!;
    expect(input.value).toBe("Region East");
    await type(input, "Region North");
    await click(inDialog("Rename"));
    expect(heading()).toBe("Region North");
    await click(byText("Delete"));
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("1 child team and 2 memberships");
    await act(async () => inDialog("Delete team").click());
    await click(document.body);
    expect(fake.writes().map((sent) => [sent.method, sent.url.replace("https://api.test", ""), sent.body])).toEqual([
      ["PATCH", "/v1/organizations/org_1/teams/t_east", { name: "Region North" }],
      ["DELETE", "/v1/organizations/org_1/teams/t_east?cascade=true", undefined],
    ]);
    expect(window.location.pathname).toBe(`/${ORG.id}/teams`);
  });

  it("is read only for a member, as the list is", async () => {
    window.history.replaceState(null, "", `/${ORG.id}/teams`);
    const show = () => render(<TeamsScreen api={apiFor(cloud())} org={MEMBER} selfId="p_ada" reload={noReload} />);
    const list = await show();
    expect(list.textContent).toContain("Region East");
    expect(list.querySelector("button")).toBeNull();
    await cleanup();
    open("t_east");
    const page = await show();
    expect(page.querySelector("h1")?.textContent).toBe("Region East");
    expect(page.querySelectorAll('button, [role="switch"]')).toHaveLength(0);
  });
});
