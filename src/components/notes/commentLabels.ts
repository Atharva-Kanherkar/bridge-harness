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

const SHAPE = "The agent's answer was not in a shape Bridge can post.";
const UNREADABLE = "The owner's Mac could not read the page or its thread.";
const REASON: Record<string, string> = {
  no_agent: "The owner's Mac has no signed-in agent that can answer without tools, such as Claude or Codex.",
  agent_failed: "The agent stopped before it answered.",
  answer_not_json: SHAPE,
  answer_reply_invalid: SHAPE,
  answer_edits_invalid: SHAPE,
  reply_refused: "The agent answered, but its reply could not be posted.",
  attempts_exhausted: "The agent tried three times without an answer.",
  claim_lost: "Another of the owner's Macs took the request over.",
  thread_unreadable: UNREADABLE,
  thread_not_found: UNREADABLE,
  page_unreadable: UNREADABLE,
};

/** Why a failed request failed, in words; nothing for any other status. */
export function dispatchReason(status: string, errorCode: string | null | undefined): string | null {
  if (status !== "failed") return null;
  return REASON[errorCode ?? ""] ?? "The agent could not answer.";
}

/** Whether a request is still on its way to an answer. */
export const dispatchOpen = (status: string) => status === "queued" || status === "claimed" || status === "running" || status === "waiting_for_owner";

/** `@[Name](person:id)` reads as `@Name`. */
export const plainMentions = (body: string) => body.replace(/@\[([^\]\n]{1,80})\]\(person:[A-Za-z0-9_-]{1,64}\)/g, "@$1");
