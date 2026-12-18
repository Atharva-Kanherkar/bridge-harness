export interface InsightLink {
  orgId: string;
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
