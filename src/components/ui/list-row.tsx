import { createElement, type ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { RowButton } from "@/components/ui/row";

export function ListRow({ icon, lead, title, badge, description, end, onOpen, openLabel, expanded, chevron = true, current, tone = "default", rule = "between", className }: {
  icon?: LucideIcon;
  lead?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  description?: ReactNode;
  end?: ReactNode;
  onOpen?: () => void;
  openLabel?: string;
  expanded?: boolean;
  chevron?: boolean;
  current?: boolean;
  tone?: "default" | "danger";
  rule?: keyof typeof RULE;
  className?: string;
}) {
  return <div data-slot="list-row" aria-current={(current && !onOpen) || undefined}
    className={cn("group/row relative flex min-h-[62px] min-w-0 items-center gap-4 py-3", RULE[rule], current && "bg-foreground/5", className)}>
    {(icon || lead) && <span className={cn("grid min-w-4.5 shrink-0 place-items-center transition-colors", tone === "danger" ? "text-destructive" : "text-foreground/68 group-hover/row:text-foreground")}>
      {icon ? createElement(icon, { size: 17, strokeWidth: 1.6, "aria-hidden": true }) : lead}
    </span>}
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {onOpen
          ? <RowButton data-slot="list-row-title" size="stretched" shape="app" aria-label={openLabel} aria-current={current || undefined} aria-expanded={expanded} onClick={onOpen}>{title}</RowButton>
          : <span data-slot="list-row-title" className="min-w-0 truncate text-ui font-medium text-foreground">{title}</span>}
        {badge}
      </div>
      {description !== undefined && description !== null && description !== "" && <div className="mt-1 text-meta text-foreground/65 wrap-anywhere">{description}</div>}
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

export function RowChevron() {
  return <ChevronRight size={15} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/50 transition-colors group-hover/row:text-foreground" />;
}
