import type { GithubIssuesResult, GithubRepositoryResult, GithubStatusResult } from "./protocol/generated/protocol";
import type { PullRequestListItem } from "./githubSurface";

export type GithubSurfaceSnapshot = {
  status: GithubStatusResult;
  prs?: PullRequestListItem[];
  issues?: GithubIssuesResult["issues"];
  repositoryOverview?: GithubRepositoryResult;
};

const REMEMBERED = 8;
const snapshots = new Map<string, GithubSurfaceSnapshot>();

export function surfaceSnapshot(workspaceId: string): GithubSurfaceSnapshot | undefined {
  return snapshots.get(workspaceId);
}

export function rememberSurface(workspaceId: string, snapshot: GithubSurfaceSnapshot) {
  const previous = snapshots.get(workspaceId);
  const repository = snapshot.status.repository;
  const held = previous?.status.repository;
  const sameRepository = snapshot.status.availability.status === "available"
    && previous?.status.availability.status === "available"
    && repository && held
    && repository.host === held.host && repository.owner === held.owner && repository.name === held.name;
  const merged = { ...(sameRepository ? previous : undefined), ...snapshot };
  snapshots.delete(workspaceId);
  snapshots.set(workspaceId, merged);
  while (snapshots.size > REMEMBERED) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
  }
  return merged;
}

export function forgetSurfaces() {
  snapshots.clear();
}
