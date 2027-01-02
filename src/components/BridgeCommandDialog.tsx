import { useRef, useState } from "react";
import { Check, CircleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@/components/ui/dialog";
import { bridgeApi } from "../api";
import { agentNames, bridgeCommandFor, canAdd, type BridgeCommandAgent, type BridgeCommandOverview } from "../bridgeCommand";
import { friendlyError } from "../errors";
import { handoffLabel } from "../handoff";
import { HarnessMark } from "./harnessMarks";
import { CopyButton } from "./Markdown";

/**
 * Asked one time: add `/bridge` to the agents on this computer? Yes shows what
 * to type in each. Closing the dialog is a no, and Settings can change it.
 */
export function BridgeCommandDialog({ overview, onClose }: { overview: BridgeCommandOverview; onClose: () => void }) {
  const [added, setAdded] = useState<BridgeCommandOverview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const yes = useRef<HTMLButtonElement>(null);
  const agents = canAdd(overview.agents);
  const add = async () => {
    setBusy(true);
    setError("");
    try {
      setAdded(await bridgeApi.turnBridgeCommand(true));
    } catch (caught) {
      setError(friendlyError(caught, "Bridge couldn't add the command. Try again."));
    } finally {
      setBusy(false);
    }
  };
  // Closes even when the answer can't be saved. The cost is being asked at the next launch.
  const decline = () => {
    bridgeApi.declineBridgeCommand().catch(caught => console.warn("Bridge couldn't save the /bridge answer", caught));
    onClose();
  };
  if (added) return <Added overview={added} onClose={onClose} />;
  return <Dialog open onOpenChange={open => { if (!open && !busy) decline(); }}>
    <DialogContent showCloseButton={false} initialFocus={yes} data-testid="bridge-command-dialog">
      <DialogHeader centered>
        <Journey agents={agents} />
        <DialogTitle className="mt-3">Bring any chat into Bridge</DialogTitle>
        <DialogDescription>{invitation(agents)} That chat opens here, right where you left it.</DialogDescription>
      </DialogHeader>
      <DialogFooter className="flex-col items-stretch">
        {error && <p role="alert" className="text-center text-ui text-destructive">{error}</p>}
        <Button ref={yes} className="w-full" loading={busy} disabled={busy} onClick={() => void add()}>Yes, add {commands(agents)}</Button>
        <Button className="w-full" variant="ghost" disabled={busy} onClick={decline}>Not now</Button>
        <p className="text-center text-meta text-foreground/65">Adds a small file to {agentNames(agents)}. You can undo it in Settings, Coding agents.</p>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

const usesSlash = (agent: BridgeCommandAgent) => bridgeCommandFor(agent.id) === "/bridge";

function commands(agents: readonly BridgeCommandAgent[]): string {
  return agents.some(usesSlash) ? "/bridge" : "$bridge";
}

function invitation(agents: readonly BridgeCommandAgent[]): string {
  const slash = agents.filter(usesSlash);
  const dollar = agents.filter(agent => !usesSlash(agent));
  if (!slash.length) return `Type $bridge in ${agentNames(dollar)}.`;
  return `Type /bridge in ${agentNames(slash)}${dollar.length ? `, or $bridge in ${agentNames(dollar)}` : ""}.`;
}

/** A chat leaves a terminal and lands in Bridge. The words around it say the same. */
function Journey({ agents }: { agents: readonly BridgeCommandAgent[] }) {
  return <div aria-hidden="true" className="grid w-full grid-cols-2 gap-8 overflow-hidden py-1">
    <div className="flex h-32 flex-col rounded-card border border-foreground/12 bg-foreground/4 p-4">
      <span className="flex items-center gap-2">{agents.map(agent => <HarnessMark key={agent.id} harness={agent.id} size={16} />)}</span>
      <span className="mt-auto text-left font-mono text-ui text-foreground"><span className="text-foreground/50">❯ </span>{commands(agents)}</span>
    </div>
    <div className="flex h-32 flex-col rounded-card border border-foreground/20 p-4">
      <HarnessMark harness="bridge" size={16} />
      <div className="mt-3 flex flex-1 animate-chat-arrive flex-col justify-center gap-2 rounded-control bg-foreground p-3 shadow-float motion-reduce:animate-none">
        <span className="h-1.5 w-3/4 rounded-full bg-background/70" />
        <span className="h-1.5 w-1/2 rounded-full bg-background/40" />
      </div>
    </div>
  </div>;
}

function Added({ overview, onClose }: { overview: BridgeCommandOverview; onClose: () => void }) {
  const done = useRef<HTMLButtonElement>(null);
  const works = overview.agents.some(agent => agent.state === "installed");
  const codex = overview.agents.some(agent => agent.id === "codex" && agent.state === "installed");
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent showCloseButton={false} initialFocus={done} data-testid="bridge-command-added">
      <DialogHeader>
        <DialogTitle>{works ? "You're set" : "Bridge couldn't add the command"}</DialogTitle>
        <DialogDescription>{works ? "Next time you're in one of these, type:" : "Fix this, then turn it on in Settings, Coding agents."}</DialogDescription>
      </DialogHeader>
      <DialogPanel className="-mt-4">
        <ul className="divide-y divide-foreground/8">
          {overview.agents.map(agent => <li key={agent.id} className="flex min-h-12 items-center gap-3 py-2">
            <HarnessMark harness={agent.id} size={16} />
            <span className="min-w-0 flex-1">
              <span className="block text-ui font-medium text-foreground">{handoffLabel(agent.id)}</span>
              {agent.state === "blocked" && <span className="block text-meta text-foreground/65 wrap-anywhere">{agent.reason}</span>}
              {agent.id === "codex" && agent.state === "installed" && <span className="block text-meta text-foreground/65">One more step: when Codex next starts, it asks about a new hook. Choose Trust.</span>}
            </span>
            {agent.state === "installed"
              ? <>
                <code className="font-mono text-ui text-foreground">{bridgeCommandFor(agent.id)}</code>
                <CopyButton text={bridgeCommandFor(agent.id)} />
                <Check size={16} role="img" aria-label="Added" className="shrink-0 text-success" />
              </>
              : <CircleAlert size={16} role="img" aria-label="Not added" className="shrink-0 text-warning" />}
          </li>)}
        </ul>
        {works && <p className="mt-3 text-meta text-foreground/65">If {codex && overview.agents.length === 1 ? "Codex is" : "one of them is"} open now, restart it first.</p>}
      </DialogPanel>
      <DialogFooter><Button ref={done} onClick={onClose}>Done</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}
