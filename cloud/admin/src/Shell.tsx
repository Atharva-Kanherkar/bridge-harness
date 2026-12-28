import { type ReactNode, useState } from "react";
import { Check, ChevronsUpDown, LogOut, Menu, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { cn } from "@/lib/utils";
import { type Area, areasFor } from "./areas";
import type { OrgView } from "./Console";
import { navigate } from "./router";

/** What the page shows before an organization is open: its name and the way out. */
export function PlainShell({ email, onSignOut, children }: { email: string; onSignOut: () => void; children: ReactNode }) {
  return (
    <div className="min-h-dvh">
      <header className="flex h-14 items-center gap-3 border-b border-border px-6">
        <span className="text-ui font-semibold">Bridge admin</span>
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

/**
 * The open console: the sidebar (which organization, where to go, who is
 * signed in) beside the page, whose area's screens are tabs above it. Under
 * the `md` width the sidebar folds behind a menu button.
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
  const areas = areasFor(slugs);
  const area = areas.find((item) => item.screens.some((screen) => screen.slug === slug));
  const hrefOf = (item: Area) => `/${org.id}/${item.screens[0]?.slug ?? ""}`;
  return (
    <div className="flex min-h-dvh flex-col md:flex-row">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-4 md:hidden">
        <Button variant="ghost" size="icon" aria-label={open ? "Close navigation" : "Open navigation"} aria-expanded={open} aria-controls="console-sidebar" onClick={() => setOpen(!open)}>
          {open ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
        </Button>
        <span className="min-w-0 truncate text-ui font-semibold">{org.name}</span>
        <span className="ml-auto shrink-0 text-ui text-muted-foreground">{area?.label}</span>
      </header>
      <aside
        id="console-sidebar"
        className={cn(
          "shrink-0 flex-col border-border bg-sidebar md:sticky md:top-0 md:flex md:h-dvh md:w-60 md:border-r",
          open ? "flex border-b" : "hidden",
        )}
      >
        <div className="flex flex-col gap-3 px-3 pt-4 pb-3">
          <span className="px-2.5 text-ui font-semibold">Bridge admin</span>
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
      </aside>
      <div className="@container/main min-w-0 flex-1">
        {area && area.screens.length > 1 ? (
          <nav aria-label={area.label} className="sticky top-0 z-10 overflow-x-auto border-b border-border bg-background">
            <ul className="mx-auto flex h-12 w-full max-w-page-wide gap-6 px-4 sm:px-8">
              {area.screens.map((screen) => (
                <li key={screen.slug} className="h-full">
                  <NavLink
                    href={`/${org.id}/${screen.slug}`}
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
        ) : null}
        <main className="mx-auto w-full max-w-page-wide px-4 pt-7 pb-16 sm:px-8">{children}</main>
      </div>
    </div>
  );
}
