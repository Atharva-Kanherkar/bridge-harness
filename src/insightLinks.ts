// A link to an organization's insights in Bridge (#1437):
// `bridge://insights/<org id>?scope=org|team:<team id>|person`. Clicked inside
// Bridge it opens Usage on the Organization insights panel with that scope
// chosen; it never starts a run. Bridge registers no URL scheme with the OS,
// so the console never links here.

export interface InsightLink {
  orgId: string;
  /** `org`, `team:<team id>` or `person`; absent when the link named none it can read. */
  scope?: string;
}

const LINK = /^bridge:\/\/insights\/([A-Za-z0-9_-]{1,64})\/?(?:\?([^#]*))?$/;
const SCOPE = /^(?:org|person|team:[A-Za-z0-9_-]{1,64})$/;

export function parseInsightLink(url: string): InsightLink | undefined {
  const match = LINK.exec(url.trim());
  if (!match) return undefined;
  const scope = new URLSearchParams(match[2] ?? "").get("scope") ?? "";
  return SCOPE.test(scope) ? { orgId: match[1], scope } : { orgId: match[1] };
}

export const insightLink = (orgId: string, scope: string) => `bridge://insights/${orgId}?scope=${encodeURIComponent(scope)}`;
