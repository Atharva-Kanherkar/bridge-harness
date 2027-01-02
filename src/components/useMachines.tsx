import { useEffect, useState } from "react";
import { Check, Server } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RowButton } from "@/components/ui/row";
import {
  THIS_COMPUTER, addMachine, connectMachine, forgetMachine, machineFailure, readMachines, readSshHosts, showThisComputer,
  type Connecting, type Machine, type MachineFailure, type MachinesState, type SshHost,
} from "../machines";

type Step =
  | { kind: "add"; error?: string }
  | { kind: "connecting"; machine: Machine; progress: string; attempt: Connecting }
  | { kind: "failed"; machine: Machine; failure: MachineFailure }
  | { kind: "replace"; machine: Machine }
  | { kind: "problem"; title: string; text: string };

/** Hosts matching what is typed. A picked host keeps the whole list, so the
 *  other choices stay. */
function matching(hosts: SshHost[], typed: string): SshHost[] {
  const query = typed.trim().toLowerCase();
  if (!query || hosts.some(host => host.name === typed.trim())) return hosts;
  return hosts.filter(host => host.name.toLowerCase().includes(query) || host.hostName?.toLowerCase().includes(query));
}

function SshHosts({ address, onPick }: { address: string; onPick: (name: string) => void }) {
  const [hosts, setHosts] = useState<SshHost[]>([]);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let live = true;
    readSshHosts().then(found => { if (live) setHosts(found); }, error => { if (live) setFailure(machineFailure(error).text); });
    return () => { live = false; };
  }, []);

  if (failure) return <p className="text-caption text-muted-foreground">Could not read your SSH config: {failure}</p>;
  const shown = matching(hosts, address);
  if (shown.length === 0) return null;
  return (
    <div className="grid gap-1">
      <p id="ssh-hosts" className="text-caption text-muted-foreground">From your SSH config</p>
      <ul aria-labelledby="ssh-hosts" className="-mx-1.5 max-h-38.5 overflow-y-auto">
        {shown.map(host => {
          const picked = host.name === address.trim();
          return (
            <li key={host.name}>
              <RowButton size="sm" active={picked} aria-pressed={picked} onClick={() => onPick(host.name)}>
                {picked ? <Check size={13} aria-hidden="true" className="shrink-0" /> : <Server size={13} strokeWidth={1.6} aria-hidden="true" className="shrink-0" />}
                <span className="min-w-0 truncate font-mono">{host.name}</span>
                {host.hostName && <span className="ml-auto min-w-0 truncate pl-2 text-muted-foreground">{host.hostName}</span>}
              </RowButton>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The machines this window can show, what can be done with them, and the
 *  dialog that does it. Settings and the machine menu share it. */
export function useMachines() {
  /** Undefined until it is read, null where this window cannot change machines. */
  const [state, setState] = useState<MachinesState | null>();
  const [step, setStep] = useState<Step | null>(null);
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");

  useEffect(() => {
    let live = true;
    void readMachines().then(next => { if (live) setState(next); });
    return () => { live = false; };
  }, []);
  // Once the dialog is closed, about something else or gone, its connection
  // must not change the window later.
  const attempt = step?.kind === "connecting" ? step.attempt : null;
  useEffect(() => () => attempt?.cancel(), [attempt]);

  const connect = (machine: Machine, replaceServer = false) => {
    /** What an older attempt says is not shown. */
    const say = (next: (now: Extract<Step, { kind: "connecting" }>) => Step) =>
      setStep(now => now?.kind === "connecting" && now.attempt === mine ? next(now) : now);
    const mine = connectMachine(machine, replaceServer, progress => say(now => ({ ...now, progress })));
    mine.done.catch(error => say(() => ({ kind: "failed", machine, failure: machineFailure(error) })));
    setStep({ kind: "connecting", machine, progress: `Connecting to ${machine.name}`, attempt: mine });
  };
  const add = async () => {
    try {
      const machine = await addMachine(address, name);
      setState(now => now && { ...now, machines: [...now.machines.filter(known => known.id !== machine.id), machine] });
      setAddress("");
      setName("");
      connect(machine);
    } catch (error) {
      setStep({ kind: "add", error: machineFailure(error).text });
    }
  };
  const forget = async (machine: Machine) => {
    setStep(null);
    try {
      setState(await forgetMachine(machine.id));
    } catch (error) {
      setStep({ kind: "problem", title: `Could not forget ${machine.name}`, text: machineFailure(error).text });
    }
  };
  const leave = async () => {
    try {
      await showThisComputer();
    } catch (error) {
      setStep({ kind: "problem", title: `Could not go back to ${THIS_COMPUTER}`, text: machineFailure(error).text });
    }
  };
  const close = () => setStep(null);

  const dialog = (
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
                  <SshHosts address={address} onPick={setAddress} />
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
                ? <Button onClick={() => setStep({ kind: "replace", machine: step.machine })}>Update its server</Button>
                : <Button onClick={() => connect(step.machine)}>Try again</Button>}
            </DialogFooter>
          </>
        )}
        {step?.kind === "replace" && (
          <>
            <DialogHeader>
              <DialogTitle>Replace the server on {step.machine.name}?</DialogTitle>
              <DialogDescription>Agents working there now will stop. Chats and files stay.</DialogDescription>
            </DialogHeader>
            <DialogFooter variant="bare">
              <Button variant="ghost" onClick={close}>Not now</Button>
              <Button onClick={() => connect(step.machine, true)}>Stop work and replace</Button>
            </DialogFooter>
          </>
        )}
        {step?.kind === "problem" && (
          <>
            <DialogHeader>
              <DialogTitle>{step.title}</DialogTitle>
              <DialogDescription role="alert" className="select-text">{step.text}</DialogDescription>
            </DialogHeader>
            <DialogFooter variant="bare"><Button onClick={close}>Close</Button></DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );

  return {
    state,
    active: state?.machines.find(machine => machine.id === state.active) ?? null,
    connect: (machine: Machine) => connect(machine),
    add: () => setStep({ kind: "add" }),
    reinstall: (machine: Machine) => setStep({ kind: "replace", machine }),
    forget: (machine: Machine) => void forget(machine),
    leave: () => void leave(),
    dialog,
  };
}
