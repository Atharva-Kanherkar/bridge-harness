// Published pages outside the desktop app (the dev server, component tests):
// one artifact per page, versions that hash their words, and a link that
// moves the way Bridge Cloud moves it. Nothing leaves the browser.
import type { Artifact, ArtifactList, ArtifactVersion, ArtifactVersionList, PublishArtifactParams, PublishArtifactResult } from "./protocol/generated/protocol";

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
    grants: [], pendingInvites: [], inheritedRole: "owner", publicLinkRole: null,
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

export function resetArtifactsMock() {
  byPage.clear();
  counter = 0;
}
