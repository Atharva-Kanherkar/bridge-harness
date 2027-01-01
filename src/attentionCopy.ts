import { chatName } from "./components/sidebarChats";
import type { AttentionItem, Session } from "./types";
import { harnessLabel } from "./utils";

export type AttentionCopy = {
  headline: string;
  detail: string;
  tone: "needs-you" | "completed" | "failed";
};

const TONES: Record<AttentionItem["kind"], AttentionCopy["tone"]> = {
  needsYou: "needs-you",
  finished: "completed",
  failed: "failed",
  escalation: "needs-you",
  // An informational post reads like a finished turn; see below.
  posted: "needs-you",
  // Never shown: the feed drops kinds it does not know.
  other: "completed",
};

/**
 * Shared copy for the in-app glass toast and the OS banner, so a human who saw
 * the macOS notification recognizes the toast when they return to Bridge.
 *
 * Core writes the same sentences into the row. When the chat is known here its
 * live name wins: a title job may have renamed it since the row was written.
 */
export function attentionCopy(item: Pick<AttentionItem, "kind" | "title" | "body"> & Partial<Pick<AttentionItem, "severity">>, session?: Session): AttentionCopy {
  const tone = item.kind === "posted" && item.severity !== "actionable" ? "completed" : TONES[item.kind];
  const who = session ? `${chatName(session)} · ${harnessLabel(session.harness)}` : undefined;
  // A post is the agent's own words; the chat it came from is the detail
  // when it gave none.
  if (item.kind === "posted") return { headline: item.title, detail: item.body ?? (who ? `${who} asks for you` : ""), tone };
  // An escalation's body carries how much is waiting, which only core knows.
  if (!who || item.kind === "escalation") return { headline: item.title, detail: item.body ?? "", tone };
  // A question carries what is being asked, which only core read; keep it.
  if (item.kind === "needsYou" && isQuestionCopy(item.title)) return { headline: item.title, detail: item.body ?? `${who} is waiting for your answer`, tone };
  if (item.kind === "needsYou") return { headline: "Bridge needs you", detail: `${who} ${cloudNeed(item.body) ?? "is waiting for your input"}`, tone };
  if (item.kind === "failed") return { headline: "Turn failed", detail: `${who} ended this turn with an error`, tone };
  // Only core counted the agents still running under the chat.
  const stillWorking = item.body?.match(/ finished its turn(\. \d+ agents? (?:is|are) still working)$/)?.[1] ?? "";
  return { headline: "Turn completed", detail: `${who} finished its turn${stillWorking}`, tone };
}

/** What a cloud chat waits for ("needs the key MAIL_KEY"), which only core knows. */
function cloudNeed(body: string | null | undefined): string | undefined {
  return body?.match(/.* · \S+ ((?:needs|cannot be followed) .+)$/)?.[1];
}

/** Core titles an agent's question "<Harness> has a question". */
export function isQuestionCopy(title: string | null | undefined): boolean {
  return typeof title === "string" && title.endsWith(" has a question");
}

export function attentionToastKey(item: Pick<AttentionItem, "sequence">): string {
  return `attention:${item.sequence}`;
}
