import { useEffect, useRef, useState } from "react";
import { CircleAlert, CircleCheck, CircleHelp } from "lucide-react";
import { bridgeApi } from "../api";
import { BUILT_IN_HARNESSES, signInSummary } from "../acpRegistry";
import { friendlyError } from "../errors";
import type { AcpRegistryEntry, AcpSignInMethod } from "../protocol/generated/protocol";
import { useLatest } from "../useLatest";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "./ui/dialog";
import { HarnessMark } from "./harnessMarks";
import { ProviderLoginPane } from "./ProviderLoginPane";
import { SkeletonRegion, SkeletonText } from "@/components/ui/skeleton";

type Phase = "signing-in" | "checking" | "signed-in" | "failed" | "unconfirmed";
type Outcome = "signed-in" | "failed" | "unconfirmed";

// Vendor CLIs report a failed login in their own words before exiting. The
// exit itself carries no status, so this text is the only negative signal.
const FAILED_LOGIN = /\b(?:login|sign-?in|authentication|oauth)\b.{0,40}\b(?:failed|error|cancel+ed|denied|timed out)\b|^error:/im;

/** Whether a vendor CLI's own output says its login failed. */
export function loginOutputFailed(output: string): boolean {
  return FAILED_LOGIN.test(output);
}

/** Health's auth probe can lag a successful login (Claude reads it from the
 * Keychain), so only an explicit signed-out answer counts as a failure. A
 * provider that reports `unknown` after a clean exit is trusted; a manual
 * check while the vendor is running requires an explicit signed-in answer.
 * A health read that failed, or never mentioned the provider, proves nothing.
 * Health describes the own login only, so an account's sign-in is judged by
 * its CLI alone, the same way Settings judges it. */
export async function providerSignInOutcome(provider: string, output: string, vendorExited = true, account?: string): Promise<Outcome> {
  if (FAILED_LOGIN.test(output)) return "failed";
  if (account) return vendorExited ? "signed-in" : "unconfirmed";
  const health = await bridgeApi.health().catch(() => null);
  const state = health?.adapters.find(adapter => adapter.id === provider)?.authState;
  if (!state) return "unconfirmed";
  if (state === "signed_out") return "failed";
  return state === "signed_in" || vendorExited ? "signed-in" : "unconfirmed";
}

const REGISTRY_POLL_MS = 500;
/** How long a session check may take to begin after a terminal sign-in ends. */
const CHECK_START_READS = 4;
const CHECK_READS = 120;

async function registryEntry(agentId: string): Promise<AcpRegistryEntry | null> {
  return (await bridgeApi.acpRegistry()).agents.find(entry => entry.id === agentId) ?? null;
}

/** Whether an agent from the ACP Registry is signed in, which only the session
 * check Bridge runs after a sign-in can say: wait for that check to end. */
export async function registrySignInOutcome(agentId: string, terminalExited: boolean): Promise<Outcome> {
  for (let read = 0; read < CHECK_READS; read += 1) {
    const entry = await registryEntry(agentId).catch(() => null);
    if (!entry?.installed) return "unconfirmed";
    if (entry.installed.signedIn) return "signed-in";
    const busy = entry.operation?.running || entry.installed.checking;
    if (!busy && (!terminalExited || read >= CHECK_START_READS)) {
      const health = await bridgeApi.health().catch(() => null);
      return health?.adapters.find(adapter => adapter.id === agentId)?.authState === "signed_out" ? "failed" : "unconfirmed";
    }
    await new Promise(resolve => window.setTimeout(resolve, REGISTRY_POLL_MS));
  }
  return "unconfirmed";
}

/** The sign-in an agent from the ACP Registry offers: its own flow, which
 * opens a browser, or its login command in a terminal. */
function RegistrySignInPane({ agentId, label, onFinished, onExited, onClose }: {
  agentId: string;
  label: string;
  onFinished: () => void;
  onExited: (output: string) => void;
  onClose: () => void;
}) {
  const [entry, setEntry] = useState<AcpRegistryEntry | null | undefined>(undefined);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [terminal, setTerminal] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const finished = useLatest(onFinished);
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    const read = async () => {
      const next = await registryEntry(agentId).catch(() => undefined);
      if (!alive) return;
      if (next === undefined) { setEntry(current => current ?? null); return; }
      setEntry(next);
      if (!waiting || next?.operation?.running) return;
      alive = false;
      setWaiting(null);
      if (next?.operation?.error) setError(friendlyError(next.operation.error, `${label}'s sign-in didn't finish.`));
      else finished.current();
    };
    void read();
    void bridgeApi.onAdaptersChanged(() => void read()).then(stop => { if (alive) off = stop; else stop(); }).catch(() => undefined);
    const timer = waiting ? window.setInterval(() => void read(), REGISTRY_POLL_MS) : undefined;
    return () => { alive = false; off?.(); window.clearInterval(timer); };
  }, [agentId, label, waiting, finished]);

  const authenticate = async (method: AcpSignInMethod) => {
    setError(null);
    try {
      await bridgeApi.authenticateAcpAgent(agentId, method.id);
      setWaiting(method.id);
    } catch (reason) {
      setError(friendlyError(reason, `${label}'s sign-in could not be started.`));
    }
  };

  if (terminal) return <ProviderLoginPane bare provider={agentId} method={terminal} label={label} onClose={onClose} onExited={onExited} />;
  if (entry === undefined) return <SkeletonRegion label={`Loading ${label}'s sign-in options`}><SkeletonText lines={2} /></SkeletonRegion>;
  const methods = entry?.installed?.signInMethods ?? [];
  return <div className="space-y-3">
    <p className="text-ui leading-relaxed text-muted-foreground">
      {waiting
        ? "Finish signing in in your browser. This updates when you are done."
        : signInSummary(label, methods) ?? `${label} offers no sign-in here. Check it in Settings, Coding agents.`}
    </p>
    {error && <p role="alert" className="text-meta leading-relaxed text-destructive">{error}</p>}
    <div className="flex flex-wrap gap-2">
      {methods.filter(method => method.kind === "agent").map(method => <Button key={method.id} variant="outline" disabled={waiting !== null} loading={waiting === method.id} onClick={() => void authenticate(method)}>{method.name}</Button>)}
      {methods.filter(method => method.terminal).map(method => <Button key={`terminal-${method.id}`} variant="outline" disabled={waiting !== null} onClick={() => setTerminal(method.id)}>{`${method.name} in a terminal`}</Button>)}
    </div>
  </div>;
}

/** Sign-in raised by a failed turn. It confirms the result before closing so
 * the user knows the provider is reachable again, and offers the retry. */
export function ProviderSignInDialog({ provider, account, label, onRetry, onAuthChanged, onClose }: {
  /** A built-in provider, or the id of an agent installed from the ACP Registry. */
  provider: string | null;
  /** The extra account the failed chat runs on; absent for the own login. */
  account?: string;
  label: string;
  onRetry?: () => void;
  onAuthChanged: () => void;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<Phase>("signing-in");
  const [attempt, setAttempt] = useState(0);
  // A check still in flight when the dialog closes must not paint its
  // verdict onto the next sign-in.
  const runRef = useRef(0);
  const registryAgent = provider !== null && !BUILT_IN_HARNESSES.has(provider);
  const outputRef = useRef("");
  const vendorExitedRef = useRef(false);
  const close = () => { runRef.current += 1; setPhase("signing-in"); onClose(); };
  const check = (output: string, vendorExited: boolean) => {
    if (!provider) return;
    outputRef.current = output;
    vendorExitedRef.current = vendorExited;
    const run = ++runRef.current;
    setPhase("checking");
    const verdict = registryAgent && !loginOutputFailed(output)
      ? registrySignInOutcome(provider, vendorExited)
      : providerSignInOutcome(provider, output, vendorExited, account);
    void verdict.then(outcome => {
      onAuthChanged();
      if (runRef.current === run) setPhase(outcome);
    });
  };
  const retry = () => { close(); onRetry?.(); };
  return <Dialog open={provider !== null} onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className="max-w-md">
      <DialogHeader>
        <span className="grid size-10 place-items-center rounded-tile border border-border-card bg-background">
          {phase === "signed-in"
            ? <CircleCheck size={18} className="text-success" aria-hidden="true" />
            : phase === "failed"
              ? <CircleAlert size={18} className="text-destructive" aria-hidden="true" />
              : phase === "unconfirmed"
                ? <CircleHelp size={18} className="text-muted-foreground" aria-hidden="true" />
                : <HarnessMark harness={provider} size={18} />}
        </span>
        <DialogTitle className="mt-2">
          {phase === "signed-in" ? `Signed in to ${label}` : phase === "failed" ? "Sign-in didn't finish" : phase === "unconfirmed" ? "Couldn't confirm sign-in" : `Sign in to ${label}`}
        </DialogTitle>
        <DialogDescription>
          {phase === "signed-in"
            ? onRetry ? "You're all set. Send your message again to pick up where you left off." : "You're all set. Your next message will go through."
            : phase === "failed"
              ? `${label} still reports you're signed out. Your conversation is kept.`
              : phase === "unconfirmed"
                ? `Bridge couldn't read ${label}'s sign-in status. If you finished in the browser, check again.`
                : registryAgent
                  ? `${label} needs you to sign in. Your conversation is kept.`
                  : `Your ${label} session expired. Your conversation is kept; sign in to continue.`}
        </DialogDescription>
      </DialogHeader>
      {(phase === "signing-in" || phase === "checking") && provider && <DialogPanel scrollFade={false}>
        {phase === "checking"
          ? <SkeletonRegion label={`Checking your ${label} sign-in`}><SkeletonText lines={2} /></SkeletonRegion>
          : registryAgent
            ? <RegistrySignInPane key={attempt} agentId={provider} label={label} onFinished={() => check("", false)} onExited={output => check(output, true)} onClose={close} />
            : <ProviderLoginPane key={`${account ?? ""}:${attempt}`} bare provider={provider} account={account} label={label} onClose={close} onExited={output => check(output, true)} />}
      </DialogPanel>}
      <DialogFooter variant="bare">
        {phase === "signed-in"
          ? <>
            <Button variant="ghost" onClick={close}>{onRetry ? "Not now" : "Done"}</Button>
            {onRetry && <Button onClick={retry}>Retry message</Button>}
          </>
          : phase === "failed"
            ? <>
              <Button variant="ghost" onClick={close}>Close</Button>
              <Button onClick={() => { setAttempt(value => value + 1); setPhase("signing-in"); }}>Try again</Button>
            </>
            : phase === "unconfirmed"
              ? <>
                <Button variant="ghost" onClick={close}>Close</Button>
                <Button onClick={() => check(outputRef.current, vendorExitedRef.current)}>Check again</Button>
              </>
              : <>
                <Button variant="ghost" onClick={close}>Cancel</Button>
                {/* Nothing can confirm an account mid-flow; its CLI's exit does. */}
                {phase === "signing-in" && !account && <Button onClick={() => check("", false)}>Check sign-in</Button>}
              </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
