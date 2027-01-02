import { Laptop, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MoreMenu } from "@/components/ui/more-menu";
import { SkeletonRows } from "@/components/ui/skeleton";
import { THIS_COMPUTER } from "../../machines";
import { useMachines } from "../useMachines";
import { SettingsGroup, SettingsPage, SettingsRow } from "./kit";
import { PAGES } from "./sections";

const InUse = () => <span className="text-meta text-foreground/65">In use</span>;

/** The machines Bridge can work on. Everything on screen belongs to the one in
 *  use, so choosing another starts the window afresh. */
export function MachinesPage() {
  const { state, active, connect, add, reinstall, forget, leave, dialog } = useMachines();
  return <SettingsPage title={PAGES.machines.label} description={PAGES.machines.description}
    action={state && <Button variant="outline" onClick={add}><Plus aria-hidden="true" />Add a machine</Button>}>
    {state === undefined ? <SkeletonRows label="Loading machines" rows={2} lead="icon" trailing /> : <SettingsGroup anchor="machines">
      <SettingsRow lead={<Laptop size={16} strokeWidth={1.6} aria-hidden="true" />} label={THIS_COMPUTER}
        description={state ? undefined : "Bridge is running without its background service, so this window cannot change machines."}
        control={active ? <Button variant="outline" aria-label={`Use ${THIS_COMPUTER}`} onClick={leave}>Use</Button> : <InUse />} />
      {state?.machines.map(machine => {
        const inUse = machine.id === active?.id;
        return <SettingsRow key={machine.id} lead={<Server size={16} strokeWidth={1.6} aria-hidden="true" />} label={machine.name} description={machine.address} mono
          control={<>
            {inUse ? <InUse /> : <Button variant="outline" aria-label={`Use ${machine.name}`} onClick={() => connect(machine)}>Use</Button>}
            <MoreMenu label={`More for ${machine.name}`} actions={[
              inUse && { label: "Reinstall its server", icon: RefreshCw, onSelect: () => reinstall(machine) },
              { label: `Forget ${machine.name}`, icon: Trash2, destructive: true, onSelect: () => forget(machine) },
            ]} />
          </>} />;
      })}
    </SettingsGroup>}
    {dialog}
  </SettingsPage>;
}
