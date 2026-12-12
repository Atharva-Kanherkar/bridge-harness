// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { mockAskForAccess, mockPatchArtifact, mockPublishArtifact, mockShareArtifact, resetArtifactsMock } from "../../artifactsMock";
import type { Artifact } from "../../types";
import { audienceSentence, ShareDialog } from "./ShareDialog";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetArtifactsMock();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const control = (label: string) =>
  [...document.body.querySelectorAll<HTMLElement>("button")].reverse().find(node => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
const click = async (label: string) => {
  const target = control(label);
  if (!target) throw new Error(`no control ${label}: ${document.body.textContent}`);
  await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
};
const type = async (label: string, value: string) => {
  const input = document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`no input ${label}`);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => { setter?.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); });
};
const text = () => document.body.textContent ?? "";
const switchOn = (label: string) => document.body.querySelector(`[role="switch"][aria-label="${label}"]`)?.getAttribute("aria-checked") === "true";

function published(change: Partial<Artifact> = {}): Artifact {
  const { artifact } = mockPublishArtifact({ pageId: "01938a3c-0000-7000-8000-000000000001" }, "Ship it.", "Launch plan");
  if (Object.keys(change).length) mockPatchArtifact(artifact.id, change);
  return { ...artifact, ...change };
}

async function open(artifact: Artifact, onChanged = vi.fn()) {
  act(() => root.render(<ShareDialog artifact={artifact} onClose={() => {}} onChanged={onChanged} />));
  await settle();
  return onChanged;
}

it("says who can open the page in one line", () => {
  const base = published();
  expect(audienceSentence(base)).toBe("Only you can open it.");
  expect(audienceSentence({ ...base, visibility: "shared" })).toBe("Only the people and teams below can open it.");
  expect(audienceSentence({ ...base, visibility: "organization" })).toBe("Everyone in the organization can open it.");
  expect(audienceSentence({ ...base, visibility: "public" })).toBe("Anyone with the public link can view.");
});

it("invites an address, offers its link again, and revokes it", async () => {
  const artifact = published();
  const onChanged = await open(artifact);
  expect(text()).toContain("Share “Launch plan”");
  expect(text()).toContain("Only you can open it.");
  await type("Email address", "client@example.com");
  await click("Share");
  expect(text()).toContain("client@example.com");
  expect(text()).toContain("Invited · can view");
  expect(control("Copy invite link for client@example.com")).toBeTruthy();
  expect(onChanged).toHaveBeenLastCalledWith(expect.objectContaining({ visibility: "shared" }));
  await click("Revoke invite for client@example.com");
  expect(text()).not.toContain("client@example.com");
});

it("turns the public link on, resets it to a new one, and turns it off", async () => {
  await open(published());
  expect(switchOn("Anyone with the link can view")).toBe(false);
  await click("Anyone with the link can view");
  expect(switchOn("Anyone with the link can view")).toBe(true);
  const first = text().match(/https:\/\/pages\.bridge\.test\/p\/\S+?(?=Copy)/)?.[0];
  expect(first).toBeTruthy();
  await click("Reset");
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe("New link made. The old one no longer works.");
  expect(text()).not.toContain(first ?? "unset");
  await click("Anyone with the link can view");
  expect(switchOn("Anyone with the link can view")).toBe(false);
  expect(text()).not.toContain("pages.bridge.test/p/");
});

it("shares with the organization and a team inside it, and removes a grant", async () => {
  vi.spyOn(bridgeApi, "listCloudOwners").mockResolvedValue({
    owners: [
      { id: "own_org_acme", kind: "org", name: "Acme", orgId: "org_acme", role: "member" },
      { id: "own_team_eng", kind: "team", name: "Engineering", orgId: "org_acme", role: "member" },
      { id: "own_team_other", kind: "team", name: "Elsewhere", orgId: "org_other", role: "member" },
    ],
  });
  const artifact = published({ orgId: "org_acme" });
  mockShareArtifact({ artifactId: artifact.id, grants: [{ principalKind: "team", principalId: "own_team_eng", role: "editor" }] });
  await open({ ...artifact, ...(await bridgeApi.pageArtifact(artifact.pageId)) });
  expect(text()).toContain("Engineering");
  await click("Everyone in Acme can view");
  expect(switchOn("Everyone in Acme can view")).toBe(true);
  expect(text()).toContain("Everyone in the organization can open it.");
  await click("Remove Engineering");
  expect(document.body.querySelector('[aria-labelledby="share-access-title"]')).toBeNull();
});

it("approves one access request and denies another", async () => {
  const artifact = published({ orgId: "org_acme" });
  mockAskForAccess(artifact.id, { id: "areq_a", personId: "per_ada", displayName: "Ada", role: "commenter", note: "for the review" });
  mockAskForAccess(artifact.id, { id: "areq_b", personId: "per_bo", displayName: "Bo", role: "viewer", note: "" });
  await open({ ...artifact, ...(await bridgeApi.pageArtifact(artifact.pageId)) });
  expect(text()).toContain("Asking for access");
  expect(text()).toContain("for the review");
  await click("Approve Ada");
  expect(control("Remove Ada")).toBeTruthy();
  await click("Deny Bo");
  expect(text()).not.toContain("Asking for access");
  expect(control("Remove Bo")).toBeUndefined();
});

it("during a takedown, says so and only lets access narrow", async () => {
  const artifact = published({ takedown: { at: "2026-12-11T00:00:00.000Z", by: "per_admin", reason: "phishing" } });
  mockShareArtifact({ artifactId: artifact.id, invites: [{ email: "x@example.com", role: "viewer" }] });
  await open({ ...artifact, ...(await bridgeApi.pageArtifact(artifact.pageId)) });
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("took this page down: phishing");
  expect(document.body.querySelector<HTMLInputElement>('input[aria-label="Email address"]')?.disabled).toBe(true);
  expect(control("Anyone with the link can view")?.hasAttribute("disabled")).toBe(true);
  expect(control("Revoke invite for x@example.com")?.hasAttribute("disabled")).toBe(false);
});

it("shows the organization's refusal in its own words", async () => {
  vi.spyOn(bridgeApi, "shareArtifact").mockRejectedValue(new Error("Your organization does not allow public links to pages."));
  await open(published());
  await click("Anyone with the link can view");
  expect(document.body.querySelector('[role="alert"]')?.textContent).toBe("Your organization does not allow public links to pages.");
  expect(switchOn("Anyone with the link can view")).toBe(false);
});

it("names the organization's rule on each option it keeps off", async () => {
  await open(published({ orgId: "org_acme", sharingPolicy: { artifacts: "on", audiences: ["people", "team", "organization"], peopleOutsideOrg: false } }));
  expect(control("Anyone with the link can view")?.hasAttribute("disabled")).toBe(true);
  expect(text()).toContain("Your organization does not allow public links.");
  expect(text()).toContain("Only people in your organization can be added.");
  expect(document.body.querySelector<HTMLInputElement>('input[aria-label="Email address"]')?.disabled).toBe(false);
});

it("when the organization turns sharing off, says so and keeps only narrowing", async () => {
  const artifact = published({ orgId: "org_acme", sharingPolicy: { artifacts: "off", audiences: ["people", "public_link"], peopleOutsideOrg: true } });
  mockShareArtifact({ artifactId: artifact.id, publicLink: "viewer" });
  await open({ ...artifact, ...(await bridgeApi.pageArtifact(artifact.pageId)) });
  expect(document.body.querySelector('[role="note"]')?.textContent).toContain("turned off sharing pages");
  expect(document.body.querySelector<HTMLInputElement>('input[aria-label="Email address"]')?.disabled).toBe(true);
  expect(control("Viewers can see earlier versions")?.hasAttribute("disabled")).toBe(true);
  // The link that is already on can still be turned off.
  expect(control("Anyone with the link can view")?.hasAttribute("disabled")).toBe(false);
  await click("Anyone with the link can view");
  expect(switchOn("Anyone with the link can view")).toBe(false);
});

it("stops sharing in one click: grants, invites and the public link", async () => {
  const artifact = published();
  mockShareArtifact({ artifactId: artifact.id, grants: [{ principalKind: "person", principalId: "per_ben", role: "editor" }], invites: [{ email: "x@example.com", role: "viewer" }], publicLink: "viewer" });
  await open({ ...artifact, ...(await bridgeApi.pageArtifact(artifact.pageId)) });
  await click("Stop sharing");
  expect(text()).toContain("Only you can open it.");
  expect(text()).not.toContain("x@example.com");
  expect(switchOn("Anyone with the link can view")).toBe(false);
  expect(control("Stop sharing")).toBeUndefined();
  expect((await bridgeApi.pageArtifact(artifact.pageId))?.visibility).toBe("private");
});

it("shows the space's own members as read-only access, and shares the latest version on request", async () => {
  const artifact = published({ ownerKind: "team", inheritedRole: "owner" });
  await open(artifact);
  expect(text()).toContain("Everyone in the team that owns this page · can edit");
  expect(switchOn("Always share the latest version")).toBe(false);
  await click("Always share the latest version");
  expect(switchOn("Always share the latest version")).toBe(true);
});
