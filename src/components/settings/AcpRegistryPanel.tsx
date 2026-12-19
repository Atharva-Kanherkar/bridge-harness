// More agents: coding agents from other makers, added as a Bridge harness
// with one click. Bridge reads them from the ACP Registry, but the person
// never has to know that word.
//
// These are third-party programs, so the panel says so, names each agent's
// license and source, and never adds one without an explicit Add. Once added,
// Bridge keeps it at the version its maker lists, in the background, so there
// is no Update button. Installs, sign-ins and catalog refreshes all run on the
// daemon; the panel re-reads the snapshot when adapters change and while one
// runs, and only ever shows the newest answer it got.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import type { AcpRegistryEntry, AcpRegistrySnapshot, AcpSignInMethod } from "../../protocol/generated/protocol";
import type { Harness, HarnessConfig } from "../../types";
import { bridgeApi } from "../../api";
import { errorMessage, friendlyError } from "../../errors";
import {
  busyLabel, distributionLabel, filterRegistryEntries, operationLabel, registryIconAllowed, registryNeedsRefresh,
  registryRowState, safeSourceUrl, signInSummary,
} from "../../acpRegistry";
import { accountsOf, envVarAccountProvider, type ProviderAccount } from "../../providerAccounts";
import { harnessLabel } from "../../utils";
import { useLatest } from "../../useLatest";
import { ProviderLoginPane } from "../ProviderLoginPane";
import { RegistryLogo } from "../harnessMarks";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Skeleton, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { GhostButton, SettingsGroup, SettingsRow, StatusPill, TextButton } from "./kit";
import { WarmStartSetting } from "./WarmStartSetting";
import { ProviderAccountsSettings } from "./ProviderAccountsSettings";

function firstEnvVar(methods: readonly AcpSignInMethod[]): string | null {
  for (const method of methods) {
    if (method.kind !== "env_var" || !method.variables) continue;
    const found = method.variables.map(name => name.trim()).find(Boolean);
    if (found) return found;
  }
  return null;
}

/** While an install, sign-in or refresh runs, re-read on this beat in case an event is missed. */
const WORKING_POLL_MS = 2_500;

function ago(iso: string | null | undefined, now = Date.now()): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function metaLine(entry: AcpRegistryEntry): string {
  const parts = [
    entry.installed ? `${entry.installed.version} installed` : entry.version,
    entry.license && entry.license !== "proprietary" ? entry.license : entry.license ? "Proprietary license" : "",
    entry.installMethod ? distributionLabel(entry.installMethod) : "",
    entry.authors.length > 0 ? `by ${entry.authors.slice(0, 2).join(", ")}` : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

export function AcpRegistryPanel({ onAgentsChanged, harnesses, onSaveHarness, onError }: {
  /** An agent was added, updated, removed or signed in: re-read harnesses. */
  onAgentsChanged?: () => void;
  harnesses?: readonly HarnessConfig[];
  onSaveHarness?: (next: HarnessConfig) => Promise<void>;
  onError?: (message: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<AcpRegistrySnapshot | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const changed = useLatest(onAgentsChanged);
  // Every request takes a number when it starts. An answer older than one
  // already shown is dropped, so a slow refresh can never paint over the
  // result of the install that finished after it; nothing lands after unmount.
  const issued = useRef(0);
  const shown = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const request = useCallback((work: () => Promise<AcpRegistrySnapshot>) => {
    const ticket = ++issued.current;
    return work().then(next => {
      if (!mounted.current || ticket < shown.current) return null;
      shown.current = ticket;
      setSnapshot(next);
      return next;
    });
  }, []);

  const load = useCallback(() => request(() => bridgeApi.acpRegistry()), [request]);
  const refresh = useCallback(() => {
    setError(null);
    return request(() => bridgeApi.refreshAcpRegistry())
      .catch(value => { if (mounted.current) setError(errorMessage(value)); });
  }, [request]);

  useEffect(() => {
    let off: (() => void) | undefined;
    let active = true;
    void load()
      .then(first => { if (active && first && registryNeedsRefresh(first)) void refresh(); })
      .catch(value => { if (active) setError(errorMessage(value)); });
    void bridgeApi.onAdaptersChanged(() => { void load().catch(() => undefined); })
      .then(fn => { if (active) off = fn; else fn(); });
    return () => { active = false; off?.(); };
  }, [load, refresh]);

  const working = (snapshot?.refreshing ?? false)
    || (snapshot?.agents.some(entry => entry.operation?.running || entry.installed?.checking) ?? false);
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(() => { void load().catch(() => undefined); }, WORKING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [working, load]);

  const act = useCallback((work: () => Promise<AcpRegistrySnapshot>) => {
    setError(null);
    return request(work)
      .then(() => { changed.current?.(); })
      .catch(value => { if (mounted.current) setError(errorMessage(value)); });
  }, [request, changed]);

  const entries = useMemo(() => filterRegistryEntries(snapshot?.agents ?? [], query), [snapshot, query]);
  const updated = ago(snapshot?.fetchedAt);
  const note = snapshot?.stale
    ? `Offline copy${updated ? ` from ${updated}` : ""}`
    : updated ? `Checked ${updated}` : "";

  return <div className="space-y-3" data-testid="acp-registry-panel">
    <SettingsGroup
      label="More agents"
      anchor="codingAgents.registry"
      note={<span className="inline-flex items-center gap-2">
        <span data-testid="acp-registry-freshness">{note}</span>
        <Button size="icon" variant="ghost" tooltip="Check for new agents" aria-label="Refresh the agent catalog" loading={snapshot?.refreshing ?? false} onClick={() => { void refresh(); }}>
          <RefreshCw size={13} aria-hidden="true" />
        </Button>
      </span>}
    >
      <SettingsRow
        label="Add an agent"
        description="Agents from other makers run in Bridge like the built-in ones, and Bridge keeps them up to date. They are third-party programs: check an agent's source and license before you add it."
        control={<InputGroup className="w-56">
          <InputGroupAddon><Search size={13} aria-hidden="true" /></InputGroupAddon>
          <InputGroupInput size="sm" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search agents" aria-label="Search agents" />
        </InputGroup>}
      />
      {error && <SettingsRow label={<span role="alert" className="text-destructive" data-testid="acp-registry-error">{error}</span>} />}
      {snapshot?.error && !snapshot.refreshing && <SettingsRow label="Showing the last catalog Bridge saved" description={snapshot.error} />}
      {!snapshot && !error && <div className="p-3.5"><SkeletonRegion label="Loading agents"><SkeletonRows density="flush" rows={4} /></SkeletonRegion></div>}
      {snapshot && entries.length === 0 && !snapshot.refreshing && <SettingsRow label={query ? `No agent matches "${query}"` : "The catalog is empty"} description={query ? undefined : "Check again to load the list of agents."} />}
      {snapshot && entries.length === 0 && snapshot.refreshing && <div className="p-3.5"><SkeletonRegion label="Loading agents"><SkeletonRows density="flush" rows={4} /></SkeletonRegion></div>}
      {entries.map(entry => {
        const stored = harnesses?.find(item => item.id === entry.id);
        return <RegistryRow
          key={entry.id}
          entry={entry}
          accounts={accountsOf(stored)}
          onSaveAccounts={onSaveHarness ? async next => {
            const base: HarnessConfig = stored ?? ({
              id: entry.id as Harness,
              label: entry.name,
              enabled: true,
              defaultModel: null,
              effort: null,
              systemPrompt: "",
              advanced: {},
              isOverride: true,
            } as HarnessConfig);
            const { accounts: _previous, ...rest } = (base.advanced ?? {}) as Record<string, unknown>;
            try { await onSaveHarness({ ...base, advanced: next.length ? { ...rest, accounts: next } : rest }); }
            catch (caught) {
              const message = friendlyError(caught, `Couldn't save the ${entry.name} accounts.`);
              if (onError) onError(message);
              else setError(message);
              throw caught;
            }
          } : undefined}
          onInstall={() => act(() => bridgeApi.installAcpAgent(entry.id))}
          onUninstall={() => act(() => bridgeApi.uninstallAcpAgent(entry.id))}
          onAuthenticate={method => act(() => bridgeApi.authenticateAcpAgent(entry.id, method.id))}
          onSignedIn={() => { void load().catch(() => undefined); changed.current?.(); }}
        />;
      })}
    </SettingsGroup>
  </div>;
}

function RegistryRow({ entry, accounts, onSaveAccounts, onInstall, onUninstall, onAuthenticate, onSignedIn }: {
  entry: AcpRegistryEntry;
  accounts: ProviderAccount[];
  onSaveAccounts?: (next: ProviderAccount[]) => Promise<void>;
  onInstall: () => Promise<void>;
  onUninstall: () => Promise<void>;
  onAuthenticate: (method: AcpSignInMethod) => Promise<void>;
  onSignedIn: () => void;
}) {
  const state = registryRowState(entry);
  const [confirming, setConfirming] = useState(false);
  // The terminal sign-in method whose login pane is open, if any.
  const [terminal, setTerminal] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // Signed in already, and the person asked to sign in another way.
  const [changing, setChanging] = useState(false);
  const [showAccounts, setShowAccounts] = useState(false);
  // The method the person last chose, named while its sign-in runs.
  const [chosen, setChosen] = useState<string | null>(null);
  const run = (work: () => Promise<void>) => { setPending(true); void work().finally(() => setPending(false)); };
  // Any step that replaces or removes the install closes the login pane first;
  // the pane cancels its own login process when it goes.
  const replacing = (work: () => Promise<void>) => () => { setTerminal(null); setConfirming(false); setShowAccounts(false); run(work); };
  const source = safeSourceUrl(entry.repository ?? entry.website);
  const installed = entry.installed;
  const methods = installed?.signInMethods ?? [];
  const envVar = installed ? firstEnvVar(methods) : null;
  const operation = entry.operation;
  const failure = operation && !operation.running ? operation.error : null;
  const terminalMethod = terminal && installed && state !== "working"
    ? methods.find(method => method.id === terminal) ?? null
    : null;
  const signedIn = installed?.signedIn ?? false;
  const checking = installed?.checking ?? false;
  const signingIn = state === "working" && operation?.kind === "sign_in";
  // One wait at a time: the person finishing a sign-in, then Bridge reading
  // what the agent offers once it has.
  const wait = checking
    ? { label: signedIn ? `Refreshing ${entry.name}'s models` : `Loading ${entry.name}'s models`, description: `Checking the sign-in and reading the models and thinking levels ${entry.name} offers.` }
    : signingIn
      ? { label: "Waiting for you to finish signing in", description: `${chosen ? `${chosen}: complete` : "Complete"} it in the window ${entry.name} opened. Bridge never sees the credential.` }
      : null;

  const summary = installed ? signInSummary(entry.name, methods) : null;
  const showSignIn = !!summary && state !== "working" && !checking && (!signedIn || changing);

  const control = (() => {
    switch (state) {
      case "built_in":
        return <StatusPill>Built in as {harnessLabel(entry.builtIn)}</StatusPill>;
      case "working":
        // A wait is drawn on the control that started it, with its own label.
        return <>
          {/* A sign-in announces itself in its own row, with what to do next. */}
          {operation?.kind !== "sign_in" && <span className="sr-only" role="status" aria-live="polite">{operationLabel(operation?.kind ?? "install")} {entry.name}</span>}
          <GhostButton busy ariaLabel={`${busyLabel(entry, operation?.kind ?? "install")} ${entry.name}`}>{busyLabel(entry, operation?.kind ?? "install")}</GhostButton>
        </>;
      case "unsupported":
        return <StatusPill>Not available on this computer</StatusPill>;
      case "available":
        return <GhostButton busy={pending} onClick={() => run(onInstall)} ariaLabel={`Add ${entry.name}`}>Add</GhostButton>;
      case "broken":
      case "installed":
        return <>
          {state === "broken" && entry.installMethod && <GhostButton busy={pending} onClick={replacing(onInstall)} ariaLabel={`Reinstall ${entry.name}`}>Reinstall</GhostButton>}
          {envVar && onSaveAccounts && <TextButton disabled={pending} onClick={() => setShowAccounts(open => !open)} ariaLabel={`Manage accounts for ${entry.name}`}>Accounts{accounts.length > 0 ? ` (${accounts.length})` : ""}</TextButton>}
          {signedIn && summary && !checking && !changing && <TextButton disabled={pending} onClick={() => setChanging(true)} ariaLabel={`Change how ${entry.name} signs in`}>Change sign-in</TextButton>}
          <TextButton tone="destructive" disabled={pending} onClick={() => setConfirming(true)} ariaLabel={`Remove ${entry.name}`}>Remove</TextButton>
        </>;
    }
  })();

  return <div data-testid={`acp-entry-${entry.id}`} data-state={state}>
    <SettingsRow
      lead={<RegistryLogo harness={entry.id} icon={registryIconAllowed(entry.icon) ? entry.icon : undefined} size={16} />}
      label={<span className="inline-flex flex-wrap items-center gap-2">
        {entry.name}
        {entry.delisted && <StatusPill tone="warning">No longer listed</StatusPill>}
        {installed?.signedIn && <StatusPill tone="success">Signed in</StatusPill>}
      </span>}
      description={<>
        {entry.description}
        <span className="mt-0.5 block truncate text-meta">{metaLine(entry)}
          {source && <> · <a href={source} target="_blank" rel="noreferrer" className="underline decoration-border underline-offset-2 hover:text-foreground">Source</a></>}
        </span>
      </>}
      control={control}
    />
    {confirming && state !== "working" && <SettingsRow
      label={`Remove ${entry.name}?`}
      description="Bridge deletes its copy of the agent. Your chats with it keep their history, and the agent's own sign-in and settings stay where it keeps them."
      control={<>
        <Button variant="outline" onClick={() => setConfirming(false)}>Keep it</Button>
        <TextButton tone="destructive" onClick={replacing(onUninstall)}>Remove</TextButton>
      </>}
    />}
    {installed && state === "installed" && <WarmStartSetting agent={entry.id} name={entry.name} />}
    {installed?.problem && state !== "working" && <SettingsRow
      label={<span className="text-warning" data-testid={`acp-problem-${entry.id}`}>{installed.problem}</span>}
      description={entry.installMethod ? "Reinstall to download a fresh copy, or remove it." : "Remove it; its maker no longer offers a build for this computer."}
    />}
    {wait && <div data-testid={`acp-wait-${entry.id}`}><SettingsRow
      label={<span role="status" aria-live="polite">{wait.label}</span>}
      description={wait.description}
      control={<Skeleton className="h-2.5 w-24" />}
    /></div>}
    {showSignIn && <SettingsRow
      label={signedIn ? "Change sign-in" : "Sign in"}
      description={signedIn ? "Use another account or sign-in method." : summary}
      control={<>
        {methods.filter(method => method.kind === "agent").map(method => <GhostButton key={method.id} disabled={pending} onClick={() => { setChosen(method.name); setChanging(false); run(() => onAuthenticate(method)); }}>{method.name}</GhostButton>)}
        {methods.filter(method => method.terminal).map(method => <TextButton key={`terminal-${method.id}`} disabled={terminal !== null} onClick={() => setTerminal(method.id)} ariaLabel={`${method.name} in a terminal`}>
          {methods.filter(item => item.terminal).length > 1 ? `${method.name} in a terminal` : "Sign in in a terminal"}
        </TextButton>)}
        {signedIn && <TextButton onClick={() => setChanging(false)}>Cancel</TextButton>}
      </>}
    />}
    {terminalMethod && <div className="pb-4">
      <ProviderLoginPane provider={entry.id} method={terminalMethod.id} label={entry.name} onClose={() => { setTerminal(null); onSignedIn(); }} />
    </div>}
    {showAccounts && envVar && onSaveAccounts && state !== "working" && <div className="pb-4">
      <ProviderAccountsSettings
        harness={entry.id}
        label={entry.name}
        providerOverride={envVarAccountProvider(entry.name, envVar)}
        accounts={accounts}
        disabled={pending}
        onChange={onSaveAccounts}
      />
    </div>}
    {failure && <SettingsRow label={<span role="alert" className="text-destructive" data-testid={`acp-failure-${entry.id}`}>{failure}</span>} />}
  </div>;
}
