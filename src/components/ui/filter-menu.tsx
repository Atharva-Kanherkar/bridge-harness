import { createElement } from "react";
import { Check, ChevronDown, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";

export type FilterOption<T extends string> = { value: T; label: string; hint?: string };

/**
 * A button that says which one of a few views is showing and opens a menu to
 * change it: a list filter, a date range, a repository. `tone` is `outline`
 * for a filter beside a heading, `ghost` for a switcher in the toolbar.
 */
export function FilterMenu<T extends string>({ label, value, options, onChange, icon, tone = "outline", width = 200, disabled }: {
  /** Names the menu: "Filter workflows". */
  label: string;
  value: T;
  options: readonly FilterOption<T>[];
  onChange: (value: T) => void;
  icon?: LucideIcon;
  tone?: "outline" | "ghost";
  width?: number;
  disabled?: boolean;
}) {
  const menu = useMenuPanel<HTMLButtonElement>({ width, height: 12 + options.length * 36 });
  const current = options.find(option => option.value === value);
  const text = current?.label ?? label;
  return <>
    <Button ref={menu.triggerRef} variant={tone} disabled={disabled} aria-label={`${label}: ${text}`} aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle}>
      {icon && createElement(icon, { "aria-hidden": true })}
      <span className="max-w-48 truncate">{text}</span>
      <ChevronDown className="-me-0.5 size-3.25 text-foreground/60 transition-[rotate] duration-150 ease-out-bridge in-aria-expanded:rotate-180" aria-hidden="true" />
    </Button>
    <MenuPanel controller={menu} label={label}>
      {options.map(option => <MenuItem key={option.value} role="menuitemradio" checked={option.value === value} label={option.label} hint={option.hint}
        trailing={option.value === value ? <Check aria-hidden="true" /> : undefined}
        onClick={() => { menu.close(); if (option.value !== value) onChange(option.value); }} />)}
    </MenuPanel>
  </>;
}
