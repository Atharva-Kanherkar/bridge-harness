import type { PlaybookMetric } from "./api";

/**
 * A playbook started from a finding in Needs attention (#1440): the finding
 * leaves it here and the Playbooks screen opens its composer with it once.
 */
export interface PlaybookDraft {
  reason: string;
  metric: PlaybookMetric | null;
}

let pending: PlaybookDraft | null = null;

/** Open the composer on the next visit to Playbooks, prefilled from a finding. */
export function draftPlaybook(draft: PlaybookDraft): void {
  pending = draft;
}

/** The draft waiting, once. */
export function takeDraft(): PlaybookDraft | null {
  const draft = pending;
  pending = null;
  return draft;
}
