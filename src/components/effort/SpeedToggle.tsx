// The chat's speed, as the bolt beside the thinking level: standard, or a faster
// tier the selected model lists (Claude Code's fast mode, Codex's Fast and
// Ultrafast). One tier is on or off; several open a menu.

import { Check, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import type { SpeedTier } from "../../protocol/generated/protocol";
import { STANDARD_SPEED, speedTiersOf } from "../../composerModes";

export { STANDARD_SPEED, speedTiersOf };

export function SpeedToggle({ tiers, value, onChange, disabled }: {
  tiers: readonly SpeedTier[];
  /** The chat's speed. Null, `standard` or an id the model no longer lists
   *  all read as Standard. */
  value: string | null | undefined;
  onChange: (speed: string) => void;
  disabled?: boolean;
}) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 220, height: 40 * (tiers.length + 1) });
  if (tiers.length === 0) return null;
  const active = tiers.find(tier => tier.id === value);
  const bolt = <Zap aria-hidden="true" className={active ? "fill-current text-level" : undefined} />;
  if (tiers.length === 1) {
    const [tier] = tiers;
    return <Button
      variant="ghost" size="icon-compact" disabled={disabled} aria-pressed={!!active}
      aria-label={`${tier.label} speed`} tooltip={[tier.label, tier.description].filter(Boolean).join(". ")}
      onClick={() => onChange(active ? STANDARD_SPEED : tier.id)}
    >{bolt}</Button>;
  }
  const options = [{ id: STANDARD_SPEED, label: "Standard" }, ...tiers];
  const current = active?.id ?? STANDARD_SPEED;
  return <>
    <Button
      ref={menu.triggerRef} variant="ghost" size="icon-compact" disabled={disabled}
      aria-haspopup="menu" aria-expanded={menu.open} aria-label={`Speed: ${active?.label ?? "Standard"}`}
      tooltip={`Speed: ${active?.label ?? "Standard"}`} onClick={menu.toggle}
    >{bolt}</Button>
    <MenuPanel controller={menu} label="Speed">
      {options.map(option => <MenuItem
        key={option.id} role="menuitemradio" checked={option.id === current} label={option.label}
        leading={option.id === STANDARD_SPEED ? undefined : <Zap size={13} aria-hidden="true" />}
        trailing={option.id === current ? <Check size={13} aria-hidden="true" /> : undefined}
        onClick={() => { if (option.id !== current) onChange(option.id); menu.close(); }}
      />)}
    </MenuPanel>
  </>;
}
