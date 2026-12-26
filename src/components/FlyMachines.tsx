import { useEffect, useState, type ReactNode } from "react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup } from "@/components/ui/radio-group";
import { RowButton } from "@/components/ui/row";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { openExternalUrl } from "../externalLinks";
import { FLY_REGIONS, FLY_SIZES, flyHourly, flyRegionLabel, flySizeLabel, nearestFlyRegion } from "../flyPrices";
import {
  createFlyMachine, deleteFlyMachine, flyAccount, flySignIn, flySignOut, flyStates, machineFailure, stopFlyMachine,
  type Attempt, type FlySize, type FlyState, type Machine, type MachinesState,
} from "../machines";

const TOKENS_URL = "https://fly.io/dashboard/personal/tokens";

type View =
  | { kind: "checking" }
  | { kind: "signIn" }
  /** The list, or the form for the first machine when there is none. */
  | { kind: "home" }
  | { kind: "new" }
  | { kind: "making"; progress: string; attempt: Attempt<Machine> }
  | { kind: "confirm"; act: "stop" | "delete"; machine: Machine };

export function flyStateLabel(state: FlyState | undefined): string {
  switch (state?.state) {
    case undefined: return "Checking";
    case null: return "Unknown";
    case "started": return "On";
    case "stopped":
    case "suspended": return "Off";
    case "gone":
    case "destroyed": return "No longer on Fly.io";
    default: return "Changing";
  }
}

/** The machines Bridge made on the person's Fly.io account, inside a dialog. */
export function FlyMachines({ machines, onOpen, onMade, onDeleted, onFailed, onClose }: {
  machines: Machine[];
  onOpen: (machine: Machine) => void;
  onMade: (machine: Machine) => void;
  onDeleted: (state: MachinesState) => void;
  /** Making one failed, which can leave it in the list. */
  onFailed: () => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<View>({ kind: "checking" });
  const [org, setOrg] = useState<string | null>(null);
  const [states, setStates] = useState<FlyState[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const listed = view.kind === "home" && machines.length > 0;

  useEffect(() => {
    let live = true;
    flyAccount().then(
      found => { if (live) { setOrg(found); setView({ kind: found ? "home" : "signIn" }); } },
      reason => { if (live) { setError(machineFailure(reason).text); setView({ kind: "signIn" }); } },
    );
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (!listed) return;
    let live = true;
    flyStates().then(found => { if (live) setStates(found); }, reason => { if (live) setError(machineFailure(reason).text); });
    return () => { live = false; };
  }, [listed]);
  // A closed dialog must not leave a machine being made that nobody waits for.
  const attempt = view.kind === "making" ? view.attempt : null;
  useEffect(() => () => attempt?.cancel(), [attempt]);

  const go = (next: View) => { setError(""); setView(next); };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (reason) {
      setError(machineFailure(reason).text);
    } finally {
      setBusy(false);
    }
  };
  const make = (wish: { name: string; region: string; size: FlySize }) => {
    const mine = createFlyMachine(wish, progress => setView(now => now.kind === "making" && now.attempt === mine ? { ...now, progress } : now));
    mine.done.then(onMade, reason => {
      const { text } = machineFailure(reason);
      setError(text === "Cancelled." ? "" : text);
      setView({ kind: "new" });
      onFailed();
    });
    go({ kind: "making", progress: "Making the machine on Fly.io", attempt: mine });
  };
  const signOut = <Button type="button" variant="ghost" className="mr-auto" disabled={busy} onClick={() => void run(async () => { await flySignOut(); setOrg(null); setView({ kind: "signIn" }); })}>Sign out</Button>;
  const problem = error && <p role="alert" className="select-text text-caption text-destructive">{error}</p>;

  if (view.kind === "checking") return <DialogHeader><DialogTitle>Fly.io machines</DialogTitle><DialogDescription>Checking your account…</DialogDescription></DialogHeader>;

  if (view.kind === "signIn") {
    return <SignIn busy={busy} problem={problem} onCancel={onClose}
      onSubmit={token => void run(async () => { setOrg(await flySignIn(token)); setView({ kind: "home" }); })} />;
  }

  if (view.kind === "new" || (view.kind === "home" && !listed)) {
    return <NewMachine problem={problem} aside={machines.length === 0 && signOut} onBack={machines.length > 0 ? () => go({ kind: "home" }) : onClose} onSubmit={make} />;
  }

  if (view.kind === "making") {
    return (
      <>
        <DialogHeader>
          <DialogTitle>New Fly.io machine</DialogTitle>
          <DialogDescription aria-live="polite">{view.progress}…</DialogDescription>
        </DialogHeader>
        <DialogFooter variant="bare"><Button variant="ghost" onClick={() => { view.attempt.cancel(); go({ ...view, progress: "Cancelling" }); }}>Cancel</Button></DialogFooter>
      </>
    );
  }

  if (view.kind === "confirm") {
    const { machine } = view;
    const stop = view.act === "stop";
    return (
      <>
        <DialogHeader>
          <DialogTitle>{stop ? `Turn off ${machine.name}?` : `Delete ${machine.name}?`}</DialogTitle>
          <DialogDescription>
            {stop
              ? "Agents working there will stop. Files stay, and you pay only for the disk. Open it to turn it on again."
              : "This erases its projects, chats and sign-ins for good. Push any work you want to keep first."}
          </DialogDescription>
        </DialogHeader>
        {problem && <DialogPanel>{problem}</DialogPanel>}
        <DialogFooter variant="bare">
          <Button variant="ghost" disabled={busy} onClick={() => go({ kind: "home" })}>Cancel</Button>
          <Button variant={stop ? "default" : "destructive"} loading={busy} onClick={() => void run(async () => {
            if (stop) {
              await stopFlyMachine(machine.id);
              setView({ kind: "home" });
            } else {
              onDeleted(await deleteFlyMachine(machine.id));
              setView({ kind: "home" });
            }
          })}>{stop ? "Turn off" : "Delete machine"}</Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Fly.io machines</DialogTitle>
        <DialogDescription>In your organization {org}. Fly.io bills you while a machine is on.</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ul className="grid gap-4">
          {machines.map(machine => {
            const state = states.find(found => found.id === machine.id);
            return (
              <li key={machine.id} className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-ui font-medium">{machine.name}</p>
                  <p className="truncate text-caption text-muted-foreground">
                    {flyStateLabel(state)}{machine.fly && ` · ${flyRegionLabel(machine.fly.region)} · ${flySizeLabel(machine.fly.size)}`}
                  </p>
                  {state?.problem && <p className="text-caption text-destructive">{state.problem}</p>}
                </div>
                <Button size="compact" variant="ghost" onClick={() => go({ kind: "confirm", act: "delete", machine })}>Delete</Button>
                {state?.state === "started" && <Button size="compact" variant="ghost" onClick={() => go({ kind: "confirm", act: "stop", machine })}>Turn off</Button>}
                <Button size="compact" variant="outline" onClick={() => onOpen(machine)}>Open</Button>
              </li>
            );
          })}
        </ul>
        {problem}
      </DialogPanel>
      <DialogFooter variant="bare">
        {signOut}
        <Button onClick={() => go({ kind: "new" })}>New machine</Button>
      </DialogFooter>
    </>
  );
}

function SignIn({ busy, problem, onSubmit, onCancel }: { busy: boolean; problem: ReactNode; onSubmit: (token: string) => void; onCancel: () => void }) {
  const [token, setToken] = useState("");
  return (
    <form className="contents" onSubmit={event => { event.preventDefault(); onSubmit(token); }}>
      <DialogHeader>
        <DialogTitle>Sign in to Fly.io</DialogTitle>
        <DialogDescription>Bridge can make machines on your own Fly.io account. Fly.io bills you for them.</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-1.5">
          <Label htmlFor="fly-token">Organization token</Label>
          <Input id="fly-token" type="password" mono autoFocus autoComplete="off" placeholder="FlyV1 …" value={token} aria-invalid={!!problem} onChange={event => setToken(event.target.value)} />
          {problem}
          <p className="text-caption text-muted-foreground">
            Make one on <Button type="button" variant="link" size="inline" onClick={() => void openExternalUrl(TOKENS_URL)}>your Fly.io dashboard</Button>, or with <code className="font-mono">fly tokens create org</code>. It is kept in your Keychain.
          </p>
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button type="submit" loading={busy} disabled={!token.trim()}>Sign in</Button>
      </DialogFooter>
    </form>
  );
}

function NewMachine({ problem, aside, onSubmit, onBack }: { problem: ReactNode; aside: ReactNode; onSubmit: (wish: { name: string; region: string; size: FlySize }) => void; onBack: () => void }) {
  const [name, setName] = useState("");
  const [region, setRegion] = useState(nearestFlyRegion);
  const [size, setSize] = useState<FlySize>("medium");
  const usual = `Fly.io ${flyRegionLabel(region).split(",")[0]}`;
  return (
    <form className="contents" onSubmit={event => { event.preventDefault(); onSubmit({ name: name.trim() || usual, region, size }); }}>
      <DialogHeader>
        <DialogTitle>New Fly.io machine</DialogTitle>
        <DialogDescription>It stays on, and Fly.io bills you, until you turn it off or delete it.</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="fly-region">Region</Label>
            <Select value={region} onValueChange={next => { if (next) setRegion(next); }} items={FLY_REGIONS.map(known => ({ value: known.id, label: known.label }))}>
              <SelectTrigger id="fly-region"><SelectValue /></SelectTrigger>
              <SelectPopup>{FLY_REGIONS.map(known => <SelectItem key={known.id} value={known.id}>{known.label}</SelectItem>)}</SelectPopup>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <p id="fly-size" className="text-ui font-medium">Size</p>
            <RadioGroup aria-labelledby="fly-size" value={size} onValueChange={next => setSize(next as FlySize)}>
              <div className="grid gap-1.5">
                {FLY_SIZES.map(known => (
                  <RadioPrimitive.Root key={known.id} value={known.id} nativeButton render={<RowButton tone="choice" />}>
                    <span className="min-w-0 flex-1 truncate">{flySizeLabel(known.id)}</span>
                    <span className="text-caption text-muted-foreground">about {flyHourly(known.id, region)} an hour</span>
                  </RadioPrimitive.Root>
                ))}
              </div>
            </RadioGroup>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="fly-name">Name (optional)</Label>
            <Input id="fly-name" placeholder={usual} value={name} onChange={event => setName(event.target.value)} />
          </div>
          <p className="text-caption text-muted-foreground">
            Its disk starts at 5 GB, about $0.75 a month, and grows as it fills. Agents there can use the internet, install anything, and use any account you sign in to on it.
          </p>
          {problem}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        {aside}
        <Button type="button" variant="ghost" onClick={onBack}>Cancel</Button>
        <Button type="submit">Create</Button>
      </DialogFooter>
    </form>
  );
}
