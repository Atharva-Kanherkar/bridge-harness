import type { ReactNode } from "react";
import { PanelLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

// The window keeps no native titlebar (overlay style, hidden title), so this
// strip is the app's own: it carries the canvas chrome and drags the window
// from anywhere that is not a control. With the sidebar hidden this row also
// inherits the panel and history controls the sidebar header used to hold.

export type AppTitleBarProps = {
  /** Names the current view where the sidebar is hidden and cannot. */
  title: string;
  navOpen: boolean;
  /** Opens the sidebar drawer below `sm`. Left out on an app's full-screen
   *  view, which has no sidebar to open: its leading cluster shows at every
   *  width instead. */
  onOpenNav?: () => void;
  /** Leading cluster, before the title: the panel toggle and history chevrons
   *  the sidebar header owns while it is on screen. Desktop only while there is
   *  a drawer — below `sm` its own "Open navigation" button is the way in. */
  leading?: ReactNode;
  /** Optional right-edge controls, kept clear of the window corner. */
  actions?: ReactNode;
  /** No hairline — the strip shares a surface with a flush sidebar. */
  flush?: boolean;
  /** Hide the brand word when the rail already owns the window's leading edge. */
  hideBrand?: boolean;
  /** The rail is away, so this row is the window's leading edge and has to keep
   *  clear of the traffic lights the way the rail's own header did. */
  sidebarHidden?: boolean;
};

export function AppTitleBar({ title, navOpen, onOpenNav, leading, actions, flush = false, hideBrand: _hideBrand = false, sidebarHidden = false }: AppTitleBarProps) {
  return (
    <header
      data-tauri-drag-region="deep"
      data-title-only={actions ? undefined : ""}
      className={cn(
        "flex h-11 shrink-0 items-center gap-2",
        flush ? "u-picture-strip bg-background pr-3" : "u-vibrancy-sidebar border-b border-border bg-sidebar pr-window-control",
        !flush || sidebarHidden ? "u-traffic-inset pl-20 traffic:pb-1" : "pl-5",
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
