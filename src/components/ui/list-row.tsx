import { createElement, type ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { RowButton } from "@/components/ui/row";

/**
 * A row of an app screen's list: a mark, a title over one line of detail, and
 * what is at the end. Rows sit on hairlines, not in cards.
 *
 * With `onOpen` the whole row opens and ends in a chevron. Actions in `end`
 * stay their own targets, so a row can open and still carry a button.
 */
export function ListRow({ icon, lead, title, badge, description, end, onOpen, openLabel, expanded, chevron = true, current, tone = "default", rule = "between", density = "default", className }: {
  icon?: LucideIcon;
  /** A mark that is not a Lucide icon, e.g. a harness logo. */
  lead?: ReactNode;
  title: ReactNode;
  /** Short facts read with the title: an owner, a state. */
  badge?: ReactNode;
  description?: ReactNode;
  end?: ReactNode;
  onOpen?: () => void;
  /** Names the open action when the title alone would not. */
  openLabel?: string;
  /** Set on a row that opens in place. */
  expanded?: boolean;
  /** Off where the row already ends in its own menu. */
  chevron?: boolean;
  /** The row is the one being looked at. */
  current?: boolean;
  /** `danger` inks the mark for a row that reports a failure. */
  tone?: "default" | "danger";
  /** Where the hairline goes: between rows, under every row of a multi-column
   *  list, or nowhere when the caller's wrapper draws it. `box` outlines a row
   *  that waits on the reader. */
  rule?: keyof typeof RULE;
  /** `compact` puts the detail beside the title on one line, for a long list
   *  that is scanned. The detail gives way first when the row is narrow. */
  density?: "default" | "compact";
  className?: string;
}) {
  const compact = density === "compact";
  const hasDescription = description !== undefined && description !== null && description !== "";
  return <div data-slot="list-row" aria-current={(current && !onOpen) || undefined}
    className={cn("group/row relative flex min-w-0 items-center", compact ? "min-h-10 gap-3 py-1.5" : "min-h-[62px] gap-4 py-3", RULE[rule], current && "bg-foreground/5", className)}>
    {(icon || lead) && <span className={cn("grid min-w-4.5 shrink-0 place-items-center transition-colors", tone === "danger" ? "text-destructive" : "text-foreground/68 group-hover/row:text-foreground")}>
      {icon ? createElement(icon, { size: 17, strokeWidth: 1.6, "aria-hidden": true }) : lead}
    </span>}
    <div className={cn("min-w-0 flex-1", compact && "flex items-center gap-2.5")}>
      <div className={cn("flex min-w-0 items-center gap-x-2", !compact && "flex-wrap gap-y-1")}>
        {onOpen
          ? <RowButton data-slot="list-row-title" size="stretched" shape="app" aria-label={openLabel} aria-current={current || undefined} aria-expanded={expanded} onClick={onOpen}>{title}</RowButton>
          : <span data-slot="list-row-title" className="min-w-0 truncate text-ui font-medium text-foreground">{title}</span>}
        {badge}
      </div>
      {hasDescription && <div className={cn("text-meta text-foreground/65", compact ? "min-w-0 shrink-[999] truncate" : "mt-1 wrap-anywhere")}>{description}</div>}
    </div>
    {end && <div className="relative z-10 flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5 text-meta text-foreground/65">{end}</div>}
    {onOpen && chevron && <RowChevron />}
  </div>;
}

const RULE = {
  between: "border-b border-foreground/8 last:border-0",
  always: "border-b border-foreground/8",
  none: "",
  box: "rounded-control border border-foreground/12 bg-foreground/3 px-5 [&+&]:mt-2",
};

/** The mark at the end of a row that opens. */
export function RowChevron() {
  return <ChevronRight size={15} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/50 transition-colors group-hover/row:text-foreground" />;
}
