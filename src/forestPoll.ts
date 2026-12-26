/** Digest tokens returned by `sessions/get_session_forest_digest`. */
export interface ForestDigestPair {
  /** Full forest digest: this session plus its workspace. */
  digest: string;
  /** Session-only digest: this session's own entries, head, status, active turn,
   *  adoptions and eval attempt. Absent on daemons from before the split digest. */
  historyDigest?: string;
}

/** The digest pair last trusted for the open chat. Empty `digest` means no
 *  trusted snapshot is held yet (or an out-of-band action invalidated it).
 *  With `historyDigest` set, the history is trusted but its details are not
 *  read yet: a chat warmed before it was opened. */
export interface ForestPollKeys {
  digest: string;
  historyDigest?: string;
}

export const EMPTY_FOREST_KEYS: ForestPollKeys = { digest: "" };

/** Every Nth unchanged poll (~30 s at 3 s cadence) re-reads details so Git
 *  divergence outside SQLite still reaches the open chat. */
export const SAFETY_NET_POLL_INTERVAL = 10;

export type ForestPollAction = "none" | "details" | "both";

/** Decide what the open chat's poll should fetch from the daemon.
 *
 * - Failed digest read or no trusted key yet: fetch both history and details.
 * - Only the history trusted, and `historyDigest` unchanged: fetch details only.
 * - Full digest moved:
 *   - If both sides carry `historyDigest` and they match, only the workspace
 *     half moved (a sibling chat's events, leases, runtime or queue): fetch
 *     details only.
 *   - Otherwise (this session moved, or an older daemon sent no `historyDigest`):
 *     fetch both.
 * - Unchanged, and `pollsSinceDetailsFetch >= 9` (the 10th poll): fetch details
 *   and adoptions only (Git divergence safety net), never history.
 * - Otherwise: nothing to fetch. */
export function decideForestPoll(
  previous: ForestPollKeys,
  next: ForestDigestPair | undefined,
  pollsSinceDetailsFetch: number,
): ForestPollAction {
  if (!next) return "both";
  if (!previous.digest) return previous.historyDigest !== undefined && next.historyDigest === previous.historyDigest ? "details" : "both";
  if (next.digest !== previous.digest) {
    if (
      next.historyDigest !== undefined &&
      previous.historyDigest !== undefined &&
      next.historyDigest === previous.historyDigest
    ) {
      return "details";
    }
    return "both";
  }
  if (
    next.historyDigest !== undefined &&
    previous.historyDigest !== undefined &&
    next.historyDigest !== previous.historyDigest
  ) {
    return "both";
  }
  if (pollsSinceDetailsFetch >= SAFETY_NET_POLL_INTERVAL - 1) return "details";
  return "none";
}
