import { useEffect, useRef, useState, type ReactNode } from "react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { dayLabel } from "../sidebarChats";
import { useInViewport } from "../useInViewport";
import { SettingsGroup } from "./kit";

/** Rows an archive list draws at first, and adds each time its end comes near. */
export const REVEAL_STEP = 25;

/** Rows under the day they were put away. `items` come newest first. */
export function DayGroups<T>({ items, at, itemKey, children }: {
  items: readonly T[];
  at: (item: T) => number;
  itemKey: (item: T) => string;
  children: (item: T) => ReactNode;
}) {
  const [now] = useState(() => Date.now());
  const days: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const label = dayLabel(at(item), now);
    const last = days[days.length - 1];
    if (last?.label === label) last.items.push(item);
    else days.push({ label, items: [item] });
  }
  return <div className="space-y-6">
    {days.map(day => <SettingsGroup key={itemKey(day.items[0])} label={day.label}>
      <ul aria-label={day.label} className="divide-y divide-foreground/8">
        {day.items.map(item => <li key={itemKey(item)}>{children(item)}</li>)}
      </ul>
    </SettingsGroup>)}
  </div>;
}

/** The end of a list with more behind it: asks for the next rows shortly before
 *  it is scrolled into view. It asks once, so key it by the rows above it. */
export function RevealMore({ label, onReveal }: { label: string; onReveal: () => void }) {
  const [ref, near] = useInViewport<HTMLDivElement>("400px");
  const reveal = useRef(onReveal);
  useEffect(() => { reveal.current = onReveal; });
  useEffect(() => { if (near) reveal.current(); }, [near]);
  return <div ref={ref} data-reveal-more=""><SkeletonRows label={label} rows={2} meta={false} density="flush" framed={false} /></div>;
}

/** A row's own action: there on hover and for the keyboard, quiet otherwise. */
export function RowAction({ children }: { children: ReactNode }) {
  return <span className="flex opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">{children}</span>;
}
