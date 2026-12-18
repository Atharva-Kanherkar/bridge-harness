import type { ReactNode } from "react";
import { PanelLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export type AppTitleBarProps = {
  title: string;
  navOpen: boolean;
  onOpenNav?: () => void;
  leading?: ReactNode;
  actions?: ReactNode;
  flush?: boolean;
  hideBrand?: boolean;
  sidebarHidden?: boolean;
};

export function AppTitleBar({ title, navOpen, onOpenNav, leading, actions, flush = false, hideBrand: _hideBrand = false, sidebarHidden = false }: AppTitleBarProps) {
  return (
    <header
      data-tauri-drag-region="deep"
      className={cn(
        "flex h-11 shrink-0 items-center gap-2",
        flush ? "bg-background pr-3" : "u-vibrancy-sidebar border-b border-border bg-sidebar pr-window-control",
        !flush || sidebarHidden ? "u-traffic-inset pl-24" : "pl-5",
      )}
    >
      {leading && <div className={cn("shrink-0 items-center gap-0.5", onOpenNav ? "hidden sm:flex" : "flex")}>{leading}</div>}
      {onOpenNav && <Button variant="quiet" size="icon-sm" className="shrink-0 sm:hidden"
        onClick={onOpenNav}
        aria-label="Open navigation"
        aria-expanded={navOpen}
      >
        <PanelLeft size={16} strokeWidth={1.7} aria-hidden="true" />
      </Button>}
      <p className="m-0 min-w-0 flex-1 truncate">
        <span className="text-ui font-semibold text-foreground">{title}</span>
      </p>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </header>
  );
}
