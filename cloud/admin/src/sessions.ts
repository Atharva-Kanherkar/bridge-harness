import { formatDuration } from "./usage";

/**
 * Shared by the sessions explorer, the session timeline and the person page
 * (#1432).
 */

/** Where a session opens: its id in the path, its person in the query, so an id two people share is still one session. */
export const sessionHref = (orgId: string, sessionId: string, personId: string) =>
  `/${orgId}/sessions/${encodeURIComponent(sessionId)}?${new URLSearchParams({ person: personId }).toString()}`;

/** A stored time to the minute, in UTC. */
export const startedLabel = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** A session's length, or that it has not ended. */
export const durationLabel = (ms: number | null | undefined) => (ms === null || ms === undefined ? "Not ended" : formatDuration(ms));
