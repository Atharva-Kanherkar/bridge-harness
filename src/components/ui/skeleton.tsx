import type React from "react";
import { cn } from "@/lib/utils";
import { useLook } from "@/components/ui/look";

// The one way Bridge draws content that has not arrived yet. Placeholders are
// shaped like what replaces them, fade in only after a beat (so a fast load
// never flashes), and carry one travelling highlight that staggers row by row.
// The look lives in `.skeleton-shimmer` and `.animate-skeleton-in` in
// `src/index.css`; reduced motion leaves static bars.
//
// This is the only loading state Bridge has. There is no spinner and no
// "Loading" copy anywhere (the design-system test enforces both):
//   - a first load draws placeholders shaped like what replaces them;
//   - a control whose action is in flight keeps its label and wears the same
//     travelling highlight (`pendingClass`);
//   - a row whose work is still live swaps its glyph for a `SkeletonDot`;
//   - a reload keeps the last data on screen.

// Literal classes so Tailwind generates them: 90ms per row, capped so a long
// list does not leave its last rows waiting.
const STAGGER = [
  "[animation-delay:0ms]",
  "[animation-delay:90ms]",
  "[animation-delay:180ms]",
  "[animation-delay:270ms]",
  "[animation-delay:360ms]",
  "[animation-delay:450ms]",
  "[animation-delay:540ms]",
  "[animation-delay:630ms]",
] as const;

/** The stagger delay class for the row at `index`. */
export function skeletonDelay(index = 0): string {
  return STAGGER[Math.min(Math.max(index, 0), STAGGER.length - 1)];
}

const TITLE_WIDTHS = ["w-3/5", "w-2/5", "w-1/2", "w-3/4", "w-2/5", "w-2/3"] as const;
const META_WIDTHS = ["w-1/4", "w-1/3", "w-1/5", "w-2/5", "w-1/4", "w-1/3"] as const;
const LINE_WIDTHS = ["w-full", "w-11/12", "w-10/12", "w-full"] as const;

const LEAD = {
  dot: "size-3.5 rounded-full",
  icon: "size-7 rounded-lg",
  tile: "size-9 rounded-lg",
} as const;

/** One placeholder shape. Decorative: the region around it carries the label. */
export function Skeleton({ className, index, width }: {
  className?: string;
  index?: number;
  /** A ragged width that varies with `index`: a title's, or a meta line's (which is also shorter). */
  width?: "title" | "meta";
}): React.ReactElement {
  const ragged = width === "title" ? TITLE_WIDTHS[(index ?? 0) % TITLE_WIDTHS.length]
    : width === "meta" ? cn("h-2.5", META_WIDTHS[(index ?? 0) % META_WIDTHS.length])
    : undefined;
  return <span aria-hidden="true" className={cn("skeleton-shimmer block h-3 rounded", skeletonDelay(index), ragged, className)} />;
}

/**
 * The class a busy control wears: the skeleton's travelling highlight, drawn
 * over the control in its own text colour so it reads on any surface. Pair it
 * with `disabled` and `aria-busy`; keep the idle label, never a "Saving" variant.
 */
export function pendingClass(busy: unknown): string | false {
  return !!busy && "skeleton-pending";
}

/** A shimmering dot that stands in for a status glyph while the work behind it is live. */
export function SkeletonDot({ className, label }: { className?: string; label?: string }): React.ReactElement {
  const dot = cn("skeleton-shimmer inline-block size-3 shrink-0 rounded-full", className);
  return label === undefined
    ? <span aria-hidden="true" data-skeleton-dot="" className={dot} />
    : <span role="status" aria-label={label} data-skeleton-dot="" className={dot} />;
}

/** A whole surface that has not arrived: a heading bar, then rows. Fills its parent. */
export function SkeletonPanel({ label, rows = 5, className }: { label: string; rows?: number; className?: string }): React.ReactElement {
  return <SkeletonRegion label={label} className={cn("flex min-h-0 w-full flex-1 flex-col gap-4 p-5", className)}>
    <Skeleton className="h-4 w-40" />
    <SkeletonRows rows={rows} lead="icon" />
  </SkeletonRegion>;
}

/** The status region every skeleton sits in: named for assistive tech, busy, and faded in after a beat. */
export function SkeletonRegion({ label, className, children }: { label: string; className?: string; children: React.ReactNode }): React.ReactElement {
  // The label goes first: a `divide-y` region rules every child but the last,
  // and a clipped sr-only span is the one child whose rule nobody sees.
  return <div role="status" aria-busy="true" aria-label={label} className={cn("animate-skeleton-in", className)}>
    <span className="sr-only">{label}</span>
    {children}
  </div>;
}

/** Prose bars with a ragged last line. Not a region on its own; put it inside one. */
export function SkeletonText({ lines = 3, className, index = 0 }: { lines?: number; className?: string; index?: number }): React.ReactElement {
  return <span aria-hidden="true" className={cn("flex flex-col gap-2.5", className)}>
    {Array.from({ length: lines }, (_, line) => <Skeleton
      key={line}
      index={index}
      className={line === lines - 1 && lines > 1 ? "w-3/5" : LINE_WIDTHS[line % LINE_WIDTHS.length]}
    />)}
  </span>;
}

/**
 * Placeholder list rows. Framed, it matches a `SettingsGroup` card; unframed,
 * it drops into a popover, a pane, or an existing `SettingsGroup`.
 */
const ROW_DENSITY = {
  /** A list or settings row. */
  default: "min-h-11 gap-3 px-3.5 py-2.5",
  /** A menu or picker option. Rows sit flush, without dividers. */
  menu: "min-h-8 gap-3 px-2 py-1.5",
  /** Rows aligned to the container's own padding. */
  flush: "gap-3 px-0 py-3",
  /** A roomy card row. */
  card: "gap-3 p-4",
} as const;

export function SkeletonRows({ label, rows = 4, lead, meta = true, trailing = false, framed = true, density = "default", className }: {
  /** Names the wait. Omit it only inside a `SkeletonRegion` that already does. */
  label?: string;
  rows?: number;
  /** The shape before the text: a 15px status glyph, a 28px row icon, or a 36px app tile. */
  lead?: keyof typeof LEAD;
  /** A second, shorter line under the title. */
  meta?: boolean;
  /** A control-sized block at the end of the row. */
  trailing?: boolean;
  framed?: boolean;
  density?: keyof typeof ROW_DENSITY;
  className?: string;
}): React.ReactElement {
  // On an app screen a list is hairlines, not a card; its placeholder too.
  const app = useLook() === "app";
  const frame = cn(density !== "menu" && (app ? "divide-y divide-foreground/8" : "divide-y divide-border"), framed && !app && "overflow-hidden rounded-panel border border-border-card bg-card", className);
  const items = Array.from({ length: rows }, (_, row) => <div key={row} data-skeleton-row="" className={cn("flex items-center", app && framed && density === "default" ? "min-h-[62px] gap-4 py-3" : ROW_DENSITY[density])}>
    {lead && <Skeleton index={row} className={cn("shrink-0", LEAD[lead])} />}
    <span className="flex min-w-0 flex-1 flex-col gap-2">
      <Skeleton index={row} className={TITLE_WIDTHS[row % TITLE_WIDTHS.length]} />
      {meta && <Skeleton index={row} className={cn("h-2.5", META_WIDTHS[row % META_WIDTHS.length])} />}
    </span>
    {trailing && <Skeleton index={row} className="h-6 w-14 shrink-0 rounded-md" />}
  </div>);
  return label === undefined
    ? <div aria-hidden="true" className={frame}>{items}</div>
    : <SkeletonRegion label={label} className={frame}>{items}</SkeletonRegion>;
}

/** Placeholder cards in a grid, for dashboards and galleries. */
export function SkeletonCards({ label, count = 3, className, cardClassName }: {
  label: string;
  count?: number;
  className?: string;
  cardClassName?: string;
}): React.ReactElement {
  return <SkeletonRegion label={label} className={cn("grid gap-4 sm:grid-cols-2 lg:grid-cols-3", className)}>
    {Array.from({ length: count }, (_, card) => <Skeleton key={card} index={card} className={cn("h-40 rounded-panel", cardClassName)} />)}
  </SkeletonRegion>;
}
