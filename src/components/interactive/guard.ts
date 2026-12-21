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

export function blockGuard(key: string, local: Storage | null = safeLocalStorage()) {
  return {
    /** The block was running when Bridge last stopped without unmounting it. */
    wasRunning: () => read(RUNNING + key, local),
    markRunning: () => write(RUNNING + key, true, local),
    clearRunning: () => write(RUNNING + key, false, local),
    okayed: () => read(RUN_OK + key, local),
    okay: () => write(RUN_OK + key, true, local),
  };
}

export type BlockGuard = ReturnType<typeof blockGuard>;

/** Why a block opens paused, if it does. */
export type PauseReason = "froze" | "outside";

export function pauseReason(guard: BlockGuard, outside: boolean): PauseReason | null {
  if (guard.wasRunning()) return "froze";
  if (outside && !guard.okayed()) return "outside";
  return null;
}
