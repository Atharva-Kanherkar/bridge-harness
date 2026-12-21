// Two things a block remembers about itself in localStorage, by content key
// (A15 slice 1c). A running marker, written before the block loads and
// cleared once it has answered: one still there at the next mount means the
// block was running when Bridge last froze or was force quit, so it opens
// paused. And a reader's okay to run a block from outside their organization.
// Storage that fails reads as "no marker" and "not okayed".

import { safeLocalStorage } from "./stores";

const RUNNING = "bridge:block-running:";
const RUN_OK = "bridge:block-run-ok:";

function read(name: string, local: Storage | null): boolean {
  try {
    return local?.getItem(name) === "1";
  } catch {
    return false;
  }
}

function write(name: string, on: boolean, local: Storage | null) {
  try {
    if (on) local?.setItem(name, "1");
    else local?.removeItem(name);
  } catch {
    // Nothing to keep: the block is paused or asked again next time.
  }
}

/** Runs of each content key in this window, per storage: how many are
 *  mounted, and how many of those have not answered yet. A marker for a key
 *  with a live run is that run's own, not one left by a freeze; it goes once
 *  no run of the key is still unanswered. */
type Runs = { live: number; unanswered: number };
const runsByStorage = new WeakMap<Storage, Map<string, Runs>>();

function runsOf(local: Storage | null): Map<string, Runs> | null {
  if (!local) return null;
  let runs = runsByStorage.get(local);
  if (!runs) {
    runs = new Map();
    runsByStorage.set(local, runs);
  }
  return runs;
}

/** One mounted copy of a block. Each step counts once, whatever calls it. */
export interface BlockRun {
  /** It answered its ping: Bridge was responding after it started. */
  answered(): void;
  /** It unmounted, failed, or its window hid. */
  stopped(): void;
}

export function blockGuard(key: string, local: Storage | null = safeLocalStorage()) {
  const runs = runsOf(local);
  return {
    /** The block was running when Bridge last stopped without unmounting it. */
    wasRunning: () => !(runs?.get(key)?.live) && read(RUNNING + key, local),
    /** Marks the block running until this copy answers or stops. */
    start: (): BlockRun => {
      const count = runs?.get(key) ?? { live: 0, unanswered: 0 };
      count.live += 1;
      count.unanswered += 1;
      runs?.set(key, count);
      write(RUNNING + key, true, local);
      let answered = false;
      let stopped = false;
      const settle = () => {
        count.unanswered -= 1;
        if (count.unanswered === 0) write(RUNNING + key, false, local);
      };
      return {
        answered: () => {
          if (answered || stopped) return;
          answered = true;
          settle();
        },
        stopped: () => {
          if (stopped) return;
          stopped = true;
          if (!answered) settle();
          count.live -= 1;
          if (count.live === 0 && runs?.get(key) === count) runs.delete(key);
        },
      };
    },
    /** The reader chose to run it again. */
    clearRunning: () => write(RUNNING + key, false, local),
    okayed: () => read(RUN_OK + key, local),
    okay: () => write(RUN_OK + key, true, local),
  };
}

export type BlockGuard = ReturnType<typeof blockGuard>;

/** Why a block opens paused, if it does. */
export type PauseReason = "froze" | "outside";

/** `guarded` is false where a block cannot freeze the app (the web viewer). */
export function pauseReason(guard: BlockGuard, outside: boolean, guarded = true): PauseReason | null {
  if (guarded && guard.wasRunning()) return "froze";
  if (outside && !guard.okayed()) return "outside";
  return null;
}
