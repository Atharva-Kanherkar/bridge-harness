// The page's headings in the empty margin beside a note: where you are, and a
// click to anywhere else. It reads the drawn page rather than its Markdown, so
// the editor and the read-only copies of a note share it.

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { clsx } from "clsx";
import { RowButton } from "@/components/ui/row";

interface OutlineEntry { text: string; depth: number }
interface Outline { entries: OutlineEntry[]; active: number }

/** Fewer headings than this and the page is its own outline. */
const MIN_HEADINGS = 3;
/** How far below the top of the view a heading still counts as the one being read. */
const READING_LINE_PX = 120;
/** The room left above a heading that a click brings to the top. */
const LANDING_GAP_PX = 32;

const HEADINGS = [".note-editor", ".note-md > .md"].flatMap(page => ["h1", "h2", "h3"].map(level => `${page} > ${level}`)).join(", ");

function headingsIn(area: HTMLElement): HTMLElement[] {
  return Array.from(area.querySelectorAll<HTMLElement>(HEADINGS)).filter(heading => heading.textContent?.trim() && !heading.closest("[hidden], details:not([open])"));
}

function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

function entriesOf(headings: HTMLElement[]): OutlineEntry[] {
  const levels = headings.map(heading => Number(heading.tagName[1]));
  const top = Math.min(...levels);
  return headings.map((heading, index) => ({ text: heading.textContent!.trim(), depth: levels[index] - top }));
}

/** The last heading at or above the reading line; the last of all at the end of the page. */
function headingInView(headings: HTMLElement[], scroller: HTMLElement | null): number {
  if (!scroller) return 0;
  if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) return headings.length - 1;
  const line = scroller.getBoundingClientRect().top + READING_LINE_PX;
  let active = 0;
  headings.forEach((heading, index) => { if (heading.getBoundingClientRect().top <= line) active = index; });
  return active;
}

const same = (a: Outline, b: Outline) => a.active === b.active && a.entries.length === b.entries.length
  && a.entries.every((entry, index) => entry.text === b.entries[index].text && entry.depth === b.entries[index].depth);

/** `area` holds the page; it has to be positioned, and the outline goes inside it. */
export function NoteOutline({ area }: { area: RefObject<HTMLElement> }) {
  const [outline, setOutline] = useState<Outline>({ entries: [], active: 0 });
  const scroller = useRef<HTMLElement | null>(null);
  // A click near the end of a page cannot bring its heading to the top, so the
  // clicked one stays marked until the reader scrolls for themselves.
  const chosen = useRef<number | null>(null);

  const read = useCallback(() => {
    if (!area.current) return;
    const headings = headingsIn(area.current);
    const picked = chosen.current;
    const next = {
      entries: headings.length < MIN_HEADINGS ? [] : entriesOf(headings),
      active: picked !== null && picked < headings.length ? picked : headingInView(headings, scroller.current),
    };
    setOutline(current => same(current, next) ? current : next);
  }, [area]);

  useEffect(() => {
    const page = area.current;
    if (!page) return;
    const view = scrollerOf(page);
    scroller.current = view;
    let frame = 0;
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(read); };
    const release = () => { chosen.current = null; };
    const changes = new MutationObserver(schedule);
    changes.observe(page, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden", "open"] });
    view?.addEventListener("scroll", schedule, { passive: true });
    for (const kind of ["wheel", "touchmove", "pointerdown", "keydown"] as const) view?.addEventListener(kind, release, { passive: true });
    read();
    return () => {
      cancelAnimationFrame(frame);
      changes.disconnect();
      view?.removeEventListener("scroll", schedule);
      for (const kind of ["wheel", "touchmove", "pointerdown", "keydown"] as const) view?.removeEventListener(kind, release);
    };
  }, [area, read]);

  const go = (index: number) => {
    const view = scroller.current;
    const heading = area.current ? headingsIn(area.current)[index] : undefined;
    if (!view || !heading) return;
    chosen.current = index;
    const top = view.scrollTop + heading.getBoundingClientRect().top - view.getBoundingClientRect().top - LANDING_GAP_PX;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    view.scrollTo({ top, behavior: still ? "auto" : "smooth" });
    read();
  };

  if (!outline.entries.length) return null;
  // The layer spans the page, so the outline shows only when the margin itself
  // has room for it, whatever else is open beside the page.
  return <div className="pointer-events-none absolute inset-0 @container/outline">
    <div className="hidden h-full w-[calc((100%-var(--container-note))/2)] justify-center @min-[1240px]/outline:flex">
      <nav aria-label="On this page" className="pointer-events-auto sticky top-10 mt-20 max-h-[70vh] w-50 self-start overflow-y-auto">
        <ul className="m-0 list-none p-0">
          {outline.entries.map((entry, index) => <li key={`${index}-${entry.text}`}>
            <RowButton size="bare" tone="plain" shape="flush" aria-current={index === outline.active ? "location" : undefined} onClick={() => go(index)}>
              <span className={clsx(
                "w-full border-l py-1.5 pr-1 text-left leading-snug transition-colors",
                entry.depth === 0 ? "pl-3.5" : entry.depth === 1 ? "pl-6.5" : "pl-9.5",
                index === outline.active ? "border-foreground text-foreground" : "border-border",
              )}>{entry.text}</span>
            </RowButton>
          </li>)}
        </ul>
      </nav>
    </div>
  </div>;
}
