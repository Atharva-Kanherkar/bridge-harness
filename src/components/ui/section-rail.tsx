import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { DisclosureChevron, Reveal } from "@/components/ui/disclosure";
import { RowButton } from "@/components/ui/row";
import { SelectField } from "@/components/ui/select";

export type RailItem<T extends string> = { value: T; label: string; count?: number };
export type RailGroup<T extends string> = { label?: string; items: readonly RailItem<T>[] };

/** Entries a group shows before the rest fold away. */
const FOLD_AFTER = 7;

/**
 * The sections of one app tab, grouped the way Settings groups its pages. The
 * highlight slides to the section chosen next. In a narrow window the same
 * list is a dropdown.
 */
export function SectionRail<T extends string>({ label, groups, value, onChange }: {
  label: string;
  groups: readonly RailGroup<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [mark, setMark] = useState<{ top: number; height: number } | null>(null);
  const [placed, setPlaced] = useState(false);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());

  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const measure = () => {
      const current = node.querySelector<HTMLElement>('[aria-current="page"]');
      if (!current) return setMark(null);
      let top = 0;
      for (let element: HTMLElement | null = current; element && element !== node; element = element.offsetParent as HTMLElement | null) top += element.offsetTop;
      setMark(before => before && before.top === top && before.height === current.offsetHeight ? before : { top, height: current.offsetHeight });
    };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [value, groups]);

  // The first placement never slides in from the top.
  useLayoutEffect(() => {
    if (!mark || placed) return;
    const frame = requestAnimationFrame(() => setPlaced(true));
    return () => cancelAnimationFrame(frame);
  }, [mark, placed]);

  const entry = (item: RailItem<T>) => <RowButton key={item.value} size="rail" tone="section" shape="app" active={item.value === value}
    aria-current={item.value === value ? "page" : undefined} onClick={() => onChange(item.value)}>
    <span className="u-emphasis min-w-0 flex-1 truncate">{item.label}</span>
    {item.count !== undefined && item.count > 0 && <span className="shrink-0 text-meta text-foreground/60 tabular-nums">{item.count}</span>}
  </RowButton>;

  return <nav aria-label={label} data-slot="section-rail" className="min-w-0 @min-[760px]/main:sticky @min-[760px]/main:top-6 @min-[760px]/main:self-start">
    <div className="mb-6 @min-[760px]/main:hidden">
      <SelectField label={label} value={value} onChange={next => onChange(next as T)} options={groups.flatMap(group => group.items.map(item => ({
        value: item.value,
        group: group.label,
        label: item.count ? `${item.label} (${item.count})` : item.label,
      })))} />
    </div>
    <div className="-ml-3 hidden max-h-[calc(100dvh-6rem)] overflow-x-hidden overflow-y-auto @min-[760px]/main:block">
      <div ref={list} className="relative">
        <span aria-hidden="true" className={cn("pointer-events-none absolute inset-x-0 top-0 rounded-app bg-foreground/8", mark ? "opacity-100" : "opacity-0", placed && "transition-[translate,height,opacity] duration-(--duration-slow) ease-out-bridge")}
          style={mark ? { height: mark.height, translate: `0 ${mark.top}px` } : undefined} />
        {groups.map((group, index) => {
          const key = group.label ?? String(index);
          const folds = group.items.length > FOLD_AFTER + 1;
          const rest = folds ? group.items.slice(FOLD_AFTER) : [];
          // The section on screen is always in view.
          const open = unfolded.has(key) || rest.some(item => item.value === value);
          return <div key={key} role={group.label ? "group" : undefined} aria-label={group.label} className={cn("relative space-y-0.5", index > 0 && "mt-5")}>
            {group.label && <p aria-hidden="true" className="px-3 pb-1 text-meta font-medium text-foreground/65">{group.label}</p>}
            {(folds ? group.items.slice(0, FOLD_AFTER) : group.items).map(entry)}
            {folds && <>
              <Reveal open={open}><div className="space-y-0.5">{rest.map(entry)}</div></Reveal>
              {!rest.some(item => item.value === value) && <RowButton size="rail" tone="section" shape="app" aria-expanded={open}
                onClick={() => setUnfolded(before => { const next = new Set(before); if (!next.delete(key)) next.add(key); return next; })}>
                <span className="min-w-0 flex-1 truncate">{open ? "Show fewer" : `Show ${rest.length} more`}</span>
                <DisclosureChevron open={open} />
              </RowButton>}
            </>}
          </div>;
        })}
      </div>
    </div>
  </nav>;
}
