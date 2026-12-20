import type { GithubRepository } from "./protocol/generated/protocol";

export type PullRequestView = "conversation" | "changes" | "commits" | "checks";

export type GithubLinkView =
  | { kind: "pull"; number: number; tab: PullRequestView }
  | { kind: "issue"; number: number }
  | { kind: "pulls" }
  | { kind: "issues" }
  | { kind: "repository" };

export type GithubLink = {
  host: string;
  owner: string;
  name: string;
  view: GithubLinkView;
};

const PULL_REQUEST_TABS: Record<string, PullRequestView> = {
  files: "changes",
  commits: "commits",
  checks: "checks",
};

function pathNumber(segment: string | undefined): number | null {
  if (!segment || !/^[1-9]\d*$/.test(segment)) return null;
  return Number(segment);
}

function repositoryName(segment: string): string {
  return segment.endsWith(".git") ? segment.slice(0, -".git".length) : segment;
}

export function parseGithubLink(raw: string): GithubLink | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const host = url.hostname.toLowerCase();
  if (!host) return null;

  let segments: string[];
  try {
    segments = url.pathname.split("/").filter(Boolean).map(segment => decodeURIComponent(segment));
  } catch {
    return null;
  }
  const [owner, repo, section, fourth] = segments;
  if (!owner || !repo) return null;

  const link = (view: GithubLinkView): GithubLink => ({ host, owner, name: repositoryName(repo), view });

  if (section === undefined) return link({ kind: "repository" });

  if (section === "pull") {
    const number = pathNumber(fourth);
    if (number === null) return null;
    return link({ kind: "pull", number, tab: PULL_REQUEST_TABS[segments[4] ?? ""] ?? "conversation" });
  }

  if (section === "issues") {
    if (fourth === undefined) return link({ kind: "issues" });
    const number = pathNumber(fourth);
    if (number === null || segments.length > 4) return null;
    return link({ kind: "issue", number });
  }

  if (section === "pulls" && fourth === undefined) return link({ kind: "pulls" });

  return null;
}

function sameToken(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function githubLinkMatchesRepository(
  link: GithubLink,
  repository: GithubRepository | null | undefined,
): boolean {
  if (!repository) return false;
  return sameToken(link.host, repository.host)
    && sameToken(link.owner, repository.owner)
    && sameToken(link.name, repositoryName(repository.name));
}

export function describeGithubLink(link: GithubLink): string {
  const view = link.view;
  switch (view.kind) {
    case "pull": {
      const tab = view.tab === "conversation" ? "" : ` · ${view.tab[0].toUpperCase()}${view.tab.slice(1)}`;
      return `Pull request #${view.number}${tab}`;
    }
    case "issue": return `Issue #${view.number}`;
    case "pulls": return "Pull requests";
    case "issues": return "Issues";
    case "repository": return "Repository";
  }
}
