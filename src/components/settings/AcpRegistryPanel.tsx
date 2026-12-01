// More agents: every coding agent in the ACP Registry, added as a Bridge
// harness with one click.
//
// The registry is third-party code from many vendors, so the panel says so,
// names each agent's license and source, and never installs anything without
// an explicit Add. Installs and sign-ins run in the background on the daemon;
// the panel re-reads the snapshot when adapters change and while one runs.

import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import type { AcpRegistryEntry, AcpRegistrySnapshot, AcpSignInMethod } from "../../protocol/generated/protocol";
import { bridgeApi } from "../../api";
import { errorMessage } from "../../errors";
import {
  distributionLabel, filterRegistryEntries, operationLabel, registryIconAllowed, registryNeedsRefresh,
  registryRowState,
} from "../../acpRegistry";
import { harnessLabel } from "../../utils";
import { useLatest } from "../../useLatest";
import { ProviderLoginPane } from "../ProviderLoginPane";
import { RegistryLogo } from "../harnessMarks";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { GhostButton, SettingsGroup, SettingsRow, StatusPill, TextButton } from "./kit";

/** While an install or sign-in runs, re-read on this beat in case an event is missed. */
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

export function AcpRegistryPanel({ onAgentsChanged }: {
  /** An agent was added, updated, removed or signed in: re-read harnesses. */
  onAgentsChanged?: () => void;
}) {
  const [snapshot, setSnapshot] = useState<AcpRegistrySnapshot | null>(null);
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = useLatest(onAgentsChanged);

  const load = useCallback(() => bridgeApi.acpRegistry().then(setSnapshot), []);
  const refresh = useCallback(() => {
    setRefreshing(true);
    setError(null);
    return bridgeApi.refreshAcpRegistry()
      .then(setSnapshot)
      .catch(value => setError(errorMessage(value)))
      .finally(() => setRefreshing(false));
  }, []);

  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    void bridgeApi.acpRegistry()
      .then(first => {
        if (!alive) return;
        setSnapshot(first);
        if (registryNeedsRefresh(first)) void refresh();
      })
      .catch(value => { if (alive) setError(errorMessage(value)); });
    void bridgeApi.onAdaptersChanged(() => { void load().catch(() => undefined); })
      .then(fn => { if (alive) off = fn; else fn(); });
    return () => { alive = false; off?.(); };
  }, [load, refresh]);

  const working = snapshot?.agents.some(entry => entry.operation?.running) ?? false;
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(() => { void load().catch(() => undefined); }, WORKING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [working, load]);

  const act = useCallback((work: Promise<AcpRegistrySnapshot>) => {
    setError(null);
    return work
      .then(next => { setSnapshot(next); changed.current?.(); })
      .catch(value => setError(errorMessage(value)));
  }, [changed]);

  const entries = useMemo(() => filterRegistryEntries(snapshot?.agents ?? [], query), [snapshot, query]);
  const updated = ago(snapshot?.fetchedAt);
  const note = snapshot?.stale
      ? `Offline copy${updated ? ` from ${updated}` : ""}`
      : updated ? `ACP Registry, updated ${updated}` : "ACP Registry";

  return <div className="space-y-3" data-testid="acp-registry-panel">
    <SettingsGroup
      label="More agents"
      anchor="codingAgents.registry"
      note={<span className="inline-flex items-center gap-2">
        <span data-testid="acp-registry-freshness">{note}</span>
        <Button size="icon-xs" variant="quiet" tooltip="Check the registry for new agents and versions" aria-label="Refresh the agent catalog" loading={refreshing} onClick={() => { void refresh(); }}>
          <RefreshCw size={13} aria-hidden="true" />
        </Button>
      </span>}
    >
      <SettingsRow
        label="Agents from the ACP Registry"
        description="Any coding agent that speaks the Agent Client Protocol runs in Bridge like a built-in one. These are third-party programs: check an agent's source and license before you add it."
        control={<InputGroup className="w-56">
          <InputGroupAddon><Search size={13} aria-hidden="true" /></InputGroupAddon>
          <InputGroupInput size="sm" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search agents" aria-label="Search agents" />
        </InputGroup>}
      />
      {error && <SettingsRow label={<span role="alert" className="text-destructive" data-testid="acp-registry-error">{error}</span>} />}
      {snapshot?.error && !refreshing && <SettingsRow label="Showing the last catalog Bridge saved" description={snapshot.error} />}
      {!snapshot && !error && <div className="p-3.5"><SkeletonRegion label="Loading agents"><SkeletonRows density="flush" rows={4} /></SkeletonRegion></div>}
      {snapshot && entries.length === 0 && <SettingsRow label={query ? `No agent matches "${query}"` : "The catalog is empty"} description={query ? undefined : "Refresh to load the ACP Registry."} />}
      {entries.map(entry => <RegistryRow
        key={entry.id}
        entry={entry}
        onInstall={() => act(bridgeApi.installAcpAgent(entry.id))}
        onUninstall={() => act(bridgeApi.uninstallAcpAgent(entry.id))}
        onAuthenticate={method => act(bridgeApi.authenticateAcpAgent(entry.id, method.id))}
        onSignedIn={() => { void load().catch(() => undefined); changed.current?.(); }}
      />)}
    </SettingsGroup>
  </div>;
}

function RegistryRow({ entry, onInstall, onUninstall, onAuthenticate, onSignedIn }: {
  entry: AcpRegistryEntry;
  onInstall: () => Promise<void>;
  onUninstall: () => Promise<void>;
  onAuthenticate: (method: AcpSignInMethod) => Promise<void>;
  onSignedIn: () => void;
}) {
  const state = registryRowState(entry);
  const [confirming, setConfirming] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const [pending, setPending] = useState(false);
  const run = (work: () => Promise<void>) => { setPending(true); void work().finally(() => setPending(false)); };
  const source = entry.repository ?? entry.website;
  const methods = entry.installed?.signInMethods ?? [];
  const failure = entry.operation && !entry.operation.running ? entry.operation.error : null;

  const control = (() => {
    switch (state) {
      case "built_in":
        return <StatusPill>Built in as {harnessLabel(entry.builtIn)}</StatusPill>;
      case "working":
        return <span role="status" aria-live="polite" className="text-caption text-muted-foreground motion-safe:animate-pulse" data-testid={`acp-working-${entry.id}`}>
          {operationLabel(entry.operation?.kind ?? "install")}…
        </span>;
      case "unsupported":
        return <StatusPill>Not available on this computer</StatusPill>;
      case "available":
        return <GhostButton busy={pending} onClick={() => run(onInstall)} ariaLabel={`Add ${entry.name}`}>Add</GhostButton>;
      case "update":
      case "installed":
        return <>
          {state === "update" && <GhostButton busy={pending} onClick={() => run(onInstall)} ariaLabel={`Update ${entry.name} to ${entry.version}`}>Update to {entry.version}</GhostButton>}
          <TextButton tone="destructive" disabled={pending} onClick={() => setConfirming(true)} ariaLabel={`Remove ${entry.name}`}>Remove</TextButton>
        </>;
    }
  })();

  return <div data-testid={`acp-entry-${entry.id}`} data-state={state}>
    <SettingsRow
      lead={<RegistryLogo icon={registryIconAllowed(entry.icon) ? entry.icon : undefined} size={16} />}
      label={<span className="inline-flex flex-wrap items-center gap-2">
        {entry.name}
        {entry.delisted && <StatusPill tone="warning">No longer listed</StatusPill>}
      </span>}
      description={<>
        {entry.description}
        <span className="mt-0.5 block truncate text-caption">{metaLine(entry)}
          {source && <> · <a href={source} target="_blank" rel="noreferrer" className="underline decoration-border underline-offset-2 hover:text-foreground">Source</a></>}
        </span>
      </>}
      control={control}
    />
    {confirming && <SettingsRow
      label={`Remove ${entry.name}?`}
      description="Bridge deletes its copy of the agent. Your chats with it keep their history, and the agent's own sign-in and settings stay where it keeps them."
      control={<>
        <Button variant="outline" size="xs" onClick={() => setConfirming(false)}>Keep it</Button>
        <TextButton tone="destructive" onClick={() => { setConfirming(false); run(onUninstall); }}>Remove</TextButton>
      </>}
    />}
    {entry.installed && state !== "working" && methods.length > 0 && <SettingsRow
      label="Sign in"
      description={methods.some(method => method.kind === "env_var")
        ? `Or set ${methods.flatMap(method => method.variables ?? []).join(" or ")} in your environment and restart Bridge.`
        : `Signs in with ${entry.name}'s own flow. Bridge never sees the credential.`}
      control={<>
        {methods.filter(method => method.kind === "agent").map(method => <GhostButton key={method.id} disabled={pending} onClick={() => run(() => onAuthenticate(method))}>{method.name}</GhostButton>)}
        {methods.some(method => method.terminal) && <TextButton disabled={terminal} onClick={() => setTerminal(true)}>Sign in in a terminal</TextButton>}
      </>}
    />}
    {terminal && <div className="px-3.5 pb-3">
      <ProviderLoginPane provider={entry.id} label={entry.name} onClose={() => { setTerminal(false); onSignedIn(); }} />
    </div>}
    {failure && <SettingsRow label={<span role="alert" className="text-destructive" data-testid={`acp-failure-${entry.id}`}>{failure}</span>} />}
  </div>;
}
