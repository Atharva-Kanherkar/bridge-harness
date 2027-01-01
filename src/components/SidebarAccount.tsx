import { ChevronUp, CircleUser, Download, LogIn, LogOut, Settings2 } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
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
  /** The version waiting to be installed, once its notice was dismissed. */
  updateVersion?: string;
  onShowUpdate?: () => void;
  trailing?: ReactNode;
};

/** The sidebar's last row: who is using Bridge, and the way to Settings. An
 *  account is optional, so signed out it shows the local name and does not ask
 *  for a sign-in. A build without sign-in shows no account menu at all. */
export function SidebarAccount({ localName, account, settingsActive, onOpenSettings, onOpenAccount, onSignOut, updateVersion, onShowUpdate, trailing }: SidebarAccountProps) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: MENU_WIDTH, height: MENU_HEIGHT, gap: 12, beside: true, alignEnd: true });
  const user = account?.state === "signed_in" ? account.user : undefined;
  const name = user ? user.name.trim() || user.email : localName;
  const pick = (action?: () => void) => () => { menu.close(); action?.(); };

  return (
    <div className="flex items-center gap-0.5">
      <Tip label={user ? `Settings for ${user.email}` : "Settings"}>
        <RowButton size="lg" tone="selection" shape="card" active={settingsActive} onClick={onOpenSettings} aria-label={`Open settings for ${name}`} aria-current={settingsActive ? "page" : undefined} className="flex-1">
          <AccountAvatar name={name} url={user?.avatarUrl} className="size-6.5 bg-foreground/8" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-ui leading-tight font-medium">{name}</span>
            {user && name !== user.email && <span className="block truncate text-caption leading-tight text-muted-foreground">{user.email}</span>}
          </span>
        </RowButton>
      </Tip>
      {updateVersion && onShowUpdate && (
        <Button variant="ghost" size="icon-compact" tooltip={`Bridge ${updateVersion} is ready`} aria-label={`Update to Bridge ${updateVersion}`} onClick={onShowUpdate}>
          <Download size={14} aria-hidden="true" />
        </Button>
      )}
      {trailing}
      {account && (user || account.available
        ? (
          <Button ref={menu.triggerRef} variant="ghost" size="icon-compact" aria-label="Account menu" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle}>
            <ChevronUp size={14} aria-hidden="true" />
          </Button>
        )
        : (
          <Button variant="ghost" size="icon-compact" tooltip="Settings" aria-label="Settings" onClick={onOpenSettings}>
            <Settings2 size={14} aria-hidden="true" />
          </Button>
        ))}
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
    </div>
  );
}
