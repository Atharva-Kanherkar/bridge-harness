import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { RowButton } from "@/components/ui/row";
import { RowChevron } from "@/components/ui/list-row";

/**
 * A table on hairlines. The caller gives the column template once, in
 * `columns`; the header and every row sit on it through subgrid, so columns
 * line up without fixed widths.
 */
export function DataGrid({ label, columns, children, className }: {
  label: string;
  /** Tailwind grid template classes, e.g. `grid-cols-[2fr_1fr_24px]`. */
  columns: string;
  children: ReactNode;
  className?: string;
}) {
  return <div role="table" aria-label={label} data-slot="data-grid" className={cn("grid items-center", columns, className)}>{children}</div>;
}

const SUBGRID = "col-span-full grid grid-cols-subgrid items-center";

export function DataGridHead({ children, className }: { children: ReactNode; className?: string }) {
  return <div role="row" className={cn(SUBGRID, "border-b border-foreground/8 pb-2", className)}>{children}</div>;
}

export function DataGridLabel({ children, end = false, className, srOnly = false }: { children: ReactNode; end?: boolean; className?: string; srOnly?: boolean }) {
  return <span role="columnheader" className={cn("pr-4 text-meta font-medium text-foreground/65", end && "pr-0 text-right", className)}>{srOnly ? <span className="sr-only">{children}</span> : children}</span>;
}

/** A row. Give one cell `DataGridOpen` to make the whole row open. `active`
 *  fills the row being worked on. */
export function DataGridRow({ children, className, active = false, ...data }: { children: ReactNode; className?: string; active?: boolean; [data: `data-${string}`]: string | undefined }) {
  return <div role="row" {...data} className={cn(SUBGRID, "group/row relative min-h-14 border-b border-foreground/8 py-2.5 last:border-0", active && "bg-foreground/5", className)}>{children}</div>;
}

const CELL_INK = {
  default: "text-foreground/70",
  strong: "text-foreground",
  title: "font-medium text-foreground",
  danger: "text-destructive",
};

/** A cell. `lead` is a mark that stays beside the text; `gutter` keeps an
 *  end-aligned cell off the chevron after it. */
export function DataGridCell({ children, lead, ink = "default", end = false, gutter = false, className }: {
  children?: ReactNode;
  lead?: ReactNode;
  ink?: keyof typeof CELL_INK;
  end?: boolean;
  gutter?: boolean;
  className?: string;
}) {
  return <div role="cell" className={cn("min-w-0 pr-4 text-ui tabular-nums", CELL_INK[ink], end && "pr-0 text-right", end && gutter && "pr-3 whitespace-nowrap", lead && "flex items-center gap-3", className)}>
    {lead ? <><span className="grid shrink-0 place-items-center">{lead}</span><div className="min-w-0">{children}</div></> : children}
  </div>;
}

/** The text that opens its row: its hit area and focus ring cover the row. */
export function DataGridOpen({ children, label, onOpen, expanded }: { children: ReactNode; label?: string; onOpen: () => void; expanded?: boolean }) {
  return <RowButton size="stretched" shape="app" aria-label={label} aria-expanded={expanded} onClick={onOpen}>{children}</RowButton>;
}

/** The last cell of a row that opens. */
export function DataGridChevron() {
  return <div role="cell" className="flex justify-end"><RowChevron /></div>;
}
