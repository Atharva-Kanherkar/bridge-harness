import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export type AppTab<T extends string> = {
  value: T;
  label: string;
  /** A count read after the label, in lighter ink. */
  count?: number | string;
  /** What the count means, for the tab's accessible name ("2 need you"). */
  countLabel?: string;
};

/**
 * An app screen's section switcher: words on a hairline, the current one
 * heavier over a 2px rule. No tab changes its width or place when chosen. The rule slides to the tab chosen next; with
 * reduced motion it jumps. Arrow keys, Home and End move between tabs.
 */
export function AppTabs<T extends string>({ label, tabs, value, onChange, end, className }: {
  label: string;
  tabs: readonly AppTab<T>[];
  value: T;
  onChange: (value: T) => void;
  /** Controls at the strip's right end, outside the tab list. */
  end?: ReactNode;
  className?: string;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const [rule, setRule] = useState<{ left: number; width: number } | null>(null);
  const [placed, setPlaced] = useState(false);

  useLayoutEffect(() => {
    const node = strip.current;
    if (!node) return;
    const measure = () => {
      const tab = node.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!tab) return setRule(null);
      setRule(current => current && current.left === tab.offsetLeft && current.width === tab.offsetWidth ? current : { left: tab.offsetLeft, width: tab.offsetWidth });
    };
    measure();
    // Webfonts and the window can change a tab's width after the first paint.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(node);
    node.querySelectorAll('[role="tab"]').forEach(tab => observer?.observe(tab));
    return () => observer?.disconnect();
  }, [value, tabs]);

  // The first placement never slides in from the left edge.
  useLayoutEffect(() => {
    if (!rule || placed) return;
    const frame = requestAnimationFrame(() => setPlaced(true));
    return () => cancelAnimationFrame(frame);
  }, [rule, placed]);

  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index - 1 + tabs.length) % tabs.length
      : event.key === "Home" ? 0
      : event.key === "End" ? tabs.length - 1
      : null;
    if (next === null) return;
    event.preventDefault();
    onChange(tabs[next].value);
    strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <div ref={strip} className={cn("relative flex h-10 items-center gap-6 overflow-x-auto border-b border-foreground/8 text-ui", className)}>
      <div role="tablist" aria-label={label} className="flex h-full items-center gap-6">
        {tabs.map((tab, index) => {
          const selected = tab.value === value;
          return (
            // oxlint-disable-next-line bridge/no-raw-controls -- the tab primitive itself
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-label={tab.countLabel ? `${tab.label}, ${tab.countLabel}` : undefined}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(tab.value)}
              onKeyDown={event => move(event, index)}
              className={cn(
                // Every tab reserves the rule's 2px, so no words move when it
                // arrives under them.
                "flex h-full cursor-default items-center border-b-2 border-transparent whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                selected ? "text-foreground" : "text-foreground/68 hover:text-foreground",
              )}
            >
              <span className="u-emphasis">{tab.label}</span>
              {tab.count !== undefined && <span aria-hidden={tab.countLabel ? true : undefined} className="ml-1.5 text-meta font-normal text-foreground/60 tabular-nums">{tab.count}</span>}
            </button>
          );
        })}
      </div>
      {end && <div className="ml-auto flex items-center gap-1.5">{end}</div>}
      <span
        aria-hidden="true"
        className={cn("pointer-events-none absolute bottom-0 left-0 h-0.5 bg-foreground", rule ? "opacity-100" : "opacity-0", placed && "transition-[translate,width] duration-200 ease-out-bridge")}
        style={rule ? { width: rule.width, translate: `${rule.left}px 0` } : undefined}
      />
    </div>
  );
}
