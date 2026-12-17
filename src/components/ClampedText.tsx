import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// A layout effect warns when the transcript is rendered to a string in tests.
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** Less than any line of text. A chip can stand a pixel or two out of its line,
 *  and that is not a ninth line. */
const SLACK = 4;

/**
 * Text folded to 8 lines, with a button for the rest.
 *
 * Whether there is a rest is measured, not guessed from the length: wrapping
 * depends on the width, so the same text can fit in a wide window and overflow
 * in a narrow one.
 */
export function ClampedText({ children }: { children: ReactNode }) {
  const text = useRef<HTMLDivElement>(null);
  /** The height of 8 lines, known once the folded text has overflowed. */
  const folded = useRef(Infinity);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useIsomorphicLayoutEffect(() => {
    const el = text.current;
    if (!el) return;
    const measure = () => {
      // Open text has no clamp to overflow, so it is held to the folded height.
      const over = el.scrollHeight - (open ? folded.current : el.clientHeight) > SLACK;
      if (over && !open) folded.current = el.clientHeight;
      setOverflows(over);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);

  const fold = useRef(false);
  useIsomorphicLayoutEffect(() => {
    if (!fold.current) return;
    fold.current = false;
    // The button sits under the text. Folding a prompt that began above the
    // screen would leave the reader somewhere further down the chat.
    text.current?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  }, [open]);

  return <>
    <div ref={text} data-clamped={overflows && !open ? "" : undefined} className={open ? undefined : "line-clamp-8"}>{children}</div>
    {overflows && <div className="mt-1 text-ui">
      <Button variant="link" size="inline" aria-expanded={open} onClick={() => { fold.current = open; setOpen(!open); }}>{open ? "Show less" : "Show more"}<ChevronDown aria-hidden="true" className={cn("transition-transform", open && "rotate-180")} /></Button>
    </div>}
  </>;
}
