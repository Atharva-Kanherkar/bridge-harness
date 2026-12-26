import { useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Reveal } from "@/components/ui/disclosure";
import { SectionRail, type RailGroup } from "@/components/ui/section-rail";

/** One tab of the Memory screen: its sections beside the one that is open.
 *  Every tab with sections has this grid, so nothing moves between them. */
export function Sections<T extends string>({ label, groups, value, onChange, children }: {
  label: string;
  groups: readonly RailGroup<T>[];
  value: T;
  onChange: (value: T) => void;
  children: ReactNode;
}) {
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-x-12 @min-[760px]/main:grid-cols-[208px_minmax(0,680px)]">
    <SectionRail label={label} groups={groups} value={value} onChange={onChange} />
    {/* A new section comes in; the rail beside it stays. */}
    <div key={value} className="min-w-0 animate-page-enter">{children}</div>
  </div>;
}

/** Rows that share a heading: the chat they came from, a topic, a day. The
 *  group folds away with the last of its rows. */
export function RowGroup({ title, name, note, action, open = true, index, children }: {
  title: ReactNode;
  /** Names the group when `title` is not plain text. */
  name?: string;
  note?: ReactNode;
  action?: ReactNode;
  open?: boolean;
  /** Its place in the list, to come in after the ones above it. */
  index?: number;
  children: ReactNode;
}) {
  // Only the first look at a list is staggered, not every reload of it.
  const [delay] = useState(index === undefined ? undefined : `${Math.min(index, 8) * 45}ms`);
  return <Reveal open={open}>
    <section aria-label={name ?? (typeof title === "string" ? title : undefined)} className={cn("pb-8", delay && "animate-row-rise")} style={delay ? { animationDelay: delay } : undefined}>
      <header className="flex min-h-control items-center justify-between gap-4 border-b border-foreground/8 pb-1">
        <h2 className="flex min-w-0 items-baseline text-ui font-medium text-foreground">{typeof title === "string" ? <span className="truncate">{title}</span> : title}</h2>
        {action ?? (note && <span className="shrink-0 text-meta text-foreground/65 tabular-nums">{note}</span>)}
      </header>
      {children}
    </section>
  </Reveal>;
}

/** A quiet sentence where a list would be. */
export function NoRows({ children }: { children: ReactNode }) {
  return <p className="border-t border-foreground/8 py-6 text-ui text-foreground/65">{children}</p>;
}
