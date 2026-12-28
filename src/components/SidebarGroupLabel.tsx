import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";

/** A date, agent, status or trail section's header. The Project grouping
 *  draws a tree instead (`SidebarProjectTree`). */
export function GroupLabel({
  label,
  count,
  folded,
  active,
  onToggle,
}: {
  label: string;
  count: number;
  folded: boolean;
  active: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      className={cn(
        "group flex h-7 w-full items-center gap-2 rounded-md pl-2 pr-1 text-left text-ui text-foreground/90 transition-colors",
        active ? "bg-accent font-medium text-foreground" : "hover:bg-accent/70 hover:text-foreground",
      )}
    >
      <Tip label={folded ? `Show ${label}` : `Hide ${label}`}>
      <RowButton
        size="bare"
        tone="plain"
        onClick={onToggle}
        aria-expanded={!folded}
        className="h-full flex-1"
      >
        <ChevronRight
          size={11}
          strokeWidth={2}
          aria-hidden="true"
          className={cn("shrink-0 text-muted-foreground/60 transition-transform", !folded && "rotate-90")}
        />
        <span className="min-w-0 truncate text-meta text-muted-foreground">{label}</span>
      </RowButton>
      </Tip>
      <span className="ml-auto shrink-0 text-caption tabular-nums text-muted-foreground/60">{count}</span>
    </div>
  );
}
