import type { PlaybookMetric } from "./api";

export interface PlaybookDraft {
  reason: string;
  metric: PlaybookMetric | null;
}

let pending: PlaybookDraft | null = null;

export function draftPlaybook(draft: PlaybookDraft): void {
  pending = draft;
}

export function takeDraft(): PlaybookDraft | null {
  const draft = pending;
  pending = null;
  return draft;
}
