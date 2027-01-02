import { useEffect, useMemo, useRef, useState } from "react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { MenuBarSettingsPage } from "../features/menu-bar/MenuBarSettingsPage";
import { IphonePage } from "./settings/IphonePage";
import { SlackPage } from "./settings/SlackPage";
import { profileDraftsFromSetup } from "../modelProfiles";
import type { AdapterDescriptor, BridgeEvent, ConfigState, HarnessConfig, ModelProfileDraft, ModelSetupState, PermissionPolicy, Project } from "../types";
import { useManagedAgents } from "./ManagedAgentsPanel";
import { PromptStudio } from "./PromptStudio";
import type { SuggestionSettingsSnapshot } from "../protocol/generated/protocol";
import { ImportHarnessSection } from "./ImportHarnessSection";
import { SettingsRail } from "./settings/SettingsRail";
import { GhostButton, REVEAL_EVENT, SettingsMenuContext, SettingsNavContext, SettingsPage } from "./settings/kit";
import { RotateCcw } from "lucide-react";
import { NoticeSlot } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { MoreAction } from "@/components/ui/more-menu";
import { EarlyCompactionSetting } from "./settings/EarlyCompactionSetting";
import { AppearancePage } from "./settings/AppearancePage";
import { ThemesPage } from "./themes/ThemesPage";
import { UpdatesPage } from "./settings/UpdatesPage";
import { AccountPage } from "./settings/AccountPage";
import { NotificationsPage } from "./settings/NotificationsPage";
import type { UpdateInfo } from "../updater";
import { PermissionsSection } from "./settings/PermissionsPage";
import { ComposerPage } from "./settings/ComposerPage";
import { EverywherePage } from "./settings/EverywherePage";
import { HarnessesPage, type HarnessDraft } from "./settings/HarnessesPage";
import { PresetsPage } from "./settings/PresetsPage";
import { useModelOptions, usePresetEditor } from "./settings/agentPresets";
import { ModelsPage } from "./settings/ModelsPage";
import { StoragePage } from "./settings/StoragePage";
import type { StorageCopilotHost } from "./settings/StorageCopilot";
import { ArchivedChatsPage, type ArchivedReadTarget } from "./settings/ArchivedChatsPage";
import { WorkersPage } from "./settings/WorkersPage";
import { CloudPage } from "./settings/CloudPage";
import { MachinesPage } from "./settings/MachinesPage";
import { KeysPage } from "./settings/KeysPage";
import { BENCH_ROWS, PAGE_ROWS, SETTINGS_ROWS, SYNC_ROWS, type SearchableRow } from "./settings/settingsSearch";
import { canonicalSection, PAGES, type PageId, type Section } from "./settings/sections";
import { ChatDefaultsPage } from "./settings/ChatDefaultsPage";
import { ShortcutsPage } from "./settings/ShortcutsPage";
import { VoiceSettingsPage } from "./settings/VoiceSettingsPage";
import { useResetOnChange } from "../useResetOnChange";
import { useAppOn } from "../apps/store";

export type { PageId, Section };
export { PermissionsSection };

export type ArchiveReadRequest = {
  chat: ArchivedReadTarget;
  backLabel: string;
  onBack: () => void;
  onDismiss: () => void;
};

export { adapterSupportsAgentRole } from "./settings/agentPresets";

/** Pages drawn from the shared config or model setup. Only these wait on that
 *  load; every other page fetches its own data and shows its own skeleton. */
const CONFIG_PAGES: ReadonlySet<PageId> = new Set(["chatDefaults", "permissions", "agents", "codingAgents", "models"]);

export function SettingsScreen({ adapters, projects, autoApprovals = [], initialSection = "general", onModelSetupChange, onSuggestionSettingsChange, onVoiceChanged, onExit, onHealthChange = () => undefined, availableUpdate, onUpdate = () => undefined, onError, storageCopilot, onOpenTerminal, onMakeInChat, archiveRead, showRow }: { adapters: AdapterDescriptor[]; projects?: Project[]; autoApprovals?: BridgeEvent[]; initialSection?: Section; /** Leave Settings; the rail's Back row. */ onExit?: () => void; onModelSetupChange: (setup: ModelSetupState) => void; onSuggestionSettingsChange: (snapshot: SuggestionSettingsSnapshot) => void; onHealthChange?: () => void; onVoiceChanged?: () => void; availableUpdate?: UpdateInfo; onUpdate?: (update: UpdateInfo | undefined) => void; onError: (message: string) => void; /** The storage page's docked chat. */ storageCopilot?: StorageCopilotHost; /** Archived chats opens a closed terminal in Agent Fleet. */ onOpenTerminal?: (workspaceId: string, terminalId: string) => void; /** Themes opens a new chat with a request in its composer. */ onMakeInChat?: (request: string) => void; /** An archived chat chosen from chat search: Archived chats opens on it, with a way back to the search. `onDismiss` drops it once the person leaves the page another way. */ archiveRead?: ArchiveReadRequest; /** A row to open on, by its search id. A new object asks again. */ showRow?: { page: PageId; row: string } }) {
  // Always a real page: a retired id from an old deep link lands on the page
  // that replaced it.
  const [section, setSection] = useState<PageId>(() => canonicalSection(initialSection));
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    void bridgeApi.onMenuBarSettings(() => { if (active) setSection("menuBar"); }).then(fn => {
      if (active) off = fn; else fn();
    });
    return () => { active = false; off?.(); };
  }, []);
  const [query, setQuery] = useState("");
  const [config, setConfig] = useState<ConfigState>();
  const [modelSetup, setModelSetup] = useState<ModelSetupState>();
  const [profiles, setProfiles] = useState<ModelProfileDraft[]>([]);
  // Unsaved *text* only. Switches and selects never enter this map: they write
  // the stored record directly, so a dirty system prompt cannot ride along with
  // a toggle. Held here rather than in the page so a draft survives navigating
  // away and back, as Prompt Studio's drafts do.
  const [harnessDrafts, setHarnessDrafts] = useState<Record<string, HarnessDraft>>({});
  const [harnessDetailId, setHarnessDetailId] = useState<string | null>(null);
  const { modelOptions, openCodeCatalog, setOpenCodeCatalog, openCodeDiscoveryError, setOpenCodeDiscoveryError } = useModelOptions(adapters, config);
  // The settings are read on open, so the screen is busy from its first frame.
  const [busy, setBusy] = useState(true);
  const [saved, setSaved] = useState(false);
  // Reset all deletes the early compaction switch too. That switch loads its
  // own value, so each reset gives it a new key and it reads the value again.
  const [resets, setResets] = useState(0);
  // One copy of the runtime list, read by both the Harnesses list and a single
  // harness's detail page, so an install never has to be reported twice.
  const managed = useManagedAgents(undefined, onHealthChange);
  const presets = usePresetEditor({ config, onConfig: setConfig, onSaved: () => flashSaved(), setBusy, onError });
  const [confirmingReset, setConfirmingReset] = useState(false);
  useResetOnChange([initialSection], () => { setSection(canonicalSection(initialSection)); presets.close(); setHarnessDetailId(null); });
  // The row a search hit asked for, revealed once its page has drawn it.
  const [reveal, setReveal] = useState<string | null>(null);
  const [shownRow, setShownRow] = useState<typeof showRow>();
  if (showRow && showRow !== shownRow) {
    setShownRow(showRow);
    setSection(showRow.page);
    presets.close();
    setHarnessDetailId(null);
    setReveal(showRow.row);
  }
  const contentRef = useRef<HTMLDivElement>(null);
  const highlightTimers = useRef<number[]>([]);
  useEffect(() => () => { for (const id of highlightTimers.current) window.clearTimeout(id); }, []);
  useEffect(() => {
    if (!reveal) return;
    const root = contentRef.current;
    if (!root) return;
    let done = false;
    let observer: MutationObserver | undefined;
    let giveUp: number | undefined;
    const stop = () => {
      done = true;
      observer?.disconnect();
      if (giveUp !== undefined) window.clearTimeout(giveUp);
    };
    // Pages load their data after they mount, so the row may not exist on the
    // first frame. Observe DOM mutations until it appears, or give up quietly.
    const attempt = () => {
      if (done) return;
      const row = root.querySelector<HTMLElement>(`[data-settings-row="${reveal}"]`);
      if (!row) return;
      for (let parent = row.parentElement; parent; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
        if (parent.hidden) {
          parent.dispatchEvent(new Event(REVEAL_EVENT));
          return;
        }
      }
      stop();
      row.scrollIntoView?.({ block: "center", behavior: "smooth" });
      row.setAttribute("data-search-highlight", "");
      highlightTimers.current.push(window.setTimeout(() => row.removeAttribute("data-search-highlight"), 1600));
      setReveal(null);
    };
    attempt();
    if (!done) {
      observer = new MutationObserver(() => attempt());
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
      giveUp = window.setTimeout(() => { stop(); setReveal(null); }, 2000);
    }
    return () => { stop(); };
  }, [reveal, section, config, modelSetup]);

  useResetOnChange([onError], () => setBusy(true));
  useEffect(() => {
    let active = true;
    Promise.all([bridgeApi.configState(), bridgeApi.modelSetup()]).then(([next, setup]) => {
      if (!active) return;
      setConfig(next);
      setModelSetup(setup); setProfiles(profileDraftsFromSetup(setup));
    }).catch(error => onError(friendlyError(error, "Couldn't load your settings."))).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [onError]);

  /// Render from what was stored, not from what was clicked. The switch is a
  /// security control, so the UI must never show it on because a request was
  /// sent — only because the host confirmed it.
  async function savePolicy(policy: PermissionPolicy) {
    setBusy(true);
    try { setConfig(await bridgeApi.savePermissionPolicy(policy)); flashSaved(); }
    catch (error) { onError(friendlyError(error, "Couldn't save the permission setting.")); }
    finally { setBusy(false); }
  }

  const flashSaved = () => { setSaved(true); window.setTimeout(() => setSaved(false), 1600); };
  const acceptConfig = (next: ConfigState) => setConfig(next);

  const benchOn = useAppOn("bench");
  /** Everything the rail search can reach: every page, every fixed row, and
   *  whatever the user's own configuration named. A harness or an agent opens
   *  its own detail page. */
  const searchRows: SearchableRow[] = useMemo(() => [
    ...PAGE_ROWS,
    ...SETTINGS_ROWS,
    ...(benchOn ? BENCH_ROWS : []),
    ...SYNC_ROWS,
    ...(config?.harnesses ?? []).map(item => ({
      page: "codingAgents" as const,
      label: item.label,
      description: item.isOverride ? "Customized" : "Bridge defaults",
      target: { kind: "harness" as const, id: item.id },
    })),
    ...(config?.agents ?? []).filter(item => item.id).map(item => ({
      page: "agents" as const,
      label: item.name,
      description: `${item.role} · ${item.harness}`,
      target: { kind: "agent" as const, id: item.id! },
    })),
  ], [benchOn, config]);

  const saveHarness = async (next: HarnessConfig) => {
    setBusy(true);
    try {
      acceptConfig(await bridgeApi.saveHarnessConfig(next));
      if (next.id === "opencode") {
        setOpenCodeCatalog(await bridgeApi.refreshOpenCodeCatalog());
        setOpenCodeDiscoveryError(undefined);
      }
      flashSaved();
    } finally { setBusy(false); }
  };

  const resetHarness = async (id: string) => {
    setBusy(true);
    try {
      acceptConfig(await bridgeApi.resetHarnessConfig(id as HarnessConfig["id"]));
      setHarnessDrafts(current => { const draft = { ...current }; delete draft[id]; return draft; });
      if (id === "opencode") {
        setOpenCodeCatalog(await bridgeApi.refreshOpenCodeCatalog());
        setOpenCodeDiscoveryError(undefined);
      }
      flashSaved();
    }
    catch (error) { onError(friendlyError(error, "Couldn't reset the coding agent.")); } finally { setBusy(false); }
  };

  const saveModels = async (next: ModelProfileDraft[]) => {
    setBusy(true);
    try {
      const setup = await bridgeApi.saveModelProfiles(next);
      setModelSetup(setup); setProfiles(profileDraftsFromSetup(setup)); onModelSetupChange(setup); flashSaved();
    } finally { setBusy(false); }
  };

  const resetEverything = async () => {
    setBusy(true);
    try {
      const [next, setup] = await Promise.all([bridgeApi.resetAllConfig(), bridgeApi.resetModelProfiles()]);
      acceptConfig(next); presets.clear(); setHarnessDrafts({}); setHarnessDetailId(null);
      setResets(count => count + 1);
      setModelSetup(setup); setProfiles(profileDraftsFromSetup(setup)); onModelSetupChange(setup); flashSaved();
    }
    catch (error) { onError(friendlyError(error, "Couldn't reset your settings.")); } finally { setBusy(false); }
  };

  const navigate = (next: PageId) => {
    if (next !== "archives") archiveRead?.onDismiss();
    setSection(next); setQuery(""); presets.close(); setHarnessDetailId(null);
  };
  const openSearchHit = (row: SearchableRow) => {
    navigate(row.page);
    if (row.target?.kind === "harness") setHarnessDetailId(row.target.id);
    if (row.target?.kind === "agent") presets.open(row.target.id);
    if (row.id) setReveal(row.id);
  };
  const waitingForConfig = CONFIG_PAGES.has(section) && (section === "models" ? !modelSetup : !config);
  // Reset is one menu away on every page and never in the way: it deletes the
  // person's agents, so it also asks first and names what goes.
  const menu: MoreAction[] = [{ label: "Reset agents, models and instructions", icon: RotateCcw, destructive: true, disabled: busy, onSelect: () => setConfirmingReset(true) }];
  return <SettingsMenuContext.Provider value={menu}><SettingsNavContext.Provider value={navigate}><div className="flex h-full min-h-0 flex-col md:flex-row">
    <SettingsRail
      section={section}
      query={query}
      rows={searchRows}
      availableUpdate={availableUpdate}
      onQueryChange={setQuery}
      // A rail item is named for a page, not for whatever detail was last open
      // on it, so it lands on the list. Drafts survive; only the routing resets.
      onSelect={navigate}
      onSearchSelect={openSearchHit}
      onExit={onExit}
    />
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background picture:bg-transparent">
    {/* Continue the draggable title strip across the page column. */}
    <div data-tauri-drag-region="deep" aria-hidden="true" className="hidden h-11 shrink-0 md:block traffic:h-13" />
    {/* The page starts right under the title strip, so a notice brings its own space below. */}
    <div className="shrink-0 md:has-data-[slot=alert]:mb-5 md:has-data-[slot=notice]:mb-5"><NoticeSlot /></div>
    <div ref={contentRef} className="@container/settings-pane relative min-h-0 min-w-0 flex-1 overflow-y-auto">

      {/* The same loading look as every page that fetches its own data: the
          real title, then skeleton rows where the groups will be. */}
      {waitingForConfig && busy ? <SettingsPage title={PAGES[section].label} description={PAGES[section].description}>
        <SkeletonRows label="Loading settings" rows={4} trailing />
      </SettingsPage> : null}

      {section === "chatDefaults" && config && <ChatDefaultsPage adapters={adapters} agents={config.agents} />}
      {section === "account" && <AccountPage />}
      {section === "general" && <AppearancePage />}
      {section === "themes" && <ThemesPage onMakeInChat={onMakeInChat} />}
      {section === "data" && <StoragePage onError={onError} copilot={storageCopilot} />}
      {section === "updates" && <UpdatesPage availableUpdate={availableUpdate} onUpdate={onUpdate} />}
      {section === "menuBar" && <MenuBarSettingsPage />}
      {section === "iphone" && <IphonePage onOpenAccount={() => navigate("account")} />}
      {section === "slack" && <SlackPage projects={projects} />}
      {section === "notifications" && <NotificationsPage />}

      {section === "permissions" && config && <PermissionsSection
        policy={config.permissionPolicy}
        autoApprovals={autoApprovals}
        busy={busy}
        saved={saved}
        onChange={policy => void savePolicy(policy)}
      />}

      {section === "composer" && <ComposerPage adapters={adapters} onChange={onSuggestionSettingsChange} onError={onError} />}
      {section === "shortcuts" && <ShortcutsPage />}
      {section === "everywhere" && <EverywherePage adapters={adapters} onError={onError} />}
      {section === "voice" && <VoiceSettingsPage onError={onError} onChanged={onVoiceChanged} />}

      {section === "prompts" && <PromptStudio />}
      {section === "import" && <ImportHarnessSection onError={onError} />}
      {section === "archives" && <ArchivedChatsPage onOpenTerminal={onOpenTerminal} initialRead={archiveRead?.chat} backLabel={archiveRead?.backLabel} onBack={archiveRead?.onBack} />}
      {section === "workers" && <WorkersPage adapters={adapters} />}
      {section === "keys" && <KeysPage onError={onError} />}
      {section === "machines" && <MachinesPage />}
      {section === "cloud" && <CloudPage />}

      {section === "agents" && config && <PresetsPage agents={config.agents} adapters={adapters} modelOptions={modelOptions} busy={busy} editor={presets} onError={onError} />}

      {section === "codingAgents" && config && <HarnessesPage
        adapters={adapters}
        harnesses={config.harnesses}
        modelOptions={modelOptions}
        managed={managed}
        extra={<EarlyCompactionSetting key={resets} />}
        busy={busy}
        openCodeCatalog={openCodeCatalog}
        openCodeDiscoveryError={openCodeDiscoveryError}
        drafts={harnessDrafts}
        detailId={harnessDetailId}
        onOpenDetail={setHarnessDetailId}
        onCloseDetail={() => setHarnessDetailId(null)}
        onDraft={(id, patch) => setHarnessDrafts(current => ({ ...current, [id]: { ...current[id], ...patch } }))}
        onDiscard={id => setHarnessDrafts(current => { const next = { ...current }; delete next[id]; return next; })}
        onSaveHarness={saveHarness}
        onResetHarness={resetHarness}
        onCatalog={catalog => { setOpenCodeCatalog(catalog); setOpenCodeDiscoveryError(undefined); }}
        onError={message => { setOpenCodeDiscoveryError(message); onError(message); }}
        onAuthenticationChanged={onHealthChange}
      />}

      {section === "models" && modelSetup && <ModelsPage
        profiles={profiles}
        adapters={adapters}
        version={modelSetup.activeVersion ?? null}
        busy={busy}
        onSave={saveModels}
        onRefreshCatalogs={async () => { await bridgeApi.refreshModelCatalogs(); }}
        onError={onError}
      />}
    </div>
    </div>
    <Dialog open={confirmingReset} onOpenChange={setConfirmingReset}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Reset agents, models and instructions?</DialogTitle>
          <DialogDescription>This restores default agent settings, model choices, and instructions, and removes your agents. Chats and sign-in details are kept.</DialogDescription>
        </DialogHeader>
        <DialogFooter variant="bare">
          <GhostButton onClick={() => setConfirmingReset(false)}>Keep them</GhostButton>
          <Button variant="destructive" disabled={busy} onClick={() => { setConfirmingReset(false); void resetEverything(); }}>Reset everything</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div></SettingsNavContext.Provider></SettingsMenuContext.Provider>;
}
