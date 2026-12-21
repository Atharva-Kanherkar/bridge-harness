// Two things a block remembers about itself in localStorage, by content key
// (A15 slice 1c). A running marker, written before the block loads and
// cleared once it has answered: one still there at the next mount means the
// block was running when Bridge last froze or was force quit, so it opens
// paused. And a reader's okay to run a block from outside their organization.
// Storage that fails reads as "no marker" and "not okayed".

import { safeLocalStorage } from "./stores";

const RUNNING = "bridge:block-running:";
const RUN_OK = "bridge:block-run-ok";
const OUTSIDE = "bridge:block-outside";
/** Okays and outside flags kept, newest last; older ones are asked again. */
export const MAX_LISTED = 500;

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of the bytes, as hex. Synchronous, so a block decides whether to
 *  run in the same render; Web Crypto's digest is only async. */
export function sha256Hex(bytes: Uint8Array): string {
  const length = bytes.length;
  const padded = new Uint8Array(((length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000));
  view.setUint32(padded.length - 4, (length << 3) >>> 0);
  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const a = w[i - 15]!, b = w[i - 2]!;
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash as unknown as number[];
    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e! >>> 6) | (e! << 26)) ^ ((e! >>> 11) | (e! << 21)) ^ ((e! >>> 25) | (e! << 7));
      const t1 = (h! + s1 + ((e! & f!) ^ (~e! & g!)) + K[i]! + w[i]!) >>> 0;
      const s0 = ((a! >>> 2) | (a! << 30)) ^ ((a! >>> 13) | (a! << 19)) ^ ((a! >>> 22) | (a! << 10));
      const t2 = (s0 + ((a! & b!) ^ (a! & c!) ^ (b! & c!))) >>> 0;
      h = g; g = f; f = e; e = (d! + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    hash[0] = (hash[0]! + a!) >>> 0; hash[1] = (hash[1]! + b!) >>> 0; hash[2] = (hash[2]! + c!) >>> 0; hash[3] = (hash[3]! + d!) >>> 0;
    hash[4] = (hash[4]! + e!) >>> 0; hash[5] = (hash[5]! + f!) >>> 0; hash[6] = (hash[6]! + g!) >>> 0; hash[7] = (hash[7]! + h!) >>> 0;
  }
  return Array.from(hash, word => word.toString(16).padStart(8, "0")).join("");
}

/** The guard's key for a block: a SHA-256 digest, so no other content can
 *  be made to share a block's okay. */
export function guardKey(kind: "app" | "html", content: string): string {
  return sha256Hex(new TextEncoder().encode(`${kind}\n${content}`));
}

function readList(name: string, local: Storage | null): string[] {
  try {
    const parsed: unknown = JSON.parse(local?.getItem(name) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function listed(name: string, key: string, local: Storage | null): boolean {
  return readList(name, local).includes(key);
}

function addListed(name: string, key: string, local: Storage | null) {
  const list = readList(name, local).filter(item => item !== key);
  list.push(key);
  try {
    local?.setItem(name, JSON.stringify(list.slice(-MAX_LISTED)));
  } catch {
    // Asked again next time; nothing is lost.
  }
}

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
    okayed: () => listed(RUN_OK, key, local),
    okay: () => addListed(RUN_OK, key, local),
    /** Content that came from outside the organization, such as a duplicated
     *  page's blocks: it pauses wherever it shows. */
    flaggedOutside: () => listed(OUTSIDE, key, local),
    flagOutside: () => addListed(OUTSIDE, key, local),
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
