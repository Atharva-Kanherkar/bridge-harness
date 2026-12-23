// Published pages outside the desktop app (the dev server, component tests):
// one artifact per page, versions that hash their words, and a link that
// moves the way Bridge Cloud moves it. Nothing leaves the browser.
import type { AgentArtifactChange, OrgChange, Artifact, ArtifactGrant, ArtifactImage, ArtifactList, ArtifactReading, ArtifactVersion, ArtifactVersionList, CopySharedPageResult, DecideArtifactAccessRequestParams, OpenArtifactLinkResult, PublishArtifactParams, PublishArtifactResult, RemoveSharedPageResult, ShareArtifactParams, SharedPage, SharedThemePage, ThemeFile } from "./protocol/generated/protocol";
import { mockCreatePage, mockDeleteNote, mockEditPage, mockMarkShared, mockReadPage, mockStoreAsset } from "./notesMock";
import { parseArtifactLink } from "./artifactLinks";

interface Stored { artifact: Artifact; versions: ArtifactVersion[]; words: Map<string, string> }
const byPage = new Map<string, Stored>();
let counter = 0;

const now = () => new Date().toISOString();
const hashOf = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0").repeat(8);
};

function fresh(pageId: string): Artifact {
  counter += 1;
  const id = `art_mock${String(counter).padStart(20, "0")}`;
  return {
    id, pageId, ownerId: "own_person", ownerKind: "person", orgId: null, title: "", summary: "", visibility: "private",
    grants: [], pendingInvites: [], accessRequests: [], inheritedRole: "owner", publicLinkRole: null, publicLinkSuspended: false,
    links: { webUrl: `https://pages.bridge.test/a/${id}`, appUrl: `bridge://a/${id}`, publicUrl: null, embedUrl: null },
    currentVersion: null, currentVersionRoomSeq: 0, pinnedVersion: null, shareLatest: false, allowViewerHistory: false,
    allowViewerSharedStorage: false, grantEpoch: 0, takedown: null, lastPublishedAt: null, createdAt: now(), updatedAt: now(), viewerRole: "owner",
  };
}

function find(artifactId: string): Stored {
  for (const stored of byPage.values()) if (stored.artifact.id === artifactId) return stored;
  throw new Error("Bridge Cloud has no such shared page, or you cannot change it.");
}

const marked = (stored: Stored) => stored.versions.map(version => ({ ...version, isCurrent: version.hash === stored.artifact.currentVersion, isPinned: version.hash === stored.artifact.pinnedVersion }));

/** `words` stands in for the page as the desktop app would read it. */
export function mockPublishArtifact(params: PublishArtifactParams, words: string, title: string): PublishArtifactResult {
  const stored: Stored = byPage.get(params.pageId) ?? { artifact: fresh(params.pageId), versions: [], words: new Map<string, string>() };
  byPage.set(params.pageId, stored);
  const hash = hashOf(`${title}\n${words}`);
  let version = stored.versions.find(candidate => candidate.hash === hash);
  if (!version) {
    version = { hash, roomSeq: stored.versions.length + 1, sizeBytes: words.length + 40, ogImageHash: null, name: params.name?.trim() || null, authorPersonId: "user_mock", actor: "person", createdAt: now(), isCurrent: false, isPinned: false };
    stored.versions.unshift(version);
    stored.words.set(hash, words);
  }
  if (stored.artifact.currentVersion === hash) return { outcome: "unchanged", artifact: stored.artifact, version: { ...version, isCurrent: true } };
  stored.artifact = { ...stored.artifact, currentVersion: hash, currentVersionRoomSeq: version.roomSeq, title, lastPublishedAt: now(), updatedAt: now() };
  return { outcome: "published", artifact: stored.artifact, version: { ...version, isCurrent: true } };
}

const themePages = new Map<string, string>();
/** A theme on its page, as src-tauri/bridge-core/src/themes/share.rs writes it. */
export function mockShareTheme({ id, ...theme }: ThemeFile, update = false): SharedThemePage {
  const content = `A color theme for Bridge. Open this page in Bridge to add it.\n\n\`\`\`bridge-theme\n${JSON.stringify(theme)}\n\`\`\`\n`;
  const known = themePages.get(id);
  const shared = known && byPage.get(known);
  if (shared && !update) return { artifact: shared.artifact, current: shared.words.get(shared.artifact.currentVersion ?? "") === content };
  const pageId = known ?? mockCreatePage({ title: theme.name, content }).id;
  if (known) mockEditPage({ id: known, text: content });
  themePages.set(id, pageId);
  return { artifact: mockPublishArtifact({ pageId }, content, theme.name).artifact, current: true };
}

export function mockListPageArtifacts(pageId: string): ArtifactList {
  const stored = byPage.get(pageId);
  return { artifacts: stored ? [stored.artifact] : [], nextCursor: null };
}

export function mockListArtifactVersions(artifactId: string): ArtifactVersionList {
  return { versions: marked(find(artifactId)), nextCursor: null };
}

export function mockNameArtifactVersion(artifactId: string, hash: string, name: string | null): ArtifactVersion {
  const stored = find(artifactId);
  const version = stored.versions.find(candidate => candidate.hash === hash);
  if (!version) throw new Error("Bridge Cloud has no such version.");
  version.name = name?.trim() || null;
  return marked(stored).find(candidate => candidate.hash === hash)!;
}

export function mockDeleteArtifactVersion(artifactId: string, hash: string): null {
  const stored = find(artifactId);
  if (hash === stored.artifact.currentVersion || hash === stored.artifact.pinnedVersion) {
    throw new Error("The version the link shows, or a pinned one, cannot be deleted. Publish or restore another version first.");
  }
  stored.versions = stored.versions.filter(candidate => candidate.hash !== hash);
  return null;
}

/** Answers the restored words too, for the mock notes store to take. */
export function mockRestoreArtifactVersion(artifactId: string, hash: string): { artifact: Artifact; words: string } {
  const stored = find(artifactId);
  const version = stored.versions.find(candidate => candidate.hash === hash);
  if (!version) throw new Error("Bridge Cloud has no such version.");
  stored.artifact = { ...stored.artifact, currentVersion: hash, currentVersionRoomSeq: version.roomSeq, pinnedVersion: null, lastPublishedAt: now(), updatedAt: now() };
  return { artifact: stored.artifact, words: stored.words.get(hash) ?? "" };
}

export function mockUnpublishArtifact(artifactId: string): Artifact {
  const stored = find(artifactId);
  stored.artifact = { ...stored.artifact, currentVersion: null, pinnedVersion: null, shareLatest: false, updatedAt: now() };
  return stored.artifact;
}

const RANK = { viewer: 1, commenter: 2, editor: 3 } as const;
const token = () => Math.random().toString(36).slice(2).padEnd(12, "0");

/** The visibility Bridge Cloud computes from what an artifact is shared with. */
function visibilityOf(artifact: Artifact): Artifact["visibility"] {
  if (artifact.publicLinkRole) return "public";
  if (artifact.grants.some(grant => grant.principalKind === "organization")) return "organization";
  return artifact.grants.length > 0 || artifact.pendingInvites.length > 0 ? "shared" : "private";
}

function settle(stored: Stored, change: Partial<Artifact>): Artifact {
  const next = { ...stored.artifact, ...change, updatedAt: now() };
  stored.artifact = { ...next, visibility: visibilityOf(next) };
  return stored.artifact;
}

/** Names the mock directory knows; anyone else keeps their id. */
const MOCK_NAMES: Record<string, string> = { org_acme: "Acme", own_team_eng: "Engineering", own_team_platform: "Platform" };

export function mockShareArtifact(params: ShareArtifactParams): Artifact {
  const stored = find(params.artifactId);
  const a = stored.artifact;
  let grants = a.grants.filter(grant => !(params.removeGrants ?? []).some(gone => gone.principalKind === grant.principalKind && gone.principalId === grant.principalId));
  let epoch = a.grantEpoch + (grants.length < a.grants.length ? 1 : 0);
  for (const change of params.grants ?? []) {
    const existing = grants.find(grant => grant.principalKind === change.principalKind && grant.principalId === change.principalId);
    if (existing && RANK[change.role] < RANK[existing.role]) epoch += 1;
    const next: ArtifactGrant = { principalKind: change.principalKind, principalId: change.principalId, role: change.role, displayName: MOCK_NAMES[change.principalId] ?? change.principalId, grantedAt: now() };
    grants = existing ? grants.map(grant => (grant === existing ? next : grant)) : [...grants, next];
  }
  // Bridge Cloud keeps invite tokens hashed: a link exists only in the answer
  // of the share that made it, and inviting an address again replaces it.
  let invites = a.pendingInvites.filter(open => !(params.revokeInvites ?? []).includes(open.id));
  const freshLinks = new Map<string, string>();
  for (const invite of params.invites ?? []) {
    const email = invite.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Bridge Cloud did not accept this change (body.email: not an email address).");
    const id = `ainv_mock${token()}${token()}`.slice(0, 29);
    freshLinks.set(id, `https://pages.bridge.test/i/ainv_${token()}${token()}`);
    invites = [...invites.filter(open => open.email !== email), { id, email, role: invite.role, createdAt: now(), expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() }];
  }
  const change: Partial<Artifact> = { grants, pendingInvites: invites, grantEpoch: epoch };
  if (params.shareLatest != null) change.shareLatest = params.shareLatest;
  if (params.allowViewerHistory != null) change.allowViewerHistory = params.allowViewerHistory;
  if (params.allowViewerSharedStorage != null) change.allowViewerSharedStorage = params.allowViewerSharedStorage;
  if (params.publicLink === "viewer" && !a.publicLinkRole) {
    change.publicLinkRole = "viewer";
    change.links = publicLinks(a.links, `https://pages.bridge.test/p/pub_${token()}${token()}`);
  } else if (params.publicLink === "off" && a.publicLinkRole) {
    change.publicLinkRole = null;
    change.links = publicLinks(a.links, null);
    change.grantEpoch = (change.grantEpoch ?? a.grantEpoch) + 1;
  }
  const answer = settle(stored, change);
  return { ...answer, pendingInvites: answer.pendingInvites.map(open => (freshLinks.has(open.id) ? { ...open, inviteUrl: freshLinks.get(open.id) } : open)) };
}

/** The public link and its embed, filled and cleared together as bridge-cloud does. */
function publicLinks(links: Artifact["links"], publicUrl: string | null): Artifact["links"] {
  return { ...links, publicUrl, embedUrl: publicUrl ? `${publicUrl}/embed` : null };
}

export function mockResetArtifactLink(artifactId: string): Artifact {
  const stored = find(artifactId);
  if (!stored.artifact.publicLinkRole) throw new Error("Turn the public link on before resetting it.");
  return settle(stored, { links: publicLinks(stored.artifact.links, `https://pages.bridge.test/p/pub_${token()}${token()}`), grantEpoch: stored.artifact.grantEpoch + 1 });
}

/** The mock keeps the last card each artifact was given. */
export const mockOgImages = new Map<string, string>();

export function mockPutArtifactOgImage(artifactId: string, png: string): Artifact {
  const stored = find(artifactId);
  if (!stored.artifact.publicLinkRole) throw new Error("Turn the public link on before adding its preview image.");
  mockOgImages.set(artifactId, png);
  return settle(stored, {});
}

export function mockRevokeArtifactInvite(artifactId: string, inviteId: string): Artifact {
  const stored = find(artifactId);
  return settle(stored, { pendingInvites: stored.artifact.pendingInvites.filter(invite => invite.id !== inviteId) });
}

export function mockDecideArtifactAccessRequest(params: DecideArtifactAccessRequestParams): Artifact {
  const stored = find(params.artifactId);
  const request = (stored.artifact.accessRequests ?? []).find(candidate => candidate.id === params.requestId);
  if (!request) throw new Error("Bridge Cloud has no such shared page, or you cannot change it.");
  const accessRequests = (stored.artifact.accessRequests ?? []).filter(candidate => candidate.id !== params.requestId);
  if (params.decision === "deny") return settle(stored, { accessRequests });
  const grant: ArtifactGrant = { principalKind: "person", principalId: request.personId, displayName: request.displayName, role: params.role ?? request.role, grantedAt: now() };
  return settle(stored, { accessRequests, grants: [...stored.artifact.grants.filter(g => !(g.principalKind === "person" && g.principalId === request.personId)), grant] });
}

/** For tests and the dev server: someone asks the owner for access. */
export function mockAskForAccess(artifactId: string, request: { id: string; personId: string; displayName: string; role: "viewer" | "commenter" | "editor"; note: string }) {
  const stored = find(artifactId);
  settle(stored, { accessRequests: [...(stored.artifact.accessRequests ?? []), { ...request, createdAt: now() }] });
}

/** For tests and the dev server: shape the stored artifact directly. */
export function mockPatchArtifact(artifactId: string, change: Partial<Artifact>) {
  settle(find(artifactId), change);
}

export function resetArtifactsMock() {
  byPage.clear();
  revokedShared.clear();
  mirrors.clear();
  mockOgImages.clear();
  sharedOffline = false;
  counter = 0;
}

// ---- Shared with me (A5): two pages someone else shared, readable here.

interface SharedFixture { artifact: Artifact; markdown: string; images: { sha256: string; shortHash: string; mime: string; data: string }[] }

const MOCK_PAGES_ORIGIN = "https://pages.bridge.test";
const DOT_SVG = btoa('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80"><rect width="240" height="80" rx="12" fill="slateblue"/></svg>');
const DOT_SHA = "5d1c3a7f0b9e2468ac13579bdf02468ace13579bdf02468ace13579bdf024680";
const revokedShared = new Set<string>();

function sharedArtifact(id: string, title: string, ownerKind: Artifact["ownerKind"], role: Artifact["viewerRole"], publishedAt: string): Artifact {
  return {
    id, pageId: `page_${id}`, ownerId: ownerKind === "person" ? "own_grace" : "own_team_eng", ownerKind, orgId: "org_acme", title, summary: "", visibility: "organization",
    grants: [], pendingInvites: [], accessRequests: [], inheritedRole: null, publicLinkRole: null, publicLinkSuspended: false,
    links: { webUrl: `${MOCK_PAGES_ORIGIN}/a/${id}`, appUrl: `bridge://a/${id}`, publicUrl: null, embedUrl: null },
    currentVersion: hashOf(title), currentVersionRoomSeq: 3, pinnedVersion: null, shareLatest: true, allowViewerHistory: false,
    allowViewerSharedStorage: false, grantEpoch: 1, takedown: null, lastPublishedAt: publishedAt, createdAt: publishedAt, updatedAt: publishedAt, viewerRole: role,
  };
}

const SHARED: SharedFixture[] = [
  {
    artifact: sharedArtifact("art_mockshared00000000000001", "Q4 roadmap", "team", "editor", "2026-12-10T09:30:00.000Z"),
    markdown: `Where Engineering is headed this quarter.\n\n![Timeline](assets/${DOT_SHA.slice(0, 16)}.svg)\n\n**Milestones**\n\n| Name | Owner | Status |\n| --- | --- | --- |\n| Sync v2 | Grace | In progress |\n| Shared pages | Ada | Done |\n\n*Showing 2 of 2 rows.*`,
    images: [{ sha256: DOT_SHA, shortHash: DOT_SHA.slice(0, 16), mime: "image/svg+xml", data: DOT_SVG }],
  },
  {
    artifact: sharedArtifact("art_mockshared00000000000002", "Onboarding notes", "person", "viewer", "2026-12-08T15:00:00.000Z"),
    markdown: "Start here on your first week.\n\n- Read the handbook\n- Pair with a buddy\n- Ship something small",
    images: [],
  },
];

const GONE = "This shared page does not exist, or you can no longer open it.";

function sharedFixture(artifactId: string): SharedFixture {
  const found = SHARED.find(item => item.artifact.id === artifactId);
  if (!found || revokedShared.has(artifactId)) throw new Error(GONE);
  return found;
}

export function mockListArtifacts(filter: "mine" | "shared_with_me"): ArtifactList {
  // Real Cloud `mine` returns live artifacts published or not; callers filter.
  if (filter === "mine") return { artifacts: [...byPage.values()].map(stored => stored.artifact), nextCursor: null };
  return { artifacts: SHARED.filter(item => !revokedShared.has(item.artifact.id)).map(item => item.artifact), nextCursor: null };
}

export function mockOpenArtifactLink(url: string): OpenArtifactLinkResult {
  const link = parseArtifactLink(url, MOCK_PAGES_ORIGIN);
  if (!link) throw new Error("This is not a link to a shared Bridge page.");
  if (link.kind === "public") throw new Error(GONE);
  for (const stored of byPage.values()) if (stored.artifact.id === link.id) return { artifact: stored.artifact, localPageId: stored.artifact.pageId };
  return { artifact: sharedFixture(link.id).artifact, localPageId: null };
}

export function mockReadArtifact(artifactId: string): ArtifactReading {
  for (const stored of byPage.values()) {
    if (stored.artifact.id !== artifactId) continue;
    const version = stored.artifact.currentVersion;
    if (!version) throw new Error("This page is not published right now.");
    return { artifact: stored.artifact, version, title: stored.artifact.title, markdown: stored.words.get(version) ?? "", images: [] };
  }
  const fixture = sharedFixture(artifactId);
  return { artifact: fixture.artifact, version: fixture.artifact.currentVersion ?? "", title: fixture.artifact.title, markdown: fixture.markdown, images: fixture.images.map(({ sha256, shortHash, mime }) => ({ sha256, shortHash, mime })) };
}

export function mockReadArtifactImage(artifactId: string, sha256: string): ArtifactImage {
  const image = sharedFixture(artifactId).images.find(candidate => candidate.sha256 === sha256);
  if (!image) throw new Error("Open this shared page again to see its images.");
  return { sha256, mime: image.mime, data: image.data };
}

/** For tests and the dev server: the owner stops sharing a page with me. */
export function mockRevokeShared(artifactId: string) {
  revokedShared.add(artifactId);
}

// ---- Editing pages shared with me (A5b): a copy per page, in the mock's
// shared space.
const mirrors = new Map<string, SharedPage>();
let sharedOffline = false;
const WIPED = "Your access to this page ended, so its copy on this Mac was removed.";
const READ_ONLY = "You can read this page but not edit it, so it opens in the reader.";
const UNREACHABLE = "Bridge could not reach Bridge Cloud to open this page. Try again when you're online.";
const PIN_LIMIT = "You can keep up to 25 shared pages offline. Unpin one first.";
const NOT_A_COPY = "This page is not a shared page's copy on this Mac.";
export const MOCK_MAX_PINNED = 25;

/** For tests and the dev server: Bridge Cloud stops answering, or answers again. */
export function mockSharedOffline(offline: boolean) {
  sharedOffline = offline;
}

const mirrorOf = (pageId: string) => [...mirrors.values()].find(mirror => mirror.pageId === pageId);

export function mockSyncSharedPage(artifactId: string): SharedPage {
  const existing = mirrors.get(artifactId);
  if (existing?.state === "revoked") return { ...existing };
  if (sharedOffline) {
    if (!existing) throw new Error(UNREACHABLE);
    return { ...existing, state: "offline" };
  }
  if (revokedShared.has(artifactId)) {
    if (!existing) throw new Error(GONE);
    if (existing.orgOwned) {
      mirrors.delete(artifactId);
      mockDeleteNote(existing.pageId);
      throw new Error(WIPED);
    }
    const locked: SharedPage = { ...existing, role: "viewer", state: "revoked" };
    mirrors.set(artifactId, locked);
    return { ...locked };
  }
  const fixture = sharedFixture(artifactId);
  const role = fixture.artifact.viewerRole;
  if (role !== "editor" && role !== "owner") throw new Error(READ_ONLY);
  const now = new Date().toISOString();
  if (existing) {
    const live: SharedPage = { ...existing, role, state: "live", lastSyncedAt: now };
    mirrors.set(artifactId, live);
    return { ...live };
  }
  const page = mockCreatePage({ title: fixture.artifact.title, content: fixture.markdown });
  mockMarkShared(page.id, () => {
    const mirror = mirrors.get(artifactId);
    return { artifactId, orgId: fixture.artifact.orgId, pinned: !!mirror?.pinned, revoked: mirror?.state === "revoked", lastSyncedAt: mirror?.lastSyncedAt };
  });
  // The pull brings the page's images down with it.
  for (const image of fixture.images) {
    const path = new RegExp(`assets/${image.shortHash}\\.[a-z]+`).exec(fixture.markdown)?.[0];
    if (path) mockStoreAsset(path, image.mime, image.data);
  }
  const made: SharedPage = { artifactId, pageId: page.id, role, mirrored: true, orgOwned: fixture.artifact.orgId !== null, pinned: false, state: "live", lastSyncedAt: now };
  mirrors.set(artifactId, made);
  return { ...made };
}

export function mockPinSharedPage(pageId: string, pinned: boolean): SharedPage {
  const mirror = mirrorOf(pageId);
  if (!mirror) throw new Error(NOT_A_COPY);
  if (pinned && !mirror.pinned && [...mirrors.values()].filter(other => other.pinned).length >= MOCK_MAX_PINNED) throw new Error(PIN_LIMIT);
  const next = { ...mirror, pinned };
  mirrors.set(mirror.artifactId, next);
  return { ...next };
}

/** For tests: pretend this many other copies are already pinned. */
export function mockPinOthers(count: number) {
  for (let index = 0; index < count; index += 1) {
    const artifactId = `art_mockpinned${String(index).padStart(14, "0")}`;
    mirrors.set(artifactId, { artifactId, pageId: `page_${artifactId}`, role: "editor", mirrored: true, orgOwned: false, pinned: true, state: "live", lastSyncedAt: null });
  }
}

export function mockRemoveSharedPage(pageId: string): RemoveSharedPageResult {
  const mirror = mirrorOf(pageId);
  if (!mirror) return { removed: false };
  mirrors.delete(mirror.artifactId);
  mockDeleteNote(pageId);
  return { removed: true };
}

export function mockCopySharedPage(pageId: string): CopySharedPageResult {
  if (!mirrorOf(pageId)) throw new Error(NOT_A_COPY);
  const page = mockReadPage(pageId);
  const title = (page.note.title ?? "").trim();
  const content = `> Copied from ${(title || "a shared page").replace(/[\r\n]+/g, " ")}\n\n${page.markdown}`;
  return { pageId: mockCreatePage({ title: title || null, content }).id };
}

// Agents' sharing changes waiting for the person (A6). The dev server shows
// one card per well-formed id, as if an agent had just asked.
const agentChanges = new Map<string, AgentArtifactChange>();

export function mockGetAgentArtifactChange(id: string): AgentArtifactChange {
  const known = agentChanges.get(id);
  if (known) return known;
  if (!/^achg_[0-9a-f]{32}$/.test(id)) throw new Error("That sharing change is no longer waiting. Ask the agent again.");
  const created = new Date();
  const change: AgentArtifactChange = {
    id, sessionId: "mock-session", pageId: "page-demo", pageTitle: "Q3 launch plan", artifactId: "art_mock00000000000000000001",
    harness: "claude", changes: ["Team Eng can edit", "Anyone on the internet with the link can view"], status: "pending", error: null,
    createdAt: created.toISOString(), expiresAt: new Date(created.getTime() + 30 * 60_000).toISOString(),
  };
  agentChanges.set(id, change);
  return change;
}

export function mockDecideAgentArtifactChange(id: string, decision: "approve" | "deny"): AgentArtifactChange {
  const change = mockGetAgentArtifactChange(id);
  if (change.status !== "pending") throw new Error("This sharing change was already decided.");
  const decided = { ...change, status: decision === "approve" ? "approved" : "declined" };
  agentChanges.set(id, decided);
  return decided;
}

const orgChanges = new Map<string, OrgChange>();

export function mockGetOrgChange(id: string): OrgChange {
  const known = orgChanges.get(id);
  if (known) return known;
  if (!/^ochg_[0-9a-f]{32}$/.test(id)) throw new Error("This request is no longer available. Ask the agent again.");
  const created = new Date();
  const change: OrgChange = {
    id, sessionId: "mock-session", orgId: "org_mock", orgName: "Acme", tool: "team_create", title: "Create the team Payments",
    harness: "claude", rows: [{ label: "Team", before: "None", after: "Payments" }], status: "pending", error: null,
    createdAt: created.toISOString(), expiresAt: new Date(created.getTime() + 10 * 60_000).toISOString(),
  };
  orgChanges.set(id, change);
  return change;
}

export function mockDecideOrgChange(id: string, decision: "approve" | "deny"): OrgChange {
  const change = mockGetOrgChange(id);
  if (change.status !== "pending") throw new Error(`This request was already ${change.status}.`);
  const decided = { ...change, status: decision === "approve" ? "approved" : "declined" };
  orgChanges.set(id, decided);
  return decided;
}
