import { startSerialPoll, type SerialPollOptions } from "./polling";

/** Reading Claude's limits starts a full Claude Code process, so it is far
 *  dearer than the usage overview and runs far less often. */
export const ACCOUNT_USAGE_INTERVAL_MS = 10 * 60_000;

/**
 * Keep the account limits that error messages cite roughly current: once at
 * the start, then every ten minutes on screen. A hidden window never asks. It
 * catches up when it is shown again, if the last answer is old by then.
 */
export function startAccountUsagePoll(
  refresh: () => Promise<unknown>,
  options: Pick<SerialPollOptions, "doc" | "win"> = {},
): () => void {
  const doc = options.doc === undefined ? (typeof document === "undefined" ? null : document) : options.doc;
  let last = -Infinity;
  return startSerialPoll(async () => {
    if (doc?.visibilityState === "hidden" || Date.now() - last < ACCOUNT_USAGE_INTERVAL_MS) return;
    last = Date.now();
    await refresh();
  }, ACCOUNT_USAGE_INTERVAL_MS, { ...options, wakeOnFocus: true });
}
