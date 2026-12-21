// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { CloudOwner, SharedSkillList } from "../protocol/generated/protocol";
import { mockListSharedSkills } from "../sharedSkillsMock";
import { resetMockSharedSkills } from "../sharedSkillsMock";
import { adminsPage, readingOrder, SkillMarketplace, sizeLabel } from "./SkillMarketplace";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };

const OWNERS: CloudOwner[] = [
  { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" },
  { id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "member" },
];

function signedIn(owners: CloudOwner[] = OWNERS) {
  vi.spyOn(bridgeApi, "syncStatus").mockResolvedValue({ available: true, syncing: false, collections: [] });
  vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({ owners });
  vi.spyOn(bridgeApi, "onAccountChanged").mockResolvedValue(() => undefined);
}

async function mount() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<SkillMarketplace query="" />); });
  await act(flush);
}

const text = () => document.body.textContent ?? "";
const button = (label: string | RegExp) => [...document.querySelectorAll("button")].find(item => typeof label === "string" ? item.textContent?.trim() === label : label.test(item.textContent ?? ""));

async function click(label: string | RegExp) {
  const target = button(label);
  if (!target) throw new Error(`no button ${label}: ${[...document.querySelectorAll("button")].map(item => item.textContent?.trim()).join(" | ")}`);
  await act(async () => { target.click(); });
  await act(flush);
}

/** Pick a Catalog option through the filter menu. */
async function openCatalog() {
  const trigger = document.querySelector<HTMLButtonElement>("button[aria-label^='Catalog:']");
  if (!trigger) throw new Error("no Catalog menu");
  await act(async () => { trigger.click(); });
  await act(flush);
}

async function scope(label: string) {
  await openCatalog();
  const item = [...document.querySelectorAll("[role=menuitemradio], [role=menuitem], [role=option]")].find(entry => entry.textContent?.trim().startsWith(label));
  if (!item) throw new Error(`no ${label} option`);
  await act(async () => { (item as HTMLElement).click(); });
  await act(flush);
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  resetMockSharedSkills();
  vi.restoreAllMocks();
});

describe("SkillMarketplace shared skills", () => {
  it("offers Team and Org only to someone in a team or organization", async () => {
    vi.spyOn(bridgeApi, "syncStatus").mockResolvedValue({ available: false, collections: [], syncing: false, reason: "Sign in" });
    vi.spyOn(bridgeApi, "onAccountChanged").mockResolvedValue(() => undefined);
    await mount();
    await openCatalog();
    const options = [...document.querySelectorAll("[role=menuitemradio], [role=menuitem], [role=option]")].map(item => item.textContent?.trim() ?? "");
    expect(options.some(option => option.startsWith("Team"))).toBe(false);
    expect(options.some(option => option.startsWith("Org"))).toBe(false);
    expect(button("Share")).toBeUndefined();
  });

  it("lists the team's skills with their author, version and an update", async () => {
    signedIn();
    await mount();
    await scope("Team");
    expect(text()).toContain("Release notes");
    expect(text()).toContain("By Dee Park · version 3 · 2 files");
    expect(text()).toContain("By you · version 1");
    expect(text()).toContain("Yours");
    await scope("Org");
    expect(text()).toContain("Incident write-up");
    expect(text()).not.toContain("Release notes");
  });

  it("shows every file's text before an install, then installs", async () => {
    signedIn();
    await mount();
    await scope("Team");
    await click(/^Release notes/);
    await click("Install for Claude");
    expect(text()).toContain("Written by a teammate. Bridge has not reviewed it.");
    expect(text()).toContain("Includes files an agent may run: scripts/changelog.sh");
    expect(text()).toContain("scripts/changelog.sh");
    expect(text()).toContain("git log --merges --oneline");
    expect(text()).toContain("Shared by");
    await click("Confirm once");
    expect(text()).toContain("Installed Release notes");
    expect(text()).toContain("Installed: Claude");
    expect(button("Rollback Claude"), "a first install has no earlier version").toBeUndefined();
  });

  it("removes a shared skill from this Mac without the community skill's source fields", async () => {
    signedIn();
    await mount();
    await scope("Team");
    await click(/^Release notes/);
    await click("Install for Claude");
    await click("Confirm once");
    await click("Remove Claude");
    expect(text()).toContain("Bridge changes only the copy it installed on this Mac.");
    expect(text()).toContain("Remove the copy Bridge installed for claude");
    for (const community of ["Pinned ref", "Source", "Permissions", "via Bridge"]) expect(text()).not.toContain(community);
    await click("Confirm once");
    expect(text()).not.toContain("Installed: Claude");
  });

  it("says when nothing is shared, and when the organization turned sharing off", async () => {
    signedIn([{ id: "own_team_platform", kind: "team", name: "Platform", orgId: "org_acme", role: "member" }]);
    await mount();
    await scope("Team");
    expect(text()).toContain("Nothing shared here yet");
    expect(text()).toContain("Share one of your Personal skills with Platform");
    act(() => root?.unmount());
    host?.remove();
    const off: SharedSkillList = { ownerId: "own_team_eng", disabled: true, skills: [] };
    vi.spyOn(bridgeApi, "listSharedSkills").mockResolvedValue(off);
    signedIn();
    await mount();
    await scope("Team");
    expect(text()).toContain("Shared skills are off");
  });

  it("shows an error with a retry when the list cannot load", async () => {
    signedIn();
    const list = vi.spyOn(bridgeApi, "listSharedSkills").mockRejectedValueOnce(new Error("You are not a member of that team or organization."));
    await mount();
    await scope("Team");
    expect(text()).toContain("You are not a member of that team or organization.");
    await click("Try again");
    expect(list).toHaveBeenCalledTimes(2);
    expect(text()).toContain("Release notes");
  });

  it("lists exactly what a share uploads and what stays on this Mac", async () => {
    signedIn();
    await mount();
    await scope("Personal");
    await click("Share");
    expect(text()).toContain("Share my-workflow");
    const uploads = document.querySelector("[aria-label='Files that upload']")?.textContent ?? "";
    expect(uploads).toContain("SKILL.md");
    expect(uploads).toContain("reference/examples.md");
    expect(document.querySelector("[aria-label='Files left out']")?.textContent).toContain(".DS_Store");
    expect(text()).toContain("hidden file");
    const publish = vi.spyOn(bridgeApi, "publishSharedSkill");
    const confirm = [...document.querySelectorAll("[role=dialog] button")].find(item => item.textContent?.trim() === "Share") as HTMLButtonElement;
    await act(async () => { confirm.click(); });
    await act(flush);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Shared my-workflow with Engineering as version 1.");
  });

  it("lets only the author or an admin remove a skill from the page", async () => {
    signedIn();
    await mount();
    await scope("Team");
    await click(/^Release notes/);
    expect(button("Remove from Engineering")).toBeUndefined();
    await click(/^PR review checklist/);
    await click("Remove from Engineering");
    expect(text()).toContain("Anyone who installed it keeps their copy");
    await click("Remove");
    expect(text()).toContain("Removed PR review checklist from Engineering");
    expect(text()).not.toContain("By you · version 1");
  });
});

describe("SkillMarketplace shared skills under review", () => {
  it("never lets a slower answer for the team left behind replace the one shown", async () => {
    signedIn();
    const waiting = new Map<string, (list: SharedSkillList) => void>();
    vi.spyOn(bridgeApi, "listSharedSkills").mockImplementation(ownerId => new Promise(resolve => { waiting.set(ownerId, resolve); }));
    await mount();
    await scope("Team");
    await scope("Org");
    await act(async () => { waiting.get("own_org_acme")!(mockListSharedSkills("own_org_acme")); });
    await act(flush);
    expect(text()).toContain("Incident write-up");
    await act(async () => { waiting.get("own_team_eng")!(mockListSharedSkills("own_team_eng")); });
    await act(flush);
    expect(text()).toContain("Incident write-up");
    expect(text()).not.toContain("Release notes");
    expect(text()).not.toContain("Reading Acme");
  });

  it("does not show one team's error on another", async () => {
    signedIn();
    vi.spyOn(bridgeApi, "listSharedSkills").mockImplementation(async ownerId => {
      if (ownerId === "own_team_eng") throw new Error("Bridge Cloud could not answer (500). Try again in a moment.");
      return mockListSharedSkills(ownerId);
    });
    await mount();
    await scope("Team");
    expect(text()).toContain("could not answer");
    await scope("Org");
    expect(text()).not.toContain("could not answer");
    expect(text()).toContain("Incident write-up");
  });

  it("shows an admin the skills with sharing off, so they can remove them", async () => {
    signedIn([{ id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", role: "team_admin" }]);
    vi.spyOn(bridgeApi, "listSharedSkills").mockResolvedValue({ ...mockListSharedSkills("own_team_eng"), disabled: true });
    await mount();
    await scope("Team");
    expect(text()).toContain("Shared skills are off");
    expect(text()).toContain("As an admin you can still remove them");
    await click(/^Release notes/);
    expect(button("Remove from Engineering")).toBeDefined();
    expect(button(/^Install for/), "sharing off installs nothing").toBeUndefined();
    expect(button(/^Update /)).toBeUndefined();
  });

  it("never offers an install for a harness the author dropped", async () => {
    signedIn();
    const listed = mockListSharedSkills("own_team_eng");
    const release = listed.skills.find(skill => skill.name === "Release notes")!;
    release.harnesses = ["claude"];
    release.installs = [...release.installs.filter(state => state.provider === "claude"), { provider: "codex", installed: false, installedVersion: null, updateAvailable: false, rollbackAvailable: false, blocked: null }];
    vi.spyOn(bridgeApi, "listSharedSkills").mockResolvedValue(listed);
    await mount();
    await scope("Team");
    await click(/^Release notes/);
    expect(button("Install for Codex")).toBeUndefined();
    expect(button("Install for Claude")).toBeDefined();
    expect(button("Install for all")).toBeUndefined();
  });

  it("never lets an older answer for the same team replace a newer one", async () => {
    signedIn();
    let first: ((list: SharedSkillList) => void) | undefined;
    vi.spyOn(bridgeApi, "listSharedSkills")
      .mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
      .mockImplementation(async ownerId => mockListSharedSkills(ownerId));
    await mount();
    await scope("Team");
    await scope("Personal");
    await scope("Team");
    expect(text()).toContain("Release notes");
    await act(async () => { first!({ ownerId: "own_team_eng", disabled: false, skills: [] }); });
    await act(flush);
    expect(text()).toContain("Release notes");
    expect(text()).not.toContain("Nothing shared here yet");
  });

  it("lets an organization's admin remove a teammate's skill from a team page", async () => {
    signedIn([
      { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "org_admin" },
      { id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", parentOwnerId: "own_org_acme", role: "member" },
    ]);
    await mount();
    await scope("Team");
    await click(/^Release notes/);
    expect(button("Remove from Engineering")).toBeDefined();
  });

  it("removes a teammate's skill Bridge installed from the Personal list, without Bridge Cloud", async () => {
    signedIn();
    vi.spyOn(bridgeApi, "skillCatalog").mockResolvedValue({
      community: [], installer: "Bridge",
      personal: [{ id: "shared:own_team_eng:skl_00000000000000000000000000000009", name: "Old checklist", description: "Left its page", providers: ["codex"], source: "Shared skill, version 2, installed by Bridge" }],
    });
    const preview = vi.spyOn(bridgeApi, "previewSkillChange").mockRejectedValue(new Error("stop here"));
    await mount();
    await scope("Personal");
    expect(button("Share")).toBeUndefined();
    await click("Remove");
    expect(preview).toHaveBeenCalledWith("shared:own_team_eng:skl_00000000000000000000000000000009", "uninstall", ["codex"]);
  });

  it("offers Preview again after a share fails", async () => {
    signedIn();
    await mount();
    await scope("Personal");
    const previews = vi.spyOn(bridgeApi, "previewSharedSkillPublish");
    await click("Share");
    vi.spyOn(bridgeApi, "publishSharedSkill").mockRejectedValueOnce(new Error("The skill changed in Bridge Cloud since your preview. Preview it again."));
    const share = () => [...document.querySelectorAll("[role=dialog] button")].find(item => item.textContent?.trim() === "Share") as HTMLButtonElement;
    await act(async () => { share().click(); });
    await act(flush);
    expect(text()).toContain("since your preview");
    expect(share().disabled).toBe(true);
    await click("Preview again");
    expect(previews).toHaveBeenCalledTimes(2);
    expect(share().disabled).toBe(false);
  });

  it("marks files an agent may run in the install preview", async () => {
    signedIn();
    await mount();
    await scope("Team");
    await click(/^Release notes/);
    await click("Install for Claude");
    const rows = [...document.querySelectorAll("[aria-label='Files in this skill'] details")] as HTMLDetailsElement[];
    expect(rows.map(row => [row.querySelector("summary")?.textContent, row.open])).toEqual([["SKILL.md", true], ["scripts/changelog.shAn agent may run this", true]]);
  });
});

describe("readingOrder", () => {
  it("puts SKILL.md first and anything an agent could run before plain Markdown", () => {
    const files = [
      { path: "README.md", text: "read me" }, { path: "tool.mts", text: "x" }, { path: "SKILL.md", text: "x" },
      { path: "run.md", text: "\n#!/bin/sh" }, { path: "notes.md", text: "y" },
    ];
    expect(readingOrder(files).map(({ file, runnable }) => [file.path, runnable])).toEqual([
      ["SKILL.md", false], ["tool.mts", true], ["run.md", true], ["README.md", false], ["notes.md", false],
    ]);
  });
});

describe("adminsPage", () => {
  const team = (role: string): CloudOwner => ({ id: "own_team", kind: "team", name: "T", orgId: "org_1", role });
  const org = (role: string): CloudOwner => ({ id: "own_org", kind: "org", name: "O", orgId: "org_1", role });
  it("names a team's admins and its organization's admins, and no other role", () => {
    expect(adminsPage(team("team_admin"), [])).toBe(true);
    expect(adminsPage(team("member"), [org("org_owner")])).toBe(true);
    expect(adminsPage(team("member"), [org("org_admin")])).toBe(true);
    expect(adminsPage(team("member"), [org("member")])).toBe(false);
    expect(adminsPage(team("viewer"), [])).toBe(false);
    expect(adminsPage(org("org_admin"), [])).toBe(true);
    expect(adminsPage(org("viewer"), [])).toBe(false);
    expect(adminsPage(undefined, [])).toBe(false);
  });
});

describe("sizeLabel", () => {
  it("reads bytes the way the page shows them", () => {
    expect(sizeLabel(900)).toBe("900 B");
    expect(sizeLabel(1536)).toBe("1.5 KB");
    expect(sizeLabel(512 * 1024)).toBe("512 KB");
  });
});
