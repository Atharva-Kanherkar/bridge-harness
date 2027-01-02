import { useLayoutEffect, useRef, type RefObject } from "react";

/** The height of a row, and of one that says what it does. */
export const ROW = 38;
export const TALL_ROW = 56;
/** How far apart the pills lie once they are one. */
const PITCH = 15;
const GATHER_MS = 920;
/** From this width on the steps stand beside the window, not under it. */
const WIDE = 600;
/** Where the long pill ends up, from the top of the steps. */
const WIDE_END = 154;

const smooth = (from: number, to: number, value: number) => {
  const share = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return share * share * (3 - 2 * share);
};
const ease = (share: number) => (share < 0.5 ? 4 * share ** 3 : 1 - (2 - 2 * share) ** 3 / 2);

interface Parts {
  card: HTMLElement;
  rows: HTMLElement[];
  sweep: HTMLElement;
}

/** The rows a share of the way into one long pill: a line of light goes through them and takes each one along. */
function gather({ card, rows, sweep }: Parts, share: number, joined: Map<HTMLElement, number>): void {
  const wide = card.clientWidth >= WIDE;
  const end = wide ? WIDE_END : 0;
  const eased = ease(share);
  const line = wide ? -16 + eased * (end + 16) : 190 * (1 - eased);
  const first = wide ? rows.length - 1 : 0;
  rows.forEach((row, at) => {
    const own = at * ROW;
    const met = share === 1 || (wide ? line >= own - 30 : line <= own + 30) || (at === first && share > 0.34);
    if (met && !joined.has(row)) {
      joined.set(row, share);
      row.dataset.gone = "";
    }
    const y = share === 1 ? end : !wide ? Math.min(own, line) : at === first ? Math.min(own, card.clientHeight - 170) : Math.max(own, line);
    const since = joined.get(row);
    row.style.transform = `translate(${since === undefined ? 0 : at * PITCH * (share === 1 ? 1 : smooth(since + 0.12, 1, share))}px, ${y}px)`;
  });
  sweep.style.transform = `translateY(${line}px)`;
  sweep.style.opacity = String(Math.min(1, share * 6, (1 - share) * 5));
}

/** Puts the rows under each other, with the mark of the current one behind it, or together once `closed`. */
export function useRowMotion({ card, list, sweep }: { card: RefObject<HTMLElement | null>; list: RefObject<HTMLElement | null>; sweep: RefObject<HTMLElement | null> }, { heights, current, closed, still }: { heights: readonly number[]; current: number; closed: boolean; still: boolean }): void {
  const wasOpen = useRef(false);
  const layout = heights.join();
  useLayoutEffect(() => {
    if (!card.current || !list.current || !sweep.current) return;
    const rows = [...list.current.querySelectorAll<HTMLElement>("[data-setup-step]")];
    const parts = { card: card.current, rows, sweep: sweep.current };
    if (!closed) {
      wasOpen.current = true;
      let y = 0;
      const glow = list.current.querySelector<HTMLElement>("[data-setup-glow]");
      layout.split(",").map(Number).forEach((height, at) => {
        delete rows[at].dataset.gone;
        rows[at].style.transform = `translate(0px, ${y}px)`;
        if (glow && at === current) Object.assign(glow.style, { transform: `translateY(${y}px)`, height: `${height}px` });
        y += height;
      });
      return;
    }
    const joined = new Map<HTMLElement, number>();
    const settle = () => gather(parts, 1, joined);
    const resized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(settle);
    let frame = 0;
    const end = () => { settle(); resized?.observe(parts.card); };
    if (wasOpen.current && !still) {
      let from: number | undefined;
      const next = (now: number) => {
        from ??= now;
        const share = (now - from) / GATHER_MS;
        if (share >= 1) return end();
        gather(parts, Math.max(0.001, share), joined);
        frame = requestAnimationFrame(next);
      };
      frame = requestAnimationFrame(next);
    } else end();
    wasOpen.current = false;
    return () => { cancelAnimationFrame(frame); resized?.disconnect(); };
  }, [card, list, sweep, layout, current, closed, still]);
}
