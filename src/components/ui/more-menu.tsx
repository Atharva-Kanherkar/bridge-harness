import { createElement, Fragment } from "react";
import { Check, Ellipsis, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";

export type MoreAction = {
  label: string;
  /** Names the action when the visible label needs its subject. */
  ariaLabel?: string;
  icon?: LucideIcon;
  onSelect: () => void;
  destructive?: boolean;
  disabled?: boolean;
  /** A setting that is on or off: shows a check instead of acting once. */
  checked?: boolean;
  hint?: string;
};

/** The actions a screen or row has but does not show. Falsy entries are
 *  skipped, so a caller lists them with their conditions. Anything destructive
 *  goes last, under a hairline. */
export function MoreMenu({ label, actions, size = "icon", width = 208, tone = "ghost", className }: {
  /** Names the button: "More for Release notes". */
  label: string;
  actions: readonly (MoreAction | false | null | undefined)[];
  size?: "icon" | "icon-compact";
  width?: number;
  tone?: "ghost" | "secondary";
  className?: string;
}) {
  const shown = actions.filter((action): action is MoreAction => Boolean(action));
  const menu = useMenuPanel<HTMLButtonElement>({ width, height: 12 + shown.length * 36 });
  if (shown.length === 0) return null;
  const firstDestructive = shown.findIndex(action => action.destructive);
  return <>
    <Button ref={menu.triggerRef} variant={tone} size={size} aria-label={label} tooltip="More" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} className={className}><Ellipsis aria-hidden="true" /></Button>
    <MenuPanel controller={menu} label={label}>
      {shown.map((action, index) => <Fragment key={action.label}>
        {index === firstDestructive && index > 0 && <MenuSeparator />}
        <MenuItem label={action.label} ariaLabel={action.ariaLabel} hint={action.hint} destructive={action.destructive} disabled={action.disabled}
          role={action.checked === undefined ? "menuitem" : "menuitemcheckbox"} checked={action.checked}
          leading={action.icon && createElement(action.icon, { size: 14, "aria-hidden": true })}
          trailing={action.checked ? <Check aria-hidden="true" /> : undefined}
          onClick={() => { menu.close(); action.onSelect(); }} />
      </Fragment>)}
    </MenuPanel>
  </>;
}
