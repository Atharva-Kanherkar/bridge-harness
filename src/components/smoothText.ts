import { useEffect, useState } from "react";
import { useReducedMotion } from "framer-motion";

/** How long a burst of streamed text takes to reveal: short enough to read as live, long enough to flow. */
export const REVEAL_MS = 120;

/** The longest a burst may take, for a provider that streams whole sentences seconds apart. */
export const MAX_REVEAL_MS = 600;

/** Never reveal slower than this many milliseconds a character, however long the gap. */
const MS_PER_CHARACTER = 6;

/**
 * How long to reveal `added` characters that arrived `sinceLastMs` after the burst before.
 * A fast stream (Claude, Codex: small deltas tens of ms apart) keeps `REVEAL_MS`. A coarse one
 * (Antigravity sends ~240-character thoughts seconds apart) is spread over the gap, up to
 * `MAX_REVEAL_MS`, so it flows instead of landing in one lurch and then sitting still.
 */
export function revealDuration(added: number, sinceLastMs: number): number {
  const paced = Math.min(Math.max(0, sinceLastMs), MAX_REVEAL_MS, Math.max(0, added) * MS_PER_CHARACTER);
  return Math.max(REVEAL_MS, paced);
}

/** Characters shown `elapsedMs` into revealing from `from` up to `target`, linearly over `durationMs`. */
export function revealedLength(from: number, target: number, elapsedMs: number, durationMs = REVEAL_MS): number {
  if (target <= from) return target;
  const progress = Math.min(1, Math.max(0, elapsedMs) / Math.max(1, durationMs));
  return Math.min(target, Math.ceil(from + (target - from) * progress));
}

/** Where a new reveal starts: where the old one had reached, unless the text was replaced rather than extended. */
export function revealStart(previous: string, shown: number, next: string, streaming: boolean): number {
  if (!streaming || !next.startsWith(previous.slice(0, shown))) return next.length;
  return Math.min(shown, next.length);
}

/**
 * Streamed text, revealed at an even pace instead of in provider-sized lurches.
 * Text present on mount shows at once; every later extension drains over `REVEAL_MS`.
 *
 * Settling is watched as well as growth. A terminal frame routinely carries no
 * new characters, only the same text the last delta delivered with the row now
 * settled, so watching `text` alone left a reply sitting on a truncated prefix
 * for the rest of the window, with its own action bar already on screen. A row
 * that has stopped streaming has nothing left to drain, so it shows in full.
 */
export function useSmoothText(text: string, streaming: boolean): string {
  const reduced = useReducedMotion() ?? false;
  // oxlint-disable-next-line react/purity -- read once on mount, never per frame
  const [run, setRun] = useState(() => ({ text, streaming, from: text.length, start: performance.now(), duration: REVEAL_MS }));
  const [clock, setClock] = useState(0);
  let current = run;
  if (text !== run.text || streaming !== run.streaming) {
    // The reveal anchors to the moment the text changed. This render-time
    // adjustment is the documented "store information from previous renders"
    // pattern; the rAF clock is stale when idle, so it cannot stand in here.
    // oxlint-disable-next-line react/purity -- read once per text change, never per frame
    const now = performance.now();
    const shownNow = revealedLength(run.from, run.text.length, now - run.start, run.duration);
    // Only an extension that is still streaming has a reveal left to run.
    const from = streaming
      ? (text === run.text ? run.from : reduced ? text.length : revealStart(run.text, shownNow, text, streaming))
      : text.length;
    // Paced by how far apart the bursts arrive, so a coarse stream flows like a fine one.
    const duration = text === run.text ? run.duration : revealDuration(text.length - from, now - run.start);
    current = { text, streaming, from, start: now, duration };
    setRun(current);
  }
  let shown = revealedLength(current.from, text.length, clock - current.start, current.duration);
  useEffect(() => {
    if (shown >= text.length) return;
    const frame = requestAnimationFrame(setClock);
    return () => cancelAnimationFrame(frame);
  }, [shown, text.length, clock]);
  // Never split a surrogate pair: half an emoji draws as a replacement glyph.
  if (shown > 0 && shown < text.length && /[\uD800-\uDBFF]/.test(text[shown - 1])) shown -= 1;
  return text.slice(0, shown);
}

/**
 * Longest common prefix of two dictation strings that can stay untouched on screen.
 * Pure extensions preserve every already-shown character; rewrites or mid-word
 * shortenings snap back to a word boundary so only the changing words swap.
 */
export function stableDictationPrefix(previous: string, next: string): number {
  const limit = Math.min(previous.length, next.length);
  let i = 0;
  while (i < limit && previous.charCodeAt(i) === next.charCodeAt(i)) i += 1;
  // Never split a UTF-16 surrogate pair.
  if (i > 0 && /[\uD800-\uDBFF]/.test(next[i - 1])) i -= 1;
  if (i === previous.length) return i;
  if (i === next.length && (i === 0 || /\s/.test(previous[i]) || /\s/.test(next[i - 1]))) return i;
  if (i === 0 || /\s/.test(next[i - 1])) return i;
  while (i > 0 && !/\s/.test(next[i - 1])) i -= 1;
  return i;
}

/**
 * Compute where the next dictation reveal starts given what was already shown.
 * - While inactive (stopped/committed), shows `next` in full with zero lag.
 * - On pure extension, continues smoothly from the already-shown length.
 * - On a tail rewrite or shortening, preserves `0..stable` untouched, swaps the
 *   changed words inside the already-shown span immediately, and reveals any
 *   additional words past `shown` over `REVEAL_MS`.
 */
export function dictationRevealStart(
  previous: string,
  shown: number,
  next: string,
  active: boolean,
): { stable: number; from: number; rewritten: boolean } {
  if (!active) return { stable: next.length, from: next.length, rewritten: false };
  const clampedShown = Math.max(0, Math.min(shown, previous.length));
  const shownText = previous.slice(0, clampedShown);
  const stable = stableDictationPrefix(shownText, next);
  if (stable === shownText.length) {
    return { stable, from: stable, rewritten: false };
  }
  return { stable, from: Math.min(next.length, clampedShown), rewritten: true };
}

export type SmoothDictation = {
  /** Currently revealed text (never lags behind target by more than one `REVEAL_MS` window). */
  text: string;
  /** Length of the unchanged prefix that stayed still across the latest update. */
  stableLength: number;
  /** True when the latest update rewrote or shortened already-shown words. */
  rewritten: boolean;
};

/**
 * Live dictation reveal hook: animates only newly arriving tail characters over
 * `REVEAL_MS` while keeping the stable prefix rock-solid across partial rewrites.
 * Under `prefers-reduced-motion` or once inactive, renders `text` directly.
 */
export function useSmoothDictation(text: string, active: boolean): SmoothDictation {
  const reduced = useReducedMotion() ?? false;
  const [run, setRun] = useState(() => ({
    text,
    active,
    from: text.length,
    stable: text.length,
    rewritten: false,
    start: 0,
  }));
  const [clock, setClock] = useState(0);
  let current = run;
  if (text !== run.text || active !== run.active) {
    // oxlint-disable-next-line react/purity -- read once per text change, never per frame
    const now = performance.now();
    const shownNow = revealedLength(run.from, run.text.length, now - run.start);
    if (!active || reduced) {
      current = { text, active, from: text.length, stable: text.length, rewritten: false, start: now };
    } else if (text === run.text) {
      current = { ...run, active, start: now };
    } else {
      const next = dictationRevealStart(run.text, shownNow, text, active);
      current = { text, active, from: next.from, stable: next.stable, rewritten: next.rewritten, start: now };
    }
    setRun(current);
  }
  let shown = revealedLength(current.from, text.length, clock - current.start);
  useEffect(() => {
    if (shown >= text.length) return;
    const frame = requestAnimationFrame(setClock);
    return () => cancelAnimationFrame(frame);
  }, [shown, text.length, clock]);
  // Never split a surrogate pair: half an emoji draws as a replacement glyph.
  if (shown > 0 && shown < text.length && /[\uD800-\uDBFF]/.test(text[shown - 1])) shown -= 1;
  return {
    text: text.slice(0, shown),
    stableLength: Math.min(current.stable, shown),
    rewritten: current.rewritten,
  };
}
