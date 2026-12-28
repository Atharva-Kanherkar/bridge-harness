// The rules of cross-chat search that hold on every surface. Pure, so the
// phone shares them.

import type { SearchChatsResult } from "./protocol/generated/protocol";

export const CHAT_SEARCH_MIN_CHARS = 2;
export const CHAT_SEARCH_DEBOUNCE_MS = 180;

/** Whether the explicit Search deeper action applies to this answer: the
 *  index answered, was unsure, and the deep stage may run. Enter never asks
 *  for it; Enter opens the selected card. */
export function canSearchDeeper(result: SearchChatsResult | undefined): boolean {
  return !!result && result.stage === "index" && result.deepAvailable && !result.confident;
}
