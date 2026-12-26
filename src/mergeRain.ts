import type { SessionPullRequest } from "./protocol/generated/protocol";
import { chatPrKey } from "./chatPullRequests";

// Which chats have a merge to celebrate, and where each mark falls. Pure, so
// "it rains once, for a merge this app saw happen" is assertable without a DOM.

type ByChat = Readonly<Record<string, readonly SessionPullRequest[]>>;

/** Watches every chat's pull requests for the step from open to merged. */
export class MergeWatch {
  private readonly seen = new Map<string, "open" | "merged">();

  /** The chats where a pull request merged since the last look. One first seen
   * already merged is history, and a late "open" cannot undo a merge. */
  observe(byChat: ByChat): string[] {
    const merged = new Set<string>();
    for (const [sessionId, prs] of Object.entries(byChat)) {
      for (const pr of prs) {
        const key = `${sessionId} ${chatPrKey(pr)}`;
        const before = this.seen.get(key);
        if (pr.state === "merged") {
          if (before === "open") merged.add(sessionId);
          this.seen.set(key, "merged");
        } else if (pr.state === "open" && before === undefined) {
          this.seen.set(key, "open");
        }
      }
    }
    return [...merged];
  }
}

export type RainDrop = {
  /** Percent across the chat. */
  left: number;
  size: number;
  opacity: number;
  delayMs: number;
  durationMs: number;
  driftPx: number;
  /** Degrees at the top and at the bottom of the fall. */
  tilt: number;
  turn: number;
};

const DROPS = 64;

/** Seeded, so the same rain falls every time and a test can hold it. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** One mark per column, so the rain covers the whole width, and chance for
 * the rest. Near marks are larger, brighter and faster, which gives it depth. */
export const RAIN: readonly RainDrop[] = (() => {
  const random = seeded(7);
  return Array.from({ length: DROPS }, (_, column) => {
    const near = random();
    return {
      left: ((column + random()) / DROPS) * 100,
      size: Math.round(12 + near * 14),
      opacity: 0.35 + near * 0.6,
      delayMs: Math.round(random() * 1900),
      durationMs: Math.round(3000 - near * 1100),
      driftPx: Math.round((random() - 0.5) * 70),
      tilt: Math.round((random() - 0.5) * 50),
      turn: Math.round((random() - 0.5) * 160),
    };
  });
})();

const endOf = (drop: RainDrop) => drop.delayMs + drop.durationMs;
/** The mark that lands last: when it does, the rain is over. */
export const LAST_DROP = RAIN.reduce((last, drop, index) => (endOf(drop) > endOf(RAIN[last]) ? index : last), 0);
