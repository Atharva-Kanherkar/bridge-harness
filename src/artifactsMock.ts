// Published pages outside the desktop app (the dev server, component tests):
// one artifact per page, versions that hash their words, and a link that
// moves the way Bridge Cloud moves it. Nothing leaves the browser.
import type { Artifact, ArtifactGrant, ArtifactList, ArtifactVersion, ArtifactVersionList, DecideArtifactAccessRequestParams, PublishArtifactParams, PublishArtifactResult, ShareArtifactParams } from "./protocol/generated/protocol";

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
    change.links = { ...a.links, publicUrl: `https://pages.bridge.test/p/pub_${token()}${token()}` };
  } else if (params.publicLink === "off" && a.publicLinkRole) {
    change.publicLinkRole = null;
    change.links = { ...a.links, publicUrl: null };
    change.grantEpoch = (change.grantEpoch ?? a.grantEpoch) + 1;
  }
  const answer = settle(stored, change);
  return { ...answer, pendingInvites: answer.pendingInvites.map(open => (freshLinks.has(open.id) ? { ...open, inviteUrl: freshLinks.get(open.id) } : open)) };
}

export function mockResetArtifactLink(artifactId: string): Artifact {
  const stored = find(artifactId);
  if (!stored.artifact.publicLinkRole) throw new Error("Turn the public link on before resetting it.");
  return settle(stored, { links: { ...stored.artifact.links, publicUrl: `https://pages.bridge.test/p/pub_${token()}${token()}` }, grantEpoch: stored.artifact.grantEpoch + 1 });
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
  counter = 0;
}
