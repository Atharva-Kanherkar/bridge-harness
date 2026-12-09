// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { Team } from "../api";
import { apiFor, byText, choose, cleanup, click, FakeCloud, inDialog, noReload, ORG, refusal, render, type } from "../test/harness";
import { TeamsScreen, teamTree } from "./TeamsScreen";

const team = (id: string, name: string, parent = ORG.ownerId, directory = false): Team => ({
  id,
  name,
  org_id: ORG.id,
  parent_owner_id: parent,
  share_requires_approval: false,
  telemetry_level: null,
  directory_managed: directory,
  created_at: "2026-12-01T00:00:00.000Z",
});

const TEAMS = [team("t_a", "Region East"), team("t_b", "Marketing"), team("t_a1", "Store 12", "t_a"), team("t_d", "Data", ORG.ownerId, true)];

function cloud() {
  return new FakeCloud()
    .on("GET /v1/organizations/org_1/teams", { teams: TEAMS })
    .on("GET /v1/organizations/org_1/people", {
      people: [{ person_id: "p_1", teams: [{ owner_id: "t_a1" }] }],
    });
}

afterEach(cleanup);

describe("teams", () => {
  it("draws the tree: each top-level team, then its child teams", () => {
    expect(teamTree(TEAMS, ORG.ownerId).map(({ team: t, depth }) => `${depth}:${t.name}`)).toEqual([
      "0:Region East",
      "1:Store 12",
      "0:Marketing",
      "0:Data",
    ]);
  });

  it("creates a team inside a top-level team with one request", async () => {
    const fake = cloud().on("POST /v1/organizations/org_1/teams", { team: team("t_new", "Store 13", "t_a") });
    await render(<TeamsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    await click(byText("New team"));
    await type(document.querySelector<HTMLInputElement>("#team-name")!, "Store 13");
    const trigger = document.querySelector<HTMLElement>('[aria-label="Parent team"]');
    await act(async () => trigger?.click());
    // Data belongs to the directory, which the API refuses as a parent.
    expect([...document.querySelectorAll('[role="option"]')].map((item) => item.textContent)).not.toContain("Data");
    await act(async () => trigger?.click());
    await choose("Parent team", "Region East");
    await click(inDialog("Create team"));
    expect(fake.writes().map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["POST", "/v1/organizations/org_1/teams", { name: "Store 13", parent_owner_id: "t_a" }],
    ]);
  });

  it("renames with one request", async () => {
    const fake = cloud().on("PATCH /v1/organizations/org_1/teams/t_b", { team: team("t_b", "Brand") });
    await render(<TeamsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const row = [...document.querySelectorAll("li")].find((li) => li.textContent?.includes("Marketing"))!;
    await click([...row.querySelectorAll("button")].find((b) => b.textContent === "Rename")!);
    const input = document.querySelector<HTMLInputElement>("#team-name")!;
    expect(input.value).toBe("Marketing");
    await type(input, "Brand");
    await click(inDialog("Rename"));
    expect(fake.writes().map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["PATCH", "/v1/organizations/org_1/teams/t_b", { name: "Brand" }],
    ]);
  });

  it("warns that a non-empty team takes its child teams and members with it, and cascades only then", async () => {
    const fake = cloud()
      .on("DELETE /v1/organizations/org_1/teams/t_a", { deleted_owner_ids: ["t_a", "t_a1"] })
      .on("DELETE /v1/organizations/org_1/teams/t_b", { deleted_owner_ids: ["t_b"] });
    await render(<TeamsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const rowFor = (name: string) => [...document.querySelectorAll("li")].find((li) => li.textContent?.startsWith(name))!;
    await click([...rowFor("Region East").querySelectorAll("button")].find((b) => b.textContent === "Delete")!);
    // Region East has no members of its own; its child team's member goes too.
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("1 child team and 1 membership");
    await click(inDialog("Delete team"));
    await click([...rowFor("Marketing").querySelectorAll("button")].find((b) => b.textContent === "Delete")!);
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("The team is empty");
    await click(inDialog("Delete team"));
    expect(fake.writes().map((sent) => `${sent.method} ${sent.url}`)).toEqual([
      "DELETE https://api.test/v1/organizations/org_1/teams/t_a?cascade=true",
      "DELETE https://api.test/v1/organizations/org_1/teams/t_b",
    ]);
  });

  it("gives a directory team no actions and says why, and shows a refusal in words", async () => {
    const fake = cloud().on("DELETE /v1/organizations/org_1/teams/t_b", refusal(409, "team_not_empty"));
    await render(<TeamsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    const data = [...document.querySelectorAll("li")].find((li) => li.textContent?.startsWith("Data"))!;
    expect(data.querySelectorAll("button")).toHaveLength(0);
    expect(data.textContent).toContain("Your identity provider manages this team");
    const marketing = [...document.querySelectorAll("li")].find((li) => li.textContent?.startsWith("Marketing"))!;
    await click([...marketing.querySelectorAll("button")].find((b) => b.textContent === "Delete")!);
    await click(inDialog("Delete team"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("This team still has child teams or members.");
  });
});
