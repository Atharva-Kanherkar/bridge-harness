import { ChevronsUpDown, CircleUser, LogIn, LogOut, Settings2 } from "lucide-react";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";
import type { AccountStatus } from "../protocol/generated/protocol";
import { AccountAvatar } from "./AccountAvatar";

const MENU_WIDTH = 220;
const MENU_HEIGHT = 140;

export type SidebarAccountProps = {
  /** The person's username on this computer, shown while nobody is signed in. */
  localName: string;
  /** Absent until it is read. */
  account?: AccountStatus;
  settingsActive: boolean;
  onOpenSettings: () => void;
  onOpenAccount?: () => void;
  onSignOut?: () => void;
};

/** The sidebar's last row: who is using Bridge. The whole row opens one menu,
 *  which holds Settings and the account. An account is optional, so signed out
 *  it shows the local name and does not ask for a sign-in. A build without
 *  sign-in has only Settings to offer, so there the row opens it. */
export function SidebarAccount({ localName, account, settingsActive, onOpenSettings, onOpenAccount, onSignOut }: SidebarAccountProps) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: MENU_WIDTH, height: MENU_HEIGHT, beside: true });
  const user = account?.state === "signed_in" ? account.user : undefined;
  const name = user ? user.name.trim() || user.email : localName;
  const hasMenu = !!account && (!!user || account.available);
  const pick = (action?: () => void) => () => { menu.close(); action?.(); };
  const trigger = hasMenu
    ? { onClick: menu.toggle, "aria-label": `Account menu for ${name}`, "aria-haspopup": "menu" as const, "aria-expanded": menu.open }
    : { onClick: onOpenSettings, "aria-label": `Open settings for ${name}` };

  return (
    <>
      <Tip label={user?.email}>
        <RowButton ref={menu.triggerRef} size="lg" tone="selection" shape="card" active={settingsActive} aria-current={settingsActive ? "page" : undefined} {...trigger}>
          <AccountAvatar name={name} url={user?.avatarUrl} className="size-6.5 bg-foreground/8" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-ui leading-tight font-medium">{name}</span>
            {user && name !== user.email && <span className="block truncate text-caption leading-tight text-muted-foreground">{user.email}</span>}
          </span>
          {hasMenu
            ? <ChevronsUpDown size={12} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            : account && <Settings2 size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
        </RowButton>
      </Tip>
      <MenuPanel controller={menu} label="Account">
        <MenuItem label="Settings" leading={<Settings2 aria-hidden="true" />} onClick={pick(onOpenSettings)} />
        {user
          ? <>
              <MenuItem label="Account" leading={<CircleUser aria-hidden="true" />} onClick={pick(onOpenAccount)} />
              <MenuSeparator />
              <MenuItem label="Sign out" leading={<LogOut aria-hidden="true" />} onClick={pick(onSignOut)} />
            </>
          : <>
              <MenuSeparator />
              <MenuItem label="Sign in to Bridge" leading={<LogIn aria-hidden="true" />} onClick={pick(onOpenAccount)} />
            </>}
      </MenuPanel>
    </>
  );
}
