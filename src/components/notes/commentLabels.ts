// Words shared by the comment rail in Bridge and on the web viewer.

export type DispatchTone = "muted" | "info" | "warning" | "success" | "error";

const PILL: Record<string, { label: string; tone: DispatchTone }> = {
  queued: { label: "Queued", tone: "muted" },
  claimed: { label: "Running", tone: "info" },
  running: { label: "Running", tone: "info" },
  replied: { label: "Replied", tone: "success" },
  failed: { label: "Failed", tone: "error" },
  expired: { label: "Expired", tone: "muted" },
  canceled: { label: "Dismissed", tone: "muted" },
};

/** A request's status pill. One waiting for the owner says whose turn it is. */
export function dispatchPill(status: string, waitingForOwner: boolean, waitingForYou: boolean): { label: string; tone: DispatchTone } {
  if (waitingForOwner) return waitingForYou ? { label: "Waiting for you", tone: "warning" } : { label: "Waiting for the owner", tone: "muted" };
  return PILL[status] ?? { label: "Queued", tone: "muted" };
}

/** Whether a request is still on its way to an answer. */
export const dispatchOpen = (status: string) => status === "queued" || status === "claimed" || status === "running" || status === "waiting_for_owner";

/** `@[Name](person:id)` reads as `@Name`. */
export const plainMentions = (body: string) => body.replace(/@\[([^\]\n]{1,80})\]\(person:[A-Za-z0-9_-]{1,64}\)/g, "@$1");
