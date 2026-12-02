import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { SkeletonRegion, SkeletonRows, SkeletonText } from "@/components/ui/skeleton";
import { ArrowLeft, ArrowRight, Bot, CheckCircle2, RefreshCw } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { agentCannotStart } from "../agentAvailability";
import { isCodexVersionError } from "../codexUpdate";
import type { AdapterDescriptor, ModelSetupState } from "../types";
import type { UsageProvider } from "../usage";
import { canInstallManagedAgent, onboardingAgentReady, onboardingChoices, type OnboardingAgent } from "../onboarding";
import { recommendedProfileDrafts } from "../modelProfiles";
import { sourceLine, useManagedAgents } from "./ManagedAgentsPanel";
import { HarnessMark } from "./harnessMarks";
import { ProviderLoginPane } from "./ProviderLoginPane";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";

const NOOP = () => undefined;
const LOGIN_AGENTS = new Set(["claude", "codex", "opencode", "cursor", "grok"]);
const SESSION_SETUP_AGENTS = new Set(["cursor", "grok"]);
type Stage = "choose" | "connect";

function installationLabel(agent: OnboardingAgent) {
  return agent.installationSourceUnknown
    ? agent.backing === "none" ? "Installation not confirmed" : "Installation found; source could not be checked"
    : sourceLine(agent);
}

async function checkedHealth(agentIds: string[]) {
  const health = await bridgeApi.refreshModelCatalogs();
  for (const id of agentIds.filter(id => SESSION_SETUP_AGENTS.has(id))) {
    const prepared = await bridgeApi.prepareAgentSetup(id);
    health.adapters = health.adapters.map(adapter => adapter.id === id ? prepared : adapter);
  }
  return health;
}

function AgentConnection({ agent, adapter, busy, error, loginOpen, onInstall, onRepair, onLogin, onCloseLogin, onRefresh, onUpdateCodex }: {
  agent: OnboardingAgent; adapter?: AdapterDescriptor; busy?: string; error?: string;
  loginOpen: boolean; onInstall: () => void; onRepair: () => void; onLogin: () => void;
  onCloseLogin: () => void; onRefresh: () => void; onUpdateCodex?: () => void;
}) {
  const missing = agent.backing === "none";
  const broken = agent.state === "repairable" || agent.state === "broken";
  const ready = onboardingAgentReady(agent, adapter);
  const supportedInstall = canInstallManagedAgent(agent);
  const supportsLogin = LOGIN_AGENTS.has(agent.agentId);
  // Installed but unable to start (Node.js too old, Codex too old): signing in
  // would not help, so the card says why and offers the repair instead. The
  // descriptor's kind decides: an agent that is only not ready (a signed-out
  // OpenCode has no models yet; Cursor and Grok report sign-in and
  // availability at once) still gets Sign in while it is signed out.
  const cannotStart = agentCannotStart(adapter);
  const reason = adapter?.unavailableReason ? friendlyError(adapter.unavailableReason, `${agent.label} cannot start on this computer.`) : undefined;
  const reasonLine = reason && <p className="break-words text-xs text-muted-foreground" data-testid="onboarding-agent-reason">{reason}</p>;
  const codexUpdate = onUpdateCodex && adapter?.unavailableReason && isCodexVersionError(adapter.unavailableReason);
  return <article className="u-glass-soft rounded-card border border-border-card p-4" data-testid={`onboarding-agent-${agent.agentId}`}>
    <div className="flex items-start gap-3">
      <span className="grid size-10 shrink-0 place-items-center rounded-tile border border-border bg-background"><HarnessMark harness={agent.agentId} size={18} /></span>
      <div className="min-w-0 flex-1"><h2 className="text-sm font-medium">{agent.label}</h2><p className="mt-1 break-words text-xs text-muted-foreground">{installationLabel(agent)}</p></div>
      {ready && <CheckCircle2 size={18} className="shrink-0 text-success" aria-label="Sign-in found" />}
    </div>
    <div className="mt-4 space-y-2 border-t border-border pt-3">
      {busy ? <SkeletonRegion label={busy}><SkeletonText lines={2} /></SkeletonRegion>
      : missing ? supportedInstall ? <><p className="text-xs text-muted-foreground">Bridge installs it and keeps it up to date.</p>{reasonLine}<Button variant="default" size="sm" onClick={onInstall}>Install with Bridge</Button></>
        : <><p className="text-xs text-warning">Bridge cannot install this agent on this computer. Install it using the vendor's instructions, then check again, or go back and choose another agent.</p>{reasonLine}</>
      : broken ? supportedInstall ? <>{reasonLine}<Button variant="outline" size="sm" onClick={onRepair}>Repair installation</Button></>
        : <><p className="text-xs text-warning">This installation needs attention. Repair it using the vendor's instructions, then check again.</p>{reasonLine}</>
      : cannotStart ? <>
        <p className="text-xs text-warning">{agent.label} is installed but cannot start yet. Fix the problem below, then check again.</p>
        {reasonLine}
        {codexUpdate && <Button variant="default" size="sm" onClick={onUpdateCodex}>Update Codex</Button>}
      </>
      : ready ? <p className="text-xs font-medium text-success">Sign-in found</p>
      : <>
        <p className="text-xs text-warning">{adapter?.authState === "signed_out" ? "Sign in to use this agent." : "Bridge cannot confirm sign-in yet. Sign in, then check again."}</p>
        {reasonLine}
        {supportsLogin ? <Button variant="default" size="sm" onClick={onLogin} disabled={loginOpen}>Sign in to {agent.label}</Button>
          : <p className="text-xs text-muted-foreground">Bridge cannot open this agent's sign-in flow. Use its own app or CLI, then check again.</p>}
      </>}
      {!busy && !missing && <Button variant="quiet" size="xs" onClick={onRefresh}>Check again</Button>}
      {agent.vendorMessage && <p className="text-xs text-warning">{agent.vendorMessage}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
    {loginOpen && <ProviderLoginPane provider={agent.agentId as UsageProvider | "grok"} label={agent.label} onClose={onCloseLogin} />}
  </article>;
}

export function ModelSetupWizard({ adapters, onComplete, onHealthChange = NOOP, onError, notice, onUpdateCodex }: {
  adapters: AdapterDescriptor[]; notice?: ReactNode; onComplete: (state: ModelSetupState) => void;
  onHealthChange?: () => void; onError: (message: string) => void;
  /** Opens the Codex update, for a Codex too old to start. */
  onUpdateCodex?: () => void;
}) {
  const [stage, setStage] = useState<Stage>("choose");
  const [selected, setSelected] = useState<string[]>([]);
  const [currentAdapters, setCurrentAdapters] = useState(adapters);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [login, setLogin] = useState<string | null>(null);
  const [useDetectedAgents, setUseDetectedAgents] = useState(false);
  const selection = useLatest({ selected, stage });
  const refreshGeneration = useRef(0);
  useResetOnChange([adapters], () => setCurrentAdapters(adapters));
  useEffect(() => () => { refreshGeneration.current += 1; }, []);
  const refresh = useCallback((requested?: string[]) => {
    const generation = ++refreshGeneration.current;
    setRefreshing(true);
    const ids = requested ?? (selection.current.stage === "connect" ? selection.current.selected : []);
    void checkedHealth(ids).then(health => {
      if (generation === refreshGeneration.current) { setCurrentAdapters(health.adapters); setError(undefined); onHealthChange(); }
    }).catch(async cause => {
      // Failed ACP checks invalidate native auth/catalog facts. Read that result
      // so the card can offer sign-in instead of retaining an old ready badge.
      const health = await bridgeApi.health().catch(() => undefined);
      if (generation === refreshGeneration.current) {
        if (health) setCurrentAdapters(health.adapters);
        setError(friendlyError(cause, "Couldn't check your agents. Try again."));
      }
    })
      .finally(() => { if (generation === refreshGeneration.current) setRefreshing(false); });
  }, [onHealthChange, selection]);
  const managed = useManagedAgents(undefined, refresh);
  const choices = onboardingChoices(managed.listError ? [] : managed.agents ?? [], currentAdapters, !!managed.listError);
  const selectedAgents = choices.filter(agent => selected.includes(agent.agentId));
  const operating = Object.keys(managed.busy).length > 0;
  const ready = selected.length > 0 && selectedAgents.length === selected.length && selectedAgents.every(agent => onboardingAgentReady(agent, currentAdapters.find(adapter => adapter.id === agent.agentId)));
  const checkAgain = () => { managed.reload(); refresh(); };
  const closeLogin = () => { setLogin(null); checkAgain(); };
  const finish = async () => {
    if (!ready || saving || refreshing || operating || login) return;
    setSaving(true); setError(undefined);
    try {
      // Re-read both facts at the point of completion. A cancelled login, removed
      // executable, stale card, or expired availability probe cannot complete setup.
      const [list, health, config] = await Promise.all([
        bridgeApi.listManagedAgents().catch(cause => { if (useDetectedAgents) return null; throw cause; }),
        checkedHealth(selected), bridgeApi.configState(),
      ]);
      setCurrentAdapters(health.adapters);
      const freshChoices = onboardingChoices(list?.agents ?? [], health.adapters, !list);
      if (!selected.every(id => onboardingAgentReady(freshChoices.find(agent => agent.agentId === id), health.adapters.find(adapter => adapter.id === id)))) {
        managed.reload();
        throw new Error("One of your selected agents is not ready. Check its installation and sign-in, or choose another agent.");
      }
      const profiles = recommendedProfileDrafts(health.adapters.filter(adapter => selected.includes(adapter.id)), { allowAvailableFallback: true });
      // Preferences are written before model setup, whose successful save is
      // the durable completion marker. Failed setup remains retryable.
      for (const harness of config.harnesses) {
        if (harness.id === "bridge") continue;
        const enabled = selected.includes(harness.id);
        if (harness.enabled !== enabled) await bridgeApi.saveHarnessConfig({ ...harness, enabled });
      }
      const setup = await bridgeApi.saveModelProfiles(profiles);
      if (!setup.complete) throw new Error("Bridge could not finish model setup. Please try again.");
      onHealthChange();
      onComplete(setup);
    } catch (cause) {
      const message = friendlyError(cause, "Couldn't finish setting up Bridge. Try again.");
      managed.reload();
      const health = await bridgeApi.health().catch(() => undefined);
      if (health) setCurrentAdapters(health.adapters);
      setError(message); onError(message);
    } finally { setSaving(false); }
  };
  return <main className="relative z-50 flex h-[100dvh] w-full flex-col overflow-y-auto bg-background px-4 py-8 text-foreground">
    <div className="mx-auto my-auto w-full max-w-2xl">
      {notice}
      <header className="mb-6 flex items-center justify-between gap-3"><span className="inline-flex items-center gap-2 font-display text-base font-semibold"><Bot size={18} />Bridge</span><span className="text-xs text-muted-foreground">{stage === "choose" ? "1. Choose agents" : "2. Install & sign in"}</span></header>
      <section className="u-glass-popover rounded-float border border-border-card p-5 sm:p-8">
        <h1 className="font-display text-2xl font-semibold tracking-tight">{stage === "choose" ? "Which coding agents do you want to use?" : "Connect your coding agents"}</h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{stage === "choose" ? "Choose one or more. We'll help you install what's missing and sign in." : "Each selected agent needs an installation and sign-in before you enter Bridge."}</p>
        {stage === "choose" && <div className="mt-5 rounded-panel border border-border bg-muted/30 p-4 text-xs leading-relaxed text-muted-foreground"><p><strong className="text-foreground">Already on your computer:</strong> Bridge uses your copy while it is current. When a newer release comes out, Bridge installs its own and keeps it up to date.</p><p className="mt-2"><strong className="text-foreground">Not installed yet:</strong> Bridge installs it and keeps it up to date. You still sign in with your agent account.</p></div>}
        {managed.listError && <div className="mt-4 space-y-2"><p role="alert" className="text-sm text-destructive">{managed.listError}</p><p className="text-xs text-muted-foreground">You can retry, or use agents found by the sign-in and availability check. Bridge cannot manage those installations until detection recovers.</p>{!useDetectedAgents && <Button variant="outline" size="sm" onClick={() => setUseDetectedAgents(true)}>Use detected agents</Button>}</div>}
        {!managed.agents && !managed.listError ? <SkeletonRows label="Checking this computer" rows={3} lead="icon" className="mt-5" density="card" />
          : stage === "choose" ? <fieldset className="mt-5 space-y-2"><legend className="sr-only">Coding agents to use</legend>{choices.map(agent => <label key={agent.agentId} className="u-glass-soft flex cursor-pointer items-center gap-3 rounded-panel border border-border-card p-4">
            <Checkbox checked={selected.includes(agent.agentId)} onCheckedChange={checked => { setError(undefined); setSelected(ids => checked ? [...ids, agent.agentId] : ids.filter(id => id !== agent.agentId)); }} />
            <HarnessMark harness={agent.agentId} size={18} /><span className="min-w-0 flex-1"><span className="block text-sm font-medium">{agent.label}</span><span className="mt-1 block text-xs text-muted-foreground">{installationLabel(agent)}</span></span>
          </label>)}</fieldset>
          : <div className="mt-5 space-y-3">{selectedAgents.map(agent => <AgentConnection key={agent.agentId} agent={agent} adapter={currentAdapters.find(adapter => adapter.id === agent.agentId)} busy={managed.busy[agent.agentId] ?? (refreshing && SESSION_SETUP_AGENTS.has(agent.agentId) ? "Checking sign-in and models" : undefined)} error={managed.errors[agent.agentId]} loginOpen={login === agent.agentId} onInstall={() => managed.install(agent)} onRepair={() => managed.repair(agent)} onLogin={() => setLogin(agent.agentId)} onCloseLogin={closeLogin} onRefresh={checkAgain} onUpdateCodex={canInstallManagedAgent(agent) ? () => managed.install(agent) : onUpdateCodex} />)}</div>}
        {error && <p role="alert" className="mt-4 text-sm text-destructive">{error}</p>}
        <footer className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <div className="flex gap-2">{stage === "connect" && <Button variant="quiet" size="sm" disabled={saving || operating} onClick={() => { if (login) void bridgeApi.cancelProviderLogin(login); setLogin(null); setStage("choose"); }}><ArrowLeft size={13} />Change agents</Button>}
            <Button variant="quiet" size="sm" disabled={refreshing || saving || operating} loading={refreshing} onClick={checkAgain}><RefreshCw size={13} />Check again</Button></div>
          {stage === "choose" ? <Button variant="default" size="default" disabled={((!managed.agents || !!managed.listError) && !useDetectedAgents) || selected.length === 0 || refreshing} onClick={() => { setStage("connect"); refresh(selected); }}>Continue<ArrowRight size={14} /></Button>
            : <Button variant="default" size="default" disabled={!ready || saving || refreshing || operating || !!login || (!!managed.listError && !useDetectedAgents)} loading={saving} onClick={() => void finish()}>Start using Bridge</Button>}
        </footer>
        {stage === "connect" && <p className="mt-3 text-xs leading-relaxed text-muted-foreground">Bridge checks local sign-in information, not your subscription or remaining credits. Model defaults are chosen automatically; you can change them later in Settings.</p>}
        {selected.some(id => SESSION_SETUP_AGENTS.has(id)) && <p className="mt-3 text-xs leading-relaxed text-muted-foreground">For Cursor and Grok, checking opens a temporary agent session to confirm sign-in and models, then closes it without sending a chat message. It may start tools already configured in that agent.</p>}
      </section>
    </div>
  </main>;
}
