import { useEffect, useState } from "react";
import { Check, ChevronsUpDown, Laptop, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { RowButton } from "@/components/ui/row";
import {
  THIS_COMPUTER, addMachine, cancelConnecting, connectMachine, forgetMachine, machineFailure, onMachineProgress, readMachines, showThisComputer,
  type Machine, type MachineFailure, type MachinesState,
} from "../machines";

const MENU_WIDTH = 220;
const MENU_ROW = 28;

type Step =
  | { kind: "add"; error?: string }
  | { kind: "connecting"; machine: Machine; progress: string }
  | { kind: "failed"; machine: Machine; failure: MachineFailure }
  | { kind: "update"; machine: Machine };

/** Which machine this window works on, and the way to another one. */
export function MachineMenu() {
  const [state, setState] = useState<MachinesState | null>(null);
  const [step, setStep] = useState<Step | null>(null);
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  const rows = (state?.machines.length ?? 0) + 5;
  const menu = useMenuPanel<HTMLButtonElement>({ width: MENU_WIDTH, height: rows * MENU_ROW });

  useEffect(() => {
    let live = true;
    void readMachines().then(next => { if (live) setState(next); });
    return () => { live = false; };
  }, []);
  const connecting = step?.kind === "connecting";
  useEffect(() => {
    if (!connecting) return;
    const off = onMachineProgress(progress => setStep(now => now?.kind === "connecting" ? { ...now, progress } : now));
    return () => { void off.then(stop => stop()); };
  }, [connecting]);

  if (!state) return null;
  const active = state.machines.find(machine => machine.id === state.active) ?? null;

  const connect = async (machine: Machine, update = false) => {
    setStep({ kind: "connecting", machine, progress: `Connecting to ${machine.name}` });
    try {
      await connectMachine(machine, update);
    } catch (error) {
      // Cancel already closed the dialog; its own failure is not news.
      setStep(now => now?.kind === "connecting" ? { kind: "failed", machine, failure: machineFailure(error) } : now);
    }
  };
  const add = async () => {
    try {
      const machine = await addMachine(address, name);
      setState({ ...state, machines: [...state.machines.filter(known => known.id !== machine.id), machine] });
      setAddress("");
      setName("");
      await connect(machine);
    } catch (error) {
      setStep({ kind: "add", error: machineFailure(error).text });
    }
  };
  const forget = async (machine: Machine) => {
    setStep(null);
    setState(await forgetMachine(machine.id));
  };
  const close = () => {
    if (step?.kind === "connecting") void cancelConnecting();
    setStep(null);
  };
  const pick = (act: () => void) => () => { menu.close(); act(); };

  return (
    <>
      <RowButton ref={menu.triggerRef} tone="muted" shape="card" onClick={menu.toggle} aria-haspopup="menu" aria-expanded={menu.open} aria-label={`Working on ${active?.name ?? THIS_COMPUTER}. Change machine`}>
        {active ? <Server size={16} strokeWidth={1.6} aria-hidden="true" /> : <Laptop size={16} strokeWidth={1.6} aria-hidden="true" />}
        <span className="min-w-0 flex-1 truncate text-meta">{active?.name ?? THIS_COMPUTER}</span>
        <ChevronsUpDown size={12} strokeWidth={1.7} aria-hidden="true" />
      </RowButton>
      <MenuPanel controller={menu} label="Machines">
        <MenuItem role="menuitemradio" checked={!active} label={THIS_COMPUTER} leading={<Laptop size={13} aria-hidden="true" />} trailing={active ? undefined : <Check aria-hidden="true" />}
          onClick={pick(() => { if (active) void showThisComputer(); })} />
        {state.machines.map(machine => (
          <MenuItem key={machine.id} role="menuitemradio" checked={machine.id === active?.id} label={machine.name} leading={<Server size={13} aria-hidden="true" />}
            trailing={machine.id === active?.id ? <Check aria-hidden="true" /> : undefined}
            onClick={pick(() => { if (machine.id !== active?.id) void connect(machine); })} />
        ))}
        <MenuSeparator />
        <MenuItem label="Add a machine" leading={<Plus size={13} aria-hidden="true" />} onClick={pick(() => setStep({ kind: "add" }))} />
        {active && state.updateAvailable && (
          <MenuItem label="Update its server" leading={<RefreshCw size={13} aria-hidden="true" />} onClick={pick(() => setStep({ kind: "update", machine: active }))} />
        )}
        {active && <MenuItem label={`Forget ${active.name}`} destructive leading={<Trash2 size={13} aria-hidden="true" />} onClick={pick(() => void forget(active))} />}
      </MenuPanel>

      <Dialog open={step !== null} onOpenChange={open => { if (!open) close(); }}>
        <DialogContent className="max-w-md">
          {step?.kind === "add" && (
            <form className="contents" onSubmit={event => { event.preventDefault(); void add(); }}>
              <DialogHeader>
                <DialogTitle>Add a machine</DialogTitle>
                <DialogDescription>Any Linux machine you can reach with SSH. Bridge sets it up.</DialogDescription>
              </DialogHeader>
              <DialogPanel>
                <div className="grid gap-4">
                  <div className="grid gap-1.5">
                    <Label htmlFor="machine-address">Address</Label>
                    <Input id="machine-address" mono autoFocus autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="user@host" value={address}
                      aria-invalid={!!step.error} aria-describedby={step.error ? "machine-error" : undefined} onChange={event => setAddress(event.target.value)} />
                    {step.error && <p id="machine-error" role="alert" className="text-caption text-destructive">{step.error}</p>}
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="machine-name">Name (optional)</Label>
                    <Input id="machine-name" value={name} onChange={event => setName(event.target.value)} />
                  </div>
                  <p className="text-caption text-muted-foreground">Agents there can use the internet, and any account you sign in to on that machine.</p>
                </div>
              </DialogPanel>
              <DialogFooter variant="bare">
                <Button type="button" variant="ghost" onClick={close}>Cancel</Button>
                <Button type="submit" disabled={!address.trim()}>Connect</Button>
              </DialogFooter>
            </form>
          )}
          {step?.kind === "connecting" && (
            <>
              <DialogHeader>
                <DialogTitle>{step.machine.name}</DialogTitle>
                <DialogDescription aria-live="polite">{step.progress}…</DialogDescription>
              </DialogHeader>
              <DialogFooter variant="bare"><Button variant="ghost" onClick={close}>Cancel</Button></DialogFooter>
            </>
          )}
          {step?.kind === "failed" && (
            <>
              <DialogHeader>
                <DialogTitle>Could not connect to {step.machine.name}</DialogTitle>
                <DialogDescription role="alert" className="select-text">{step.failure.text}</DialogDescription>
              </DialogHeader>
              <DialogFooter variant="bare">
                <Button variant="ghost" onClick={() => void forget(step.machine)}>Forget machine</Button>
                {step.failure.needsUpdate
                  ? <Button onClick={() => setStep({ kind: "update", machine: step.machine })}>Update its server</Button>
                  : <Button onClick={() => void connect(step.machine)}>Try again</Button>}
              </DialogFooter>
            </>
          )}
          {step?.kind === "update" && (
            <>
              <DialogHeader>
                <DialogTitle>Update {step.machine.name}?</DialogTitle>
                <DialogDescription>Agents working there now will stop. Chats and files stay.</DialogDescription>
              </DialogHeader>
              <DialogFooter variant="bare">
                <Button variant="ghost" onClick={close}>Not now</Button>
                <Button onClick={() => void connect(step.machine, true)}>Stop work and update</Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
