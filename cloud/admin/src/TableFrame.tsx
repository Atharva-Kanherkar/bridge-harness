import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/** Whether a sideways scroller holds more past each edge. */
interface Overflow {
  before: boolean;
  after: boolean;
}

/** Follows how much of `ref` is scrolled out of sight on each side. */
export function useOverflow(ref: RefObject<HTMLElement>): Overflow {
  const [overflow, setOverflow] = useState<Overflow>({ before: false, after: false });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const before = element.scrollLeft > 1;
      const after = element.scrollWidth - element.clientWidth - element.scrollLeft > 1;
      setOverflow((current) => (current.before === before && current.after === after ? current : { before, after }));
    };
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    // The frame changes with the window and the sidebar, its content with what was read.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    for (const child of element.children) observer?.observe(child);
    return () => {
      element.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [ref]);
  return overflow;
}

/**
 * Every table in the console sits in one of these. A table wider than its
 * page scrolls inside the frame, never with the page: its first column stays
 * in view, a fade marks an edge with more behind it, and the keyboard can
 * scroll it. `relative` keeps the table's screen-reader text, which is
 * absolutely placed, from widening the page.
 */
export function TableFrame({
  label,
  bare = false,
  busy,
  children,
}: {
  label: string;
  /** No card of its own, for a table inside a `Section`. */
  bare?: boolean;
  /** Being read again: dimmed until the new rows are in. */
  busy?: boolean;
  children: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const { before, after } = useOverflow(scroller);
  const scrolls = before || after;
  return (
    <div className={cn("relative isolate min-w-0", busy && "opacity-60")}>
      <div
        ref={scroller}
        {...(scrolls ? { role: "region", "aria-label": `${label}, scrolls sideways`, tabIndex: 0 } : {})}
        aria-busy={busy}
        data-slot="table-frame"
        className={cn(
          "relative overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-ring",
          !bare && "rounded-card border border-border",
          "first-column:sticky first-column:left-0 first-column:z-1 first-column:bg-background first-column:bg-clip-padding",
          before && "first-column:after:absolute first-column:after:inset-y-0 first-column:after:right-0 first-column:after:w-px first-column:after:bg-border",
        )}
      >
        {children}
      </div>
      {after ? <div aria-hidden="true" className={cn("pointer-events-none absolute inset-y-px right-px z-2 w-10 bg-linear-to-l from-background to-transparent", !bare && "rounded-r-card")} /> : null}
    </div>
  );
}
