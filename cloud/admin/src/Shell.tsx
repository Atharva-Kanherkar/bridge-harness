import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { Check, ChevronsUpDown, LogOut, Menu, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { cn } from "@/lib/utils";
import { type Area, areasFor } from "./areas";
import type { OrgView } from "./Console";
import { navigate } from "./router";
import { useOverflow } from "./TableFrame";
import { SIDEBAR_WIDTH, useSidebarWidth } from "./useSidebarWidth";

/** What the page shows before an organization is open: its name and the way out. */
export function PlainShell({ email, onSignOut, children }: { email: string; onSignOut: () => void; children: ReactNode }) {
  return (
    <div className="min-h-dvh">
      <header className="flex h-14 items-center gap-3 border-b border-border px-4 sm:px-6">
        <span className="shrink-0 text-ui font-semibold">Bridge Cloud</span>
        <span className="ml-auto min-w-0 truncate text-meta text-muted-foreground">{email}</span>
        <Button variant="ghost" onClick={onSignOut}>
          Sign out
        </Button>
      </header>
      {children}
    </div>
  );
}

/** A link of the console's own navigation, opened in place unless a modifier asks for a new tab. */
function NavLink({ href, current, className, onOpen, children }: { href: string; current: boolean; className: string; onOpen?: () => void; children: ReactNode }) {
  return (
    <a
      href={href}
      aria-current={current ? "page" : undefined}
      className={className}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        onOpen?.();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

/** Which organization is open. The others, and a new one, are in its menu. */
function OrgSwitcher({ org, orgs, onOpen, onNew }: { org: OrgView; orgs: OrgView[]; onOpen: () => void; onNew: () => void }) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 216, height: 64 + orgs.length * 36 });
  return (
    <>
      <Button
        ref={menu.triggerRef}
        variant="outline"
        className="w-full"
        aria-label={`Organization: ${org.name}`}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        onClick={menu.toggle}
      >
        <span className="min-w-0 flex-1 truncate text-left">{org.name}</span>
        <ChevronsUpDown aria-hidden="true" />
      </Button>
      <MenuPanel controller={menu} label="Organizations">
        {orgs.map((item) => (
          <MenuItem
            key={item.id}
            role="menuitemradio"
            checked={item.id === org.id}
            label={item.name}
            trailing={item.id === org.id ? <Check aria-hidden="true" /> : undefined}
            onClick={() => {
              menu.close();
              if (item.id === org.id) return;
              onOpen();
              navigate(`/${item.id}`);
            }}
          />
        ))}
        <MenuSeparator />
        <MenuItem
          label="New organization"
          leading={<Plus aria-hidden="true" />}
          onClick={() => {
            menu.close();
            onOpen();
            onNew();
          }}
        />
      </MenuPanel>
    </>
  );
}

/** An area's screens as tabs above the page. More tabs than fit scroll sideways, with the open one in view. */
function AreaTabs({ orgId, area, slug }: { orgId: string; area: Area; slug: string }) {
  const scroller = useRef<HTMLElement>(null);
  const open = useRef<HTMLLIElement>(null);
  const { before, after } = useOverflow(scroller);
  useEffect(() => {
    const [nav, tab] = [scroller.current, open.current];
    if (nav && tab) nav.scrollLeft = tab.offsetLeft - (nav.clientWidth - tab.offsetWidth) / 2;
  }, [area, slug]);
  return (
    <div className="sticky top-14 z-10 border-b border-border bg-background lg:top-0">
      <nav ref={scroller} aria-label={area.label} className="relative overflow-x-auto [scrollbar-width:none]">
        <ul className="mx-auto flex h-12 w-full max-w-console gap-6 px-4 sm:px-8">
          {area.screens.map((screen) => (
            <li key={screen.slug} ref={screen.slug === slug ? open : undefined} className="h-full">
              <NavLink
                href={`/${orgId}/${screen.slug}`}
                current={screen.slug === slug}
                className={cn(
                  "flex h-full items-center border-b-2 whitespace-nowrap outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  screen.slug === slug ? "border-foreground text-foreground" : "border-transparent text-foreground/68",
                )}
              >
                <span className="text-ui font-medium">{screen.tab}</span>
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      {before ? <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-10 bg-linear-to-r from-background to-transparent" /> : null}
      {after ? <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-linear-to-l from-background to-transparent" /> : null}
    </div>
  );
}

/** Tailwind's `lg`, from which the sidebar stands beside the page. */
const BESIDE = "(min-width: 64rem)";

/**
 * The open console: the sidebar (which organization, where to go, who is
 * signed in) beside the page, whose area's screens are tabs above it. The
 * sidebar is as wide as the person drags it. Under the `lg` width it is a
 * drawer over the page, behind a menu button.
 */
export function Shell({
  org,
  orgs,
  slugs,
  slug,
  email,
  onSignOut,
  onNewOrganization,
  children,
}: {
  org: OrgView;
  orgs: OrgView[];
  /** The screens this person may open here. */
  slugs: ReadonlySet<string>;
  /** The screen that is open. */
  slug: string;
  email: string;
  onSignOut: () => void;
  onNewOrganization: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const { width, dragging, handle } = useSidebarWidth();
  const areas = areasFor(slugs);
  const area = areas.find((item) => item.screens.some((screen) => screen.slug === slug));
  const hrefOf = (item: Area) => `/${org.id}/${item.screens[0]?.slug ?? ""}`;

  // The open drawer holds the keyboard: focus moves in, Escape closes it, and focus goes back to its button.
  useEffect(() => {
    if (!open) return;
    const back = menuButton.current;
    closeButton.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setOpen(false);
    };
    // A window widened past the drawer shows the sidebar beside the page again.
    const beside = window.matchMedia?.(BESIDE);
    const onWide = () => setOpen(false);
    document.addEventListener("keydown", onKey);
    beside?.addEventListener("change", onWide);
    return () => {
      document.removeEventListener("keydown", onKey);
      beside?.removeEventListener("change", onWide);
      back?.focus();
    };
  }, [open]);

  return (
    <div className={cn("flex min-h-dvh flex-col lg:flex-row", dragging && "cursor-col-resize select-none")}>
      {open ? <div data-slot="sidebar-backdrop" aria-hidden="true" className="fixed inset-0 z-30 bg-scrim lg:hidden" onClick={close} /> : null}
      <aside
        id="console-sidebar"
        style={{ "--sidebar-width": `${width}px` } as CSSProperties}
        className={cn(
          "fixed inset-y-0 left-0 z-40 w-72 max-w-[85vw] shrink-0 flex-col border-r border-border bg-sidebar lg:sticky lg:top-0 lg:z-20 lg:flex lg:h-dvh lg:w-(--sidebar-width) lg:max-w-none",
          open ? "flex" : "hidden",
        )}
      >
        <div className="flex flex-col gap-3 px-3 pt-4 pb-3">
          <div className="flex min-h-control items-center justify-between lg:min-h-0">
            <span className="px-2.5 text-ui font-semibold">Bridge Cloud</span>
            <Button ref={closeButton} variant="ghost" size="icon" className="lg:hidden" aria-label="Close navigation" onClick={close}>
              <X aria-hidden="true" />
            </Button>
          </div>
          <OrgSwitcher org={org} orgs={orgs} onOpen={close} onNew={onNewOrganization} />
        </div>
        <nav aria-label="Console" className="min-h-0 flex-1 overflow-y-auto px-3 py-1">
          <ul className="flex flex-col gap-0.5">
            {areas.map((item) => {
              const current = item === area;
              const Icon = item.icon;
              return (
                <li key={item.label}>
                  <NavLink
                    href={hrefOf(item)}
                    current={current}
                    onOpen={close}
                    className={cn(
                      "flex h-8 items-center gap-2.5 rounded-control px-2.5 outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                      current ? "bg-foreground/8 text-foreground" : "text-foreground/70",
                    )}
                  >
                    <Icon aria-hidden="true" size={16} strokeWidth={1.6} className="shrink-0" />
                    <span className="truncate text-ui font-medium">{item.label}</span>
                  </NavLink>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="flex items-center gap-2 border-t border-border py-2.5 pr-3 pl-5.5">
          <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground" title={email}>
            {email}
          </span>
          <Button variant="ghost" size="icon" aria-label="Sign out" tooltip="Sign out" onClick={onSignOut}>
            <LogOut aria-hidden="true" />
          </Button>
        </div>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          tabIndex={0}
          aria-valuemin={SIDEBAR_WIDTH.min}
          aria-valuemax={SIDEBAR_WIDTH.max}
          aria-valuenow={width}
          {...handle}
          className={cn(
            "absolute inset-y-0 -right-1.5 hidden w-3 cursor-col-resize touch-none outline-none lg:block",
            "after:absolute after:inset-y-0 after:left-1 after:w-0.5 after:transition-colors focus-visible:after:bg-ring",
            dragging ? "after:bg-ring" : "hover:after:bg-foreground/20",
          )}
        />
      </aside>
      <div className="@container/main min-w-0 flex-1" {...(open ? { inert: "" } : {})}>
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-border bg-background px-4 lg:hidden">
          <Button ref={menuButton} variant="ghost" size="icon" aria-label="Open navigation" aria-expanded={open} aria-controls="console-sidebar" onClick={() => setOpen(true)}>
            <Menu aria-hidden="true" />
          </Button>
          <span className="min-w-0 flex-1 truncate text-ui font-semibold">{org.name}</span>
          <span className="shrink-0 text-ui text-muted-foreground">{area?.label}</span>
        </header>
        {area && area.screens.length > 1 ? <AreaTabs key={`${area.label}:${area.screens.length}`} orgId={org.id} area={area} slug={slug} /> : null}
        <main className="mx-auto w-full max-w-console px-4 pt-7 pb-16 sm:px-8">{children}</main>
      </div>
    </div>
  );
}
