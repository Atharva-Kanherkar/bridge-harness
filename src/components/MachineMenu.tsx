import { Check, ChevronsUpDown, Laptop, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { RowButton } from "@/components/ui/row";
import { THIS_COMPUTER } from "../machines";
import { useMachines } from "./useMachines";

const MENU_WIDTH = 220;
const MENU_ROW = 36;
/** The menu's padding, border and separator. */
const MENU_FRAME = 23;

/** Which machine this window works on, and the way to another one. Machines are
 *  set up in Settings, so with `awayOnly` it shows only while the window works
 *  on another machine than this computer. */
export function MachineMenu({ awayOnly = false }: { awayOnly?: boolean }) {
  const { state, active, connect, add, reinstall, forget, leave, dialog } = useMachines();
  const rows = (state?.machines.length ?? 0) + (active ? 4 : 2);
  const menu = useMenuPanel<HTMLButtonElement>({ width: MENU_WIDTH, height: rows * MENU_ROW + MENU_FRAME, beside: true });
  const pick = (act: () => void) => () => { menu.close(); act(); };
  if (!state || (awayOnly && !active)) return null;

  return (
    <>
      <RowButton ref={menu.triggerRef} size="lg" tone="muted" shape="card" onClick={menu.toggle} aria-haspopup="menu" aria-expanded={menu.open} aria-label={`Working on ${active?.name ?? THIS_COMPUTER}. Change machine`}>
        {/* As wide as the account picture below it, so both rows' text starts at the same place. */}
        <span className="flex w-6.5 shrink-0 justify-center">{active ? <Server size={16} strokeWidth={1.6} aria-hidden="true" /> : <Laptop size={16} strokeWidth={1.6} aria-hidden="true" />}</span>
        <span className="min-w-0 flex-1 truncate text-meta">{active?.name ?? THIS_COMPUTER}</span>
        <ChevronsUpDown size={12} strokeWidth={1.7} className="shrink-0" aria-hidden="true" />
      </RowButton>
      <MenuPanel controller={menu} label="Machines">
        <MenuItem role="menuitemradio" checked={!active} label={THIS_COMPUTER} leading={<Laptop size={13} aria-hidden="true" />} trailing={active ? undefined : <Check aria-hidden="true" />}
          onClick={pick(() => { if (active) leave(); })} />
        {state.machines.map(machine => (
          <MenuItem key={machine.id} role="menuitemradio" checked={machine.id === active?.id} label={machine.name} leading={<Server size={13} aria-hidden="true" />}
            trailing={machine.id === active?.id ? <Check aria-hidden="true" /> : undefined}
            onClick={pick(() => { if (machine.id !== active?.id) connect(machine); })} />
        ))}
        <MenuSeparator />
        <MenuItem label="Add a machine" leading={<Plus size={13} aria-hidden="true" />} onClick={pick(add)} />
        {active && <MenuItem label="Reinstall its server" leading={<RefreshCw size={13} aria-hidden="true" />} onClick={pick(() => reinstall(active))} />}
        {active && <MenuItem label={`Forget ${active.name}`} destructive leading={<Trash2 size={13} aria-hidden="true" />} onClick={pick(() => forget(active))} />}
      </MenuPanel>
      {dialog}
    </>
  );
}
