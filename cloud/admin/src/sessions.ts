import { formatDuration } from "./usage";

export const sessionHref = (orgId: string, sessionId: string, personId: string) =>
  `/${orgId}/sessions/${encodeURIComponent(sessionId)}?${new URLSearchParams({ person: personId }).toString()}`;

export const startedLabel = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

export const durationLabel = (ms: number | null | undefined) => (ms === null || ms === undefined ? "Not ended" : formatDuration(ms));
