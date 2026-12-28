// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeApi } from "../../api";
import { mockAskForAccess, mockPatchArtifact, mockPublishArtifact, mockShareArtifact, resetArtifactsMock } from "../../artifactsMock";
import type { Artifact } from "../../types";
import { audienceSentence, embedCode, ShareDialog } from "./ShareDialog";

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
/** Drawing a card loads its scene and hashes what it shows, which takes more than microtasks. */
const until = async (check: () => void) => { await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); check(); }, 3_000); };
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
  // The link outlives later changes while the dialog stays open.
  await click("Always share the latest version");
  expect(control("Copy invite link for client@example.com")).toBeTruthy();
  await click("Revoke invite for client@example.com");
  expect(text()).not.toContain("client@example.com");
});

it("offers a new invite link, never the old one, once the dialog reopens", async () => {
  const artifact = published();
  mockShareArtifact({ artifactId: artifact.id, invites: [{ email: "client@example.com", role: "commenter" }] });
  const stored = await bridgeApi.pageArtifact(artifact.pageId);
  expect(stored?.pendingInvites[0]?.inviteUrl).toBeUndefined();
  const share = vi.spyOn(bridgeApi, "shareArtifact");
  await open({ ...artifact, ...stored });
  expect(control("Copy invite link for client@example.com")).toBeUndefined();
  await click("New invite link for client@example.com");
  expect(share).toHaveBeenLastCalledWith({ artifactId: artifact.id, invites: [{ email: "client@example.com", role: "commenter" }] });
  expect(control("Copy invite link for client@example.com")).toBeTruthy();
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe("New invite link made. The old one no longer works.");
});

it("turns the public link on, resets it to a new one, and turns it off", async () => {
  const artifact = published();
  await open(artifact);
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
  expect(text()).toContain(artifact.links.webUrl);
  expect(control("Reset")).toBeUndefined();
});

it("offers one link, and it follows the public switch", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const artifact = published();
  await open(artifact);
  const links = () => [...text().matchAll(/https:\/\/pages\.bridge\.test\/[ap]\//g)].length;
  // Off: the signed-in link, saying who it works for.
  expect(links()).toBe(1);
  expect(text()).toContain("Only people with access can open this link. They sign in first.");
  await click("Copy link");
  expect(writeText).toHaveBeenLastCalledWith(artifact.links.webUrl);
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe("Link copied.");
  // On: the same row and button now give the public link, and only it.
  await click("Anyone with the link can view");
  expect(links()).toBe(1);
  expect(text()).not.toContain(artifact.links.webUrl);
  expect(text()).not.toContain("They sign in first.");
  await click("Copy link");
  expect(writeText).toHaveBeenLastCalledWith(expect.stringMatching(/^https:\/\/pages\.bridge\.test\/p\//));
});

it("while the organization pauses the public link, offers the signed-in link", async () => {
  const artifact = published();
  mockShareArtifact({ artifactId: artifact.id, publicLink: "viewer" });
  const stored = await bridgeApi.pageArtifact(artifact.pageId);
  expect(stored?.links.publicUrl).toBeTruthy();
  await open({ ...artifact, ...stored, publicLinkSuspended: true });
  expect(text()).toContain(artifact.links.webUrl);
  expect(text()).not.toContain("pages.bridge.test/p/");
  expect(control("Reset")).toBeUndefined();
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
  const decide = vi.spyOn(bridgeApi, "decideArtifactAccessRequest");
  expect(text()).toContain("asks to comment");
  await click("Approve Ada");
  // Approve grants the role the owner picks, view by default, not the asked one.
  expect(decide).toHaveBeenLastCalledWith({ artifactId: artifact.id, requestId: "areq_a", decision: "approve", role: "viewer" });
  expect(control("Remove Ada")).toBeTruthy();
  expect(control("Role for Ada")?.textContent).toContain("Can view");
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
  const share = vi.spyOn(bridgeApi, "shareArtifact");
  const revoke = vi.spyOn(bridgeApi, "revokeArtifactInvite");
  const invite = (await bridgeApi.pageArtifact(artifact.pageId))?.pendingInvites[0]?.id;
  await click("Stop sharing");
  // One all-or-nothing change, so a refusal halfway can never leave a half-shared page.
  expect(share).toHaveBeenCalledTimes(1);
  expect(share).toHaveBeenLastCalledWith(expect.objectContaining({ revokeInvites: [invite], publicLink: "off" }));
  expect(revoke).not.toHaveBeenCalled();
  expect(text()).toContain("Only you can open it.");
  expect(text()).not.toContain("x@example.com");
  expect(switchOn("Anyone with the link can view")).toBe(false);
  expect(control("Stop sharing")).toBeUndefined();
  expect((await bridgeApi.pageArtifact(artifact.pageId))?.visibility).toBe("private");
});

it("shows whose address a grant and a request carry, and what the policy paused", async () => {
  const artifact = published({ orgId: "org_acme" });
  mockAskForAccess(artifact.id, { id: "areq_c", personId: "per_cy", displayName: "Cy", role: "viewer", note: "" });
  const stored = await bridgeApi.pageArtifact(artifact.pageId);
  await open({
    ...artifact,
    ...stored,
    accessRequests: (stored?.accessRequests ?? []).map(request => ({ ...request, email: "cy@example.org" })),
    grants: [{ principalKind: "person", principalId: "per_ben", displayName: "Ben", email: "ben@example.org", role: "viewer", grantedAt: "2026-12-11T00:00:00.000Z", suspended: true }],
    publicLinkRole: "viewer",
    publicLinkSuspended: true,
  });
  expect(text()).toContain("ben@example.org");
  expect(text()).toContain("Paused by your organization's policy");
  expect(text()).toContain("cy@example.org");
  expect(text()).toContain("Paused: your organization no longer allows public links");
});

it("shows the space's own members as read-only access, and shares the latest version on request", async () => {
  const artifact = published({ ownerKind: "team", inheritedRole: "owner" });
  await open(artifact);
  expect(text()).toContain("Everyone in the team that owns this page · can edit");
  expect(switchOn("Always share the latest version")).toBe(false);
  await click("Always share the latest version");
  expect(switchOn("Always share the latest version")).toBe(true);
});

it("offers the embed code only while the public link is on, and copies the iframe", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const artifact = published();
  await open(artifact);
  expect(control("Copy embed code")).toBeUndefined();
  await click("Anyone with the link can view");
  await click("Copy embed code");
  const snippet = writeText.mock.lastCall?.[0];
  expect(snippet).toMatch(/^<iframe src="https:\/\/pages\.bridge\.test\/p\/pub_[^"]+\/embed" title="Launch plan" width="100%" height="600" style="border:0" referrerpolicy="no-referrer" loading="lazy"><\/iframe>$/);
  expect(document.body.querySelector('[role="status"]')?.textContent).toBe("Embed code copied.");
  await click("Anyone with the link can view");
  expect(control("Copy embed code")).toBeUndefined();
});

it("gives the public link its card image when it turns on, and a failed upload stays quiet", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ canvas: document.createElement("canvas"), createLinearGradient: () => ({ addColorStop() {} }), fillRect() {}, fillText() {}, measureText: (text: string) => ({ width: text.length * 10 }) } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const put = vi.spyOn(bridgeApi, "putArtifactOgImage").mockRejectedValue(new Error("Bridge Cloud is unreachable."));
  vi.spyOn(bridgeApi, "readNotePage").mockResolvedValue({ markdown: "Ship it." } as never);
  const artifact = published();
  await open(artifact);
  await click("Anyone with the link can view");
  await until(() => expect(control("Copy embed code")).toBeDefined());
  expect(put, "before the link can be copied").toHaveBeenCalledWith(artifact.id, "iVBORw0KGgo=");
  expect(document.body.querySelector('[role="alert"]')).toBeNull();
});

it("builds no embed code while the link is paused, and escapes the title", () => {
  const artifact = published();
  const on = { ...artifact, publicLinkRole: "viewer" as const, title: `"><script>x</script>`, links: { ...artifact.links, publicUrl: "https://p.test/p/pub_a", embedUrl: "https://p.test/p/pub_a/embed" } };
  expect(embedCode(on)).toContain('title="&quot;&gt;&lt;script&gt;x&lt;/script&gt;"');
  expect(embedCode({ ...on, publicLinkSuspended: true })).toBeNull();
  expect(embedCode({ ...on, publicLinkRole: null })).toBeNull();
  expect(embedCode({ ...on, links: { ...on.links, embedUrl: null } })).toBeNull();
});

it("asks once before the public link goes on, when there is something to be sure of", async () => {
  const share = vi.spyOn(bridgeApi, "shareArtifact");
  act(() => root.render(<ShareDialog artifact={published()} publicQuestion="Did you make this?" onClose={() => {}} onChanged={() => {}} />));
  await settle();
  await click("Anyone with the link can view");
  expect(document.body.querySelector('[role="alertdialog"]')?.textContent).toContain("Did you make this?");
  expect([share.mock.calls.length, switchOn("Anyone with the link can view")]).toEqual([0, false]);
  const cancels = [...document.body.querySelectorAll<HTMLElement>('[role="alertdialog"] button')];
  await act(async () => cancels[0].click());
  expect([share.mock.calls.length, document.body.querySelector('[role="alertdialog"]')]).toEqual([0, null]);
  await click("Anyone with the link can view");
  await click("Yes, turn it on");
  expect(share.mock.calls).toEqual([[expect.objectContaining({ publicLink: "viewer" })]]);
  expect([switchOn("Anyone with the link can view"), document.body.querySelector('[role="alertdialog"]')]).toEqual([true, null]);
  // Off needs no question.
  await click("Anyone with the link can view");
  expect(share).toHaveBeenLastCalledWith(expect.objectContaining({ publicLink: "off" }));
});
