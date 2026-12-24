import { createContext, Fragment, useContext, type ReactNode } from "react";
import { ChevronRight, PanelLeft, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

/** What the shell's title bar did that an app toolbar takes over: the panel
 *  and history controls while the sidebar is hidden, the narrow window's way
 *  into the sidebar, and keeping clear of the traffic lights. */
export type AppChrome = {
  leading?: ReactNode;
  sidebarHidden?: boolean;
  navOpen: boolean;
  /** Absent in a full-screen app, which has no sidebar to open: its leading
   *  cluster then shows at every width. */
  onOpenNav?: () => void;
  /** Where App draws its notices; an app screen takes it in under its toolbar. */
  noticeHost?: HTMLElement;
};

export const AppChromeContext = createContext<AppChrome | null>(null);

export type AppCrumb = { label: string; onClick?: () => void };

/**
 * An app screen's one chrome row: where you are on the left (the app's mark
 * and name, then any trail back), the screen's actions on the right. It sits
 * above the scroll area, so the actions never scroll away, and it drags the
 * window like the title bar it replaces.
 */
export function AppToolbar({ icon: Icon, name, crumbs = [], children, className }: {
  icon: LucideIcon;
  name: string;
  /** The trail after the app's name. A crumb with `onClick` goes back to it. */
  crumbs?: readonly AppCrumb[];
  /** Actions, right-aligned: buttons, separators, menus. */
  children?: ReactNode;
  className?: string;
}) {
  const chrome = useContext(AppChromeContext);
  return (
    <header
      data-tauri-drag-region="deep"
      data-slot="app-toolbar"
      className={cn(
        "flex min-h-12 shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-foreground/8 px-5 py-2 @max-[440px]/main:px-3 traffic:min-h-13 text-ui font-medium text-foreground",
        chrome && (chrome.sidebarHidden ? "u-traffic-inset" : "u-drawer-traffic-inset"),
        className,
      )}
    >
      {/* Keep the route together. If space runs out, move actions below it
          before a breadcrumb can collapse or More can leave the window. */}
      <div className="flex min-w-0 max-w-full items-center gap-2.5">
        {chrome?.leading && <div className={cn("-ml-1 shrink-0 items-center gap-0.5", chrome.onOpenNav ? "hidden sm:flex" : "flex")}>{chrome.leading}</div>}
        {chrome?.onOpenNav && <Button variant="ghost" size="icon" className="-ml-1.5 shrink-0 sm:hidden" onClick={chrome.onOpenNav} aria-label="Open navigation" aria-expanded={chrome.navOpen}>
          <PanelLeft aria-hidden="true" />
        </Button>}
        <Icon size={16} strokeWidth={1.6} className="shrink-0 text-foreground/68" aria-hidden="true" />
        <span className="min-w-0 truncate">{name}</span>
        {crumbs.length > 0 && <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2.5">{crumbs.map((crumb, index) => <Fragment key={`${index}-${crumb.label}`}>
          <ChevronRight size={15} strokeWidth={1.6} className="shrink-0 text-foreground/50" aria-hidden="true" />
          {crumb.onClick
            // oxlint-disable-next-line bridge/no-raw-controls -- the toolbar primitive's own crumb link
            ? <button type="button" onClick={crumb.onClick} className="max-w-56 min-w-0 cursor-default truncate rounded-app text-foreground/68 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">{crumb.label}</button>
            : <span aria-current={index === crumbs.length - 1 ? "page" : undefined} className="min-w-0 truncate text-foreground/68">{crumb.label}</span>}
        </Fragment>)}</nav>}
      </div>
      {children && <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5 @max-[440px]/main:gap-0">{children}</div>}
    </header>
  );
}

/** A hairline between groups of toolbar actions. */
export function ToolbarSeparator() {
  return <div aria-hidden="true" className="mx-2 h-4 shrink-0 border-r border-foreground/12" />;
}

/** Reads the shell's chrome for a screen that draws its own toolbar. */
export function useAppChrome(): AppChrome | null {
  return useContext(AppChromeContext);
}
