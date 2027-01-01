// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { SharedSkill, Team } from "../api";
import { apiFor, byText, cleanup, click, FakeCloud, inDialog, MEMBER, noReload, ORG, refusal, render, settle } from "../test/harness";
import { SkillsScreen, sizeLabel } from "./SkillsScreen";

const team = (id: string, name: string): Team => ({
  id,
  name,
  org_id: "org_1",
  parent_owner_id: "own_org1",
  share_requires_approval: false,
  telemetry_level: null,
  directory_managed: false,
  created_at: "2026-12-01T00:00:00.000Z",
});

const skill = (id: string, owner: string, extra: Partial<SharedSkill> = {}): SharedSkill => ({
  id,
  owner_id: owner,
  name: `Skill ${id}`,
  slug: `skill-${id}`,
  description: "",
  harnesses: ["claude", "codex"],
  author_person_id: "p_tess",
  author_name: "Tess",
  version: 1,
  rev: 1,
  updated_at: "2026-12-10T00:00:00.000Z",
  file_count: 2,
  bytes: 3_000,
  ...extra,
});

const screen = (fake: FakeCloud) => render(<SkillsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);

afterEach(cleanup);

describe("skills", () => {
  it("lists the organization's and every team's skills, newest first, with who shared them", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/teams", { teams: [team("own_team_a", "Platform"), team("own_team_b", "Web")] })
      .on("GET /v1/owners/own_org1/skills", { skills: [skill("s_org", "own_org1", { updated_at: "2026-12-12T00:00:00.000Z", version: 3 })] })
      .on("GET /v1/owners/own_team_a/skills", {
        skills: [skill("s_a", "own_team_a", { updated_at: "2026-12-14T00:00:00.000Z", description: "Write the notes.", author_name: null, harnesses: ["opencode"], file_count: 1, bytes: 600 })],
      })
      .on("GET /v1/owners/own_team_b/skills", { skills: [] });
    const host = await screen(fake);
    const rows = [...host.querySelectorAll("li")];
    expect(rows.map((row) => row.querySelector("span")?.textContent)).toEqual(["Skill s_a", "Skill s_org"]);
    expect(rows[0]!.textContent).toContain("Platform");
    expect(rows[0]!.textContent).toContain("Write the notes.");
    expect(rows[0]!.textContent).toContain("A former member · OpenCode · 1 file, 600 B · updated 2026-12-14");
    expect(rows[1]!.textContent).toContain("Acme");
    expect(rows[1]!.textContent).toContain("v3");
    expect(rows[1]!.textContent).toContain("Tess · Claude, Codex · 2 files, 3 KB");
  });

  it("says nothing is shared yet, and shows a failed read", async () => {
    const empty = new FakeCloud().on("GET /v1/organizations/org_1/teams", { teams: [] }).on("GET /v1/owners/own_org1/skills", { skills: [] });
    const host = await screen(empty);
    expect(host.textContent).toContain("No skills are shared yet.");
    await cleanup();

    const broken = new FakeCloud().on("GET /v1/organizations/org_1/teams", refusal(403, "role_required"));
    const failed = await screen(broken);
    expect(failed.querySelector('[role="alert"]')?.textContent).toBe("Your role in this organization does not allow that.");
    expect(failed.querySelector("ul")).toBeNull();
  });

  it("removes a skill only after confirming, with one request, and keeps it when that fails", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/teams", { teams: [team("own_team_a", "Platform")] })
      .on("GET /v1/owners/own_org1/skills", { skills: [skill("s_org", "own_org1")] })
      .on("GET /v1/owners/own_team_a/skills", { skills: [skill("s_a", "own_team_a", { updated_at: "2026-12-14T00:00:00.000Z" })] })
      .on("DELETE /v1/owners/own_team_a/skills/s_a", { removed: true, id: "s_a" })
      .on("DELETE /v1/owners/own_org1/skills/s_org", refusal(403, "role_required"));
    const host = await screen(fake);
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="Remove skill Skill s_a"]')!);
    expect(fake.writes()).toEqual([]);
    expect(document.body.textContent).toContain("Platform no longer sees it.");
    await click(inDialog("Remove skill"));
    expect(fake.writes().map((sent) => [sent.method, sent.path])).toEqual([["DELETE", "/v1/owners/own_team_a/skills/s_a"]]);
    expect([...host.querySelectorAll("li")].map((row) => row.querySelector("span")?.textContent)).toEqual(["Skill s_org"]);

    await click(host.querySelector<HTMLButtonElement>('button[aria-label="Remove skill Skill s_org"]')!);
    await click(inDialog("Remove skill"));
    expect(document.body.querySelector('[data-slot="dialog-popup"] [role="alert"]')?.textContent).toBe("Your role in this organization does not allow that.");
    expect(host.querySelectorAll("li")).toHaveLength(1);
  });

  it("shows the other skills when a team was deleted after the list of teams was read", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/teams", { teams: [team("own_team_a", "Platform"), team("own_gone", "Gone")] })
      .on("GET /v1/owners/own_org1/skills", { skills: [skill("s_org", "own_org1")] })
      .on("GET /v1/owners/own_team_a/skills", { skills: [skill("s_a", "own_team_a")] })
      .on("GET /v1/owners/own_gone/skills", refusal(404, "not_found"));
    const host = await screen(fake);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect([...host.querySelectorAll("li")].map((row) => row.querySelector("span")?.textContent).sort()).toEqual(["Skill s_a", "Skill s_org"]);
  });

  it("starts from nothing on another organization: no error or list carries over", async () => {
    const other = { ...ORG, id: "org_2", ownerId: "own_org2", name: "Globex" };
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/teams", refusal(403, "role_required"))
      .on("GET /v1/organizations/org_2/teams", { teams: [] })
      .on("GET /v1/owners/own_org2/skills", { skills: [skill("s_two", "own_org2")] });
    function Switcher() {
      const [org, setOrg] = useState(ORG);
      return (
        <>
          <button type="button" onClick={() => setOrg(other)}>
            switch
          </button>
          <SkillsScreen api={apiFor(fake)} org={org} selfId="p_self" reload={noReload} />
        </>
      );
    }
    const host = await render(<Switcher />);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Your role in this organization does not allow that.");
    await click(byText("switch"));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect([...host.querySelectorAll("li")].map((row) => row.querySelector("span")?.textContent)).toEqual(["Skill s_two"]);
  });

  it("keeps a remove's failure in its own dialog, and names a skill someone already removed", async () => {
    let answer: (value: Response) => void = () => {};
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/teams", { teams: [] })
      .on("GET /v1/owners/own_org1/skills", { skills: [skill("s_one", "own_org1"), skill("s_two", "own_org1")] })
      .on("DELETE /v1/owners/own_org1/skills/s_one", () => new Promise<Response>((resolve) => (answer = resolve)));
    const host = await screen(fake);
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="Remove skill Skill s_one"]')!);
    await click(inDialog("Remove skill"));
    // Closing while the remove is in flight does nothing; its answer lands in this dialog.
    await click(inDialog("Cancel"));
    expect(document.body.textContent).toContain("Remove Skill s_one?");
    await act(async () => answer(refusal(404, "skill_not_found")));
    await settle();
    expect(document.body.querySelector('[data-slot="dialog-popup"] [role="alert"]')?.textContent).toBe(
      "That skill is no longer there. Someone may have removed it already.",
    );
    await click(inDialog("Cancel"));
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="Remove skill Skill s_two"]')!);
    expect(document.body.textContent).toContain("Remove Skill s_two?");
    expect(document.body.querySelector('[data-slot="dialog-popup"] [role="alert"]')).toBeNull();
  });

  it("writes a skill's size in KB", () => {
    expect(sizeLabel(512 * 1024)).toBe("512 KB");
  });

  it("lets a member remove only what they shared, and skips teams they are not in", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/teams", { teams: [team("own_team_a", "Platform")] })
      .on("GET /v1/owners/own_org1/skills", { skills: [skill("mine", "own_org1", { author_person_id: "p_self" }), skill("theirs", "own_org1")] })
      .on("GET /v1/owners/own_team_a/skills", () => refusal(404, "not_found"));
    const host = await render(<SkillsScreen api={apiFor(fake)} org={MEMBER} selfId="p_self" reload={noReload} />);
    expect(host.querySelectorAll("li")).toHaveLength(2);
    expect([...host.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"))).toEqual(["Remove skill Skill mine"]);
  });
});
