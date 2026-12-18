import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const SLACK = 4;

export function ClampedText({ children }: { children: ReactNode }) {
  const text = useRef<HTMLDivElement>(null);
  const folded = useRef(Infinity);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useIsomorphicLayoutEffect(() => {
    const el = text.current;
    if (!el) return;
    const measure = () => {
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
    text.current?.scrollIntoView?.({ block: "nearest", behavior: "instant" });
  }, [open]);

  return <>
    <div ref={text} data-clamped={overflows && !open ? "" : undefined} className={open ? undefined : "line-clamp-8"}>{children}</div>
    {overflows && <div className="mt-1 text-ui">
      <Button variant="link" size="inline" aria-expanded={open} onClick={() => { fold.current = open; setOpen(!open); }}>{open ? "Show less" : "Show more"}<ChevronDown aria-hidden="true" className={cn("transition-transform", open && "rotate-180")} /></Button>
    </div>}
  </>;
}
