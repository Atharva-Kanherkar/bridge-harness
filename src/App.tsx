import { defaultsFromSettings, harnessLaunchOverrides, WORKER_EFFORTS } from "./chatDefaults";
import { useResolvedChatDraft } from "./useChatDefaults";
import { useChatPrewarm, type ChatPrewarmRequest } from "./useChatPrewarm";
import { ChatOptionsControl } from "./components/ChatOptionsControl";
import { ChatToolsControl } from "./components/ChatToolsControl";
import type { ActiveTurnInput, ArrangeChatsParams, ArrangeProjectsParams, ChatDefaults, ChatSearchHit, ChatSessionSettings, ChatToolSelection, CreateProjectGroupParams, ProjectItem, SessionPullRequest } from "./protocol/generated/protocol";
import { needsProviderSignIn, providerSignInForEvent, signInLabel, signInRetryPayload, signInTarget, userPromptPayload, type SignInRetry, type SignInTarget } from "./providerLogin";
import { ManagedAgentsPanel } from "./components/ManagedAgentsPanel";
import { FIRST_PAGE_ENTRIES, ForestCache, isPartialForest, markPartialForest, pageIsComplete } from "./forestCache";
import { useEarlierHistory } from "./earlierHistory";
import { useSessionStops } from "./sessionStop";
import { type ClipboardEvent, type ComponentProps, lazy, startTransition, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { appendFileMention, applyFileMention as insertFileMention, fileMentionQuery } from "./fileMentions";
import { useChatChangedFiles } from "./chatChangedFiles";
import { COMPOSER_MENTION_TRIGGERS, FileMentionMenu } from "./components/FileMentionMenu";
import { findReferences, insertMention, referenceAlias, removeReferenceToken, type ReferenceChipModel } from "./referenceChip";
import type { ImportContinuation, ImportJob, ResolveReferenceResult, WorkflowDraft, WorkflowRun } from "./protocol/generated/protocol";
import { workflowNotification } from "./components/workflows/notify";
import { agentMentionQuery, agentShortcutCandidates, configuredAgentMention, type AgentShortcutCandidate } from "./agentMention";
import { closestHarnessShortcut, harnessShortcutQuery, parseHarnessShortcut } from "./harnessShortcut";
import { Activity, Bot, Braces, Bug, Check, Clock3, FileCode2, FileDiff, FolderGit2, FolderTree, History, Inbox, ListChecks, Monitor, Plus, Smartphone, SquarePen, X } from "lucide-react";
import { BUILT_IN_HARNESSES, registryAgentName } from "./acpRegistry";
import { asksBeforeWarmStart, mayWarmStart, useWarmStart } from "./warmStart";
import { WarmStartDialog } from "./components/WarmStartDialog";
import { MOCK_DEMO_FOLDER, MOCK_OTHER_DEMO_FOLDER, backendMode, bridgeApi, watchDaemonConnection } from "./api";
import { continuationNotice, importedChatBadge, importSourceLabel } from "./importSources";
import { abandonFlight, beginNewChat, beginSend, bindNewChat, markFlight, markSubmitted } from "./sendLatency";
import { pickPath } from "./pathPicker";
import { isTransportError } from "./webDaemon";
import { useVoiceDictation } from "./useVoiceDictation";
import { voiceProviderLabel } from "./voiceDictation";
import type { VoiceConfigResult } from "./protocol/generated/protocol";
import { type ComposerAttachment, imageFilesFromClipboard, prepareImage } from "./pasteAttachments";
import { scrollBehavior } from "./motion";
import { ComposerDrafts, EMPTY_DRAFT, mergeFailedAttachments, mergeFailedReply, mergeFailedSend, mergeFailedText, restoreFailedTurnAttachments, restoreFailedTurnText, withoutSent, withoutSentAttachments, withoutSentReply, withoutSentText, type ComposerDraft } from "./composerDrafts";
import { formatReplyPrompt, parseReplyPrompt, replyTargetFor, withReplyEntry, type ReplyTarget } from "./replyTo";
import { openExternalUrl, openInSystemBrowser, setInternalLinkRouter } from "./externalLinks";
import { parseNoteLink } from "./noteLinks";
import { parseArtifactLink, setPagesOrigin } from "./artifactLinks";
import { parseInsightLink } from "./insightLinks";
import { appendAgentEventBatch } from "./agentEvents";
import { createDisplayScheduler } from "./displayScheduler";
import { createLiveReplay } from "./liveReplay";
import type { AgentDefinition, AgentEvent, ApprovalDecision, AttentionItem, BridgeState, Harness, HarnessConfig, ModelSetupState, PermissionPolicy, Session, SessionForestSnapshot, SessionStatus, WorkerRepositoryBinding, Workspace, WorkspaceSessionKind } from "./types";
import { addSession, upsertSession } from "./sessionState";
import { AgentConversation } from "./components/AgentConversation";
import { appendContinuation, continuesInComposer } from "./components/InterruptedMarker";
import { BridgeSidebar } from "./components/BridgeSidebar";
import { deriveSidebarSelection } from "./components/sidebarSelection";
import { HealthWarnings } from "./components/HealthWarnings";
import { DaemonConnectionBanner } from "./components/DaemonConnectionBanner";
import { ComposerContextStrip } from "./components/ComposerContextStrip";
import { ComposerKeyHints } from "./components/ComposerKeyHints";
import { ProjectsScreen } from "./components/ProjectsScreen";
import { NewProjectDialog } from "./components/NewProjectDialog";
import type { GithubRepository, QuestionAction, ReviewJob, SuggestionSettingsSnapshot, WorkFactAction, WorkTask } from "./protocol/generated/protocol";
import type { WorkActionOutcome } from "./components/WorkView";
import { taskRoute, type TaskAction } from "./components/workTasks";
import { byRecency, chatName, importedSubagents, isHiddenSession, isWorkerSession, liveAgentSessions } from "./components/sidebarChats";
import { AppLauncher } from "./components/AppLauncher";
import { APP_GLYPHS, appById, appForView, appsBadge, badgeText, builtinEntry, isAppId, personalEntry, personalIdOf, personalKey, type AppKey, type LaunchEntry } from "./apps/registry";
import { setPinned, togglePin } from "./apps/pins";
import { badgesOf, enabledApps, enabledPersonal, pinsOf, useApps, usePersonalApps } from "./apps/store";
import { AppNavigationContext, missingConnectionNote, restoreConnection, type AppConnection, type AppNavigation } from "./apps/navigation";
import { arrangeChats, useChatLayout } from "./chatLayout";
import { arrangeProjects, createProjectGroup, deleteProjectGroup, renameProjectGroup, setProjectCollapsed, useProjectLayout, useProjectLayoutReady, type ProjectLayoutResult } from "./projectLayout";
import { projectWorld } from "./projectLayoutRules";
import { isMainCheckout } from "./projectTree";
import { PersonalAppSurface } from "./components/PersonalAppSurface";
import { splitDockPanes, useAddedPanes } from "./dockVisibility";
import { SessionToolbar } from "./components/SessionToolbar";
import { ChatModelControl, modelDisplayName } from "./components/ChatModelControl";
import { carryEffort, supportedEffortLevelsOf } from "./components/effort/effortLevels";
import { speedTiersOf } from "./components/effort/SpeedControl";
export { ChatModelControl };
import { SessionDock, type DockPaneDescriptor } from "./components/SessionDock";
import { BrowserPane } from "./components/BrowserPane";
import { DevicePane } from "./components/DevicePane";
import { sanitizeBrowserSelection, serializeBrowserSelections, type BrowserSelectionContext } from "./browserSelection";
import { validateBrowserSelectionPage } from "./browserRuntime";
import { AsideChat } from "./components/AsideChat";
import { ChangesPanel } from "./components/ChangesPanel";
import { GitActions } from "./components/GitActions";
import { useRemoteBranch } from "./useRemoteBranch";
import { GitHubPane } from "./components/GitHubPane";
import { useChatPullRequests, useSidebarPullRequests } from "./components/ChatPullRequests";
import { ChatWorkShelf } from "./components/WorkShelf";
import { ChatWorkPane, type WorkFocus } from "./components/WorkPane";
import { ChatOverview } from "./components/ChatOverview";
import { useBackgroundTaskCount } from "./components/useBackgroundTasks";
import { backgroundWork } from "./backgroundTasks";
import { chatPrStatus } from "./chatPullRequests";
import { fixPrompt } from "./workSummary";
import { PullsScreen } from "./components/PullsScreen";
import { pullsJumpStep, type PullsJump } from "./pullsJump";
import { GithubToasts, type CiToast, type ReviewToast } from "./components/GithubToasts";
import { reviewNotice } from "./reviewAttention";
import { useActiveReviews } from "./useActiveReviews";
import { ImportToast } from "./components/ImportToast";
import { importNotice } from "./moveToBridge";
import { TrailToasts, trailToastKey, type TrailToast } from "./components/trails/TrailToasts";
import { AddToTrailDialog } from "./components/trails/AddToTrailDialog";
import { TrailsScreenSkeleton } from "./components/trails/TrailSkeletons";
import type { TrailStartRequest } from "./components/TrailsScreen";
import type { TrailMemberRef, TrailSummary } from "./protocol/generated/protocol";
import { noteDisplayTitle } from "./notesDraft";
import { TrailStartError, trailForSession } from "./trails";
import { AttentionToasts, type AttentionToast } from "./components/AttentionToasts";
import { ConnectorPane } from "./components/ConnectorPane";
import { ConnectorToasts } from "./components/ConnectorToasts";
import { reduceToasts, type ConnectorToast } from "./connectorSurface";
import { UpdateToast } from "./components/UpdateToast";
import { checkForUpdate, getUpdateChannel, installUpdateAndRestart, type UpdateInfo } from "./updater";
import { notifyAttention } from "./attention";
import { useAttentionSettings } from "./attentionSettings";
import { playAttentionSound } from "./attentionSound";
import { decide, TOAST_QUEUE_MAX, type Presence } from "./attentionPolicy";
import { useAttentionFeed } from "./useAttentionFeed";
import { useBannerOwner } from "./useBannerOwner";
import { LimitRecoveryBanner } from "./components/LimitRecoveryBanner";
import { useUnreadSummary } from "./useUnreadSummary";
import { useWindowFocused } from "./useWindowFocused";
import { attentionCopy, attentionToastKey } from "./attentionCopy";
import { ciToastKey, jumpFallbackHint } from "./githubSurface";
import { describeGithubLink, githubLinkMatchesRepository, parseGithubLink, type GithubLink, type GithubLinkView } from "./githubLinks";
import { GithubLinkDestinationDialog } from "./components/GithubLinkDestinationDialog";
import { TranscriptPane, TRANSCRIPT_PAGE_SIZE } from "./components/TranscriptPane";
import type { TerminalActivity } from "./components/TerminalPane";
import { requestTerminalRun } from "./terminal/runQueue";
import type { FleetFocus } from "./components/AgentFleet";
import { TasksPane, activeAgentRows, type AgentFocus } from "./components/TasksPane";
import { usePinnedAgents } from "./pinnedAgents";
import { useAgentSpawns } from "./agentSpawns";
import { workerStatus } from "./components/workerStatus";
import type { HunkRange } from "./components/DiffView";
import { DOCK_PANES, DOCK_SHEET_THRESHOLD, useDockLayout } from "./dockLayout";
import { SessionRecallSearch } from "./components/SessionRecallSearch";
import { AppTitleBar } from "./components/AppTitleBar";
import { WindowHistoryChevrons, WindowHomeButton, WindowPanelButton } from "./components/WindowNavButtons";
const INBOX_PANE_ENABLED = false;
const AgentFleet = lazy(() => import("./components/AgentFleet").then(module => ({ default: module.AgentFleet })));
const TrailsScreen = lazy(() => import("./components/TrailsScreen").then(module => ({ default: module.TrailsScreen })));
const MissionControl = lazy(() => import("./components/MissionControl").then(module => ({ default: module.MissionControl })));
import { AccessControl, type AccessMode } from "./components/AccessControl";
import type { Section as SettingsSection } from "./components/SettingsScreen";
import { overviewUsage } from "./usageOverview";
import { SteerComposer } from "./components/SteerComposer";
import { ComposerHarnessLabel, ComposerPill, useCaretRequest } from "./components/ComposerPill";
import { AutoModeToggle, AutoRunStatePill, SessionModeToggle, chatRunModeDescription, sessionModeDescription } from "./components/SessionModeToggle";
import { IncognitoBadge, IncognitoIntro, IncognitoNotice } from "./components/IncognitoChat";
import { useActiveTurnInput } from "./activeTurnSettings";
import { activeTurnAction, queuedFollowUps } from "./sessionInput";
import { OrchestratorCreateDialog } from "./components/OrchestratorCreateDialog";
import { ForkDialog } from "./components/ForkDialog";
import { RouterSettingsDialog } from "./components/RouterSettingsDialog";
import { MemoryDialog } from "./components/MemoryDialog";
import { MemoryUsedChip } from "./components/MemoryUsedChip";
import { ModelSetupWizard } from "./components/ModelSetupWizard";
import { ProviderSignInDialog } from "./components/ProviderSignInDialog";
import { ChatUsageDot } from "./components/UsageDot";
import { ContextRing } from "./components/ContextRing";
import { ContextLensDialog } from "./components/ContextLensDialog";
import { DevCaptureOverlay } from "./components/DevCaptureOverlay";
import { DevCaptureInbox } from "./components/DevCaptureInbox";
import { DevRecordingControls } from "./components/DevRecordingControls";
import { getRecentDevErrors } from "./devCapture/errorBuffer";
import { useDevCapture } from "./devCapture/useDevCapture";
import { formatShortcut } from "./lib/platform";
import { harnessLabel, modelLabel, slashCommandsForHarness, slashOwnershipBadge } from "./utils";
import { accountChoices, type AccountChoice } from "./providerAccounts";
import { useComposerSuggestion } from "./useComposerSuggestion";
import { ComposerSlashMenu } from "./components/ComposerSlashMenu";
import { ComposerSuggestionStatus } from "./components/ComposerSuggestionStatus";
import { composerSlashMatches, composerSlashToken, insertComposerSlash } from "./composerSlash";
import { reduceConversation, undeliveredPending, userTurnWatermark, type ConversationItem } from "./conversation";
import { projectSessionConversationCached } from "./transcript/projectionCache";
import { folderName, shellCommand } from "./transcript/shellRun";
import { readAgentOnboardingComplete, shouldShowAgentOnboarding, writeAgentOnboardingComplete } from "./onboarding";
import { FIRST_RUN_EXAMPLE_TASK, armFirstRun, firstRunChangesMeasured, firstRunChangesReady, firstRunChat, firstRunProgress, readFirstRun, writeFirstRun, type FirstRunMark, type FirstRunProgress } from "./firstRun";
import { FirstRunGuide } from "./components/FirstRunGuide";
import { resolveAsideModel } from "./asideModel";
import { parseSideChatCommand } from "./sideChat";
import { parseFindCommand, type ChatSearchRequest, type ChatSearchSnapshot } from "./chatSearch";
import type { ArchivedReadTarget } from "./components/settings/ArchivedChatsPage";
import type { ArchiveReadRequest } from "./components/SettingsScreen";
import { useResetOnChange } from "./useResetOnChange";
import { projectGreetingLines, welcomeHeadline } from "./greetings";
import { StreamingGreeting } from "./components/StreamingGreeting";
import { useThemePreference } from "./theme";
import { startAppPreferenceSync } from "./appPreferences";
import { recordPlace, type AppPlace, type AppView } from "./navigationHistory";
import { pinsClassicLook, windowLook } from "./classicLook";
import { LookProvider, WindowLook } from "@/components/ui/look";
import { NoticeSlot } from "@/components/ui/app-page";
import { AppScreenLoading, WorkScreenLoading } from "./components/AppScreen";
import { NoticeTray, useNoticeHost } from "./components/NoticeTray";
import { useOverviewPreference } from "./components/DockOverview";
import { SettingsScreenSkeleton } from "./components/settings/SettingsScreenSkeleton";
import { MissionControlSkeleton } from "./components/missionControl/MissionControlSkeleton";
import { readLastWorkspaceId, resolveNewChatWorkspaceId, writeLastWorkspaceId } from "./lastWorkspace";
import { readLastDraftModel, writeLastDraftModel, type LastDraftModel } from "./lastDraftModel";
import { resolveDraftHarnessModel as resolveNewChatModel } from "./newChatModel";
import { readStorageChatHistory, rememberStorageChat, STORAGE_CHAT_PURPOSE, STORAGE_CHAT_TITLE } from "./storageChat";
import { NOTES_CHAT_PURPOSE, NOTES_CHAT_TITLE, notesPanelChats, readAskOriginChat, readNotesChatId, writeAskOriginChat, writeNotesChatId } from "./notesChat";
import { NotesCopilot } from "./components/notes/NotesCopilot";
import { StorageCopilot, type StorageCopilotHost } from "./components/settings/StorageCopilot";
import { repoCloneTarget, selectedFolder, workspaceForFolder, workspaceTitleFromFolder } from "./workspaceFolder";
import { FLUSH_WINDOW_EVENT, isFlushWindowDocument, notifyLayoutFullscreen, setLayoutFullscreenDocument } from "./windowChrome";
import { isTypingTarget, isWindowLevel, matchShortcut, type CommandId } from "./keymap";
import { approvalTarget, type LaunchRequest } from "./launch";
import { WEB_NOTIFICATION_OPEN } from "./webNotify";
import { ACTION_EVENT, parseNotificationAction } from "./nativeNotify";
import { installZoom, nudgeZoom, ownsZoom, resetZoom } from "./zoom";
import { ShortcutsSheet } from "./components/ShortcutsSheet";
import { cn } from "@/lib/utils";
import { extractUsageSnapshot, type UsageProvider, type UsageSnapshot } from "./usage";
import { describeError, errorMessage, friendlyError, unavailableHarnessText } from "./errors";
import { isCodexVersionError } from "./codexUpdate";
import { useCodexUpdate } from "./useCodexUpdate";
import { CodexUpdateDialog } from "./components/CodexUpdateDialog";
import { mergeForestSnapshot } from "./forest";
import { useShallowStableArray, useStableCallback } from "./useStableProps";
import { createCoalescedRefresh, startSerialPoll } from "./polling";
import { withWorkspace } from "./workspaceStats";
import { reviewBadge, useChatChanges } from "./chatChanges";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { AppChromeContext, type AppChrome } from "@/components/ui/app-toolbar";
import { TRANSIENT_ALERT_TTL_MS, TransientAlert } from "./components/TransientAlert";
import { archiveProjectNotice, archiveProjectPrompt, projectFamily, unarchiveProjectNote } from "./projectArchive";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";
import { createBridgeQueryClient } from "./queryClient";
import { useUiStore } from "./uiStore";
import { useBridgeServerState } from "./serverState";
import { startPresenceTracking } from "./screenTime";

const WorkflowsScreen = lazy(() => import("./components/WorkflowsScreen").then(module => ({ default: module.WorkflowsScreen })));
const MarketplaceScreen = lazy(() => import("./components/MarketplaceScreen").then(module => ({ default: module.MarketplaceScreen })));
const AgentsScreen = lazy(() => import("./components/AgentsScreen").then(module => ({ default: module.AgentsScreen })));
const UsageScreen = lazy(() => import("./components/UsageScreen").then(module => ({ default: module.UsageScreen })));
const ReviewsScreen = lazy(() => import("./components/reviews/ReviewsScreen").then(module => ({ default: module.ReviewsScreen })));
const NotesScreen = lazy(() => import("./components/NotesScreen").then(module => ({ default: module.NotesScreen })));
import { NotesScreenSkeleton } from "./components/notes/NotesSkeleton";
import { Skeleton, SkeletonPanel, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { NoteChatRequest, NotesCopilotHost } from "./components/NotesScreen";
import { useLatest } from "./useLatest";
import { plainFolderId, usePlainFolderWatch } from "./usePlainFolderWatch";
const STATE_RELOAD_MAX_PAUSE_MS = 750;
const SETTINGS_VIEWS: ReadonlySet<AppView> = new Set<AppView>(["settings", "archives", "briefing-settings"]);
function isAppView(view: AppView, paradigm: "single" | "grid"): boolean {
  return view !== "workspace" || paradigm === "grid";
}
const isDrawerWidth = () => typeof window.matchMedia === "function" && window.matchMedia("(width < 40rem)").matches;
const SettingsScreen = lazy(() => import("./components/SettingsScreen").then(module => ({ default: module.SettingsScreen })));
const WorkView = lazy(() => import("./components/WorkView").then(module => ({ default: module.WorkView })));
const TerminalPane = lazy(() => import("./components/TerminalPane").then(module => ({ default: module.TerminalPane })));
const CodePanel = lazy(() => import("./components/CodePanel").then(module => ({ default: module.CodePanel })));

type HarnessShortcutOpenResult =
  | { kind: "notShortcut" }
  | { kind: "opened" }
  | { kind: "unknownHarness"; requested: string; availableHarnessIds: string[]; suggestion?: string }
  | { kind: "unavailableHarness"; message: string };

function harnessShortcutError(result: Exclude<HarnessShortcutOpenResult, { kind: "notShortcut" | "opened" }>): string {
  if (result.kind === "unavailableHarness") return result.message;
  const available = result.availableHarnessIds.map(id => `$${id}`).join(", ");
  const suggestion = result.suggestion ? ` Did you mean $${result.suggestion}?` : "";
  return `Unknown harness $${result.requested}.${suggestion} Available harnesses: ${available || "none"}.`;
}

const emptyState: BridgeState = { projects: [], workspaces: [], sessions: [], events: [] };
const liveStatuses: SessionStatus[] = ["working", "waiting", "ready"];

type NewChatDraft = {
  overrides?: ChatDefaults;
  workspaceId: string | null;
  carryFromSessionId?: string;
  trailCarry?: { trailId: string; items: string[] };
  toolSelection?: ChatToolSelection | null;
  autoMode?: boolean;
  incognito?: boolean;
};

type AsidePhase = "creating" | "handing_off" | "ready" | "switching" | "failed" | "cancelled" | "closed";
type AsideLifecycle = {
  sourceSessionId: string;
  sessionId?: string;
  phase: AsidePhase;
  handoffStatus?: string;
  fidelity?: string;
  error?: string;
  recoveryDraft?: string;
};

export function App() {
  const [queryClient] = useState(createBridgeQueryClient);
  return <QueryClientProvider client={queryClient}><AppContent /></QueryClientProvider>;
}

function AppContent() {
  useEffect(() => watchDaemonConnection(), []);
  const modal = useUiStore(state => state.modal);
  const openModal = useUiStore(state => state.openModal);
  const closeModal = useUiStore(state => state.closeModal);
  const {
    health, healthError, modelSetup, modelSetupError, workBoard,
    workBoardQueryError, refetchWorkBoard, followWorkBriefing, acceptModelSetup, invalidateHealth,
  } = useBridgeServerState();
  const [state, setState] = useState<BridgeState>(emptyState);
  const [stateLoaded, setStateLoaded] = useState(false);
  const [agentEvents, setAgentEvents] = useState<AgentEvent[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string>();
  const [view, setView] = useState<AppView>("workspace");
  const [fleetFocus, setFleetFocus] = useState<FleetFocus | null>(null);
  const [personalAppId, setPersonalAppId] = useState<string | null>(null);
  const loginSessionRef = useRef<{ id: string; harness: string; account?: string | null } | undefined>();
  loginSessionRef.current = state.sessions.find(item => item.id === selectedSessionId);
  const [navPlaces, setNavPlaces] = useState<{ stack: AppPlace[]; index: number }>({
    stack: [{ view: "workspace", sessionId: null, paradigm: "single" }],
    index: 0,
  });
  const skipNavRecord = useRef(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem("bridge.sidebar.collapsed") === "1"; }
    catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem("bridge.sidebar.collapsed", sidebarCollapsed ? "1" : "0"); } catch { }
  }, [sidebarCollapsed]);
  const [missionSidebarOpen, setMissionSidebarOpen] = useState(false);
  const [workBriefingError, setWorkBriefingError] = useState<string>();
  const [navOpen, setNavOpen] = useState(false);
  const [sidebarSearch, setSidebarSearch] = useState<ChatSearchRequest>();
  const [searchReturn, setSearchReturn] = useState<{ chat: ArchivedReadTarget; snapshot: ChatSearchSnapshot; place: AppPlace }>();
  const inSettings = SETTINGS_VIEWS.has(view);
  useResetOnChange([inSettings], () => { if (!inSettings) setSearchReturn(undefined); });
  useResetOnChange([health?.database], () => setSearchReturn(undefined));
  const [paradigm, setParadigm] = useState<"single" | "grid">("single");
  const [dockSectionWidth, setDockSectionWidth] = useState(1280);
  const [fullscreen, setFullscreen] = useState(false);
  const [flushWindow, setFlushWindow] = useState(isFlushWindowDocument);
  const [memoryDraft, setMemoryDraft] = useState<string | null>(null);
  const noticeHost = useNoticeHost();
  const [notesListToggle, setNotesListToggle] = useState(0);
  const [fleetHistoryToggle, setFleetHistoryToggle] = useState(0);
  const [noteCaptureRequest, setNoteCaptureRequest] = useState(0);
  const [noteOpenRequest, setNoteOpenRequest] = useState<{ id: string; nonce: number } | undefined>();
  const [artifactOpenRequest, setArtifactOpenRequest] = useState<{ url: string; nonce: number } | undefined>();
  const consumeNoteOpenRequest = useCallback(() => setNoteOpenRequest(undefined), []);
  const consumeArtifactOpenRequest = useCallback(() => setArtifactOpenRequest(undefined), []);
  const [insightRequest, setInsightRequest] = useState<import("./components/OrgInsights").InsightRequest | undefined>();
  useEffect(() => { if (view !== "usage") setInsightRequest(undefined); }, [view]);
  const [notesChatDefault, setNotesChatDefault] = useState<string | null>(null);
  const [harnessConfigs, setHarnessConfigs] = useState<HarnessConfig[]>([]);
  const [packetAudit, setPacketAudit] = useState<import("./types").MemoryPacketAudit | null>(null);
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<string>();
  const worktreeBySessionRef = useRef(new Map<string, boolean>());
  const [composer, setComposerValue] = useState("");
  const composerDraftRef = useRef({ text: "", revision: 0 });
  const setComposer = useCallback((change: string | ((current: string) => string)) => {
    const current = composerDraftRef.current;
    const text = typeof change === "function" ? change(current.text) : change;
    composerDraftRef.current = { text, revision: current.revision + 1 };
    setComposerValue(text);
  }, []);
  const [referenceChips, setReferenceChips] = useState<ReferenceChipModel[]>([]);
  const resolvedReferences = useRef(new Map<string, ResolveReferenceResult>());
  const [slashCommands, setSlashCommands] = useState<import("./types").SlashCommand[]>([]);
  const [asideSlashCommands, setAsideSlashCommands] = useState<import("./types").SlashCommand[]>([]);
  const [composerSelection, setComposerSelection] = useState<[number, number]>();
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [harnessShortcutIndex, setHarnessShortcutIndex] = useState(0);
  const [harnessShortcutDismissed, setHarnessShortcutDismissed] = useState(false);
  const [harnessShortcutFailure, setHarnessShortcutFailure] = useState<string>();
  const [agentShortcutIndex, setAgentShortcutIndex] = useState(0);
  const [agentShortcutDismissed, setAgentShortcutDismissed] = useState(false);
  const [configuredAgents, setConfiguredAgents] = useState<AgentDefinition[]>([]);
  const [agentShortcutTargets, setAgentShortcutTargets] = useState<AgentDefinition[]>([]);
  const [providerAccounts, setProviderAccounts] = useState<AccountChoice[]>([]);
  const [busy, setBusy] = useState(false);
  const [terminalActivity, setTerminalActivity] = useState<TerminalActivity>();
  const [pinnedAgents, togglePinnedAgent] = usePinnedAgents();
  const [recallOpen, setRecallOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [highlightEntryId, setHighlightEntryId] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const presenceChatRef = useRef<string | null>(null);
  useEffect(() => startPresenceTracking(presence => bridgeApi.recordPresence(presence), window, () => presenceChatRef.current), []);

  const codexVersion = health?.adapters.find(adapter => adapter.id === "codex")?.version ?? undefined;
  const codexUpdate = useCodexUpdate({ installed: codexVersion, setError, invalidateHealth });
  const [forkDraft, setForkDraft] = useState<{ sessionId: string; entryId: string } | null>(null);
  const [forkBusy, setForkBusy] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);
  const [loadedForest, setForest] = useState<SessionForestSnapshot>();
  const [pendingAdoptions, setPendingAdoptions] = useState<WorkerRepositoryBinding[]>([]);
  const [pending, setPending] = useState<{ key: string; sessionId: string; text: string; after?: number; delivery?: "steered" | "queued"; attachments: string[] }[]>([]);
  const [loginTarget, setLoginTarget] = useState<SignInTarget | null>(null);
  const [loginRetry, setLoginRetry] = useState<SignInRetry | null>(null);
  const [agentOnboardingComplete, setAgentOnboardingComplete] = useState(readAgentOnboardingComplete);
  const [firstRunMark, setFirstRunMark] = useState<FirstRunMark | null>(readFirstRun);
  const finishAgentOnboarding = useCallback((setup?: ModelSetupState) => {
    writeAgentOnboardingComplete();
    setAgentOnboardingComplete(true);
    setFirstRunMark(armFirstRun());
    if (setup) acceptModelSetup(setup);
  }, [acceptModelSetup]);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [replyTo, setReplyTo] = useState<ReplyTarget | undefined>();
  const [browserSelections, setBrowserSelections] = useState<BrowserSelectionContext[]>([]);
  const browserSelectionsRef = useRef(browserSelections);
  browserSelectionsRef.current = browserSelections;
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;
  const drafts = useRef(new ComposerDrafts()).current;
  const draftOwnerRef = useRef(selectedSessionId);
  const liveDraftRef = useRef<ComposerDraft>(EMPTY_DRAFT);
  liveDraftRef.current = { text: composer, attachments, ...(replyTo ? { replyTo } : {}) };
  useLayoutEffect(() => {
    const previous = draftOwnerRef.current;
    if (previous === selectedSessionId) return;
    draftOwnerRef.current = selectedSessionId;
    if (previous) drafts.put(previous, { ...liveDraftRef.current, text: composerDraftRef.current.text });
    const next = selectedSessionId ? drafts.take(selectedSessionId) : EMPTY_DRAFT;
    setComposer(next.text);
    setAttachments(next.attachments);
    setReplyTo(next.replyTo);
    setComposerSelection(undefined);
    refreshReferences(next.text);
  }, [selectedSessionId, drafts, setComposer]);
  useEffect(() => {
    if (stateLoaded && drafts.size) drafts.retain(new Set(state.sessions.map(item => item.id)));
  }, [drafts, state.sessions, stateLoaded]);
  const seedDraft = (sessionId: string, text: string) => {
    if (draftOwnerRef.current === sessionId) {
      setComposer(text);
      setAttachments([]);
      setReplyTo(undefined);
      refreshReferences(text);
    } else {
      drafts.put(sessionId, { text, attachments: [] });
    }
  };
  const seedDraftRef = useLatest(seedDraft);
  const consumeDraft = (sessionId: string | undefined, sent: ComposerDraft) => {
    if (draftOwnerRef.current === sessionId) {
      setComposer(current => withoutSentText(current, sent.text));
      setAttachments(current => withoutSentAttachments(current, sent.attachments));
      if (sent.replyTo) setReplyTo(current => withoutSentReply(current, sent.replyTo));
    } else if (sessionId) {
      drafts.put(sessionId, withoutSent(drafts.peek(sessionId), sent));
    }
  };
  const restoreFailedSend = (sessionId: string | undefined, failed: ComposerDraft) => {
    if (draftOwnerRef.current === sessionId) {
      setComposer(current => mergeFailedText(current, failed.text));
      setAttachments(current => mergeFailedAttachments(current, failed.attachments));
      if (failed.replyTo) setReplyTo(current => mergeFailedReply(current, failed.replyTo));
    } else if (sessionId) {
      drafts.put(sessionId, mergeFailedSend(drafts.peek(sessionId), failed));
    }
  };
  const attachBrowserSelection = useCallback((context: BrowserSelectionContext) => {
    if (context.sessionId !== selectedSessionIdRef.current) return;
    const safe = sanitizeBrowserSelection(context, context);
    if (!safe) return;
    setBrowserSelections(current => [...current.filter(item => item.sessionId !== safe.sessionId || item.tabId !== safe.tabId), safe].slice(-4));
    composerRef.current?.focus();
  }, []);
  const invalidateBrowserSelection = useCallback((sessionId: string, tabId: string, navigationId?: number) => {
    setBrowserSelections(current => current.filter(item => item.sessionId !== sessionId || item.tabId !== tabId || (navigationId !== undefined && item.navigationId === navigationId)));
  }, []);
  const [modelSwitch, setModelSwitch] = useState<{ sessionId: string; harness: string; label: string } | null>(null);
  const [asideLifecycle, setAsideLifecycle] = useState<AsideLifecycle>();
  const [storageChatId, setStorageChatId] = useState<string | null>(null);
  const [storageChatHistory, setStorageChatHistory] = useState(readStorageChatHistory);
  const [storageChatStarting, setStorageChatStarting] = useState(false);
  const [notesChatId, setNotesChatId] = useState(readNotesChatId);
  const [notesChatStarting, setNotesChatStarting] = useState(false);
  const [askOriginChat, setAskOriginChat] = useState(readAskOriginChat);
  const [suggestionSettings, setSuggestionSettings] = useState<SuggestionSettingsSnapshot>();
  const refreshReferences = (text: string) => {
    const tokens = findReferences(text);
    const missing = tokens.filter(token => !resolvedReferences.current.has(token));
    if (missing.length === 0) {
      setReferenceChips(tokens.map(token => ({ token, alias: referenceAlias(token), resolved: resolvedReferences.current.get(token)! })));
      return;
    }
    void Promise.all(missing.map(token => bridgeApi.resolveReference(token)))
      .then(results => {
        missing.forEach((token, index) => resolvedReferences.current.set(token, results[index]));
        setReferenceChips(tokens.map(token => ({ token, alias: referenceAlias(token), resolved: resolvedReferences.current.get(token)! })));
      })
      .catch(() => { });
  };
  const removeReference = (chip: ReferenceChipModel) => {
    resolvedReferences.current.delete(chip.token);
    setReferenceChips(current => current.filter(candidate => candidate.token !== chip.token));
    setComposer(current => removeReferenceToken(current, chip.token));
  };
  const mentionChat = (chat: Session) => {
    setComposer(current => {
      const next = insertMention(current, chat.id);
      refreshReferences(next);
      return next;
    });
  };
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRun[]>([]);
  const [workflowNames, setWorkflowNames] = useState<Map<string, string>>(() => new Map());
  const [focusWorkflowRun, setFocusWorkflowRun] = useState<{ workflowId: string; runId: string } | null>(null);
  const [reviewFocus, setReviewFocus] = useState<string>();
  const clearReviewFocus = useCallback(() => setReviewFocus(undefined), []);
  const activeReviews = useActiveReviews();
  const clearFocusWorkflowRun = useCallback(() => setFocusWorkflowRun(null), []);
  const notifiedWorkflowRuns = useRef(new Set<string>());
  const workflowNamesRef = useRef(workflowNames);
  workflowNamesRef.current = workflowNames;
  useEffect(() => {
    let disposed = false;
    const stops: Array<() => void> = [];
    const refresh = async () => {
      try {
        const [list, recent] = await Promise.all([bridgeApi.listWorkflows(), bridgeApi.listWorkflowRuns({ limit: 100 })]);
        if (disposed) return;
        setWorkflowNames(new Map(list.workflows.map(workflow => [workflow.id, workflow.name])));
        setWorkflowRuns(recent.runs);
      } catch {
      }
    };
    void refresh();
    void bridgeApi.onWorkflowsChanged(() => void refresh()).then(stop => disposed ? stop() : stops.push(stop));
    void bridgeApi.onWorkflowRunChanged(({ run }) => {
      setWorkflowRuns(current => [run, ...current.filter(candidate => candidate.id !== run.id)]);
      const name = workflowNamesRef.current.get(run.workflowId) ?? "A workflow";
      const wantsSuccess = run.status === "succeeded"
        ? bridgeApi.getWorkflow(run.workflowId).then(({ workflow }) => workflow.definition.notify?.onSuccess ?? false).catch(() => false)
        : Promise.resolve(false);
      void wantsSuccess.then(onSuccess => {
        const notice = workflowNotification(run, name, onSuccess, notifiedWorkflowRuns.current);
        if (notice) void notifyAttention(notice.title, notice.body);
      });
    }).then(stop => disposed ? stop() : stops.push(stop));
    return () => { disposed = true; stops.forEach(stop => stop()); };
  }, []);
  const openWorkflowRun = useCallback((run: WorkflowRun) => {
    setFocusWorkflowRun({ workflowId: run.workflowId, runId: run.id });
    setView("workflows");
  }, []);

  const [workflowDraft, setWorkflowDraft] = useState<WorkflowDraft | null>(null);
  const clearWorkflowDraft = useCallback(() => setWorkflowDraft(null), []);
  const saveChatAsWorkflow = async (chat: Session) => {
    try {
      const { draft } = await bridgeApi.draftWorkflowFromSession(chat.id);
      setWorkflowDraft(draft);
      setView("workflows");
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't turn this chat into a workflow."));
    }
  };

  const forkChatFromSidebar = async (chat: Session) => {
    try {
      const resolved = await bridgeApi.resolveReference(chat.id);
      if (resolved.kind !== "session" || !resolved.activeEntryId) {
        setError(`${chat.title?.trim() || chat.label} has no messages to fork yet.`);
        return;
      }
      setForkDraft({ sessionId: chat.id, entryId: resolved.activeEntryId });
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't open this chat to fork it."));
    }
  };

  const [fallbackNotice, setFallbackNotice] = useState<string>();
  const [agentDispatchNotice, setAgentDispatchNotice] = useState<string>();
  const [archiveNotice, setArchiveNotice] = useState<{ title?: string; message: string; retained: boolean }>();
  const archivingChatIds = useRef(new Set<string>());
  const fallbackNoticeShownRef = useRef(false);
  const [usageByProvider, setUsageByProvider] = useState<Partial<Record<UsageProvider, UsageSnapshot>>>({});
  const refreshMeter = useCallback(() => {
    Promise.all([bridgeApi.refreshMeter(), bridgeApi.refreshUsageOverview()])
      .catch(value => setError(errorMessage(value)));
  }, []);
  const openMeter = useCallback(() => {
    void bridgeApi.openMeterPanel().catch(value => setError(errorMessage(value)));
    refreshMeter();
  }, [refreshMeter]);
  const startedRef = useRef<Set<string>>(new Set());
  const pendingWelcomeMessageRef = useRef<{ sessionId: string; text: string; attachments: ComposerAttachment[] } | null>(null);
  const forestKeyRef = useRef("");
  const forestCacheRef = useRef(new ForestCache());
  const prefetchingRef = useRef(new Set<string>());
  const prefetchSession = useCallback((sessionId: string) => {
    if (sessionId === selectedSessionIdRef.current || forestCacheRef.current.has(sessionId) || prefetchingRef.current.has(sessionId)) return;
    prefetchingRef.current.add(sessionId);
    void (async () => {
      try {
        const digest = await bridgeApi.sessionForestDigest(sessionId).catch(() => undefined);
        const page = await bridgeApi.sessionForest(sessionId, { limit: FIRST_PAGE_ENTRIES }).catch(() => undefined);
        if (!page || forestCacheRef.current.has(sessionId) || sessionId === selectedSessionIdRef.current) return;
        if (pageIsComplete(page)) forestCacheRef.current.set(sessionId, page, digest);
        else forestCacheRef.current.set(sessionId, markPartialForest(page));
      } finally {
        prefetchingRef.current.delete(sessionId);
      }
    })();
  }, []);
  const [liveReplay] = useState(() => createLiveReplay({
    replay: (sessionId, afterSequence, limit) => bridgeApi.replaySessionEvents(sessionId, afterSequence, limit),
    deliver: events => startTransition(() => setAgentEvents(current => appendAgentEventBatch(current, events))),
  }));
  const browserSessionRef = useRef<string>();
  const workQueryError = workBoardQueryError ? friendlyError(workBoardQueryError, "Try again.") : undefined;
  const workError = workBoard === undefined ? workQueryError : undefined;
  const workRefreshError = workBoard === undefined ? undefined : workBriefingError ?? workQueryError;

  const reload = useMemo(() => createCoalescedRefresh(async () => {
    const [nextState, config] = await Promise.all([bridgeApi.state(), bridgeApi.configState()]);
    setState(nextState);
    setStateLoaded(true);
    setPermissionPolicy(config.permissionPolicy);
    setAgentShortcutTargets(config.agents);
    const enabledHarnesses = new Set(config.harnesses.filter(harness => harness.enabled).map(harness => harness.id));
    setConfiguredAgents(config.agents.filter(agent => enabledHarnesses.has(agent.harness)));
    setProviderAccounts(accountChoices(config.harnesses));
    setHarnessConfigs(config.harnesses);
  }, { maxPauseMs: STATE_RELOAD_MAX_PAUSE_MS }), []);
  useEffect(() => bridgeApi.onBackendAttached(() => {
    void reload()
      .then(() => setError(current => isTransportError(current) ? undefined : current))
      .catch(value => setError(errorMessage(value)));
  }), [reload]);
  useEffect(() => {
    void reload().catch(value => setError(errorMessage(value)));
    let offState: (() => void) | undefined;
    let offAgent: (() => void) | undefined;
    let offLagged: (() => void) | undefined;
    let offUsage: (() => void) | undefined;
    let offAdapters: (() => void) | undefined;
    let offProviderLogin: (() => void) | undefined;
    let active = true;
    const reloadHealth = invalidateHealth;
    void bridgeApi.onStateChanged(() => {
      void reload().catch(value => { if (active) setError(errorMessage(value)); });
    }).then(fn => {
      if (!active) { fn(); return; }
      offState = fn;
    });
    void bridgeApi.onTerminalExited(exit => {
      if (active && exit.sessionId === "provider-login") reloadHealth();
    }).then(fn => {
      if (!active) { fn(); return; }
      offProviderLogin = fn;
    });
    void bridgeApi.onAdaptersChanged(reloadHealth).then(fn => {
      if (!active) { fn(); return; }
      offAdapters = fn;
      reloadHealth();
    }).catch(value => {
      if (!active) return;
      setError(errorMessage(value));
      reloadHealth();
    });
    const display = createDisplayScheduler(batch => {
      startTransition(() => setAgentEvents(current => appendAgentEventBatch(current, batch)));
    }, {
      frame: callback => window.requestAnimationFrame(callback),
      cancelFrame: id => window.cancelAnimationFrame(id),
      timeout: (callback, ms) => window.setTimeout(callback, ms),
      cancelTimeout: id => window.clearTimeout(id),
    });
    void bridgeApi.onAgentEvent(event => {
      display.push(event);
      liveReplay.observe(event);
      const target = loginSessionRef.current;
      if (active && target?.id === event.sessionId) {
        const provider = providerSignInForEvent(target.harness, event);
        const signIn = provider ? signInTarget(provider, target) : null;
        if (signIn) {
          setLoginTarget(current => current ?? signIn);
          setLoginRetry(current => current ?? { sessionId: target.id });
        }
      }
    }).then(fn => {
      if (!active) { fn(); return; }
      offAgent = fn;
    });
    void bridgeApi.onStreamLagged(() => {
      forestKeyRef.current = "";
      liveReplay.lagged();
    }).then(fn => {
      if (!active) { fn(); return; }
      offLagged = fn;
    });
    void bridgeApi.onAccountUsage(payload => {
      if (!active) return;
      if (payload.provider === "codex") return;
      const snapshot = extractUsageSnapshot({ rateLimits: payload.rateLimits });
      if (!snapshot) {
        setUsageByProvider(current => {
          if (!(payload.provider in current)) return current;
          const next = { ...current };
          delete next[payload.provider];
          return next;
        });
        return;
      }
      setUsageByProvider(current => ({ ...current, [payload.provider]: snapshot }));
    }).then(fn => {
      if (!active) { fn(); return; }
      offUsage = fn;
    });
    let offMeter: (() => void) | undefined;
    void bridgeApi.onMeterTray(action => {
      if (active && action === "refresh") refreshMeter();
    }).then(fn => { if (!active) { fn(); return; } offMeter = fn; });
    return () => {
      active = false;
      offState?.(); offAgent?.(); offLagged?.(); offUsage?.(); offAdapters?.(); offProviderLogin?.(); offMeter?.();
      display.dispose();
    };
  }, [invalidateHealth, liveReplay, openMeter, refreshMeter, reload]);
  useEffect(() => {
    const open = (event: Event) => {
      const sessionId = (event as CustomEvent<{ sessionId?: unknown }>).detail?.sessionId;
      if (typeof sessionId === "string" && sessionId) openSessionRef.current(sessionId);
    };
    window.addEventListener(WEB_NOTIFICATION_OPEN, open);
    return () => window.removeEventListener(WEB_NOTIFICATION_OPEN, open);
  }, []);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void import("@tauri-apps/api/event").then(({ listen }) => listen(ACTION_EVENT, async event => {
      const action = parseNotificationAction(event.payload);
      if (!action) return;
      if (action.action === "open") { openSessionRef.current(action.sessionId); return; }
      try {
        const result = await bridgeApi.resolveApproval(action.sessionId, action.eventId, action.action === "allow-once" ? "accept" : "decline");
        if (result.disposition === "alreadyResolved") void notifyAttention("Handled already", "That approval was answered somewhere else.");
        await reload();
      } catch (error) {
        setError(errorMessage(error));
      }
    })).then(dispose => {
      if (cancelled) dispose();
      else unlisten = dispose;
    });
    return () => { cancelled = true; unlisten?.(); };
  }, [reload]);
  const [attentionToasts, setAttentionToasts] = useState<AttentionToast[]>([]);
  const attentionSessionsRef = useRef<Session[]>(state.sessions);
  attentionSessionsRef.current = state.sessions;
  const presenceRef = useRef<Presence>({ focused: false, onScreen: new Set() });
  const attentionSettings = useAttentionSettings();
  const attentionSettingsRef = useRef(attentionSettings);
  attentionSettingsRef.current = attentionSettings;
  const showAttention = useCallback((item: AttentionItem) => {
    const sessionId = item.sessionId;
    const decision = decide(item, presenceRef.current, attentionSettingsRef.current);
    if (!sessionId || !decision) return;
    const copy = attentionCopy(item, attentionSessionsRef.current.find(session => session.id === sessionId));
    const toast: AttentionToast = {
      key: attentionToastKey(item),
      sessionId,
      copy,
      firedAt: Date.now(),
      durationMs: decision.durationMs,
      ...(item.kind === "escalation" ? { actionLabel: "Deliver now" } : {}),
    };
    if (decision.toast) setAttentionToasts(current => [...current.filter(existing => existing.sessionId !== sessionId), toast].slice(-TOAST_QUEUE_MAX));
    if (decision.banner) void notifyAttention(copy.headline, copy.detail, { sessionId, approvalEventId: item.approvalEventId ?? null });
    if (decision.sound) playAttentionSound(item.kind, item.severity);
  }, []);
  useAttentionFeed(showAttention);
  useEffect(() => {
    if (selectedSessionId && view === "workspace") void bridgeApi.markAttentionSeen(selectedSessionId).catch(() => undefined);
  }, [selectedSessionId, view]);
  const visibleSessions = useMemo(() => state.sessions.filter(s => !isHiddenSession(s)), [state.sessions]);
  const sessionIdsKey = useMemo(() => visibleSessions.map(item => item.id).sort().join(","), [visibleSessions]);
  const unread = useUnreadSummary(sessionIdsKey);
  useEffect(() => { void bridgeApi.setUnreadBadge(unread.total).catch(() => undefined); }, [unread.total, unread.needsYou]);
  const windowFocused = useWindowFocused();
  const [missionStage, setMissionStage] = useState<string[]>([]);
  const onScreenKey = view === "workspace" && paradigm !== "grid" ? selectedSessionId ?? "" : missionStage.join(",");
  const onScreenIds = useMemo(() => onScreenKey ? onScreenKey.split(",") : [], [onScreenKey]);
  const heldUnreadRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const held = [...heldUnreadRef.current].filter(id => onScreenIds.includes(id));
    if (held.length !== heldUnreadRef.current.size) heldUnreadRef.current = new Set(held);
  }, [onScreenIds]);
  const bannerOwner = useBannerOwner(windowFocused);
  presenceRef.current = { focused: windowFocused, onScreen: new Set(onScreenIds), bannerOwner };
  useEffect(() => {
    if (!windowFocused) return;
    for (const id of onScreenIds) {
      if (unread.bySession[id] && !heldUnreadRef.current.has(id)) void bridgeApi.markAttentionSeen(id).catch(() => undefined);
    }
  }, [windowFocused, onScreenIds, unread]);
  const markChatRead = useCallback((chatId: string) => {
    heldUnreadRef.current = new Set([...heldUnreadRef.current].filter(id => id !== chatId));
    const parentOf = new Map(state.sessions.map(item => [item.id, item.parentSessionId]));
    const rootOf = (id: string) => {
      const visited = new Set<string>();
      let current = id;
      while (!visited.has(current)) {
        visited.add(current);
        const parent = parentOf.get(current);
        if (!parent) break;
        current = parent;
      }
      return current;
    };
    const tree = Object.keys(unread.bySession).filter(id => rootOf(id) === chatId);
    for (const id of new Set([chatId, ...tree])) void bridgeApi.markAttentionSeen(id).catch(() => undefined);
  }, [state.sessions, unread.bySession]);
  const arrangeSidebarChats = useCallback((params: ArrangeChatsParams) => {
    void arrangeChats(params).then(result => { if (!result.ok) setError(result.message); });
  }, []);
  const markChatUnread = useCallback((chatId: string) => {
    if (onScreenIds.includes(chatId)) heldUnreadRef.current = new Set([...heldUnreadRef.current, chatId]);
    void bridgeApi.markAttentionUnread(chatId).catch(() => undefined);
  }, [onScreenIds]);
  useThemePreference();
  useEffect(() => { setNavOpen(false); setRecallOpen(false); setHighlightEntryId(null); }, [view, selectedSessionId]);
  useEffect(() => {
    if (selectedSessionId || view !== "workspace" || paradigm !== "single") setNewChatDraft(null);
  }, [selectedSessionId, view, paradigm]);
  useEffect(() => {
    if (view !== "memory") setMemoryDraft(null);
  }, [view]);
  useEffect(() => {
    if (view !== "notes") return;
    let current = true;
    bridgeApi.getChatDefaults()
      .then(defaults => { if (current) setNotesChatDefault(defaults.application.defaults.model?.harness ?? null); })
      .catch(() => { if (current) setNotesChatDefault(null); });
    return () => { current = false; };
  }, [view]);

  useEffect(() => installZoom(), []);
  useEffect(() => startAppPreferenceSync(bridgeApi), []);

  useEffect(() => {
    const place: AppPlace = { view, sessionId: selectedSessionId ?? null, paradigm, appId: view === "personal-app" ? personalAppId : null };
    if (skipNavRecord.current) {
      skipNavRecord.current = false;
      return;
    }
    setNavPlaces(current => recordPlace(current.stack, current.index, place));
  }, [view, selectedSessionId, paradigm, personalAppId]);

  const applyPlace = useCallback((place: AppPlace) => {
    skipNavRecord.current = true;
    setView(place.view);
    if (place.view === "personal-app") setPersonalAppId(place.appId ?? null);
    setSelectedSessionId(place.sessionId ?? undefined);
    setParadigm(place.paradigm);
  }, []);

  const goBack = useCallback(() => {
    if (navPlaces.index <= 0) return;
    const index = navPlaces.index - 1;
    applyPlace(navPlaces.stack[index]);
    setNavPlaces(current => ({ ...current, index }));
  }, [applyPlace, navPlaces]);

  const goForward = useCallback(() => {
    if (navPlaces.index >= navPlaces.stack.length - 1) return;
    const index = navPlaces.index + 1;
    applyPlace(navPlaces.stack[index]);
    setNavPlaces(current => ({ ...current, index }));
  }, [applyPlace, navPlaces]);

  const canBack = navPlaces.index > 0;
  const canForward = navPlaces.index < navPlaces.stack.length - 1;
  const leaveSettings = useCallback(() => {
    const place = navPlaces.stack.slice(0, navPlaces.index).reverse().find(entry => !SETTINGS_VIEWS.has(entry.view))
      ?? { view: "workspace" as const, sessionId: selectedSessionId ?? null, paradigm: "single" as const };
    if (place.view === "personal-app") setPersonalAppId(place.appId ?? null);
    setSelectedSessionId(place.sessionId ?? undefined);
    setParadigm(place.paradigm);
    setView(place.view);
  }, [navPlaces, selectedSessionId]);
  const goHome = useCallback(() => {
    const place = navPlaces.stack.slice(0, navPlaces.index).reverse().find(entry => entry.view === "workspace" && entry.paradigm === "single");
    setSelectedSessionId((place ? place.sessionId : selectedSessionId) ?? undefined);
    setParadigm("single");
    setView("workspace");
  }, [navPlaces, selectedSessionId]);
  const toggleMissionSidebar = () => {
    if (isDrawerWidth()) setNavOpen(open => !open);
    else setMissionSidebarOpen(open => !open);
  };
  useEffect(() => {
    const previous = browserSessionRef.current;
    browserSessionRef.current = selectedSessionId;
    if (previous !== selectedSessionId) setBrowserSelections([]);
    if (previous && previous !== selectedSessionId) void bridgeApi.browserBridgeState().then(browser => browser.lease ? bridgeApi.detachBrowser() : undefined).catch(() => undefined);
  }, [selectedSessionId]);

  const adapters = useMemo(() => health?.adapters ?? [], [health?.adapters]);
  const registryHarnessIds = useMemo(
    () => adapters.map(adapter => adapter.id).filter(id => !BUILT_IN_HARNESSES.has(id)).sort().join(" "),
    [adapters],
  );
  useEffect(() => {
    if (!registryHarnessIds) return;
    void Promise.resolve()
      .then(() => bridgeApi.acpRegistry())
      .catch(cause => { console.warn("[bridge] acpRegistry refresh failed", cause); });
  }, [registryHarnessIds]);
  const adaptersReady = adapters.some(adapter => adapter.available);
  const topSessions = useMemo(() => visibleSessions.filter(s => s.harness !== "shell" && !s.parentSessionId), [visibleSessions]);
  const session = state.sessions.find(s => s.id === selectedSessionId && s.harness !== "shell" && !isHiddenSession(s));
  const composerOwnerRef = useRef<string>();
  composerOwnerRef.current = view === "workspace" && paradigm !== "grid" ? session?.id : undefined;
  presenceChatRef.current = view === "workspace" ? session?.id ?? null : null;
  const forest = loadedForest?.sessionId === session?.id ? loadedForest : undefined;
  const workspace = session?.workspaceId ? state.workspaces.find(w => w.id === session.workspaceId) : undefined;
  const projectName = (workspace?.projectId ? state.projects.find(p => p.id === workspace.projectId)?.name : undefined) ?? workspace?.title ?? undefined;
  const hasRepo = !!workspace?.path;
  const shellFolder = folderName(session?.cwd ?? workspace?.path);
  const githubWorkspaceId = hasRepo ? workspace?.id : undefined;
  const isDirectChat = session?.kind === "direct";
  const importedSource = useMemo(() => {
    if (session?.kind !== "imported") return undefined;
    const payload = forest?.entries.find(entry => entry.sessionId === session.id)?.payload;
    const fingerprint = payload?.sourcePathFingerprint;
    const tool = payload?.importSource;
    return {
      fingerprint: typeof fingerprint === "string" ? fingerprint : undefined,
      tool: typeof tool === "string" ? tool : undefined,
    };
  }, [forest?.entries, session?.id, session?.kind]);
  useEffect(() => { setAgentDispatchNotice(undefined); }, [session?.id]);
  const [importContinuation, setImportContinuation] = useState<{ sessionId: string; plan: ImportContinuation }>();
  useEffect(() => {
    if (session?.kind !== "imported") return;
    let cancelled = false;
    const sessionId = session.id;
    bridgeApi.importContinuation(sessionId)
      .then(plan => { if (!cancelled) setImportContinuation({ sessionId, plan }); })
      .catch(() => { if (!cancelled) setImportContinuation(undefined); });
    return () => { cancelled = true; };
  }, [session?.id, session?.kind]);
  const continuation = session?.kind === "imported" && importContinuation?.sessionId === session.id
    ? continuationNotice(importContinuation.plan, importedSource?.tool) : undefined;

  const dockKey = workspace?.id ?? session?.id;
  const [dock, dispatchDock] = useDockLayout(dockKey);
  const dockRef = useRef(dock);
  dockRef.current = dock;
  const dockSheet = dockSectionWidth < DOCK_SHEET_THRESHOLD;
  const [overviewPreferred, setOverviewPreferred] = useOverviewPreference();
  const dockSectionObserver = useRef<ResizeObserver | null>(null);
  const dockSectionRef = useCallback((element: HTMLElement | null) => {
    dockSectionObserver.current?.disconnect();
    dockSectionObserver.current = null;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number" && width > 0) setDockSectionWidth(width);
    });
    observer.observe(element);
    dockSectionObserver.current = observer;
  }, []);
  const dockTaskBadge = useMemo(() => {
    const rows = session ? activeAgentRows(session.id, visibleSessions, forest?.workerRuntimes ?? [], new Set()) : [];
    const tones = rows.map(row => workerStatus(row.session, row.runtime).tone);
    const running = tones.filter(tone => tone === "working").length + (terminalActivity?.running ?? 0);
    const attention = tones.includes("waiting");
    return { running, attention };
  }, [session, forest?.workerRuntimes, visibleSessions, terminalActivity?.running]);
  const [connectorToasts, setConnectorToasts] = useState<ConnectorToast[]>([]);
  const [connectorUnread, setConnectorUnread] = useState(0);
  const [connectorFocus, setConnectorFocus] = useState<string>();
  const connectorAttention = connectorToasts.some(toast => !toast.settled);
  const [contextLensFor, setContextLensFor] = useState<string | null>(null);
  useEffect(() => setContextLensFor(null), [selectedSessionId]);

  const chatPrs = useChatPullRequests(session?.id, workspace?.id);
  const chatGitActions = hasRepo && !session?.parentSessionId && session?.kind !== "worker";
  const { ready: remoteReady, checkout, refresh: refreshRemote, record: recordRemote } = useRemoteBranch(session?.id, workspace?.id, workspace?.branch, chatGitActions);
  const listPrs = useSidebarPullRequests();
  const sidebarPrs = useMemo(
    () => (session?.id && chatPrs.loaded ? { ...listPrs, [session.id]: chatPrs.prs } : listPrs),
    [listPrs, session?.id, chatPrs.loaded, chatPrs.prs],
  );
  const backgroundTaskCount = useBackgroundTaskCount(session?.id);
  const chatChanges = useChatChanges(session?.id, hasRepo && !!workspace);
  const review = workspace ? reviewBadge(chatChanges.result, chatChanges.loaded, workspace) : null;
  const reviewScope = review?.scope;
  const reviewFiles = review?.files;
  const cutOffReview = useMemo(() => reviewScope && reviewFiles ? { scope: reviewScope, files: reviewFiles } : undefined, [reviewScope, reviewFiles]);
  const dockPanes: DockPaneDescriptor[] = [
    { id: "work", label: "Work", icon: ListChecks, available: true, badge: (chatPrs.prs.length + backgroundTaskCount) || undefined, alert: chatPrs.prs.some(pr => ["failing", "conflicts"].includes(chatPrStatus(pr).phase)) || undefined },
    { id: "changes", label: "Changes", icon: FileCode2, available: hasRepo && !!workspace, unavailableReason: "Changes needs a repository. This chat has no worktree to diff.", badge: review?.files || undefined },
    { id: "code", label: "Files", icon: FolderTree, available: hasRepo && !!workspace, unavailableReason: "Files needs a repository. This chat has no worktree to read files from." },
    { id: "terminal", label: "Terminal", icon: APP_GLYPHS.terminals, available: hasRepo && !!workspace, unavailableReason: "The terminal needs a repository. This chat has no worktree to run a shell in.", badge: terminalActivity && terminalActivity.running > 1 ? terminalActivity.running : undefined, alert: terminalActivity?.attention || undefined },
    { id: "browser", label: "Browser", icon: Monitor, available: true },
    { id: "device", label: "Device", icon: Smartphone, available: true },
    { id: "transcript", label: "Transcript", icon: Braces, available: true },
    { id: "tasks", label: "Agents", icon: Activity, available: true, badge: dockTaskBadge.running || undefined, alert: dockTaskBadge.attention || undefined },
    { id: "github", label: "GitHub", icon: APP_GLYPHS.pulls, available: hasRepo && !!workspace, unavailableReason: "GitHub needs a repository. This chat has no worktree with a remote." },
    ...(INBOX_PANE_ENABLED ? [{ id: "inbox" as const, label: "Inbox", icon: Inbox, available: true, badge: connectorUnread || undefined, alert: connectorAttention || undefined }] : []),
  ];
  const [addedDockPanes, addDockPane] = useAddedPanes(session?.id);
  const dockStrip = splitDockPanes(dockPanes, { active: dock.pane, added: addedDockPanes, visited: dock.visited });
  useEffect(() => {
    if (!INBOX_PANE_ENABLED && dock.open && dock.pane === "inbox") dispatchDock({ type: "open-pane", pane: "transcript" });
  }, [dock.open, dock.pane, dispatchDock]);
  const dockExpandedVisible = dock.open && dock.expanded && !fullscreen;
  const overviewShown = overviewPreferred && !dock.open && !dockSheet && !fullscreen;

  const [codeReveal, setCodeReveal] = useState<{ path: string; line?: number; nonce: number }>();
  const revealNonce = useRef(0);
  useEffect(() => {
    setCodeReveal(undefined);
  }, [workspace?.id]);
  function quoteToComposer(path: string, range?: HunkRange) {
    setComposer(current => {
      const mentioned = appendFileMention(current, path);
      return range ? `${mentioned}lines ${range.start}-${range.end} ` : mentioned;
    });
    composerRef.current?.focus();
  }
  const followUpToComposer = useCallback((text: string) => {
    setComposer(current => current.trim() ? `${current.trimEnd()}\n${text}` : text);
    composerRef.current?.focus();
  }, [setComposer]);
  const continueToComposer = useCallback(() => {
    setComposer(current => appendContinuation(current));
    composerRef.current?.focus();
  }, [setComposer]);
  const replyToComposer = useCallback((item: ConversationItem) => {
    const target = replyTargetFor(item);
    if (!target) return;
    setReplyTo(target);
    composerRef.current?.focus();
  }, []);
  const citeToComposer = useCallback((target: ReplyTarget) => {
    setReplyTo(target);
    composerRef.current?.focus();
  }, []);
  const revealEntryRef = useRef<(entryId: string) => void>(() => {});
  revealEntryRef.current = revealEntryInConversation;
  const revealConversationEntry = useCallback((entryId: string) => revealEntryRef.current(entryId), []);
  function revealEntryInConversation(entryId: string) {
    if (dockRef.current.expanded) dispatchDock({ type: "toggle-expanded" });
    setHighlightEntryId(entryId);
    requestAnimationFrame(() => {
      document.getElementById(`forest-entry-${entryId}`)?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    });
    window.setTimeout(() => {
      setHighlightEntryId(current => current === entryId ? null : current);
    }, 3000);
  }
  const runWorkspaceId = hasRepo ? workspace?.id : undefined;
  const runInTerminal = useCallback((command: string) => {
    if (!runWorkspaceId) return Promise.reject(new Error("This chat has no terminal."));
    dispatchDock({ type: "open-pane", pane: "terminal" });
    return requestTerminalRun(runWorkspaceId, command);
  }, [runWorkspaceId, dispatchDock]);
  const reviewTurnChanges = useCallback(() => dispatchDock({ type: "open-pane", pane: "changes" }), [dispatchDock]);
  function openFileInDock(path: string, line?: number) {
    revealNonce.current += 1;
    setCodeReveal({ path, line, nonce: revealNonce.current });
    dispatchDock({ type: "open-pane", pane: "code" });
  }
  const [agentFocus, setAgentFocus] = useState<AgentFocus>();
  const agentFocusNonce = useRef(0);
  useEffect(() => {
    setAgentFocus(undefined);
  }, [session?.id]);
  function showAgentInDock(sessionId: string) {
    agentFocusNonce.current += 1;
    setAgentFocus({ sessionId, nonce: agentFocusNonce.current });
    dispatchDock({ type: "open-pane", pane: "tasks" });
  }
  const showAgentsInDock = useCallback(() => {
    agentFocusNonce.current += 1;
    setAgentFocus({ sessionId: null, nonce: agentFocusNonce.current });
    dispatchDock({ type: "open-pane", pane: "tasks" });
  }, [dispatchDock]);

  const githubIntentNonce = useRef(0);
  const [githubIntent, setGithubIntent] = useState<{ view: GithubLinkView; nonce: number }>();
  const [githubToasts, setGithubToasts] = useState<CiToast[]>([]);
  const [reviewToasts, setReviewToasts] = useState<ReviewToast[]>([]);
  const [importToast, setImportToast] = useState<ImportJob | null>(null);
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void bridgeApi.onImportProgress(job => {
      if (job.status === "running") return;
      setImportToast(job);
      const notice = importNotice(job, importSourceLabel(job.tool));
      void notifyAttention(notice.title, notice.body);
    }).then(unlisten => { if (disposed) unlisten(); else stop = unlisten; });
    return () => { disposed = true; stop?.(); };
  }, []);
  const [trailSummaries, setTrailSummaries] = useState<TrailSummary[]>([]);
  const [trailId, setTrailId] = useState<string | null>(null);
  const [trailToasts, setTrailToasts] = useState<TrailToast[]>([]);
  const [addToTrail, setAddToTrail] = useState<{ member: TrailMemberRef; title: string; workspaceId: string | null } | null>(null);
  const [githubJumpHint, setGithubJumpHint] = useState<string>();

  const openGithubPane = useCallback((view: GithubLinkView) => {
    githubIntentNonce.current += 1;
    setGithubIntent({ view, nonce: githubIntentNonce.current });
    setView("workspace");
    setParadigm("single");
    dispatchDock({ type: "open-pane", pane: "github" });
  }, [dispatchDock]);

  function openPullRequestPane(number: number) {
    openGithubPane({ kind: "pull", number, tab: "conversation" });
  }

  const [workFocus, setWorkFocus] = useState<WorkFocus>();
  const workFocusNonce = useRef(0);
  useEffect(() => setWorkFocus(undefined), [session?.id]);
  const showWorkInDock = useCallback((number?: number) => {
    workFocusNonce.current += 1;
    setWorkFocus({ number, nonce: workFocusNonce.current });
    dispatchDock({ type: "open-pane", pane: "work" });
  }, [dispatchDock]);
  const draftPullRequestFix = useCallback((pr: SessionPullRequest) => followUpToComposer(fixPrompt(pr)), [followUpToComposer]);

  const githubWorkspaceIdRef = useRef(githubWorkspaceId);
  githubWorkspaceIdRef.current = githubWorkspaceId;
  const resolveGithubRepository = useCallback(async (id: string): Promise<GithubRepository | null> => {
    try {
      const status = await bridgeApi.githubStatus(id);
      return status.availability.status === "available" ? status.repository ?? null : null;
    } catch {
      return null;
    }
  }, []);

  const [githubLinkChoice, setGithubLinkChoice] = useState<{ url: string; link: GithubLink; workspaceId: string }>();
  const routeGithubLink = useCallback(async (url: string): Promise<boolean> => {
    const link = parseGithubLink(url);
    if (!link || !githubWorkspaceId) return false;
    const repository = await resolveGithubRepository(githubWorkspaceId);
    if (githubWorkspaceIdRef.current !== githubWorkspaceId) return false;
    if (!githubLinkMatchesRepository(link, repository)) return false;
    setGithubLinkChoice({ url, link, workspaceId: githubWorkspaceId });
    return true;
  }, [githubWorkspaceId, resolveGithubRepository]);

  const confirmGithubLinkInline = useCallback(async (): Promise<void> => {
    const choice = githubLinkChoice;
    if (!choice) return;
    setGithubLinkChoice(undefined);

    const repository = githubWorkspaceIdRef.current === choice.workspaceId
      ? await resolveGithubRepository(choice.workspaceId)
      : null;
    if (
      githubWorkspaceIdRef.current !== choice.workspaceId
      || !githubLinkMatchesRepository(choice.link, repository)
    ) {
      await openInSystemBrowser(choice.url);
      return;
    }
    openGithubPane(choice.link.view);
  }, [githubLinkChoice, openGithubPane, resolveGithubRepository]);

  const routeInternalLink = useCallback((url: string): boolean | Promise<boolean> => {
    if (parseArtifactLink(url)) {
      setView("notes");
      setArtifactOpenRequest(current => ({ url: url.trim(), nonce: (current?.nonce ?? 0) + 1 }));
      return true;
    }
    const insight = parseInsightLink(url);
    if (insight) {
      setView("usage");
      setInsightRequest(current => ({ ...insight, nonce: (current?.nonce ?? 0) + 1 }));
      return true;
    }
    const noteId = parseNoteLink(url);
    if (!noteId) return routeGithubLink(url);
    setView("notes");
    setNoteOpenRequest(current => ({ id: noteId, nonce: (current?.nonce ?? 0) + 1 }));
    return true;
  }, [routeGithubLink]);

  useEffect(() => {
    setInternalLinkRouter(routeInternalLink);
    return () => setInternalLinkRouter(undefined);
  }, [routeInternalLink]);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void bridgeApi.onBrowserArtifactLink(url => { if (parseArtifactLink(url)) routeInternalLink(url); })
      .then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; unlisten?.(); };
  }, [routeInternalLink]);

  useEffect(() => {
    let live = true;
    const read = () => {
      void bridgeApi.accountStatus().then(
        status => { if (live) setPagesOrigin(status.state === "signed_in" ? status.pagesOrigin : null); },
        cause => { console.warn("[bridge] accountStatus refresh failed", cause); },
      );
    };
    read();
    const unlisten = bridgeApi.onAccountChanged(read);
    return () => { live = false; void unlisten.then(stop => stop()); };
  }, []);

  function openWorkspacePullRequest(workspaceId: string, number: number, missing: string) {
    if (workspace?.id !== workspaceId) {
      const target = visibleSessions.find(candidate => candidate.workspaceId === workspaceId && !candidate.parentSessionId);
      if (!target) {
        setError(missing);
        return;
      }
      openSession(target.id);
    }
    openPullRequestPane(number);
  }

  function openCiToast(toast: CiToast) {
    setGithubToasts(current => current.filter(item => item.key !== toast.key));
    openWorkspacePullRequest(toast.payload.workspaceId, toast.payload.number, `CI finished on ${toast.payload.headBranch}, but its workspace has no open chat to show it in.`);
  }

  function openReviewToast(toast: ReviewToast) {
    setReviewToasts(current => current.filter(item => item.key !== toast.key));
    openWorkspacePullRequest(toast.job.workspaceId, toast.job.number, `${toast.headline}, but its workspace has no open chat to show it in.`);
  }

  function openReviewJob(job: ReviewJob) {
    setReviewFocus(job.id);
    setView("reviews");
  }

  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    const seen = new Map<string, ReviewJob["status"]>();
    void bridgeApi.onReviewJobUpdated(({ job }) => {
      if (!active) return;
      const notice = reviewNotice(seen.get(job.id), job);
      seen.set(job.id, job.status);
      if (!notice) return;
      setReviewToasts(current => [...current.filter(item => item.key !== notice.key).slice(-3), { ...notice, job, firedAt: Date.now() }]);
      void notifyAttention(notice.headline, notice.detail);
    }).then(unlisten => { if (active) off = unlisten; else unlisten(); });
    return () => { active = false; off?.(); };
  }, []);

  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    void bridgeApi.onGithubCiFinished(payload => {
      if (!active) return;
      const key = ciToastKey(payload);
      setGithubToasts(current => current.some(item => item.key === key) ? current : [...current.slice(-3), { key, payload }]);
    }).then(unlisten => { if (active) off = unlisten; else unlisten(); });
    return () => { active = false; off?.(); };
  }, []);

  const refreshTrails = useCallback(() => {
    bridgeApi.listTrails(true).then(result => setTrailSummaries(result.trails)).catch(() => undefined);
  }, []);
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    refreshTrails();
    void bridgeApi.onTrailsChanged(payload => {
      if (!active) return;
      refreshTrails();
      if (!payload.added?.length) return;
      setTrailToasts(current => {
        const fresh = payload.added
          .map(added => ({ key: trailToastKey(added), added }))
          .filter(toast => !current.some(item => item.key === toast.key));
        return [...current, ...fresh].slice(-6);
      });
    }).then(unlisten => { if (active) off = unlisten; else unlisten(); });
    return () => { active = false; off?.(); };
  }, [refreshTrails]);

  function openTrail(id: string | null) {
    setTrailId(id);
    setView("trails");
  }

  function openConnectorItem(itemKey: string) {
    setConnectorToasts(current => current.filter(toast => toast.itemKey !== itemKey));
    setConnectorFocus(itemKey);
    setView("workspace");
    dispatchDock({ type: "open-pane", pane: "inbox" });
  }

  useEffect(() => {
    if (!INBOX_PANE_ENABLED) return;
    let active = true;
    const stops: Array<() => void> = [];
    const track = (pending: Promise<() => void>) => {
      void pending.then(stop => { if (active) stops.push(stop); else stop(); });
    };
    track(bridgeApi.onConnectorItemArrived(payload => {
      if (active) setConnectorToasts(current => reduceToasts(current, { type: "arrived", payload }));
    }));
    track(bridgeApi.onConnectorCardReady(payload => {
      if (active) setConnectorToasts(current => reduceToasts(current, { type: "card", payload }));
    }));
    track(bridgeApi.onConnectorItemResolved(payload => {
      if (active) setConnectorToasts(current => reduceToasts(current, { type: "resolved", payload }));
    }));
    const hydrate = () => {
      void bridgeApi.connectorInbox().then(inbox => {
        if (active) setConnectorUnread(inbox.unreadCount);
      }).catch(() => undefined);
    };
    hydrate();
    track(bridgeApi.onConnectorInboxChanged(() => { if (active) hydrate(); }));
    return () => { active = false; for (const stop of stops) stop(); };
  }, []);

  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo>();
  useEffect(() => {
    let active = true;
    const check = () => {
      const channel = getUpdateChannel();
      void checkForUpdate(channel).then(update => {
        if (active && getUpdateChannel() === channel) setAvailableUpdate(update ?? undefined);
      }).catch(() => undefined);
    };
    check();
    const timer = window.setInterval(check, 6 * 60 * 60 * 1000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    if (!githubJumpHint) return;
    const timer = window.setTimeout(() => setGithubJumpHint(undefined), 8000);
    return () => window.clearTimeout(timer);
  }, [githubJumpHint]);

  function jumpFromPulls(workspaceId: string, path: string, line: number | undefined, headBranch: string) {
    const chat = topSessions
      .filter(candidate => candidate.workspaceId === workspaceId)
      .sort((a, b) => Date.parse(b.startedAt ?? "") - Date.parse(a.startedAt ?? ""))[0];
    setPendingPullsJump({ workspaceId, path, line, headBranch });
    if (chat) {
      openSession(chat.id);
      return;
    }
    void startChatInWorkspace(workspaceId);
    setGithubJumpHint(`Send a first message and ${path} opens in this chat.`);
  }

  function jumpToReviewComment(path: string, line: number | undefined, headBranch: string) {
    openFileInDock(path, line);
    setGithubJumpHint(jumpFallbackHint(workspace?.branch ?? null, headBranch) ?? undefined);
  }
  const isWorkerView = isWorkerSession(session);
  const workerRuntime = useMemo(
    () => forest?.workerRuntimes.find(runtime => runtime.sessionId === session?.id),
    [forest?.workerRuntimes, session?.id],
  );
  const workerSteerable = isWorkerView
    && workerRuntime?.resultStatus !== "reported"
    && workerRuntime?.lifecycleState !== "checkpointing"
    && liveStatuses.includes(session?.status ?? "stopped");
  const sessionConnected = !!session && !session.endedAt && liveStatuses.includes(session.status);
  const sessionEvents = useShallowStableArray(useMemo(() => agentEvents.filter(event => event.sessionId === session?.id), [agentEvents, session?.id]));
  const asideSession = useMemo(() => {
    if (!asideLifecycle || asideLifecycle.sourceSessionId !== session?.id) return undefined;
    return state.sessions.find(candidate => candidate.id === asideLifecycle.sessionId);
  }, [asideLifecycle, session?.id, state.sessions]);
  const asidePending = useMemo(
    () => pending.filter(item => item.sessionId === asideLifecycle?.sessionId),
    [pending, asideLifecycle?.sessionId],
  );
  const storageSession = useMemo(() => storageChatId ? state.sessions.find(candidate => candidate.id === storageChatId) : undefined, [storageChatId, state.sessions]);
  const storagePending = useMemo(() => pending.filter(item => item.sessionId === storageChatId), [pending, storageChatId]);
  const notesSession = useMemo(() => notesChatId ? state.sessions.find(candidate => candidate.id === notesChatId) : undefined, [notesChatId, state.sessions]);
  const pendingForSession = useMemo(() => pending.filter(p => p.sessionId === session?.id), [pending, session?.id]);
  const conversationOpenSession = useStableCallback(openSession);
  const conversationOpenAgent = useStableCallback(showAgentInDock);
  const conversationOpenFile = useStableCallback(openFileInDock);
  const conversationRetryCompaction = useStableCallback(() => session ? retryCompaction(session.id) : Promise.resolve());
  const conversationAskAside = useStableCallback((quoted: string) => {
    if (session) void openSideChat(quoted, session.id).catch(() => undefined);
  });
  const conversationForkSession = useStableCallback((snapshotSessionId: string, entryId: string) => {
    setForkError(null);
    setForkDraft({ sessionId: snapshotSessionId, entryId });
  });
  const conversationRewindEntry = useStableCallback((snapshotSessionId: string, entryId: string) => {
    if (window.confirm("Rewind to this message? Everything after it becomes inactive. Your history is kept and no files are changed.")) {
      void rewindSessionEntry(snapshotSessionId, entryId);
    }
  });
  const leafKey = forest ? forest.leaves.map(entry => entry.id).join("\n") : undefined;
  const leafEntryIds = useMemo(() => leafKey === undefined ? undefined : leafKey ? leafKey.split("\n") : [], [leafKey]);
  const openMemoryView = useCallback(() => setView("memory"), []);
  const memoryUsedChip = useMemo(() => <MemoryUsedChip audit={packetAudit} onOpenMemory={openMemoryView} />, [packetAudit, openMemoryView]);
  const sendingChatIds = useMemo(() => new Set(pending.map(item => item.sessionId)), [pending]);
  const conversationStarted = useMemo(() => {
    if (!session) return false;
    if (session.activeTurnId || session.status === "working") return true;
    if (pendingForSession.length > 0) return true;
    const durable = forest?.entries?.length ? projectSessionConversationCached(forest.entries, forest.head?.activeEntryId ?? null) : [];
    return durable.some(item => item.type === "message" && item.role === "user");
  }, [forest, pendingForSession.length, session]);
  const turnActive = !!session?.activeTurnId || session?.status === "working" || pendingForSession.length > 0;
  const liveAgents = useMemo(() => liveAgentSessions(visibleSessions), [visibleSessions]);
  const subagents = useMemo(() => importedSubagents(visibleSessions), [visibleSessions]);
  const chatAgents = useMemo(() => (session ? liveAgents.get(session.id) ?? [] : []), [liveAgents, session]);
  useAgentSpawns(session?.id, chatAgents, showAgentInDock);
  const [worktreeOn, setWorktreeOn] = useState(false);
  const [welcomeWorkspaceId, setWelcomeWorkspaceId] = useState<string | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newChatDraft, setNewChatDraft] = useState<NewChatDraft | null>(null);
  const [draftSpeed, setDraftSpeed] = useState<string | null>(null);
  const [lastDraftChoice, setLastDraftChoice] = useState<LastDraftModel | null>(() => readLastDraftModel());
  const lastDraftChoiceRef = useRef(lastDraftChoice);
  lastDraftChoiceRef.current = lastDraftChoice;
  const rememberDraftChoice = useCallback((harness: Harness, model: string | null, label?: string | null) => {
    const previous = lastDraftChoiceRef.current;
    const next: LastDraftModel = {
      harness,
      model,
      label: label ?? (previous?.harness === harness && previous?.model === model ? previous.label ?? null : null),
    };
    if (previous && previous.harness === next.harness && previous.model === next.model && previous.label === next.label) return;
    writeLastDraftModel(next);
    lastDraftChoiceRef.current = next;
    setLastDraftChoice(next);
  }, []);
  const catalogLabelFor = useCallback((harness: Harness, model: string | null): string | null =>
    model ? adapters.find(adapter => adapter.id === harness)?.models.find(option => option.id === model)?.label ?? null : null,
  [adapters]);
  const resolvedWelcomeWorkspaceId = newChatDraft
    ? newChatDraft.workspaceId
    : resolveNewChatWorkspaceId({ activeWorkspaceId: welcomeWorkspaceId, lastWorkspaceId: readLastWorkspaceId(), workspaces: state.workspaces });
  const draftSettings = useResolvedChatDraft(resolvedWelcomeWorkspaceId, newChatDraft?.overrides ?? {}, adaptersReady && !session && view === "workspace");
  const warmStart = useWarmStart();
  const prewarmOverrides = newChatDraft?.overrides ?? {};
  const prewarmTarget = prewarmOverrides.target ?? draftSettings.settings?.target;
  const prewarmHarness = prewarmOverrides.model?.harness ?? draftSettings.settings?.model.harness;
  const prewarmRequest: ChatPrewarmRequest | null | undefined = !draftSettings.settings || !prewarmHarness ? undefined
    : !mayWarmStart(prewarmHarness, warmStart.choices)
      || prewarmTarget?.kind === "agent"
      || (prewarmOverrides.createWorktree ?? draftSettings.settings.createWorktree)
      || newChatDraft?.autoMode || newChatDraft?.incognito || newChatDraft?.carryFromSessionId || newChatDraft?.trailCarry ? null
    : {
      workspaceId: resolvedWelcomeWorkspaceId,
      overrides: prewarmOverrides,
      expectedRevision: draftSettings.settings.revision,
      ...(newChatDraft?.toolSelection ? { toolSelection: newChatDraft.toolSelection } : {}),
      ...(draftSpeed ? { speed: draftSpeed } : {}),
    };
  const draftOpen = adaptersReady && !selectedSessionId && view === "workspace" && paradigm === "single";
  const chatPrewarm = useChatPrewarm(draftOpen, prewarmRequest);
  const [warmStartDismissed, setWarmStartDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const askWarmStart = draftOpen && asksBeforeWarmStart(prewarmHarness) && warmStart.choices !== undefined
    && warmStart.choices[prewarmHarness] === undefined && !warmStartDismissed.has(prewarmHarness) ? prewarmHarness : undefined;
  const askWarmStartName = askWarmStart ? adapters.find(adapter => adapter.id === askWarmStart)?.label ?? registryAgentName(askWarmStart) ?? askWarmStart : "";
  const resolvedDraftHarness = draftSettings.settings?.model.harness as Harness | undefined;
  const resolvedDraftModel = draftSettings.settings?.model.model ?? null;
  useEffect(() => {
    if (!resolvedDraftHarness) return;
    if (newChatDraft?.overrides?.model) return;
    rememberDraftChoice(resolvedDraftHarness, resolvedDraftModel, catalogLabelFor(resolvedDraftHarness, resolvedDraftModel));
  }, [resolvedDraftHarness, resolvedDraftModel, catalogLabelFor, rememberDraftChoice, newChatDraft?.overrides?.model]);
  const draftFallback = resolveDraftHarnessModel();
  const welcomeHarness = resolvedDraftHarness ?? draftFallback.harness;
  const welcomeModel = resolvedDraftHarness ? resolvedDraftModel : draftFallback.model;
  const welcomeKnownLabel = lastDraftChoice && lastDraftChoice.harness === welcomeHarness && lastDraftChoice.model === welcomeModel
    ? lastDraftChoice.label ?? null
    : null;
  const [chatConfiguration, setChatConfiguration] = useState<{sessionId:string; value:ChatSessionSettings}>();
  const currentChatConfiguration = chatConfiguration?.sessionId === session?.id ? chatConfiguration?.value : undefined;
  const configuredSessionId = session && !session.parentSessionId ? session.id : undefined;
  const sessionModel = session?.model;
  const sessionEffort = session?.effort;
  const firstEventId = state.events[0]?.id;
  useEffect(() => {
    let active = true;
    if (configuredSessionId) void bridgeApi.chatSettings(configuredSessionId).then(value => {
      if (active) setChatConfiguration({sessionId:configuredSessionId,value});
    }).catch(error => { if(active) setError(errorMessage(error)); });
    return () => { active = false; };
  }, [configuredSessionId, sessionModel, sessionEffort, firstEventId]);
  function patchDraft(patch: ChatDefaults) {
    setNewChatDraft(current => ({ ...(current ?? { workspaceId: resolvedWelcomeWorkspaceId }), overrides: { ...current?.overrides, ...patch } }));
  }
  function setDraftToolSelection(toolSelection: ChatToolSelection | null) {
    setNewChatDraft(current => ({ ...(current ?? { workspaceId: resolvedWelcomeWorkspaceId }), toolSelection }));
  }
  function setDraftAutoMode(autoMode: boolean) {
    setNewChatDraft(current => ({ ...(current ?? { workspaceId: resolvedWelcomeWorkspaceId }), autoMode, ...(autoMode ? { incognito: false } : {}) }));
  }
  function openIncognitoChat() {
    if (newChatPendingRef.current) return;
    if (!session && newChatDraft?.incognito) { leaveIncognito(); return; }
    if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return; }
    setView("workspace"); setParadigm("single");
    draftSettings.reload();
    setNewChatDraft({ workspaceId: null, incognito: true, overrides: { target: { kind: "direct" } } });
    setSelectedSessionId(undefined);
  }
  function leaveIncognito() {
    draftSettings.reload();
    setNewChatDraft(null);
  }
  const [autoRevisionTarget, setAutoRevisionTarget] = useState<{ sessionId: string; planId: string; revision: number } | null>(null);
  const currentSessionId = session?.id ?? null;
  useEffect(() => {
    setAutoRevisionTarget(current => (current && current.sessionId === currentSessionId ? current : null));
  }, [currentSessionId]);
  const handleApproveAutoPlan = useCallback(async (planId: string) => {
    if (!currentSessionId) return;
    const result = await bridgeApi.approveAutoPlan(currentSessionId, planId);
    setState(current => upsertSession(current, result.session));
    setAutoRevisionTarget(current => (current?.sessionId === currentSessionId ? null : current));
  }, [currentSessionId]);
  const handleRequestAutoPlanChanges = useCallback((planId: string, revision: number) => {
    if (!currentSessionId) return;
    setAutoRevisionTarget({ sessionId: currentSessionId, planId, revision });
    composerRef.current?.focus();
  }, [currentSessionId]);
  const handleRetryAutoPlan = useCallback((prompt: string) => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    return sendPromptRef.current(trimmed);
  }, []);
  const handleCancelAutoRun = useCallback(async () => {
    if (!currentSessionId) return;
    const result = await bridgeApi.cancelAutoRun(currentSessionId);
    setState(current => upsertSession(current, result.session));
    setAutoRevisionTarget(current => (current?.sessionId === currentSessionId ? null : current));
  }, [currentSessionId]);
  function retargetNewChatDraft(workspaceId: string, workspaces: readonly Workspace[] = state.workspaces) {
    const repository = !!workspaces.find(item => item.id === workspaceId)?.projectId;
    setNewChatDraft(current => {
      if (!current) return current;
      if (repository || current.overrides?.createWorktree !== true) return { ...current, workspaceId, incognito: false };
      const overrides = { ...current.overrides };
      delete overrides.createWorktree;
      return { ...current, workspaceId, overrides, incognito: false };
    });
  }

  const firstRunArmed = firstRunMark === "armed";
  const firstRunChatSession = useMemo(() => firstRunArmed ? firstRunChat(state.workspaces, visibleSessions) : null, [firstRunArmed, state.workspaces, visibleSessions]);
  const firstRunChatOpen = !!session && session.id === firstRunChatSession?.id;
  const firstRunOnNewChat = firstRunArmed && !session && view === "workspace" && paradigm === "single";
  const firstRunProbe = useChatChanges(firstRunChatSession?.id, firstRunOnNewChat && !!firstRunChatSession, 5000, firstRunChangesMeasured);
  const firstRunReady = firstRunChangesReady(firstRunChatOpen ? chatChanges.result : firstRunProbe.result, firstRunChatSession);
  const firstRun: FirstRunProgress | null = useMemo(() => firstRunArmed
    ? firstRunProgress({ workspaces: state.workspaces, sessions: visibleSessions, selectedWorkspaceId: resolvedWelcomeWorkspaceId, changesReady: firstRunReady })
    : null, [firstRunArmed, state.workspaces, visibleSessions, resolvedWelcomeWorkspaceId, firstRunReady]);
  const firstRunIsolationOff = useRef(false);
  const firstRunDraftRepository = !!state.workspaces.find(item => item.id === resolvedWelcomeWorkspaceId)?.projectId;
  const firstRunDraftChoice = newChatDraft?.overrides?.createWorktree;
  const firstRunNeedsIsolation = firstRunOnNewChat && !!firstRun && !firstRun.chat && firstRunDraftRepository;
  useEffect(() => {
    if (!firstRunNeedsIsolation || firstRunIsolationOff.current || firstRunDraftChoice !== undefined || !resolvedWelcomeWorkspaceId) return;
    setNewChatDraft(current => ({ ...(current ?? { workspaceId: resolvedWelcomeWorkspaceId }), overrides: { ...current?.overrides, createWorktree: true } }));
  }, [firstRunNeedsIsolation, firstRunDraftChoice, resolvedWelcomeWorkspaceId]);
  const closeFirstRun = useCallback((mark: "dismissed" | "done") => {
    writeFirstRun(mark);
    setFirstRunMark(mark);
  }, []);
  const finishFirstRunAtReview = useCallback(() => closeFirstRun("done"), [closeFirstRun]);

  const [pendingPullsJump, setPendingPullsJump] = useState<PullsJump>();
  const jumpToReviewCommentRef = useLatest(jumpToReviewComment);
  useEffect(() => {
    if (!pendingPullsJump) return;
    const step = pullsJumpStep(pendingPullsJump, { view, sessionWorkspaceId: session?.workspaceId, draftWorkspaceId: newChatDraft?.workspaceId });
    if (step === "wait") return;
    if (step === "jump") jumpToReviewCommentRef.current(pendingPullsJump.path, pendingPullsJump.line, pendingPullsJump.headBranch);
    setPendingPullsJump(undefined);
  }, [pendingPullsJump, view, session?.workspaceId, newChatDraft?.workspaceId, jumpToReviewCommentRef]);
  const [branchWorkspaceId, setBranchWorkspaceId] = useState<string | null>(null);
  const [workspaceBranches, setWorkspaceBranches] = useState<string[]>([]);
  const [workspaceBranchCurrent, setWorkspaceBranchCurrent] = useState<string | null>(null);
  const [branchBusy, setBranchBusy] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);
  const branchRequestGeneration = useRef(0);
  const newChatPendingRef = useRef(false);
  useEffect(() => {
    if (!session) { setWorktreeOn(false); return; }
    const tracked = worktreeBySessionRef.current.get(session.id);
    if (tracked !== undefined) { setWorktreeOn(tracked); return; }
    setWorktreeOn(!!session.cwd && !!workspace?.path && session.cwd !== workspace.path);
  }, [session, workspace?.path]);
  useEffect(() => {
    setWorkspaceBranchCurrent(workspace?.branch ?? null);
  }, [workspace?.id, workspace?.branch]);
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy>();
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    void bridgeApi.onMenuBarSettings(() => {
      if (active) { setSettingsSection("menuBar"); setView("settings"); }
    }).then(fn => { if (active) off = fn; else fn(); });
    return () => { active = false; off?.(); };
  }, []);
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    let latest = -Infinity;
    const accept = (value: Awaited<ReturnType<typeof bridgeApi.getUsageOverview>>) => {
      if (!active || !value || value.generatedAt < latest) return;
      latest = value.generatedAt;
      const snapshot = overviewUsage(value);
      setUsageByProvider(current => {
        const next = { ...current };
        if (snapshot) next.codex = snapshot; else delete next.codex;
        return next;
      });
    };
    void bridgeApi.onUsageOverview(accept).then(fn => { if (active) off = fn; else fn(); });
    void bridgeApi.getUsageOverview().then(accept).catch(() => undefined);
    return () => { active = false; off?.(); };
  }, []);
  const autoApprovals = useMemo(
    () => state.events.filter(event => event.kind === "approval.auto_allowed"),
    [state.events],
  );
  const activeTurnInput = useActiveTurnInput(currentChatConfiguration);
  const activeAction = activeTurnAction(adapters.find(adapter => adapter.id === session?.harness)?.capabilities, activeTurnInput);
  const [voiceConfig, setVoiceConfig] = useState<VoiceConfigResult>();
  const voiceProvider: "local" | "cloud" = voiceConfig?.provider === "cloud" ? "cloud" : "local";
  const activeVoiceProviderLabel = voiceProviderLabel(voiceConfig);
  const refreshVoiceConfig = useCallback(() => {
    void bridgeApi.voiceConfigGet()
      .then(cfg => setVoiceConfig(cfg))
      .catch(cause => { console.warn("[bridge] voiceConfigGet failed", cause); });
  }, []);
  useEffect(() => { refreshVoiceConfig(); }, [refreshVoiceConfig]);
  const voice = useVoiceDictation({
    ownerKey: composerOwnerRef.current,
    sessionId: session?.id,
    provider: voiceProvider,
    readDraft: () => {
      const draft = composerDraftRef.current;
      const textarea = composerRef.current;
      return { ...draft, ownerKey: composerOwnerRef.current ?? "inactive-draft", sessionId: session?.id,
        selectionStart: textarea?.selectionStart ?? draft.text.length,
        selectionEnd: textarea?.selectionEnd ?? draft.text.length };
    },
    commit: (text, caret) => {
      setComposer(text);
      const revision = composerDraftRef.current.revision;
      const owner = session?.id;
      requestAnimationFrame(() => {
        if (composerOwnerRef.current === owner && composerDraftRef.current.revision === revision && composerRef.current?.value === text) {
          composerRef.current.setSelectionRange(caret, caret);
        }
      });
    },
  });
  const queuedFollowUpCount = useMemo(
    () => (session ? queuedFollowUps(session.id, state.events).length : 0),
    [session, state.events],
  );
  const slashToken = composerSlashToken(composer, composerSelection?.[0] ?? composer.length, composerSelection?.[1] ?? composer.length);
  const slashQuery = slashToken?.query;
  const slashMatches = composerSlashMatches(slashCommandsForHarness(slashCommands, session?.harness), slashToken);
  const slashOpen = slashQuery != null && slashMatches.length > 0 && !slashDismissed;
  const slashListRef = useRef<HTMLDivElement>(null);
  const mentionQuery = fileMentionQuery(composer);
  const workspaceFileOptions = useMemo(() => workspaceFiles.map(path => {
    const lowerPath = path.toLowerCase();
    return { path, lowerPath, lowerBase: lowerPath.split("/").pop() ?? lowerPath };
  }), [workspaceFiles]);
  const fileMatches = useMemo(() => {
    if (mentionQuery == null) return [];
    const query = mentionQuery.toLowerCase();
    return workspaceFileOptions
      .filter(file => !query || file.lowerPath.includes(query))
      .sort((a, b) => {
        const aPrefix = query ? Number(a.lowerBase.startsWith(query) || a.lowerPath.startsWith(query)) : 0;
        const bPrefix = query ? Number(b.lowerBase.startsWith(query) || b.lowerPath.startsWith(query)) : 0;
        if (aPrefix !== bPrefix) return bPrefix - aPrefix;
        return a.path.length - b.path.length || a.path.localeCompare(b.path);
      })
      .slice(0, 50)
      .map(file => file.path);
  }, [mentionQuery, workspaceFileOptions]);
  const mentionOpen = !slashToken && mentionQuery != null && fileMatches.length > 0 && !mentionDismissed;
  const mentionListRef = useRef<HTMLDivElement>(null);
  const mentionChanges = useChatChangedFiles({ enabled: mentionOpen, sessionId: session?.id, entries: forest?.entries, activeLeafId: forest?.head?.activeEntryId, events: sessionEvents, roots: [session?.cwd, workspace?.path] });
  const agentShortcutQueryValue = agentMentionQuery(composer);
  const agentShortcutMatches = useMemo(() => {
    if (agentShortcutQueryValue == null || !session?.workspaceId) return [];
    return agentShortcutCandidates(configuredAgents, agentShortcutQueryValue);
  }, [agentShortcutQueryValue, configuredAgents, session?.workspaceId]);
  const agentShortcutOpen = agentShortcutQueryValue != null && agentShortcutMatches.length > 0 && !agentShortcutDismissed;
  const agentShortcutListRef = useRef<HTMLDivElement>(null);
  const harnessShortcutQueryValue = harnessShortcutQuery(composer);
  const harnessShortcutMatches = useMemo(() => {
    if (harnessShortcutQueryValue == null) return [];
    const query = harnessShortcutQueryValue.toLowerCase();
    return adapters
      .filter(adapter => adapter.available && adapter.id.toLowerCase().includes(query))
      .sort((a, b) => {
        const aPrefix = Number(a.id.toLowerCase().startsWith(query));
        const bPrefix = Number(b.id.toLowerCase().startsWith(query));
        if (aPrefix !== bPrefix) return bPrefix - aPrefix;
        return a.id.localeCompare(b.id);
      });
  }, [harnessShortcutQueryValue, adapters]);
  const harnessShortcutOpen = harnessShortcutQueryValue != null && harnessShortcutMatches.length > 0 && !harnessShortcutDismissed;
  const harnessShortcutListRef = useRef<HTMLDivElement>(null);

  useEffect(() => { void bridgeApi.getSuggestionSettings().then(setSuggestionSettings).catch(value => setError(`Could not load composer settings. ${friendlyError(value, "")}`.trim())); }, []);

  useEffect(() => { fallbackNoticeShownRef.current = false; }, [suggestionSettings?.settings.provider, suggestionSettings?.settings.model]);

  const completion = useComposerSuggestion(composer, suggestionSettings, session?.id,
    slashToken !== undefined || mentionQuery != null || agentShortcutQueryValue != null || harnessShortcutQueryValue != null);
  const draftSuggestion = completion.result;

  useEffect(() => {
    if (!draftSuggestion?.usedFallback || fallbackNoticeShownRef.current) return;
    fallbackNoticeShownRef.current = true;
    const reason = draftSuggestion.fallbackReason?.replace(/_/g, " ");
    setFallbackNotice(`Suggestions switched to a fallback model${reason ? ` (${reason})` : ""} while yours is unavailable.`);
    const timer = window.setTimeout(() => setFallbackNotice(undefined), TRANSIENT_ALERT_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [draftSuggestion]);

  const { clear: clearCompletion } = completion;
  const acceptSuggestion = useCallback(() => {
    if (!draftSuggestion?.suggestion) return;
    setComposer(current => current + draftSuggestion.suggestion);
    clearCompletion();
  }, [draftSuggestion, clearCompletion, setComposer]);

  useEffect(() => {
    if (!slashOpen) return;
    setSlashIndex(index => Math.min(index, Math.max(0, slashMatches.length - 1)));
  }, [slashOpen, slashMatches.length]);

  useEffect(() => {
    if (!slashOpen) return;
    const root = slashListRef.current;
    if (!root) return;
    const active = root.querySelector<HTMLElement>(`[data-slash-index="${slashIndex}"]`);
    active?.scrollIntoView({ block: "nearest" });
  }, [slashOpen, slashIndex]);

  useEffect(() => {
    if (!agentShortcutOpen) return;
    setAgentShortcutIndex(index => Math.min(index, Math.max(0, agentShortcutMatches.length - 1)));
  }, [agentShortcutOpen, agentShortcutMatches.length]);

  useEffect(() => {
    if (!agentShortcutOpen) return;
    const root = agentShortcutListRef.current;
    if (!root) return;
    const active = root.querySelector<HTMLElement>(`[data-agent-shortcut-index="${agentShortcutIndex}"]`);
    active?.scrollIntoView({ block: "nearest" });
  }, [agentShortcutOpen, agentShortcutIndex]);

  useEffect(() => {
    if (!harnessShortcutOpen) return;
    setHarnessShortcutIndex(index => Math.min(index, Math.max(0, harnessShortcutMatches.length - 1)));
  }, [harnessShortcutOpen, harnessShortcutMatches.length]);

  useEffect(() => {
    if (!harnessShortcutOpen) return;
    const root = harnessShortcutListRef.current;
    if (!root) return;
    const active = root.querySelector<HTMLElement>(`[data-harness-shortcut-index="${harnessShortcutIndex}"]`);
    active?.scrollIntoView({ block: "nearest" });
  }, [harnessShortcutOpen, harnessShortcutIndex]);

  useEffect(() => {
    if (!session?.id || !hasRepo) { setWorkspaceFiles([]); return; }
    setWorkspaceFiles([]);
    let active = true;
    void bridgeApi.listWorkspaceFiles(session.id)
      .then(files => { if (active) setWorkspaceFiles(files); })
      .catch(() => { if (active) setWorkspaceFiles([]); });
    return () => { active = false; };
  }, [session?.id, hasRepo]);

  useEffect(() => {
    if (!mentionOpen) return;
    setMentionIndex(index => Math.min(index, Math.max(0, fileMatches.length - 1)));
  }, [mentionOpen, fileMatches.length]);

  useEffect(() => {
    if (!mentionOpen) return;
    const root = mentionListRef.current;
    if (!root) return;
    const active = root.querySelector<HTMLElement>(`[data-mention-index="${mentionIndex}"]`);
    active?.scrollIntoView({ block: "nearest" });
  }, [mentionOpen, mentionIndex]);

  const earlierHistory = useEarlierHistory(session?.id, forest?.entries, forest?.head?.activeEntryId, !!forest && !isPartialForest(forest));
  const pendingStopIds = useMemo(() => new Set(pending.map(item => item.sessionId)), [pending]);
  const sessionStops = useSessionStops(state.sessions, pendingStopIds,
    id => bridgeApi.interruptTurn(id),
    (_id, error) => setError(`Couldn't stop the chat. ${friendlyError(error, "")}`.trim()),
  );
  const stopping = sessionStops.has(session?.id);
  const requestStop = useCallback(() => {
    if (session) sessionStops.request(session);
  }, [session, sessionStops]);

  useEffect(() => {
    const sessionId = session?.id;
    forestKeyRef.current = "";
    setPendingAdoptions([]);
    if (!sessionId) { setForest(undefined); return; }
    const cached = forestCacheRef.current.peek(sessionId);
    setForest(cached?.value);
    forestKeyRef.current = cached && !cached.partial ? cached.digest ?? "" : "";
    let active = true;
    let pollsSinceFullFetch = 0;
    let opening = true;
    const newestSequence = (value: SessionForestSnapshot) => value.entries.reduce((newest, entry) => Math.max(newest, entry.sequence), 0);
    const accept = (value: SessionForestSnapshot, digest: string | undefined) => {
      pollsSinceFullFetch = 0;
      forestKeyRef.current = digest ?? "";
      forestCacheRef.current.set(sessionId, value, digest);
      setForest(current => mergeForestSnapshot(current, value));
      liveReplay.seed(sessionId, newestSequence(value));
    };
    const refresh = async () => {
      const digest = await bridgeApi.sessionForestDigest(sessionId).catch(() => undefined);
      const force = pollsSinceFullFetch >= 9 || digest === undefined;
      if (!active) return;
      const firstPoll = opening;
      opening = false;
      if (!force && digest === forestKeyRef.current) {
        pollsSinceFullFetch += 1;
        if (firstPoll) {
          const adoptions = await bridgeApi.pendingWorkerAdoptions(sessionId).catch(() => []);
          if (active) setPendingAdoptions(adoptions);
        }
        return;
      }
      if (firstPoll && !cached) {
        const page = await bridgeApi.sessionForest(sessionId, { limit: FIRST_PAGE_ENTRIES }).catch(() => undefined);
        if (!active) return;
        if (page && pageIsComplete(page)) {
          const adoptions = await bridgeApi.pendingWorkerAdoptions(sessionId).catch(() => []);
          if (!active) return;
          setPendingAdoptions(adoptions);
          accept(page, digest);
          return;
        }
        if (page) {
          const partial = markPartialForest(page);
          forestCacheRef.current.set(sessionId, partial);
          setForest(current => current && !isPartialForest(current) ? current : partial);
          liveReplay.seed(sessionId, newestSequence(partial));
        }
      }
      const [value, adoptions] = await Promise.all([
        bridgeApi.sessionForest(sessionId).catch(() => undefined),
        bridgeApi.pendingWorkerAdoptions(sessionId).catch(() => []),
      ]);
      if (!active) return;
      pollsSinceFullFetch = 0;
      setPendingAdoptions(adoptions);
      if (!value) return;
      accept(value, digest);
    };
    const stop = startSerialPoll(refresh, 3000);
    return () => { active = false; stop(); };
  }, [liveReplay, session?.id]);

  useEffect(() => {
    const workspaceId = workspace?.id;
    if (!workspaceId || !hasRepo || backendMode() === "mock") return;
    let active = true;
    const stop = startSerialPoll(async () => {
      const next = await bridgeApi.refreshWorkspaceStats(workspaceId).catch(() => undefined);
      if (active && next) setState(current => withWorkspace(current, next));
    }, 5000);
    return () => { active = false; stop(); };
  }, [workspace?.id, hasRepo]);

  const refreshWorkspaceStats = useCallback(async (workspaceId: string) => {
    const next = await bridgeApi.refreshWorkspaceStats(workspaceId).catch(() => undefined);
    if (next) setState(current => withWorkspace(current, next));
  }, []);

  const worktreeChoiceWorkspaceId = modal === "orchestrator" ? pendingWorkspaceId
    : !session && view === "workspace" && paradigm === "single" ? resolvedWelcomeWorkspaceId
    : undefined;
  usePlainFolderWatch(
    backendMode() === "mock" ? undefined : plainFolderId(state.workspaces.find(item => item.id === worktreeChoiceWorkspaceId)),
    refreshWorkspaceStats,
  );

  useEffect(() => {
    if (backendMode() === "mock") return;
    return startSerialPoll(() => Promise.all([
      bridgeApi.refreshAccountUsage().catch(() => undefined),
      document.visibilityState === "hidden" ? Promise.resolve() : bridgeApi.refreshUsageOverview().catch(() => undefined),
    ]).then(() => undefined), 30_000);
  }, [adaptersReady]);

  useEffect(() => {
    setPending(current => {
      if (!current.length) return current;
      const durableRows = forest?.entries?.length ? projectSessionConversationCached(forest.entries, forest.head?.activeEntryId ?? null) : [];
      return undeliveredPending(current, agentEvents, { sessionId: session?.id, durableRows });
    });
  }, [agentEvents, forest, session?.id]);

  useEffect(() => {
    let active = true;
    void bridgeApi.listSlashCommands(session?.id)
      .then(commands => { if (active) setSlashCommands(commands); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [adaptersReady, session?.id, session?.harness]);

  const asideSessionId = asideSession?.id;
  const asideHarness = asideSession?.harness;
  useEffect(() => {
    if (!asideSessionId) { setAsideSlashCommands([]); return; }
    let active = true;
    void bridgeApi.listSlashCommands(asideSessionId)
      .then(commands => { if (active) setAsideSlashCommands(commands); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [adaptersReady, asideSessionId, asideHarness]);

  function openSession(id: string) {
    void bridgeApi.markAttentionSeen(id).catch(() => undefined);
    setView("workspace");
    setParadigm("single");
    setNewChatDraft(null);
    setSelectedSessionId(id);
    setAsideLifecycle(current => current?.sourceSessionId === id ? current : undefined);
    const opened = state.sessions.find(candidate => candidate.id === id);
    if (opened?.workspaceId) writeLastWorkspaceId(opened.workspaceId);
  }

  const openSessionRef = useRef(openSession);
  openSessionRef.current = openSession;

  async function rewindSessionEntry(sessionId: string, entryId: string) {
    try {
      await bridgeApi.activateSessionEntry(sessionId, entryId);
      setState(await bridgeApi.state());
      setForest(undefined);
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't rewind to that message."));
    }
  }

  async function runFork(title: string | null, worktree: "shared" | "new") {
    if (!forkDraft) return;
    setForkBusy(true);
    setForkError(null);
    try {
      const result = await bridgeApi.forkSession(forkDraft.sessionId, forkDraft.entryId, title, null, null, worktree);
      setForkDraft(null);
      setState(result.state);
      openSession(result.sessionId);
    } catch (reason) {
      setForkError(friendlyError(reason, "Couldn't fork the chat."));
    } finally {
      setForkBusy(false);
    }
  }

  const archiveChat = useCallback(async (chat: Session) => {
    if (archivingChatIds.current.has(chat.id)) return;
    const name = chat.title?.trim() || chat.label || "this chat";
    const prompt = chat.incognito
      ? `End ${name}? Bridge erases this incognito chat and keeps nothing of it. This cannot be undone.`
      : `Archive ${name}? Any running session will stop automatically. Its history is kept, and its worktree is reclaimed if nothing is unsaved there.`;
    if (!window.confirm(prompt)) return;
    archivingChatIds.current.add(chat.id);
    setArchiveNotice(undefined);
    try {
      const result = await bridgeApi.archiveChat(chat.id);
      setState(current => {
        const hidden = new Set([chat.id]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const session of current.sessions) {
            if (session.parentSessionId && hidden.has(session.parentSessionId) && !hidden.has(session.id)) {
              hidden.add(session.id);
              changed = true;
            }
          }
        }
        return { ...current, sessions: current.sessions.filter(session => !hidden.has(session.id)) };
      });
      setSelectedSessionId(current => (current === chat.id ? undefined : current));
      const keptBecause = friendlyError(result.worktreeDetail, "");
      setArchiveNotice({
        message: chat.incognito
          ? `${name} was erased. Bridge kept nothing of it.`
          : result.worktreeDetail
          ? `${name} was archived. Its worktree was kept${keptBecause ? `: ${keptBecause}` : "."}`
          : `${name} was archived. Its history is kept in Settings > Archived chats.`,
        retained: !!result.worktreeDetail,
      });
      await reload();
    } catch (value) {
      setError(errorMessage(value));
    } finally {
      archivingChatIds.current.delete(chat.id);
    }
  }, [reload]);

  const archivingProjectIds = useRef(new Set<string>());
  const archiveWorkspaces = useCallback(async (title: string, targets: readonly Workspace[]) => {
    if (!targets.length || targets.some(item => archivingProjectIds.current.has(item.id))) return;
    const ids = new Set(targets.map(item => item.id));
    const chatCount = topSessions.filter(chat => !!chat.workspaceId && ids.has(chat.workspaceId)).length;
    if (!window.confirm(archiveProjectPrompt(title, chatCount, targets.length))) return;
    for (const id of ids) archivingProjectIds.current.add(id);
    setArchiveNotice(undefined);
    setBusy(true);
    let at = targets[0];
    const total = { archivedChats: 0, bytesFreed: 0, worktreesKept: 0 };
    try {
      for (at of targets) {
        const workspaceId = at.id;
        const result = await bridgeApi.archiveProject(workspaceId);
        total.archivedChats += result.archivedChats;
        total.bytesFreed += result.bytesFreed;
        total.worktreesKept += result.worktreesKept;
        const gone = projectFamily(state.sessions, workspaceId);
        setState(current => ({
          ...current,
          workspaces: current.workspaces.filter(item => item.id !== workspaceId),
          sessions: current.sessions.filter(item => item.workspaceId !== workspaceId && !gone.has(item.id)),
        }));
        setSelectedSessionId(current => (current && gone.has(current) ? undefined : current));
        setWelcomeWorkspaceId(current => (current === workspaceId ? null : current));
      }
      setArchiveNotice({ title: "Project archived", ...archiveProjectNotice(title, total, targets.length) });
      await reload();
    } catch (value) {
      setError(targets.length > 1 ? `${at.title} was not archived. ${errorMessage(value)}` : errorMessage(value));
      await reload();
    } finally {
      for (const id of ids) archivingProjectIds.current.delete(id);
      setBusy(false);
    }
  }, [reload, state.sessions, topSessions]);
  const archiveProject = useCallback(async (workspaceId: string) => {
    const workspace = state.workspaces.find(item => item.id === workspaceId);
    if (workspace) await archiveWorkspaces(workspace.title, [workspace]);
  }, [archiveWorkspaces, state.workspaces]);
  const archiveRepository = useCallback(async (projectId: string) => {
    const project = state.projects.find(item => item.id === projectId);
    if (!project) return;
    const own = state.workspaces.filter(item => item.projectId === projectId);
    await archiveWorkspaces(project.name, [...own.filter(item => !isMainCheckout(project, item)), ...own.filter(item => isMainCheckout(project, item))]);
  }, [archiveWorkspaces, state.projects, state.workspaces]);

  const openWorkBoard = useCallback(() => {
    setView("work");
    setParadigm("single");
    setWorkBriefingError(undefined);
    void refetchWorkBoard();
  }, [refetchWorkBoard]);

  const runWorkTaskAction = useCallback(async (task: WorkTask, action: TaskAction): Promise<WorkActionOutcome> => {
    try {
      if (action === "start") {
        const preferred = adapters.find(adapter => adapter.available);
        const prepared = await bridgeApi.workTaskPrepareSession(
          task.id,
          (preferred?.id as Harness) ?? "codex",
          preferred?.defaultModel ?? null,
        );
        setState(await bridgeApi.state());
        seedDraftRef.current(prepared.sessionId, prepared.draft);
        openSessionRef.current(prepared.sessionId);
        return { ok: true };
      }
      const snoozedUntil = action === "snooze"
        ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
        : null;
      await bridgeApi.workTaskAction(task.id, action, snoozedUntil);
      setWorkBriefingError(undefined);
      await refetchWorkBoard();
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: friendlyError(error, "Couldn't update the task.") };
    }
  }, [adapters, refetchWorkBoard, seedDraftRef]);

  const toggleWorkTaskPin = useCallback(async (task: WorkTask): Promise<WorkActionOutcome> => {
    try {
      await bridgeApi.workTaskPin(task.id, !task.pinned);
      setWorkBriefingError(undefined);
      await refetchWorkBoard();
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: friendlyError(error, task.pinned ? "Couldn't unpin the task." : "Couldn't pin the task.") };
    }
  }, [refetchWorkBoard]);

  const openWorkTaskEvidence = useCallback(async (task: WorkTask): Promise<void> => {
    try {
      const target = await bridgeApi.workTaskOpenEvidence(task.id);
      if (target.kind === "session") {
        openSessionRef.current(target.sessionId);
        return;
      }
      await openExternalUrl(target.url);
    } catch (error) {
      setError(errorMessage(error));
    }
  }, []);

  const openWorkTask = useCallback((task: WorkTask): void => {
    const route = taskRoute(task);
    if (route.kind !== "code") return;
    const inWorkspace = visibleSessions.find(item => item.workspaceId === route.workspaceId);
    if (inWorkspace) {
      openSessionRef.current(inWorkspace.id);
      return;
    }
    setView("workspace");
    setParadigm("single");
  }, [visibleSessions]);

  const runWorkBriefing = useCallback(async (trigger: "manual" | "focus"): Promise<void> => {
    try {
      const receipt = await bridgeApi.runWorkBriefing(trigger);
      if (receipt.outcome !== "refused" && receipt.runId) followWorkBriefing(receipt.runId);
      if (receipt.outcome === "refused" && trigger === "manual") {
        setWorkBriefingError(friendlyError(receipt.detail ?? receipt.code, "The briefing was refused."));
      } else if (trigger === "manual") {
        setWorkBriefingError(undefined);
      }
    } catch (error) {
      if (trigger === "manual") setWorkBriefingError(friendlyError(error, "The briefing didn't run."));
    }
    void refetchWorkBoard();
  }, [refetchWorkBoard, followWorkBriefing]);

  useEffect(() => {
    const onFocus = () => {
      if (!workBoard?.settings.refreshOnFocus) return;
      void runWorkBriefing("focus");
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [runWorkBriefing, workBoard?.settings.refreshOnFocus]);

  const runWorkAction = useCallback(async (action: WorkFactAction): Promise<WorkActionOutcome> => {
    try {
      switch (action.kind) {
        case "reviewCompletionCheck":
        case "answerApproval":
          openSessionRef.current(action.sessionId);
          return { ok: true };
        case "refreshWorkspaceBase":
          await bridgeApi.refreshWorkspaceBase(action.sessionId);
          setWorkBriefingError(undefined);
          await refetchWorkBoard();
          return { ok: true };
        case "refreshBaseObservation":
          await bridgeApi.workspaceBaseDivergence(action.sessionId, false);
          setWorkBriefingError(undefined);
          await refetchWorkBoard();
          return { ok: true };
      }
    } catch (error) {
      return { ok: false, reason: friendlyError(error, "Couldn't run that action.") };
    }
  }, [refetchWorkBoard]);
  function resolveDraftHarnessModel(harnessOverride?: import("./types").AdapterDescriptor): { harness: Harness; model: string | null } {
    return resolveNewChatModel({
      adapters,
      setup: modelSetup,
      session,
      harnessOverride,
      stored: lastDraftChoiceRef.current,
    });
  }

  async function submitNewChatDraft(
    draft: NewChatDraft,
    message?: string,
    alreadyLocked = false,
    initialAttachments: ComposerAttachment[] = [],
    fromDraftSurface = false,
  ): Promise<string | undefined> {
    if (!alreadyLocked) {
      if (newChatPendingRef.current) return;
      newChatPendingRef.current = true;
    }
    try {
      if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return; }
      const text = message?.trim() ?? "";
      if (!text && initialAttachments.length === 0) return undefined;
      setBusy(true); setError(undefined);
      const latency = beginNewChat();
      const reservedId = fromDraftSurface && !draft.incognito ? chatPrewarm.consume() : undefined;
      try {
        const overrides = draft.overrides ?? {};
        const reviewed = draftSettings.settings?.workspaceId === draft.workspaceId ? draftSettings.settings : undefined;
        const settings = await bridgeApi.resolveChatSettings({workspaceId:draft.workspaceId,overrides,expectedRevision:reviewed?.revision});
        markFlight(latency, "resolve_chat_settings");
        const agent = settings.target.kind === "agent" ? settings.target : undefined;
        const mention = configuredAgentMention(text, agentShortcutTargets);
        if ((agent || mention) && (initialAttachments.length > 0 || !text)) {
          throw new Error("Agents need a text objective and workspace file references. Remove image attachments before sending to an agent.");
        }
        const result = await bridgeApi.createConfiguredChatSession({workspaceId:draft.workspaceId,overrides,expectedRevision:settings.revision,title:null,...(draft.toolSelection ? {toolSelection:draft.toolSelection} : {}),...(draft.autoMode ? {autoMode:true} : {}),...(draft.incognito ? {incognito:true} : {}),...(reservedId ? {reservedId} : {})});
        markFlight(latency, "create_configured_chat");
        const created = result.session;
        let next: BridgeState | undefined;
        if (!agent && draftSpeed && created.model && speedTiersOf(adapters, created.harness, created.model).some(tier => tier.id === draftSpeed)) {
          next = await bridgeApi.updateChatModel(created.id, created.harness, created.model, undefined, undefined, draftSpeed).catch(() => undefined);
        }
        bindNewChat(latency, created.id);
        setChatConfiguration({sessionId:created.id,value:result.configuration});
        const firstMessage = agent && !mention ? `#${agent.agentId} ${text}` : text;
        if (created && draft.carryFromSessionId && draft.carryFromSessionId !== created.id) {
          try { await bridgeApi.carrySessionHandoff(created.id, draft.carryFromSessionId); }
          catch { }
        }
        if (created && draft.trailCarry) {
          try { await bridgeApi.carryTrailBrief(draft.trailCarry.trailId, created.id, draft.trailCarry.items); }
          catch (carryError) {
            await bridgeApi.archiveChat(created.id).catch(() => undefined);
            throw new TrailStartError(errorMessage(carryError));
          }
        }
        if (draft.workspaceId) writeLastWorkspaceId(draft.workspaceId);
        if (created) pendingWelcomeMessageRef.current = { sessionId: created.id, text:firstMessage, attachments: initialAttachments };
        const fresh = next;
        setState(current => fresh ?? addSession(current, created));
        setNewChatDraft(null);
        if (created) {
          if (draft.workspaceId) worktreeBySessionRef.current.set(created.id, settings.createWorktree);
          setSelectedSessionId(created.id);
        }
        return created?.id;
      } catch (e) {
        abandonFlight(latency);
        chatPrewarm.restore(reservedId);
        pendingWelcomeMessageRef.current = null;
        if (e instanceof TrailStartError) throw e;
        setError(errorMessage(e));
        draftSettings.reload();
      }
      finally { setBusy(false); }
    } finally {
      if (!alreadyLocked) newChatPendingRef.current = false;
    }
  }

  async function openNewChat(initialMessage?: string, harnessOverride?: import("./types").AdapterDescriptor, alreadyLocked = false, carryFromSessionId?: string): Promise<string | undefined> {
    if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return; }
    const { harness, model } = resolveDraftHarnessModel(harnessOverride);
    const draft: NewChatDraft = { workspaceId: null, carryFromSessionId, overrides: harnessOverride ? {target:{kind:"direct"},model:{harness,model},effort:{value:null}} : {target:{kind:"direct"}} };
    const message = initialMessage?.trim();
    if (message) return submitNewChatDraft(draft, message, alreadyLocked);
    setView("workspace"); setParadigm("single");
    draftSettings.reload();
    setNewChatDraft(draft);
    setSelectedSessionId(undefined);
    chatPrewarm.arm();
    return undefined;
  }

  async function startChatFromNote({ message, workspaceId, harness }: NoteChatRequest): Promise<string | undefined> {
    const scope = workspaceId ?? null;
    return submitNewChatDraft({ workspaceId: scope, overrides: await launchOverrides(scope, harness) }, message);
  }
  async function launchOverrides(workspaceId: string | null, harness: string): Promise<ChatDefaults> {
    const base: ChatDefaults = workspaceId ? {} : { target: { kind: "direct" }, createWorktree: false };
    const defaults = await bridgeApi.resolveChatSettings({ workspaceId, overrides: base }).catch(() => null);
    return { ...base, ...harnessLaunchOverrides(harness, defaults, adapters, harnessConfigs) };
  }
  async function startChatOnTrail({ trail, text, harness, items }: TrailStartRequest): Promise<void> {
    const current = await bridgeApi.previewTrailBrief(trail.id);
    if (items.some(id => !current.items.some(item => item.id === id))) {
      throw new TrailStartError("Something you picked is no longer on this trail.");
    }
    const workspaceId = trail.workspaceId && state.workspaces.some(item => item.id === trail.workspaceId) ? trail.workspaceId : null;
    const draft: NewChatDraft = { workspaceId, overrides: await launchOverrides(workspaceId, harness), trailCarry: { trailId: trail.id, items } };
    const created = await submitNewChatDraft(draft, text);
    if (!created) throw new Error("Bridge could not start the chat. Check that an agent is signed in.");
    setView("workspace");
    setParadigm("single");
  }
  const notesDefaultHarness = adapters.some(adapter => adapter.available && adapter.id === notesChatDefault) ? notesChatDefault : null;

  async function sideChatModel(): Promise<{ harness: Harness; model: string | null; effort: string | null }> {
    const settings = await bridgeApi.resolveChatSettings({ workspaceId: null, overrides: { target: { kind: "direct" }, createWorktree: false } }).catch(() => null);
    if (settings) return { harness: settings.model.harness as Harness, model: settings.model.model ?? null, effort: settings.effort ?? null };
    return { ...resolveDraftHarnessModel(), effort: null };
  }
  async function askStorage(prompt: string): Promise<void> {
    if (storageSession) { await deliverPrompt(storageSession, prompt); return; }
    if (newChatPendingRef.current) return;
    if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return; }
    newChatPendingRef.current = true;
    setStorageChatStarting(true);
    setError(undefined);
    try {
      const { harness, model, effort } = await sideChatModel();
      let next = await bridgeApi.createChat(harness, model, STORAGE_CHAT_TITLE, STORAGE_CHAT_PURPOSE);
      const created = [...next.sessions].reverse().find(item => !item.parentSessionId && !item.workspaceId && !isHiddenSession(item));
      if (!created) throw new Error("Bridge created the storage chat but did not return its session");
      if (effort) next = await bridgeApi.updateChatModel(created.id, harness, model, effort).catch(() => next);
      setState(next);
      setStorageChatHistory(rememberStorageChat(created.id));
      setStorageChatId(created.id);
      await deliverPrompt(created, prompt);
    } finally {
      newChatPendingRef.current = false;
      setStorageChatStarting(false);
    }
  }
  const storageRecent = storageChatHistory
    .map(id => state.sessions.find(candidate => candidate.id === id))
    .filter((candidate): candidate is Session => !!candidate && candidate.id !== storageChatId)
    .slice(0, 5)
    .map(candidate => ({ id: candidate.id, title: candidate.title || candidate.label, at: candidate.startedAt ?? "" }));
  const storageWorking = !!storageSession && (!!storageSession.activeTurnId || storageSession.status === "working");
  const storageCopilot: StorageCopilotHost = {
    working: storageWorking,
    ask: prompt => void askStorage(prompt).catch(e => setError(errorMessage(e))),
    onVisit: () => { if (!storageWorking) setStorageChatId(null); },
    render: (brief, selectedCount) => <StorageCopilot
      selectedCount={selectedCount}
      starting={storageChatStarting}
      recent={storageRecent}
      onOpenRecent={setStorageChatId}
      onAsk={question => void askStorage(brief(question)).catch(e => setError(errorMessage(e)))}
      chat={storageSession && <AsideChat
        docked
        tag="storage"
        placeholder="Ask about your storage…"
        headerActions={<Button
          variant="quiet"
          size="icon-xs"
          onClick={() => setStorageChatId(null)}
          disabled={storageWorking}
          tooltip="New chat"
          aria-label="New storage chat"
        ><SquarePen size={14} aria-hidden="true" /></Button>}
        session={storageSession}
        adapters={adapters}
        accounts={providerAccounts}
        events={agentEvents}
        pendingMessages={storagePending}
        queuedFollowUpCount={queuedFollowUps(storageSession.id, state.events).length}
        working={storageWorking}
        suggestionSettings={suggestionSettings}
        modelSwitch={modelSwitch?.sessionId === storageSession.id ? modelSwitch : null}
        onSend={(text, attachments) => deliverPrompt(storageSession, brief(text), attachments)}
        onChangeEffort={async effort => {
          setState(await bridgeApi.updateChatModel(storageSession.id, storageSession.harness, storageSession.model ?? null, effort));
        }}
        onChangeModel={async (harness, model, account) => {
          setModelSwitch({ sessionId: storageSession.id, harness, label: model ? modelDisplayName(adapters, harness, model) : harnessLabel(harness) });
          try { setState(await bridgeApi.updateChatModel(storageSession.id, harness, model, undefined, account ?? harness)); }
          finally { setModelSwitch(null); }
        }}
        onResolve={async (eventId, decision, optionId) => {
          const result = await bridgeApi.resolveApproval(storageSession.id, eventId, decision, optionId);
          await reload();
          return result;
        }}
        onAnswerQuestion={async (eventId, action, answers) => {
          const result = await bridgeApi.resolveQuestion(storageSession.id, eventId, action, answers);
          await reload();
          return result;
        }}
        onRetryCompaction={() => retryCompaction(storageSession.id)}
        onPromote={() => openSession(storageSession.id)}
      />}
    />,
  };

  async function askNotes(prompt: string): Promise<boolean> {
    if (notesSession) { await deliverPrompt(notesSession, prompt); return true; }
    if (newChatPendingRef.current) return false;
    if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return false; }
    newChatPendingRef.current = true;
    setNotesChatStarting(true);
    setError(undefined);
    try {
      const { harness, model, effort } = await sideChatModel();
      let next = await bridgeApi.createChat(harness, model, NOTES_CHAT_TITLE, NOTES_CHAT_PURPOSE);
      const created = [...next.sessions].reverse().find(item => !item.parentSessionId && !item.workspaceId && !isHiddenSession(item));
      if (!created) throw new Error("Bridge created the notes chat but did not return its session");
      if (effort) next = await bridgeApi.updateChatModel(created.id, harness, model, effort).catch(() => next);
      setState(next);
      writeNotesChatId(created.id);
      setNotesChatId(created.id);
      await deliverPrompt(created, prompt);
      return true;
    } finally {
      newChatPendingRef.current = false;
      setNotesChatStarting(false);
    }
  }
  const notesPanelChat = (chatSession: Session, send: (text: string, deliver: (message: string) => Promise<unknown>) => Promise<void>) => <AsideChat
        docked
        tag={chatSession.id === notesSession?.id ? "notes" : "chat"}
        session={chatSession}
        adapters={adapters}
        events={agentEvents}
        pendingMessages={pending.filter(item => item.sessionId === chatSession.id)}
        queuedFollowUpCount={queuedFollowUps(chatSession.id, state.events).length}
        working={!!chatSession.activeTurnId || chatSession.status === "working"}
        suggestionSettings={suggestionSettings}
        modelSwitch={modelSwitch?.sessionId === chatSession.id ? modelSwitch : null}
        onSend={(text, attachments) => send(text, message => deliverPrompt(chatSession, message, attachments))}
        onChangeEffort={async effort => {
          setState(await bridgeApi.updateChatModel(chatSession.id, chatSession.harness, chatSession.model ?? null, effort));
        }}
        onChangeModel={async (harness, model) => {
          setModelSwitch({ sessionId: chatSession.id, harness, label: model ? modelDisplayName(adapters, harness, model) : harnessLabel(harness) });
          try { setState(await bridgeApi.updateChatModel(chatSession.id, harness, model)); }
          finally { setModelSwitch(null); }
        }}
        onResolve={async (eventId, decision, optionId) => {
          const result = await bridgeApi.resolveApproval(chatSession.id, eventId, decision, optionId);
          await reload();
          return result;
        }}
        onAnswerQuestion={async (eventId, action, answers) => {
          const result = await bridgeApi.resolveQuestion(chatSession.id, eventId, action, answers);
          await reload();
          return result;
        }}
        onRetryCompaction={() => retryCompaction(chatSession.id)}
        onPromote={() => openSession(chatSession.id)}
      />;
  const notesCopilot: NotesCopilotHost = {
    render: (page, onClose) => {
      const { origin, target } = notesPanelChats(page?.note, state.sessions, notesSession?.id, askOriginChat);
      return <NotesCopilot
        key={target?.id ?? "notes"}
        page={page}
        onClose={onClose}
        projectName={page?.note.workspaceId ? state.workspaces.find(workspace => workspace.id === page.note.workspaceId)?.title : null}
        starting={!target && notesChatStarting}
        chatChoice={origin && {
          harness: origin.harness,
          title: chatName(origin),
          active: !!target,
          onChange: useOrigin => { writeAskOriginChat(useOrigin); setAskOriginChat(useOrigin); },
        }}
        onAsk={message => (target ? deliverPrompt(target, message).then(() => true) : askNotes(message)).catch(e => { setError(errorMessage(e)); return false; })}
        renderChat={target ? (send => notesPanelChat(target, send)) : notesSession && (send => notesPanelChat(notesSession, send))}
      />;
    },
  };

  async function openHarnessShortcut(text: string, alreadyLocked = false): Promise<HarnessShortcutOpenResult> {
    const shortcut = parseHarnessShortcut(text);
    if (!shortcut) return { kind: "notShortcut" };
    const adapter = adapters.find(item => item.id.toLowerCase() === shortcut.harnessId.toLowerCase());
    if (!adapter) {
      const availableHarnessIds = adapters.filter(item => item.available).map(item => item.id);
      return {
        kind: "unknownHarness",
        requested: shortcut.harnessId,
        availableHarnessIds,
        suggestion: closestHarnessShortcut(shortcut.harnessId, availableHarnessIds),
      };
    }
    if (!adapter.available) {
      return {
        kind: "unavailableHarness",
        message: unavailableHarnessText(adapter),
      };
    }
    if (session) {
      await openAside(adapter, shortcut.rest, session.id);
      return { kind: "opened" };
    }
    await openNewChat(shortcut.rest, adapter, alreadyLocked);
    return { kind: "opened" };
  }

  async function openAside(adapter: import("./types").AdapterDescriptor, text: string, carryFromSessionId: string, sentAttachments?: ComposerAttachment[]): Promise<void> {
    if (newChatPendingRef.current) return;
    const source = state.sessions.find(item => item.id === carryFromSessionId);
    const model = resolveAsideModel(adapter, source ? { harness: source.harness, model: source.model ?? null } : null);
    newChatPendingRef.current = true;
    setError(undefined);
    setAsideLifecycle({ sourceSessionId: carryFromSessionId, phase: "creating" });
    try {
      const result = await bridgeApi.createAsideChat(carryFromSessionId, adapter.id as Harness, model, null);
      setAsideLifecycle({
        sourceSessionId: result.sourceSessionId,
        sessionId: result.sessionId,
        phase: "handing_off",
        handoffStatus: result.handoffStatus,
        fidelity: result.fidelity,
      });
      setState(result.state);
      const created = result.state.sessions.find(item => item.id === result.sessionId);
      if (!created) throw new Error("Bridge created the aside but did not return its session");
      setAsideLifecycle({
        sourceSessionId: result.sourceSessionId,
        sessionId: result.sessionId,
        phase: "ready",
        handoffStatus: result.handoffStatus,
        fidelity: result.fidelity,
      });
      try {
        await deliverPrompt(created, text, sentAttachments);
      } catch (e) {
        setAsideLifecycle(current => current && {
          ...current,
          phase: "failed",
          error: friendlyError(e, "Your question wasn't sent."),
          recoveryDraft: text,
        });
        throw e;
      }
    } catch (e) {
      setError(errorMessage(e));
      setAsideLifecycle(current => current && { ...current, phase: "failed", error: friendlyError(e, "Couldn't open the side chat.") });
      throw e;
    }
    finally { newChatPendingRef.current = false; }
  }
  async function openSideChat(query: string, sourceSessionId: string, attachments: ComposerAttachment[] = []): Promise<boolean> {
    if (newChatPendingRef.current) return false;
    const source = state.sessions.find(item => item.id === sourceSessionId);
    if (!source) return false;
    const adapter = adapters.find(item => item.id === source.harness);
    if (!adapter) {
      setError(`No agent is available to open a side chat from. Connect a provider first.`);
      return false;
    }
    if (!adapter.available) {
      setError(unavailableHarnessText(adapter));
      return false;
    }
    if (!query.trim()) {
      setError("Ask a side question: type /btw followed by your question. The answer opens beside this chat without touching it.");
      return false;
    }
    await openAside(adapter, query, sourceSessionId, attachments);
    return true;
  }
  async function startChatOrShortcut(text?: string, initialAttachments: ComposerAttachment[] = []): Promise<boolean> {
    if (newChatPendingRef.current) return false;
    newChatPendingRef.current = true;
    try {
      if (text && initialAttachments.length === 0) {
        const shortcut = await openHarnessShortcut(text, true);
        if (shortcut.kind !== "notShortcut") {
          setHarnessShortcutFailure(shortcut.kind === "opened" ? undefined : harnessShortcutError(shortcut));
          return false;
        }
      }
      const cloneTarget = text && initialAttachments.length === 0 ? repoCloneTarget(text) : undefined;
      if (cloneTarget) {
        setBusy(true); setError(undefined);
        try {
          acceptOnboardedProject(await bridgeApi.cloneWorkspaceRepo(cloneTarget));
          return true;
        } catch (e) { setError(errorMessage(e)); return false; }
        finally { setBusy(false); }
      }
      const draft: NewChatDraft = newChatDraft ?? {
        workspaceId: resolveNewChatWorkspaceId({
          activeWorkspaceId: welcomeWorkspaceId,
          lastWorkspaceId: readLastWorkspaceId(),
          workspaces: state.workspaces,
        }),
      };
      await submitNewChatDraft(draft, text, true, initialAttachments, true);
      return false;
    } finally {
      newChatPendingRef.current = false;
    }
  }

  async function startChatInCurrentRepo() {
    if (newChatPendingRef.current) return;
    newChatPendingRef.current = true;
    try {
      if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return; }
      const workspaceId = resolveNewChatWorkspaceId({
        activeWorkspaceId: session?.workspaceId,
        lastWorkspaceId: readLastWorkspaceId(),
        workspaces: state.workspaces,
      });
      if (!workspaceId) {
        await openNewChat(undefined, undefined, true);
        return;
      }
      openWorkspaceDraft(workspaceId);
    } finally {
      newChatPendingRef.current = false;
    }
  }

  async function startChatInWorkspace(workspaceId: string) {
    if (newChatPendingRef.current) return;
    newChatPendingRef.current = true;
    try {
      if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return; }
      openWorkspaceDraft(workspaceId);
    } finally {
      newChatPendingRef.current = false;
    }
  }

  function openWorkspaceDraft(workspaceId: string) {
    draftSettings.reload();
    setView("workspace"); setParadigm("single");
    setWelcomeWorkspaceId(workspaceId);
    setNewChatDraft({ workspaceId });
    setSelectedSessionId(undefined);
    chatPrewarm.arm();
  }

  async function retargetWorkspace(workspaceId: string, createWorktree: boolean) {
    const previousId = session && forest !== undefined && !conversationStarted ? session.id : undefined;
    const createdId = await newWorkspaceSession(createWorktree, workspaceId);
    if (previousId && createdId && previousId !== createdId) {
      try { setState(await bridgeApi.stopSession(previousId)); } catch { }
    }
  }

  async function requestWorkspaceBranches(workspaceId: string) {
    const generation = ++branchRequestGeneration.current;
    setBranchWorkspaceId(workspaceId);
    setBranchBusy(true);
    setBranchError(null);
    try {
      const result = await bridgeApi.listWorkspaceBranches(workspaceId);
      if (branchRequestGeneration.current !== generation) return;
      setWorkspaceBranches(result.branches);
      setWorkspaceBranchCurrent(result.current ?? null);
    } catch (error) {
      if (branchRequestGeneration.current !== generation) return;
      setWorkspaceBranches([]);
      setBranchError(friendlyError(error, "Couldn't list the branches."));
    } finally {
      if (branchRequestGeneration.current === generation) setBranchBusy(false);
    }
  }

  async function switchWorkspaceBranch(workspaceId: string, branch: string) {
    const generation = ++branchRequestGeneration.current;
    setBranchWorkspaceId(workspaceId);
    setBranchBusy(true);
    setBranchError(null);
    setError(undefined);
    try {
      const next = await bridgeApi.checkoutWorkspaceBranch(workspaceId, branch);
      if (branchRequestGeneration.current !== generation) return;
      setState(next);
      const switched = next.workspaces.find(item => item.id === workspaceId)?.branch ?? branch;
      setWorkspaceBranchCurrent(switched);
      try {
        const result = await bridgeApi.listWorkspaceBranches(workspaceId);
        if (branchRequestGeneration.current !== generation) return;
        setWorkspaceBranches(result.branches);
        setWorkspaceBranchCurrent(result.current ?? null);
      } catch {
      }
    } catch (error) {
      if (branchRequestGeneration.current !== generation) return;
      setBranchError(friendlyError(error, `Couldn't switch to ${branch}.`));
      setError(errorMessage(error));
    } finally {
      if (branchRequestGeneration.current === generation) setBranchBusy(false);
    }
  }

  useEffect(() => {
    const pending = pendingWelcomeMessageRef.current;
    if (!pending || session?.id !== pending.sessionId) return;
    pendingWelcomeMessageRef.current = null;
    void sendPromptRef.current(pending.text, pending.attachments);
  }, [session?.id]);
  function requestWorkspaceSession(workspaceId: string) {
    if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode before starting an orchestrator."); return; }
    setPendingWorkspaceId(workspaceId);
    openModal("orchestrator");
  }
  async function newWorkspaceSession(createWorktree: boolean, explicitWorkspaceId?: string, alreadyLocked = false) {
    if (!alreadyLocked) {
      if (newChatPendingRef.current) return;
      newChatPendingRef.current = true;
    }
    try {
      const workspaceId = explicitWorkspaceId ?? pendingWorkspaceId;
      if (!workspaceId) return;
      setView("workspace");setParadigm("single");setWelcomeWorkspaceId(workspaceId);
      setNewChatDraft({workspaceId,overrides:{createWorktree}});
      setSelectedSessionId(undefined);closeModal();setPendingWorkspaceId(undefined);
      return undefined;
    } finally {
      if (!alreadyLocked) newChatPendingRef.current = false;
    }
  }
  async function changeChatModel(harness: Harness, model: string | null, account: string | null) {
    if (!session) return;
    setBusy(true); setError(undefined);
    setModelSwitch({ sessionId: session.id, harness, label: model ? modelDisplayName(adapters, harness, model) : harnessLabel(harness) });
    try { setState(await bridgeApi.updateChatModel(session.id, harness, model, undefined, account ?? harness)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); setModelSwitch(null); }
  }
  async function changeChatEffort(effort: string) {
    if (!session) return;
    setBusy(true); setError(undefined);
    try { setState(await bridgeApi.updateChatModel(session.id, session.harness, session.model ?? null, effort)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function changeChatSpeed(speed: string) {
    if (!session) return;
    setBusy(true); setError(undefined);
    try { setState(await bridgeApi.updateChatModel(session.id, session.harness, session.model ?? null, undefined, undefined, speed)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function connectNewWorkspaceFolder(value: string) {
    setBusy(true); setError(undefined);
    try {

      const existing = workspaceForFolder(state.workspaces, value);
      if (existing) {
        writeLastWorkspaceId(existing.id);
        setWelcomeWorkspaceId(existing.id);
        retargetNewChatDraft(existing.id);
        setSelectedSessionId(undefined);
        setView("workspace");
        setParadigm("single");
        return;
      }
      const archived = workspaceForFolder((await bridgeApi.listArchivedProjects()).projects, value);
      if (archived) {
        const restored = await bridgeApi.unarchiveProject(archived.id);
        setState(await bridgeApi.state());
        setArchiveNotice({ title: "Project restored", message: unarchiveProjectNote(archived.title, restored), retained: false });
        writeLastWorkspaceId(archived.id);
        setWelcomeWorkspaceId(archived.id);
        setSelectedSessionId(undefined);
        setView("workspace");
        setParadigm("single");
        return;
      }

      const createdState = await bridgeApi.createWorkspace(workspaceTitleFromFolder(value));
      const created = createdState.workspaces.find(item => !state.workspaces.some(workspace => workspace.id === item.id));
      if (!created) throw new Error("Bridge could not create the selected project.");
      const next = await bridgeApi.connectWorkspaceFolder(created.id, value);
      setState(next);
      writeLastWorkspaceId(created.id);
      setWelcomeWorkspaceId(created.id);
      retargetNewChatDraft(created.id, next.workspaces);
      setSelectedSessionId(undefined);
      setView("workspace");
      setParadigm("single");
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function createWorkspaceFromFolder(demoPath = MOCK_DEMO_FOLDER) {
    const value = selectedFolder(await pickPath({ directory: true, title: "Choose a project folder" }, demoPath));
    if (value) await connectNewWorkspaceFolder(value);
  }
  function acceptOnboardedProject(next: BridgeState) {
    const created = next.workspaces.find(item => !state.workspaces.some(workspace => workspace.id === item.id));
    setState(next);
    if (created) { writeLastWorkspaceId(created.id); setWelcomeWorkspaceId(created.id); setSelectedSessionId(undefined); setView("workspace"); setParadigm("single"); }
  }
  async function connectFolder(workspaceId: string) {
    setError(undefined);
    const value = await pickPath({ directory: true, title: "Connect a folder or git repository" }, "/Users/you/Developer/project");
    if (!value || typeof value !== "string") return;
    setBusy(true);
    try { setState(await bridgeApi.connectWorkspaceFolder(workspaceId, value)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function endChat() {
    if (!session) return; setBusy(true); setError(undefined);
    try {
      const browser = await bridgeApi.browserBridgeState();
      if (browser.lease) await bridgeApi.detachBrowser().catch(() => undefined);
      setState(await bridgeApi.stopSession(session.id));
    }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  const handleComposerPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files = imageFilesFromClipboard(items);
    if (files.length === 0) return;
    event.preventDefault();
    attachComposerFiles(files);
  };
  const attachComposerFiles = (files: Array<{ type: string; size?: number }>) => {
    void Promise.all(files.map(async file => ({
      id: crypto.randomUUID(),
      ...(await prepareImage(file)),
    })))
      .then(pasted => setAttachments(current => [...current, ...pasted]))
      .catch(error => setError(errorMessage(error)));
    composerRef.current?.focus();
  };

  function durableConversation(sessionId: string): ConversationItem[] {
    return forest?.sessionId === sessionId && forest.entries?.length
      ? projectSessionConversationCached(forest.entries, forest.head?.activeEntryId ?? null) : [];
  }
  function sendWatermark(sessionId: string, text: string): number | undefined {
    const live = reduceConversation(agentEvents.filter(event => event.sessionId === sessionId));
    return userTurnWatermark(text, live, durableConversation(sessionId));
  }
  async function deliverPrompt(target: Session, submittedText: string, sentAttachments?: ComposerAttachment[]): Promise<void> {
    if (target.kind === "imported") {
      const continued = await bridgeApi.continueImportedChat(target.id);
      const next = await bridgeApi.state();
      setState(next);
      openSession(continued.sessionId);
      const created = next.sessions.find(item => item.id === continued.sessionId);
      if (!created) throw new Error("Bridge could not open the chat that continues this one.");
      return deliverPrompt(created, submittedText, sentAttachments);
    }
    const key = crypto.randomUUID();
    const latency = beginSend(target.id);
    const flight = sessionStops.beginSend(target.id, () => setPending(current => current.filter(item => item.key !== key)));
    setPending(current => [...current, { key, sessionId: target.id, text: submittedText, after: sendWatermark(target.id, submittedText), attachments: (sentAttachments ?? []).map(item => item.dataUri) }]);
    try {
      if (flight.ready) await flight.ready;
      if (flight.cancelled) return;
      const prepared = await bridgeApi.prepareTurn(target.id, submittedText);
      markFlight(latency, "prepare_turn");
      if (flight.cancelled) return;
      const text = prepared.text;
      if (text !== submittedText) setPending(current => current.map(item => item.key === key ? { ...item, text, after: sendWatermark(target.id, text) } : item));
      const isAutoPlanGate = target.autoMode === true && target.autoRunState === "awaiting_plan_approval";
      if (!isAutoPlanGate && !liveStatuses.includes(target.status)) {
        flight.starting();
        startedRef.current.add(target.id);
        const started = await bridgeApi.startChatSession(target.id);
        setState(current => upsertSession(current, started.session));
        markFlight(latency, "start_chat");
        if (flight.cancelled) { flight.stopIfCancelled(); return; }
      }
      flight.submitted();
      markSubmitted(latency);
      if (isAutoPlanGate && autoRevisionTarget?.sessionId === target.id) {
        const revised = await bridgeApi.reviseAutoPlan(target.id, autoRevisionTarget.planId, text);
        abandonFlight(latency);
        if (flight.cancelled) { flight.stopIfCancelled(); return; }
        setState(current => upsertSession(current, revised.session));
        setAutoRevisionTarget(current => (current?.sessionId === target.id ? null : current));
        return;
      }
      const outcome = await bridgeApi.submitInput(target.id, text, sentAttachments, activeTurnInput);
      markFlight(latency, "submit_input");
      if (isAutoPlanGate) {
        abandonFlight(latency);
        if (flight.cancelled) { flight.stopIfCancelled(); return; }
        void bridgeApi.getSession(target.id).then(updated => {
          if (updated) setState(current => upsertSession(current, updated));
        }).catch(() => undefined);
        return;
      }
      if (outcome.disposition !== "startedNewTurn") abandonFlight(latency);
      if (flight.cancelled) { flight.stopIfCancelled(); return; }
      if (outcome.disposition !== "startedNewTurn") {
        const delivery = outcome.disposition === "steeredActiveTurn" ? "steered" as const : "queued" as const;
        setPending(current => current.map(item => item.key === key ? { ...item, delivery } : item));
      }
    } catch (e) {
      setPending(current => current.filter(item => item.key !== key));
      if (flight.cancelled) return;
      throw e;
    } finally {
      if (!latency.submitted) abandonFlight(latency);
      flight.finish();
    }
  }
  async function beginVoiceDictation() {
    if (!voice.available || voice.isActive()) return;
    if (composerDraftRef.current.text.trim() === "/voice") setComposer("");
    await voice.start();
  }

  async function sendPrompt(forcedText?: string, forcedAttachments?: ComposerAttachment[]) {
    if (voice.isActive()) { await voice.stop(); return; }
    const submittedText = (forcedText ?? composer).trim();
    const sentAttachments = forcedAttachments ?? attachments;
    const origin = draftOwnerRef.current;
    const selectedBrowserContexts = forcedText === undefined && session
      ? browserSelections.filter(context => context.sessionId === session.id) : [];
    const agentMention = submittedText ? configuredAgentMention(submittedText, agentShortcutTargets) : null;
    if (selectedBrowserContexts.length && (/^(?:\/|\$[a-z])/i.test(submittedText) || agentMention)) {
      setError("Remove the browser selection before using a command or shortcut. Browser edits are sent to the current task.");
      return;
    }
    if (!submittedText && sentAttachments.length === 0) return;
    if (submittedText === "/voice" && sentAttachments.length === 0) {
      await beginVoiceDictation();
      return;
    }
    const find = parseFindCommand(submittedText);
    if (find !== null) {
      setSidebarCollapsed(false);
      setNavOpen(true);
      setSidebarSearch(current => ({ query: find, nonce: (current?.nonce ?? 0) + 1, deep: true }));
      setComposer("");
      return;
    }
    const sideChat = parseSideChatCommand(submittedText);
    if (sideChat && session) {
      try {
        if (await openSideChat(sideChat.query, session.id, sentAttachments)) consumeDraft(origin, { text: submittedText, attachments: sentAttachments });
      } catch {
      }
      return;
    }
    if (submittedText && sentAttachments.length === 0) {
      try {
        const shortcut = await openHarnessShortcut(submittedText);
        if (shortcut.kind !== "notShortcut") {
          if (shortcut.kind === "opened") {
            setHarnessShortcutFailure(undefined);
            consumeDraft(origin, { text: submittedText, attachments: [] });
          } else {
            setHarnessShortcutFailure(harnessShortcutError(shortcut));
          }
          return;
        }
      } catch {
        return;
      }
    }
    if (!session) return;
    const shell = forcedText === undefined ? shellCommand(submittedText) : null;
    if (shell !== null) {
      if (!shell) return;
      if (sentAttachments.length > 0) {
        setError("A ! command cannot take images. Remove them, or send them with a normal message.");
        return;
      }
      setError(undefined);
      try {
        await bridgeApi.runShellCommand(session.id, shell);
        consumeDraft(origin, { text: submittedText, attachments: [] });
      } catch (e) {
        setError(errorMessage(e));
      }
      return;
    }
    if (agentMention) {
      if (sentAttachments.length > 0) {
        setError("Agent shortcuts do not accept image attachments. Put the file in the workspace and reference it with @ instead.");
        return;
      }
      setComposer("");
      setAgentShortcutIndex(0);
      setAgentDispatchNotice(undefined);
      setError(undefined);
      try {
        const outcome = await bridgeApi.dispatchAgentShortcut(session.id, agentMention.token, agentMention.objective);
        const action = outcome.disposition === "awaitingApproval"
          ? "is waiting for write-scope approval"
          : outcome.disposition === "queued"
            ? "is queued for the next worker slot"
            : "was launched";
        setAgentDispatchNotice(`${outcome.agentName} (${outcome.role}) ${action}.`);
      } catch (e) {
        restoreFailedSend(origin, { text: submittedText, attachments: [] });
        setError(errorMessage(e));
        return;
      }
      await reload().catch(value => setError(errorMessage(value)));
      return;
    }
    const fromComposer = forcedText === undefined && forcedAttachments === undefined;
    const sentReply = fromComposer && !submittedText.startsWith("/") ? replyTo : undefined;
    const resentReply = fromComposer ? null : parseReplyPrompt(submittedText);
    const promptBody = sentReply ? formatReplyPrompt(withReplyEntry(sentReply, sentReply.entryId ? [] : durableConversation(session.id)), submittedText) : submittedText;
    const failedDraft = (sent: string): ComposerDraft => {
      const parsed = sentReply || resentReply ? parseReplyPrompt(sent) : null;
      return parsed
        ? { text: parsed.text, attachments: sentAttachments, replyTo: sentReply ?? parsed.target }
        : { text: sent, attachments: sentAttachments };
    };
    const key = crypto.randomUUID();
    let target = session;
    if (session.kind === "imported") {
      try {
        const continued = await bridgeApi.continueImportedChat(session.id);
        const next = await bridgeApi.state();
        setState(next);
        openSession(continued.sessionId);
        const created = next.sessions.find(item => item.id === continued.sessionId);
        if (!created) throw new Error("Bridge could not open the chat that continues this one.");
        target = created;
      } catch (e) {
        setError(errorMessage(e));
        return;
      }
    }
    const flight = sessionStops.beginSend(target.id, () => {
      setPending(current => current.filter(item => item.key !== key));
      restoreFailedSend(origin ?? session.id, failedDraft(promptBody));
    });
    let retryText = promptBody;
    if (fromComposer) {
      setComposer("");
      setAttachments([]);
      if (sentReply) setReplyTo(current => withoutSentReply(current, sentReply));
    } else {
      setComposer(current => withoutSentText(current, resentReply?.text ?? submittedText));
      setAttachments(current => withoutSentAttachments(current, sentAttachments));
      if (resentReply) setReplyTo(current => withoutSentReply(current, resentReply.target));
    }
    setSlashIndex(0);
    setPending(current => [...current, { key, sessionId: target.id, text: promptBody, after: sendWatermark(target.id, promptBody), attachments: sentAttachments.map(item => item.dataUri) }]);
    let localOnly = false;
    const validateSelectedPage = async () => {
      const valid = await Promise.all(selectedBrowserContexts.map(context => validateBrowserSelectionPage(context.sessionId, context.tabId, context.navigationId)));
      if (selectedSessionIdRef.current !== target.id || valid.some(result => !result)
        || selectedBrowserContexts.some(context => !browserSelectionsRef.current.some(current => current.id === context.id))) {
        throw new Error("The selected browser page changed before sending. Select the element again and retry.");
      }
    };
    try {
      if (flight.ready) await flight.ready;
      if (flight.cancelled) return;
      if (selectedBrowserContexts.length) await validateSelectedPage();
      if (flight.cancelled) return;
      const prepared = await bridgeApi.prepareTurn(target.id, serializeBrowserSelections(promptBody, selectedBrowserContexts, target.id));
      if (flight.cancelled) return;
      const text = prepared.text;
      retryText = selectedBrowserContexts.length ? promptBody : text;
      if (text !== promptBody) setPending(current => current.map(item => item.key === key ? { ...item, text, after: sendWatermark(target.id, text) } : item));
      const resolved = text.startsWith("/") ? await bridgeApi.resolveSlashCommand(target.id, text).catch(() => null) : null;
      if (flight.cancelled) return;
      if (resolved?.switchHarness && target.kind === "direct") {
        const adapter = adapters.find(item => item.id === resolved.harness);
        flight.starting();
        const next = await bridgeApi.updateChatModel(target.id, resolved.harness as Harness, adapter?.defaultModel ?? null);
        setState(next);
        if (flight.cancelled) { flight.stopIfCancelled(); return; }
        target = next.sessions.find(item => item.id === target.id) ?? target;
      }
      localOnly = /^\/(usage|cost|stats|clear|new|reset|compact|recall|pins|unpin|pin)(\s|$)/i.test(text);
      if (!localOnly && !liveStatuses.includes(target.status)) {
        flight.starting();
        startedRef.current.add(target.id);
        const started = await bridgeApi.startChatSession(target.id);
        setState(current => upsertSession(current, started.session));
        if (flight.cancelled) { flight.stopIfCancelled(); return; }
      }
      if (selectedBrowserContexts.length) await validateSelectedPage();
      if (flight.cancelled) return;
      const stillSelected = selectedBrowserContexts.filter(context => browserSelectionsRef.current.some(current => current.id === context.id));
      if (stillSelected.length !== selectedBrowserContexts.length) throw new Error("The selected browser page changed before sending. Select the element again and retry.");
      const promptText = text;
      flight.submitted();
      const outcome = await bridgeApi.submitInput(target.id, promptText, sentAttachments, activeTurnInput);
      if (flight.cancelled) { flight.stopIfCancelled(); return; }
      if (stillSelected.length) {
        setBrowserSelections(current => current.filter(context => !stillSelected.some(sent => sent.id === context.id)));
        setPending(current => current.map(item => item.key === key ? { ...item, text: promptText } : item));
      }
      if (outcome.disposition !== "startedNewTurn") {
        const delivery = outcome.disposition === "steeredActiveTurn" ? "steered" as const : "queued" as const;
        setPending(current => current.map(item => item.key === key ? { ...item, delivery } : item));
      }
      if (localOnly) setPending(current => current.filter(item => item.key !== key));
    }
    catch (e) {
      if (flight.cancelled) {
        if (!flight.withdrawn) {
          setPending(current => current.filter(item => item.key !== key));
          restoreFailedSend(origin ?? target.id, failedDraft(retryText));
        }
        return;
      }
      restoreFailedSend(origin ?? target.id, failedDraft(retryText));
      setPending(current => current.filter(item => item.key !== key));
      const message = errorMessage(e);
      const provider = needsProviderSignIn(target.harness, message);
      const signIn = provider ? signInTarget(provider, target) : null;
      if (signIn) {
        setLoginTarget(signIn);
        setLoginRetry({ sessionId: target.id, payload: { text: retryText, attachments: sentAttachments } });
      }
      setError(message);
      return;
    } finally {
      flight.finish();
    }
    if (localOnly) await reload().catch(value => setError(errorMessage(value)));
  }
  const retryPayload = useMemo(() => signInRetryPayload(
    loginRetry,
    session?.id,
    loginRetry && !loginRetry.payload && forest?.entries?.length ? projectSessionConversationCached(forest.entries, forest.head?.activeEntryId ?? null) : [],
  ), [forest, loginRetry, session?.id]);
  const retryAfterSignIn = retryPayload ? () => { void sendPrompt(retryPayload.text, retryPayload.attachments); } : undefined;
  const sendPromptRef = useRef(sendPrompt);
  sendPromptRef.current = sendPrompt;
  const retryFailedTurn = useCallback((prompt: ConversationItem) => {
    const { text, attachments } = userPromptPayload(prompt);
    return sendPromptRef.current(text, attachments);
  }, []);
  const editFailedTurn = useCallback((prompt: ConversationItem) => {
    const failed = userPromptPayload(prompt);
    const reply = parseReplyPrompt(failed.text);
    setComposer(current => restoreFailedTurnText(current, reply ? reply.text : failed.text));
    setAttachments(current => restoreFailedTurnAttachments(current, failed.attachments));
    if (reply) setReplyTo(current => mergeFailedReply(current, reply.target));
    composerRef.current?.focus();
  }, [setComposer]);
  const resolveApproval = useCallback(async (eventId: number, decision: ApprovalDecision, optionId?: string) => {
    if (!session?.id) return;
    const result = await bridgeApi.resolveApproval(session.id, eventId, decision, optionId);
    await reload();
    return result;
  }, [reload, session?.id]);
  const resolveQuestion = useCallback(async (eventId: number, action: QuestionAction, answers: Record<string, string[]>) => {
    if (!session?.id) return;
    const result = await bridgeApi.resolveQuestion(session.id, eventId, action, answers);
    await reload();
    return result;
  }, [reload, session?.id]);
  useEffect(() => {
    setPacketAudit(null);
    const id = session?.id;
    if (!id) return;
    let active = true;
    let off: (() => void) | undefined;
    const load = () => {
      bridgeApi.getPacketAudit(id).then(audit => { if (active) setPacketAudit(audit); }).catch(() => {});
    };
    load();
    void bridgeApi.onMemoryChanged(() => load()).then(fn => {
      if (!active) { fn(); return; }
      off = fn;
    }).catch(() => {});
    return () => { active = false; off?.(); };
  }, [session?.id]);

  const [launcherOpen, setLauncherOpen] = useState(false);
  const coreApps = useApps();
  const chatLayout = useChatLayout();
  const projectLayout = useProjectLayout();
  const projectLayoutReady = useProjectLayoutReady();
  const projectLayoutWorld = useMemo(() => projectWorld(state.projects, state.workspaces), [state.projects, state.workspaces]);
  const reportLayout = useCallback((pending: Promise<ProjectLayoutResult>) => {
    void pending.then(result => { if (!result.ok) setError(result.message); });
  }, []);
  const arrangeSidebarProjects = useCallback((params: ArrangeProjectsParams) => reportLayout(arrangeProjects(params, projectLayoutWorld)), [reportLayout, projectLayoutWorld]);
  const foldSidebarProject = useCallback((item: ProjectItem, collapsed: boolean) => reportLayout(setProjectCollapsed(item, collapsed)), [reportLayout]);
  const createSidebarProjectGroup = useCallback(async (params: CreateProjectGroupParams) => {
    const result = await createProjectGroup(params);
    if (result.ok) return result.groupId;
    setError(result.message);
    return null;
  }, []);
  const renameSidebarProjectGroup = useCallback((id: string, name: string) => reportLayout(renameProjectGroup(id, name)), [reportLayout]);
  const deleteSidebarProjectGroup = useCallback((id: string) => reportLayout(deleteProjectGroup(id)), [reportLayout]);
  const launcherApps = useMemo(() => enabledApps(coreApps), [coreApps]);
  const personalApps = usePersonalApps();
  const launcherPersonal = useMemo(() => enabledPersonal(personalApps), [personalApps]);
  const pins = useMemo(() => pinsOf(coreApps, personalApps), [coreApps, personalApps]);
  const pinEntries = useMemo(() => pins.flatMap((key): LaunchEntry[] => {
    if (isAppId(key)) return [builtinEntry(appById(key))];
    const found = personalApps.find(entry => personalKey(entry.app.id) === key);
    return found ? [personalEntry(found.app)] : [];
  }), [pins, personalApps]);
  const appBadges = useMemo(() => badgesOf(coreApps), [coreApps]);
  const launcherChats = useMemo(() => [...topSessions].sort(byRecency).slice(0, 20).map(chat => ({
    id: chat.id,
    title: chatName(chat),
    detail: state.workspaces.find(item => item.id === chat.workspaceId)?.title,
  })), [topSessions, state.workspaces]);
  const launcherNumberedChats = useMemo(() => topSessions.slice(0, 9).map(chat => ({
    id: chat.id,
    title: chatName(chat),
    detail: state.workspaces.find(item => item.id === chat.workspaceId)?.title,
  })), [topSessions, state.workspaces]);

  const rememberMessage = useCallback((text: string) => {
    setMemoryDraft(text);
    setView("memory");
  }, []);

  const steerWorker = useCallback(async (childSessionId: string, text: string) => {
    await bridgeApi.submitInput(childSessionId, text);
  }, []);
  const stopWorker = useCallback(async (childSessionId: string) => {
    setState(await bridgeApi.stopSession(childSessionId));
  }, []);
  const stoppableAgentIds = useMemo(() => chatAgents.filter(id =>
    state.sessions.find(item => item.id === id)?.kind !== "harness_subagent"), [chatAgents, state.sessions]);
  const stopChat = useCallback(() => {
    if (turnActive) requestStop();
    for (const id of stoppableAgentIds) void stopWorker(id).catch(value => setError(errorMessage(value)));
  }, [turnActive, requestStop, stoppableAgentIds, stopWorker]);
  const retryWorkerTask = useCallback(async (childSessionId: string) => {
    await bridgeApi.retryWorkerTask(childSessionId);
    await reload();
  }, [reload]);
  const retryCompaction = useCallback(async (sessionId: string) => {
    const target = state.sessions.find(item => item.id === sessionId);
    if (!target) throw new Error("This conversation is no longer available");
    if (!liveStatuses.includes(target.status)) {
      setState(await bridgeApi.startChat(sessionId));
    }
    await bridgeApi.compactSession(sessionId);
    if (selectedSessionId === sessionId) {
      forestKeyRef.current = "";
      const next = await bridgeApi.sessionForest(sessionId);
      forestCacheRef.current.set(sessionId, next);
      setForest(next);
    }
  }, [selectedSessionId, state.sessions]);
  const waiveCompletion = useCallback(async (attemptId: string, checkIds: string[], reason: string) => {
    const completion = await bridgeApi.waiveCompletion(attemptId, checkIds, reason);
    setForest(current => {
      if (!current) return current;
      const next = { ...current, completion };
      if (session?.id) forestCacheRef.current.set(session.id, next);
      return next;
    });
  }, [session?.id]);
  const resolveAdoption = useCallback(async (childSessionId: string, decision: "adopt" | "discard") => {
    if (decision === "adopt") await bridgeApi.adoptWorkerWorktree(childSessionId);
    else await bridgeApi.discardWorkerWorktree(childSessionId, "Discarded from the workspace panel");
    if (!session) return;
    const [next, adoptions] = await Promise.all([
      bridgeApi.sessionForest(session.id),
      bridgeApi.pendingWorkerAdoptions(session.id).catch(() => []),
    ]);
    forestKeyRef.current = "";
    forestCacheRef.current.set(session.id, next);
    setForest(next);
    setPendingAdoptions(adoptions);
  }, [session]);
  const refreshWorkspaceBase = useCallback(async () => {
    if (!session) throw new Error("Open a session before refreshing its workspace");
    await bridgeApi.refreshWorkspaceBase(session.id);
    const next = await bridgeApi.sessionForest(session.id);
    forestCacheRef.current.set(session.id, next);
    setForest(next);
  }, [session]);
  const [composerCaretRequest, requestComposerCaret, clearComposerCaret] = useCaretRequest();
  async function applySlash(command: import("./types").SlashCommand) {
    if (session?.kind === "direct" && command.harness !== "bridge" && command.harness !== session.harness) {
      const adapter = adapters.find(item => item.id === command.harness);
      try { setState(await bridgeApi.updateChatModel(session.id, command.harness as Harness, adapter?.defaultModel ?? null)); }
      catch (e) { setError(errorMessage(e)); return; }
    }
    if (!slashToken) return;
    const inserted = insertComposerSlash(composer, slashToken, command.name);
    setComposer(inserted.text);
    setComposerSelection([inserted.caret, inserted.caret]);
    requestComposerCaret(inserted.text, inserted.caret);
    setSlashIndex(0);
    setSlashDismissed(true);
  }
  function applyFileMention(path: string) {
    setComposer(current => insertFileMention(current, path));
    setMentionIndex(0);
    setMentionDismissed(true);
  }
  function applyHarnessShortcut(adapter: import("./types").AdapterDescriptor) {
    setComposer(`$${adapter.id} `);
    setHarnessShortcutIndex(0);
    setHarnessShortcutDismissed(true);
  }
  function applyAgentShortcut(candidate: AgentShortcutCandidate) {
    setComposer(`#${candidate.token} `);
    setAgentShortcutIndex(0);
    setAgentShortcutDismissed(true);
    composerRef.current?.focus();
  }
  function onComposerKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (agentShortcutOpen) {
      if (e.key === "ArrowDown") { e.preventDefault(); setAgentShortcutIndex(index => Math.min(index + 1, agentShortcutMatches.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setAgentShortcutIndex(index => Math.max(index - 1, 0)); return; }
      if (e.key === "Escape") { e.preventDefault(); setAgentShortcutDismissed(true); return; }
      if ((e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) || (e.key === "Tab" && !e.shiftKey)) { e.preventDefault(); applyAgentShortcut(agentShortcutMatches[Math.min(agentShortcutIndex, agentShortcutMatches.length - 1)]); return; }
    }
    if (mentionOpen) {
      if (e.key === "ArrowDown") { e.preventDefault(); setMentionIndex(index => Math.min(index + 1, fileMatches.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setMentionIndex(index => Math.max(index - 1, 0)); return; }
      if (e.key === "Escape") { e.preventDefault(); setMentionDismissed(true); return; }
      if ((e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) || (e.key === "Tab" && !e.shiftKey)) { e.preventDefault(); applyFileMention(fileMatches[Math.min(mentionIndex, fileMatches.length - 1)]); return; }
    }
    if (harnessShortcutOpen) {
      if (e.key === "ArrowDown") { e.preventDefault(); setHarnessShortcutIndex(index => Math.min(index + 1, harnessShortcutMatches.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setHarnessShortcutIndex(index => Math.max(index - 1, 0)); return; }
      if (e.key === "Escape") { e.preventDefault(); setHarnessShortcutDismissed(true); return; }
      if ((e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) || (e.key === "Tab" && !e.shiftKey)) { e.preventDefault(); applyHarnessShortcut(harnessShortcutMatches[Math.min(harnessShortcutIndex, harnessShortcutMatches.length - 1)]); return; }
    }
    if (slashOpen) {
      if (e.key === "ArrowDown") { e.preventDefault(); setSlashIndex(index => Math.min(index + 1, slashMatches.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setSlashIndex(index => Math.max(index - 1, 0)); return; }
      if (e.key === "Escape") { e.preventDefault(); setSlashDismissed(true); return; }
      if ((e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) || (e.key === "Tab" && !e.shiftKey)) { e.preventDefault(); void applySlash(slashMatches[Math.min(slashIndex, slashMatches.length - 1)]); return; }
    }
    if (e.key === "Escape" && replyTo && !composer.trim()) { e.preventDefault(); e.stopPropagation(); setReplyTo(undefined); return; }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendPrompt(); }
  }

  const commandRef = useRef<(id: CommandId, index?: number) => void>(() => {});
  commandRef.current = (id, index) => {
    switch (id) {
      case "new-chat":
        void startChatInCurrentRepo();
        return;
      case "new-project":
        void createWorkspaceFromFolder();
        return;
      case "interrupt-turn":
        if (turnActive) requestStop();
        return;
      case "open-launcher":
        setLauncherOpen(open => !open);
        return;
      case "open-recall":
        if (!session) return;
        if (dockRef.current.expanded) dispatchDock({ type: "toggle-expanded" });
        setView("workspace");
        setRecallOpen(open => !open);
        return;
      case "jump-to-chat": {
        const target = topSessions[index ?? 0];
        if (target) openSession(target.id);
        return;
      }
      case "next-chat":
      case "previous-chat": {
        if (!topSessions.length) return;
        const step = id === "next-chat" ? 1 : -1;
        const current = topSessions.findIndex(chat => chat.id === session?.id);
        const target = current < 0
          ? topSessions[step > 0 ? 0 : topSessions.length - 1]
          : topSessions[(current + step + topSessions.length) % topSessions.length];
        openSession(target.id);
        return;
      }
      case "open-projects":
        setView("projects");
        return;
      case "open-notes":
        setView("notes");
        return;
      case "capture-note":
        setView("notes");
        setNoteCaptureRequest(value => value + 1);
        return;
      case "toggle-notes-list":
        if (view === "notes") setNotesListToggle(value => value + 1);
        return;
      case "open-settings":
        setView("settings");
        return;
      case "toggle-sidebar":
        if (view === "notes") setNotesListToggle(value => value + 1);
        else if (view === "agent-fleet") setFleetHistoryToggle(value => value + 1);
        else if (appForView(view, paradigm) === "mission-control") toggleMissionSidebar();
        else if (!isAppView(view, paradigm)) setSidebarCollapsed(value => !value);
        return;
      case "toggle-fullscreen":
        setFullscreen(value => !value);
        return;
      case "toggle-dock":
        dispatchDock({ type: "toggle" });
        return;
      case "expand-dock":
        dispatchDock({ type: "toggle-expanded" });
        return;
      case "open-dock-pane": {
        const pane = DOCK_PANES[index ?? 0];
        if (pane && (INBOX_PANE_ENABLED || pane !== "inbox")) dispatchDock({ type: "open-pane", pane });
        return;
      }
      case "zoom-in":
        void nudgeZoom(1);
        return;
      case "zoom-out":
        void nudgeZoom(-1);
        return;
      case "zoom-reset":
        void resetZoom();
        return;
      case "show-shortcuts":
        setShortcutsOpen(open => !open);
        return;
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const inTerminal = event.target instanceof HTMLElement
        && event.target.closest("[data-terminal-workspace]");
      const match = matchShortcut(event, isTypingTarget(event.target));
      if (match?.shortcut.id.startsWith("zoom-") && !ownsZoom()) return;
      if (match && (!inTerminal || isWindowLevel(match.shortcut.id))) {
        event.preventDefault();
        commandRef.current(match.shortcut.id, match.index);
        return;
      }
      if (inTerminal) return;
      if (event.key === "Escape") {
        if (dockRef.current.open && dockRef.current.expanded) dispatchDock({ type: "toggle-expanded" });
        else setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dispatchDock]);

  const launchRef = useRef<(launch: LaunchRequest) => void>(() => {});
  launchRef.current = launch => {
    if (launch.kind === "open") openSession(launch.sessionId);
    else if (launch.kind === "approvals") {
      const waiting = approvalTarget(visibleSessions);
      if (waiting) openSession(waiting);
      else { setView("mission-control"); setParadigm("single"); }
    } else if (launch.kind === "mission-control") { setView("mission-control"); setParadigm("single"); }
    else if (launch.kind === "new-chat" && launch.prompt) void startChatOrShortcut(launch.prompt);
    else commandRef.current("new-chat");
  };
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void bridgeApi.onLaunch(launch => launchRef.current(launch)).then(dispose => {
      if (cancelled) dispose();
      else unlisten = dispose;
    });
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void bridgeApi.onMenuCommand(id => commandRef.current(id)).then(dispose => {
      if (cancelled) dispose();
      else unlisten = dispose;
    });
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  useEffect(() => {
    setLayoutFullscreenDocument(fullscreen || flushWindow);
  }, [fullscreen, flushWindow]);

  useEffect(() => {
    notifyLayoutFullscreen(fullscreen);
  }, [fullscreen]);

  useEffect(() => {
    const sync = () => setFlushWindow(isFlushWindowDocument());
    sync();
    document.documentElement.addEventListener(FLUSH_WINDOW_EVENT, sync);
    return () => document.documentElement.removeEventListener(FLUSH_WINDOW_EVENT, sync);
  }, []);

  const toggleLayoutFullscreen = useCallback(() => {
    setFullscreen(value => !value);
  }, []);

  const chromeFullscreen = fullscreen || flushWindow;
  const startupError = error ?? (healthError ? errorMessage(healthError) : modelSetupError ? errorMessage(modelSetupError) : undefined);
  const codexUpdateOverlays = <>
    {!error && codexUpdate.success && <TransientAlert title="Codex updated" message="Bridge refreshed the Codex runtime." variant="success" onDismiss={codexUpdate.dismissSuccess} />}
    {!error && !codexUpdate.success && codexUpdate.notice && codexUpdate.latest && codexVersion && <TransientAlert
      title="Codex update available"
      message={`Bridge uses ${codexVersion}. Latest stable release: ${codexUpdate.latest}.`}
      variant="warning"
      action={{ label: "Update Codex", onClick: codexUpdate.start }}
      onDismiss={codexUpdate.dismissNotice}
    />}
    <CodexUpdateDialog open={codexUpdate.prompt} phase={codexUpdate.phase}
      onOpenChange={codexUpdate.setPrompt} onConfirm={() => void codexUpdate.confirm()} />
  </>;
  const startupBanner = <div className="pointer-events-none fixed inset-x-0 top-0 z-50"><div className="pointer-events-auto mx-auto mt-4 w-[calc(100%-2rem)] max-w-3xl rounded-panel bg-background"><DaemonConnectionBanner /></div></div>;
  const openApp = (key: AppKey) => {
    const personal = personalIdOf(key);
    if (personal !== null) { setPersonalAppId(personal); setView("personal-app"); return; }
    const id = key as Exclude<AppKey, `personal:${string}`>;
    if (id === "trails") { openTrail(null); return; }
    const { view: target } = appById(id);
    if (target === "agent-fleet" || target === "mission-control") setParadigm("single");
    setView(target);
  };
  const [appChatRequest, setAppChatRequest] = useState<string | null>(null);
  const takeAppChatRequest = useCallback(() => setAppChatRequest(null), []);
  const startAppChat = (request: string, connection?: AppConnection) => {
    if (!connection || !adaptersReady) {
      void openNewChat();
      if (adaptersReady) setAppChatRequest(request);
      return;
    }
    const restored = restoreConnection(connection, state.workspaces, adapters);
    const launch = restored.harness ? harnessLaunchOverrides(restored.harness, null, adapters, harnessConfigs) : {};
    const model = launch.model ? { ...launch.model, ...(connection.account ? { account: connection.account } : {}) } : undefined;
    draftSettings.reload();
    setView("workspace"); setParadigm("single");
    if (restored.workspaceId) setWelcomeWorkspaceId(restored.workspaceId);
    setNewChatDraft({ workspaceId: restored.workspaceId, overrides: { ...(restored.workspaceId ? {} : { target: { kind: "direct" as const } }), ...(model ? { model, effort: launch.effort } : {}) } });
    setSelectedSessionId(undefined);
    chatPrewarm.arm();
    setAppChatRequest(request + missingConnectionNote(restored.missing));
  };
  const appNavigationRef = useLatest({ openApp, startAppChat });
  const appNavigation = useMemo<AppNavigation>(() => ({
    openApp: key => appNavigationRef.current.openApp(key),
    startAppChat: (request, connection) => appNavigationRef.current.startAppChat(request, connection),
  }), [appNavigationRef]);
  const devCaptureWorkspaces = useMemo(() => {
    const projectNames = new Map(state.projects.map(project => [project.id, project.name]));
    return state.workspaces.map(item => ({
      id: item.id,
      name: item.title,
      path: item.path ?? "",
      branch: item.branch ?? null,
      projectName: item.projectId ? projectNames.get(item.projectId) ?? null : null,
    }));
  }, [state.projects, state.workspaces]);
  const devCaptureSessions = useMemo(() => {
    const workspaceNames = new Map(state.workspaces.map(item => [item.id, item.title]));
    return visibleSessions.map(item => ({
      id: item.id,
      title: chatName(item),
      status: item.status,
      isRunning: !!item.activeTurnId || item.status === "working" || item.status === "starting" || item.status === "resuming",
      isWaiting: item.status === "waiting",
      workspaceId: item.workspaceId ?? null,
      workspaceName: item.workspaceId ? workspaceNames.get(item.workspaceId) ?? null : null,
      harness: harnessLabel(item.harness),
      startedAt: item.startedAt ?? null,
    }));
  }, [state.workspaces, visibleSessions]);
  const devCapture = useDevCapture({
    workspaces: devCaptureWorkspaces,
    activeWorkspaceId: workspace?.id ?? resolvedWelcomeWorkspaceId ?? null,
    activeSessionId: session?.id ?? null,
    snapshotAppState: () => {
      const currentApp: AppKey | null = view === "personal-app" && personalAppId ? personalKey(personalAppId) : appForView(view, paradigm);
      const selectionSummary = view === "settings"
        ? "settings"
        : currentApp
          ? `app:${currentApp}`
          : view === "workspace" && paradigm === "single"
            ? session?.id
              ? `session:${session.id}`
              : !session && newChatDraft?.incognito
                ? "incognito-draft"
                : resolvedWelcomeWorkspaceId
                  ? `workspace-draft:${resolvedWelcomeWorkspaceId}`
                  : "none"
            : "none";
      const dark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");
      return {
        view,
        paradigm,
        selectionSummary,
        theme: dark ? "dark" : "light",
        workspaceName: workspace?.title ?? null,
        workspaceId: workspace?.id ?? resolvedWelcomeWorkspaceId ?? null,
        sessionId: session?.id ?? null,
        harness: session?.harness ?? null,
        model: session?.model ?? null,
        windowWidth: typeof window !== "undefined" ? window.innerWidth : 0,
        windowHeight: typeof window !== "undefined" ? window.innerHeight : 0,
        recentErrors: getRecentDevErrors(),
      };
    },
    onCreateDiscussionChat: async (targetWorkspaceId, prompt, captureAttachments) => {
      setView("workspace");
      setParadigm("single");
      return submitNewChatDraft(
        { workspaceId: targetWorkspaceId, overrides: { createWorktree: false } },
        prompt,
        false,
        captureAttachments,
        false,
      );
    },
    onAttachToSession: (targetSessionId, prompt, captureAttachments) => {
      if (targetSessionId === selectedSessionIdRef.current) {
        setView("workspace");
        setParadigm("single");
        setAttachments(current => [...current, ...captureAttachments]);
        setComposer(current => current.trim() ? `${current.trimEnd()}\n\n${prompt}` : prompt);
      } else {
        const existing = drafts.peek(targetSessionId);
        drafts.put(targetSessionId, {
          ...existing,
          text: existing.text.trim() ? `${existing.text.trimEnd()}\n\n${prompt}` : prompt,
          attachments: [...existing.attachments, ...captureAttachments],
        });
        openSession(targetSessionId);
      }
      window.requestAnimationFrame(() => composerRef.current?.focus());
    },
    onError: setError,
  });
  if (!health || !modelSetup || !stateLoaded) return startupError
    ? <div className="relative grid h-[100dvh] place-items-center overflow-hidden bg-background text-muted-foreground">{startupBanner}<div role="alert" className="relative z-10 flex max-w-md items-center gap-2 px-6 text-center text-xs"><X size={14} className="text-destructive" aria-hidden="true" />{friendlyError(startupError, "Bridge couldn't finish starting. Restart Bridge to try again.")}</div></div>
    : <WindowLook look="chat">{startupBanner}<AppShellSkeleton /></WindowLook>;
  const hasExistingBridgeData = state.projects.length > 0 || state.workspaces.length > 0 || visibleSessions.length > 0;
  if (shouldShowAgentOnboarding(modelSetup, agentOnboardingComplete, hasExistingBridgeData)) return <div className="relative h-[100dvh] overflow-hidden bg-background"><ModelSetupWizard
    adapters={health.adapters}
    onHealthChange={invalidateHealth}
    onComplete={finishAgentOnboarding}
    onError={setError}
    notice={<DaemonConnectionBanner className="mb-4" />}
    onUpdateCodex={codexUpdate.start}
  />{error && <TransientAlert title="Setup failed" message={friendlyError(error, "Setup didn't finish. Try again.")} variant="error" action={isCodexVersionError(error) ? { label: "Update Codex", onClick: codexUpdate.start } : undefined} onDismiss={() => setError(undefined)} className="z-[60]" />}{codexUpdateOverlays}</div>;
  const chromeTitle = session ? chatName(session) : "New Chat";
  const isSessionChrome = view === "workspace" && paradigm !== "grid" && !!session;
  const settingsView = SETTINGS_VIEWS.has(view);
  const appView = !settingsView && isAppView(view, paradigm);
  const missionView = appForView(view, paradigm) === "mission-control";
  const changeChatOptions = async (access: AccessMode, input?: ActiveTurnInput) => {
    if (!session) {patchDraft(input ? {access,activeTurnInput:input} : {access});return;}
    if (!currentChatConfiguration) return;
    setBusy(true);
    try {
      const value=await bridgeApi.updateChatOptions({sessionId:session.id,expectedRevision:currentChatConfiguration.revision,access,activeTurnInput:input ?? activeTurnInput});
      setChatConfiguration({sessionId:session.id,value});await reload();
    } catch(error) {setError(errorMessage(error));}
    finally {setBusy(false);}
  };
  const effectiveSettings = session ? currentChatConfiguration?.settings : draftSettings.settings;
  const accessModeProps = {disabled:busy,policy:effectiveSettings ? {...(permissionPolicy ?? {workerPromptProposalRoles:[],updatedAt:""}),autoApproveProviderPermissions:effectiveSettings.access === "full"} : undefined,onChange:(mode: AccessMode) => void changeChatOptions(mode)};
  const accessModeControl = <AccessControl {...accessModeProps} />;
  const composerHasModelPicker = !session || session.kind === "direct" || session.kind === "orchestrator";
  const accessControl = <>{!composerHasModelPicker && <AccessControl {...accessModeProps} collapseLabel />}
    {session
      ? !session.parentSessionId && session.kind !== "worker" && <ChatToolsControl sessionId={session.id} harness={session.harness} account={session.account ?? null} />
      : draftSettings.settings && <ChatToolsControl
        draft={{harness:draftSettings.settings.model.harness,account:draftSettings.settings.model.account ?? null,workspaceId:draftSettings.settings.workspaceId ?? null}}
        choice={newChatDraft?.toolSelection ?? null}
        disabled={busy}
        onChoiceChange={setDraftToolSelection}
      />}
    <ChatOptionsControl key={session?.id ?? "new-chat"} settings={effectiveSettings} disabled={busy} onInputChange={input => {if(session) void changeChatOptions(effectiveSettings?.access ?? "ask",input);else patchDraft({activeTurnInput:input});}} onOpenDefaults={() => {setSettingsSection("chatDefaults");setView("settings");}} onContinue={session ? () => {
      const source=session.id;const workspaceId=session.workspaceId;
      setNewChatDraft({workspaceId:workspaceId ?? null,carryFromSessionId:source,overrides:effectiveSettings ? defaultsFromSettings(effectiveSettings) : {}});
      setWelcomeWorkspaceId(workspaceId ?? null);setSelectedSessionId(undefined);setView("workspace");
    } : undefined} />
  </>;
  const usageDot = <ChatUsageDot rail adapters={health?.adapters} onOpenUsage={() => setView("usage")} onSignIn={provider => setLoginTarget({ provider })} />;
  const contextRing = session ? <ContextRing
    percent={session.contextPercent}
    model={session.model ? modelLabel(session.model) : null}
    active={contextLensFor === session.id}
    onOpen={() => setContextLensFor(session.id)}
  /> : null;
  const sidebarNav = sidebarCollapsed ? (
    <>
      <WindowPanelButton collapsed onToggleCollapsed={() => setSidebarCollapsed(value => !value)} />
      <WindowHistoryChevrons canBack={canBack} canForward={canForward} onBack={goBack} onForward={goForward} />
    </>
  ) : undefined;
  const missionSidebarShown = missionView && missionSidebarOpen;
  const appHistory = <WindowHistoryChevrons canBack={canBack} canForward={canForward} onBack={goBack} onForward={goForward} />;
  const appChrome: AppChrome = appView
    ? {
      leading: <>
        <WindowHomeButton onHome={goHome} />
        {missionView
          ? <div className={cn("flex items-center gap-0.5", missionSidebarShown && "sm:hidden")}><WindowPanelButton collapsed onToggleCollapsed={toggleMissionSidebar} />{appHistory}</div>
          : appHistory}
      </>,
      sidebarHidden: !missionSidebarShown, navOpen, noticeHost,
    }
    : { leading: sidebarNav, sidebarHidden: sidebarCollapsed, navOpen, onOpenNav: () => setNavOpen(true), noticeHost };
  const activeApp: AppKey | null = view === "personal-app" && personalAppId ? personalKey(personalAppId) : appForView(view, paradigm);
  const openTerminal = (workspaceId: string, terminalId: string) => {
    setParadigm("single");
    setFleetFocus(current => ({ workspaceId, terminalId, nonce: (current?.nonce ?? 0) + 1 }));
    setView("agent-fleet");
  };
  const terminalChatTitle = (chatId: string) => {
    const chat = state.sessions.find(candidate => candidate.id === chatId);
    return chat ? chatName(chat) : undefined;
  };
  const searchAllChats = (query: string) => {
    if (appView) goHome();
    setSidebarCollapsed(false);
    setNavOpen(true);
    setSidebarSearch(current => ({ query, nonce: (current?.nonce ?? 0) + 1 }));
  };
  const openSearchHit = (hit: ChatSearchHit, back: ChatSearchSnapshot): boolean => {
    if (hit.archived) {
      setSearchReturn({
        chat: { id: hit.sessionId, title: hit.title },
        snapshot: back,
        place: { view, sessionId: selectedSessionId ?? null, paradigm, appId: view === "personal-app" ? personalAppId : null },
      });
      setView("archives");
      return true;
    }
    if (!state.sessions.some(candidate => candidate.id === hit.sessionId)) return false;
    openSession(hit.sessionId);
    return true;
  };
  const returnToSearch = () => {
    if (!searchReturn) return;
    const { place, snapshot } = searchReturn;
    setSearchReturn(undefined);
    if (place.view === "personal-app") setPersonalAppId(place.appId ?? null);
    setSelectedSessionId(place.sessionId ?? undefined);
    setParadigm(place.paradigm);
    setView(place.view);
    setSidebarCollapsed(false);
    setNavOpen(true);
    setSidebarSearch(current => ({ query: snapshot.query, nonce: (current?.nonce ?? 0) + 1, restore: snapshot }));
  };
  const archiveRead: ArchiveReadRequest | undefined = searchReturn && view === "archives" ? {
    chat: searchReturn.chat,
    backLabel: `Back to “${searchReturn.snapshot.query}”`,
    onBack: returnToSearch,
    onDismiss: () => setSearchReturn(undefined),
  } : undefined;

  const sidebarSelection = deriveSidebarSelection({
    view,
    paradigm,
    activeApp,
    sessionId: session?.id,
    incognitoDraft: !session && !!newChatDraft?.incognito,
    draftWorkspaceId: resolvedWelcomeWorkspaceId,
  });

  const captureShortcut = formatShortcut({ meta: true, shift: true }, "B");
  const recordShortcut = formatShortcut({ meta: true, shift: true }, "R");
  const railTrailing = (
    <div className="flex items-center gap-0.5">
      {devCapture.enabled && (
        <Button
          variant="ghost"
          size={devCapture.openCount > 0 ? "compact" : "icon-compact"}
          tooltip={`Dev capture inbox (${captureShortcut} screenshot · ${recordShortcut} record)`}
          aria-label={devCapture.openCount > 0 ? `Dev capture inbox (${devCapture.openCount} open)` : "Dev capture inbox"}
          onClick={() => devCapture.setInboxOpen(true)}
        >
          <Bug size={14} aria-hidden="true" />
          {devCapture.openCount > 0 && <span className="tabular-nums">{devCapture.openCount}</span>}
        </Button>
      )}
      {usageDot}
    </div>
  );

  const sidebar = (
    <BridgeSidebar
      mobileOpen={navOpen}
      onCloseMobile={() => setNavOpen(false)}
      chats={topSessions}
      liveAgents={liveAgents}
      sessions={visibleSessions}
      liveEvents={agentEvents}
      sendingChatIds={sendingChatIds}
      subagents={subagents}
      unread={unread.byChat}
      pullRequests={sidebarPrs}
      trails={trailSummaries}
      onOpenTrail={openTrail}
      activeReviews={activeReviews}
      onOpenReview={openReviewJob}
      workspaces={state.workspaces}
      projects={state.projects}
      projectLayout={projectLayout}
      onArrangeProjects={projectLayoutReady ? arrangeSidebarProjects : undefined}
      onSetProjectCollapsed={foldSidebarProject}
      onCreateProjectGroup={createSidebarProjectGroup}
      onRenameProjectGroup={renameSidebarProjectGroup}
      onDeleteProjectGroup={deleteSidebarProjectGroup}
      selection={sidebarSelection}
      accountName={localAccountName(health.database, workspace?.path)}
      newChatBusy={busy}
      onOpenNewChat={() => void startChatInCurrentRepo()}
      onOpenIncognitoChat={openIncognitoChat}
      onNewChatInProject={workspaceId => void startChatInWorkspace(workspaceId)}
      onArchiveProject={workspaceId => void archiveProject(workspaceId)}
      onArchiveRepository={projectId => void archiveRepository(projectId)}
      onOpenProjects={() => setView("projects")}
      onOpenApps={() => setLauncherOpen(true)}
      appsBadge={appsBadge(appBadges)}
      pinnedApps={pinEntries.map(app => ({ app, badge: isAppId(app.key) ? badgeText(appBadges[app.key]) : undefined }))}
      appChrome={!(view === "workspace" && paradigm !== "grid")}
      onOpenApp={openApp}
      onUnpinApp={id => void setPinned(id, false).then(result => { if (!result.ok) setError(result.message); })}
      railTrailing={railTrailing}
      onOpenSettings={() => { setSettingsSection("general"); setView("settings"); }}
      onOpenSession={openSession}
      onPrefetchSession={prefetchSession}
      searchRequest={sidebarSearch}
      onOpenSearchHit={openSearchHit}
      onArchiveChat={archiveChat}
      onMarkChatRead={markChatRead}
      onMarkChatUnread={markChatUnread}
      onMentionChat={session ? mentionChat : undefined}
      onForkChat={chat => void forkChatFromSidebar(chat)}
      onSaveChatAsWorkflow={chat => void saveChatAsWorkflow(chat)}
      pinnedChatIds={chatLayout.pinned}
      chatOrder={chatLayout.order}
      onArrangeChats={arrangeSidebarChats}
      collapsed={missionView ? !missionSidebarOpen : sidebarCollapsed}
      onCollapsedChange={missionView ? collapsed => setMissionSidebarOpen(!collapsed) : setSidebarCollapsed}
      showWindowNav
      canBack={canBack}
      canForward={canForward}
      onBack={goBack}
      onForward={goForward}
    />
  );
  const welcomeWorkspace = state.workspaces.find(item => item.id === resolvedWelcomeWorkspaceId) ?? null;
  const floatingNotices = !settingsView && !appView;
  const windowBanners = <>
    {!adaptersReady && !settingsView && <Alert variant="warning" glass={floatingNotices} size="sm"><AlertTitle>No model adapters available</AlertTitle><AlertDescription>Bridge remains accessible, but chats and orchestrators are disabled until Codex, Claude, or OpenCode is installed and signed in.</AlertDescription></Alert>}
    {!settingsView && <HealthWarnings warnings={health.warnings ?? []} glass={floatingNotices} />}
    <DaemonConnectionBanner glass={floatingNotices} />
  </>;

  return <AppNavigationContext.Provider value={appNavigation}><WindowLook look={windowLook({ view, paradigm })}><div data-fullscreen={chromeFullscreen ? "" : undefined} className="u-app-shell relative flex h-[100dvh] flex-row select-none overflow-hidden text-foreground">
    <div className={settingsView || (appView && !missionSidebarShown && !(missionView && navOpen)) ? "hidden" : "contents"}>{sidebar}</div>
    <div data-look={pinsClassicLook({ view, paradigm, hasSession: !!session, settingsView, personalAppId }) ? "classic" : undefined} className="u-vibrancy-canvas relative z-10 flex min-h-0 min-w-0 flex-1 flex-col bg-background">
    {!isSessionChrome && !settingsView && !appView && <AppTitleBar
      flush
      hideBrand
      title={chromeTitle}
      navOpen={navOpen}
      onOpenNav={() => setNavOpen(true)}
      leading={sidebarNav}
      sidebarHidden={sidebarCollapsed}
    />}
    {!settingsView && !appView && <div className={cn("pointer-events-none absolute inset-x-0 top-1.5 z-30 mx-auto flex w-full max-w-[min(36rem,calc(100%-18rem))] flex-col gap-1.5 *:pointer-events-auto", isSessionChrome && "top-13 max-w-[min(36rem,calc(100%-2rem))]")}>{windowBanners}</div>}
    <AppChromeContext.Provider value={appChrome}><main className="@container/main relative z-10 min-w-0 flex-1 overflow-hidden flex flex-col animate-page-mount">
      {view === "work" ? <Suspense fallback={<WorkScreenLoading />}><WorkView
        board={workBoard}
        error={workError}
        refreshError={workRefreshError}
        onRefresh={() => { setWorkBriefingError(undefined); void refetchWorkBoard(); }}
        onAction={runWorkAction}
        onTaskAction={runWorkTaskAction}
        onTogglePin={toggleWorkTaskPin}
        onOpenEvidence={task => void openWorkTaskEvidence(task)}
        onOpenTask={openWorkTask}
        onRunBriefing={() => void runWorkBriefing("manual")}
        onOpenSettings={() => setView("briefing-settings")}
      /></Suspense> : view === "projects" ? <ProjectsScreen
        workspaces={state.workspaces}
        projects={state.projects}
        projectLayout={projectLayout}
        chats={topSessions}
        activeSessionId={session?.id}
        busy={busy}
        onOpenSession={openSession}
        onNewWorkspace={() => setNewProjectOpen(true)}
        onNewWorkspaceSession={requestWorkspaceSession}
        onConnectFolder={workspaceId => void connectFolder(workspaceId)}
        onArchiveProject={workspaceId => void archiveProject(workspaceId)}
        onArchiveRepository={projectId => void archiveRepository(projectId)}
      /> : view === "trails" ? <Suspense fallback={<TrailsScreenSkeleton trailOpen={!!trailId} />}><TrailsScreen
        trailId={trailId}
        knownTrails={trailSummaries}
        onSelectTrail={id => setTrailId(id)}
        workspaces={state.workspaces.map(item => ({ id: item.id, title: item.title }))}
        defaultWorkspaceId={workspace?.id ?? null}
        harnesses={adapters.filter(adapter => adapter.available).map(adapter => ({ id: adapter.id, label: adapter.label }))}
        defaultHarness={resolveDraftHarnessModel().harness}
        onOpenSession={openSession}
        onOpenNote={id => { setView("notes"); setNoteOpenRequest(current => ({ id, nonce: (current?.nonce ?? 0) + 1 })); }}
        onOpenUrl={url => void openExternalUrl(url)}
        onStart={startChatOnTrail}
      /></Suspense> : view === "notes" ? <Suspense fallback={<NotesScreenSkeleton />}><NotesScreen
        adapters={adapters}
        workspaces={state.workspaces}
        sessions={visibleSessions}
        defaultHarness={notesDefaultHarness}
        captureRequest={noteCaptureRequest}
        openRequest={noteOpenRequest}
        onOpenRequestHandled={consumeNoteOpenRequest}
        artifactOpenRequest={artifactOpenRequest}
        onArtifactOpenRequestHandled={consumeArtifactOpenRequest}
        listToggleRequest={notesListToggle}
        onStartChat={startChatFromNote}
        onOpenChat={openSession}
        onAddToTrail={note => setAddToTrail({ member: { kind: "note", ref: note.id }, title: noteDisplayTitle(note), workspaceId: note.workspaceId ?? null })}
        onError={setError}
        copilot={notesCopilot}
      /></Suspense> : view === "memory" ? <MemoryDialog
        open
        initialBody={memoryDraft}
        adapters={adapters}
        onClose={() => {
          setMemoryDraft(null);
          if (navPlaces.index > 0) goBack();
          else setView("workspace");
        }}
        onError={setError}
      /> : view === "workflows" ? <Suspense fallback={<AppScreenLoading app="workflows" />}><WorkflowsScreen projects={state.projects} onContinueInChat={result => { setState(result.state); openSession(result.sessionId); }} initialDraft={workflowDraft} onDraftOpened={clearWorkflowDraft} focusRun={focusWorkflowRun} onRunFocused={clearFocusWorkflowRun} /></Suspense> : view === "marketplace" ? <Suspense fallback={<AppScreenLoading app="store" />}><MarketplaceScreen onOpenApp={openApp} /></Suspense> : view === "personal-app" && personalAppId ? <PersonalAppSurface key={personalAppId} appId={personalAppId} onOpenSettings={() => { setSettingsSection("permissions"); setView("settings"); }} /> : view === "usage" ? <Suspense fallback={<AppScreenLoading app="usage" />}><UsageScreen onError={setError} onOpenMeter={openMeter} insightRequest={insightRequest} /></Suspense> : view === "reviews" ? <Suspense fallback={<AppScreenLoading app="reviews" />}><ReviewsScreen focusJob={reviewFocus} onJobFocused={clearReviewFocus} onOpenChat={sessionId => openSession(sessionId)} /></Suspense> : view === "pulls" ? <PullsScreen
        workspaces={state.workspaces}
        projects={state.projects}
        onJumpToFile={jumpFromPulls}
        onAddProject={() => setNewProjectOpen(true)}
      /> : view === "saved-setups" ? <Suspense fallback={<AppScreenLoading app="agents" />}><AgentsScreen adapters={adapters} onOpenSettings={() => { setSettingsSection("codingAgents"); setView("settings"); }} onError={setError} /></Suspense> : settingsView ? <Suspense fallback={<SettingsScreenSkeleton />}><SettingsScreen onOpenWorkBoard={openWorkBoard} onExit={leaveSettings} adapters={adapters} autoApprovals={autoApprovals} key={view} initialSection={view === "archives" ? "archives" : view === "briefing-settings" ? "work" : settingsSection} onModelSetupChange={acceptModelSetup} onSuggestionSettingsChange={setSuggestionSettings} onVoiceChanged={() => { refreshVoiceConfig(); voice.retry(); }} onHealthChange={invalidateHealth} availableUpdate={availableUpdate} onUpdate={setAvailableUpdate} onError={setError} storageCopilot={storageCopilot} onOpenTerminal={openTerminal} archiveRead={archiveRead} /></Suspense> : view === "agent-fleet" ? <Suspense fallback={<AppScreenLoading app="terminals" />}><AgentFleet
        workspaces={state.workspaces}
        initialWorkspaceId={workspace?.id ?? welcomeWorkspaceId}
        focus={fleetFocus}
        chatTitle={terminalChatTitle}
        historyToggleRequest={fleetHistoryToggle}
        onOpenChat={openSession}
        onOpenProjects={() => setView("projects")}
        onError={setError}
      /></Suspense> : view === "mission-control" || paradigm === "grid" ? <Suspense fallback={<MissionControlSkeleton sessions={visibleSessions} />}><MissionControl
        sessions={visibleSessions}
        workspaces={state.workspaces}
        projects={state.projects}
        events={agentEvents}
        activeSessionId={session?.id}
        onFocusSession={openSession}
        onStopWorker={stopWorker}
        onNewChat={workspaceId => void startChatInWorkspace(workspaceId)}
        onOpenWork={(sessionId, number) => { openSession(sessionId); showWorkInDock(number); }}
        workflowRuns={workflowRuns}
        workflowNames={workflowNames}
        onOpenWorkflowRun={openWorkflowRun}
        onStageChange={setMissionStage}
      /></Suspense> : session ? <>
        <SessionToolbar
          title={chatName(session)}
          trail={trailForSession(trailSummaries, session.id)}
          onOpenTrail={openTrail}
          onAddToTrail={!session.parentSessionId ? () => setAddToTrail({ member: { kind: "session", ref: session.id }, title: chatName(session), workspaceId: session.workspaceId ?? null }) : undefined}
          projectName={workspace?.title}
          center={session.autoMode ? <><AutoModeToggle value="auto" disabled /><AutoRunStatePill state={session.autoRunState} /></> : session.incognito ? <IncognitoBadge /> : undefined}
          sourceBadge={session.kind === "imported" ? importedChatBadge(importedSource?.tool, importedSource?.fingerprint) : undefined}
          leading={sidebarNav}
          sidebarHidden={sidebarCollapsed}
          navOpen={navOpen}
          onOpenNav={() => setNavOpen(true)}
          dockOpen={dock.open}
          overviewOpen={overviewShown}
          onToggleDock={() => {
            if (!dock.open && !dockSheet && !overviewPreferred) setOverviewPreferred(true);
            else dispatchDock({ type: "toggle" });
          }}
          dockPanes={dockPanes}
          activePane={dock.pane}
          onOpenPane={pane => dispatchDock({ type: "open-pane", pane })}
          browserOpen={dock.open && dock.pane === "browser"}
          onToggleBrowser={() => dispatchDock(
            dock.open && dock.pane === "browser" ? { type: "toggle" } : { type: "open-pane", pane: "browser" },
          )}
          fullscreen={fullscreen}
          onToggleFullscreen={toggleLayoutFullscreen}
          onOpenRouterSettings={!isDirectChat && workspace ? () => openModal("router") : undefined}
          onToggleRecall={() => {
            if (dockRef.current.expanded) dispatchDock({ type: "toggle-expanded" });
            setRecallOpen(open => !open);
          }}
          recallOpen={recallOpen}
          actions={hasRepo && workspace && review ? <Button
            variant="outline"
            size="xs"
            onClick={() => dispatchDock({ type: "open-pane", pane: "changes" })}
            aria-label={review.scope === "chat"
              ? `Review this chat's changes in ${review.files} ${review.files === 1 ? "file" : "files"}`
              : `Review uncommitted changes in ${review.files} ${review.files === 1 ? "file" : "files"}`}
            tooltip={review.scope === "chat"
              ? "Files this chat's turns changed. The Changes pane also shows everything uncommitted in the folder."
              : `Uncommitted in ${workspace.branch ? `${workspace.branch}` : "this folder"} vs HEAD: every change in the folder, not only this chat's`}
            aria-pressed={dock.open && dock.pane === "changes"}
          >
            <FileDiff size={13} aria-hidden="true" />
            <span className="hidden @min-[620px]/toolbar:inline">Review</span>
            <span>{review.files} {review.files === 1 ? "file" : "files"}</span>
            <span className="hidden gap-1.5 pl-1 font-mono text-caption tabular-nums @min-[900px]/toolbar:inline-flex"><span className="text-success">+{review.additions}</span><span className="text-destructive">−{review.deletions}</span></span>
          </Button> : undefined}
          onEnd={sessionConnected ? () => void endChat() : undefined}
          busy={busy}
        />
        <section ref={dockSectionRef} className="flex-1 min-h-0 overflow-hidden flex relative">
          {asideSession && asideSession.id !== session.id && <AsideChat
            session={asideSession}
            adapters={adapters}
            accounts={providerAccounts}
            events={agentEvents}
            pendingMessages={asidePending}
            queuedFollowUpCount={queuedFollowUps(asideSession.id, state.events).length}
            working={!!asideSession.activeTurnId || asideSession.status === "working"}
            workspaceFiles={hasRepo ? workspaceFiles : []}
            slashCommands={asideSlashCommands}
            suggestionSettings={suggestionSettings}
            modelSwitch={modelSwitch?.sessionId === asideSession.id ? modelSwitch : null}
            lifecycle={asideLifecycle}
            initialDraft={asideLifecycle?.recoveryDraft}
            onSend={async (text, attachments) => {
              try {
                await deliverPrompt(asideSession, text, attachments);
                setAsideLifecycle(current => current && { ...current, phase: "ready", error: undefined, recoveryDraft: undefined });
              } catch (e) {
                setError(errorMessage(e));
                setAsideLifecycle(current => current && { ...current, phase: "failed", error: friendlyError(e, "Your message wasn't sent.") });
                throw e;
              }
            }}
            onChangeEffort={async effort => {
              setState(await bridgeApi.updateChatModel(asideSession.id, asideSession.harness, asideSession.model ?? null, effort));
            }}
            onChangeModel={async (harness, model, account) => {
              setAsideLifecycle(current => current && { ...current, phase: "switching", error: undefined });
              setModelSwitch({ sessionId: asideSession.id, harness, label: model ? modelDisplayName(adapters, harness, model) : harnessLabel(harness) });
              try {
                setState(await bridgeApi.updateChatModel(asideSession.id, harness, model, undefined, account ?? harness));
                setAsideLifecycle(current => current && { ...current, phase: "ready", error: undefined });
              } catch (e) {
                setAsideLifecycle(current => current && { ...current, phase: "failed", error: friendlyError(e, "Couldn't switch the model.") });
                throw e;
              }
              finally { setModelSwitch(null); }
            }}
            onResolve={async (eventId, decision, optionId) => {
              const result = await bridgeApi.resolveApproval(asideSession.id, eventId, decision, optionId);
              await reload();
              return result;
            }}
            onAnswerQuestion={async (eventId, action, answers) => {
              const result = await bridgeApi.resolveQuestion(asideSession.id, eventId, action, answers);
              await reload();
              return result;
            }}
            onRetryCompaction={() => retryCompaction(asideSession.id)}
            onPromote={() => { setAsideLifecycle(undefined); openSession(asideSession.id); }}
            onClose={() => setAsideLifecycle(undefined)}
          />}
          <div className={cn("flex-1 min-w-0 flex flex-col relative", dockExpandedVisible && "hidden")}>
            <>
              {session.incognito && <div className="shrink-0 px-4 pt-3"><IncognitoNotice harness={session.harness} onEnd={() => void archiveChat(session)} busy={busy} /></div>}
              {recallOpen && (
                <SessionRecallSearch
                  sessionId={session.id}
                  onClose={() => { setRecallOpen(false); setHighlightEntryId(null); }}
                  onJump={entryId => new Promise<boolean>(resolve => {
                    setHighlightEntryId(entryId);
                    const reveal = (retry: boolean) => requestAnimationFrame(() => {
                      const row = document.getElementById(`forest-entry-${entryId}`);
                      if (!row && retry) { reveal(false); return; }
                      row?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
                      resolve(!!row);
                    });
                    reveal(true);
                  })}
                />
              )}
              <div className={cn("flex-1 min-h-0 relative", overviewShown && "-mr-75")}>
                <AgentConversation
                  besideOverview={overviewShown}
                  session={session}
                  projectName={projectName}
                  onOpenSession={conversationOpenSession}
                  events={sessionEvents}
                  forestEntries={earlierHistory.entries}
                  activeProcessEntries={forest?.activeProcessEntries}
                  entryWindow={isPartialForest(forest) ? undefined : forest?.entryWindow}
                  olderPending={isPartialForest(forest)}
                  earlier={earlierHistory}
                  activeLeafId={forest?.head?.activeEntryId}
                  repositoryDivergence={forest?.repositoryDivergence.status}
                  completion={forest?.completion}
                  onWaiveCompletion={waiveCompletion}
                  onRefreshBase={refreshWorkspaceBase}
                  onRetryWorker={retryWorkerTask}
                  onOpenAgent={conversationOpenAgent}
                  workerSessions={visibleSessions}
                  workerRuntimes={forest?.workerRuntimes}
                  onStopWorker={stopWorker}
                  onOpenAgents={showAgentsInDock}
                  onRetryCompaction={conversationRetryCompaction}
                  pendingAdoptions={pendingAdoptions}
                  onResolveAdoption={resolveAdoption}
                  continuationFidelity={session?.continuationFidelity}
                  preview={false}
                  working={turnActive}
                  modelSwitch={modelSwitch?.sessionId === session?.id ? modelSwitch : null}
                   pendingMessages={pendingForSession}
                   queuedFollowUps={queuedFollowUpCount}
                   onResolve={resolveApproval}
                   onAnswerQuestion={resolveQuestion}
                   onApproveAutoPlan={session.autoMode ? handleApproveAutoPlan : undefined}
                   onRequestAutoPlanChanges={session.autoMode ? handleRequestAutoPlanChanges : undefined}
                   onRetryAutoPlan={session.autoMode ? handleRetryAutoPlan : undefined}
                   onCancelAutoRun={session.autoMode ? handleCancelAutoRun : undefined}
                   onFollowUp={session.kind === "harness_subagent" ? undefined : followUpToComposer}
                   onContinue={continuesInComposer(session) ? continueToComposer : undefined}
                   onReply={session.kind === "harness_subagent" ? undefined : replyToComposer}
                   onRevealEntry={revealConversationEntry}
                   onRetryTurn={session.kind === "harness_subagent" ? undefined : retryFailedTurn}
                   onEditTurn={session.kind === "harness_subagent" ? undefined : editFailedTurn}
                   onReviewChanges={session.kind !== "harness_subagent" && hasRepo && workspace ? reviewTurnChanges : undefined}
                   cutOffReview={hasRepo ? cutOffReview : undefined}
                   onFirstReview={firstRunArmed && firstRunChatOpen ? finishFirstRunAtReview : undefined}
                   onAskAside={conversationAskAside}
                   onCite={session.kind === "harness_subagent" ? undefined : citeToComposer}
                  workspaceFiles={hasRepo ? workspaceFiles : undefined}
                  onOpenFile={hasRepo && workspace ? conversationOpenFile : undefined}
                  onRunInTerminal={runWorkspaceId ? runInTerminal : undefined}
                  highlightEntryId={highlightEntryId}
                  onRemember={rememberMessage}
                  onForkSession={session.kind === "harness_subagent" ? undefined : conversationForkSession}
                  onRewindEntry={session.kind === "harness_subagent" ? undefined : conversationRewindEntry}
                  leafEntryIds={leafEntryIds}
                  stopping={stopping}
                  onInterrupt={session ? requestStop : undefined}
                  leading={memoryUsedChip}
                  onBackgroundWork={backgroundWork.publish}
                />
                <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background to-transparent" />
              </div>
              <div className="relative z-10 flex-none safe-bottom">
                {queuedFollowUpCount > 0 && <div className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex items-center gap-2 h-[30px] px-3.5 rounded-full text-muted-foreground text-xs" role="status">
                    <Clock3 size={12} aria-hidden="true" />
                    <span>{`${queuedFollowUpCount} follow-up${queuedFollowUpCount === 1 ? "" : "s"} queued — sent when this step finishes`}</span>
                  </div>
                </div>}
                {!isWorkerView && <LimitRecoveryBanner sessionId={session.id} sessionStatus={session.status} adapters={adapters} onError={message => setError(message)} />}
                {continuation && <div className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div data-import-continuation={importContinuation?.plan.mode} className="u-glass-soft flex max-w-full items-start gap-2 rounded-card px-3.5 py-2 text-xs text-muted-foreground" role="status">
                    <History size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span><span className="font-medium text-foreground">{continuation.headline}</span><span className="block">{continuation.detail}</span></span>
                  </div>
                </div>}
                {fallbackNotice && <div className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex items-center gap-2 h-[30px] px-3.5 rounded-full text-muted-foreground text-xs" role="status">
                    <span>{fallbackNotice}</span>
                  </div>
                </div>}
                {agentDispatchNotice && <div className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex items-center gap-2 min-h-[30px] px-3.5 rounded-full text-muted-foreground text-xs" role="status">
                    <Bot size={12} aria-hidden="true" />
                    <span>{agentDispatchNotice}</span>
                  </div>
                </div>}
                {autoRevisionTarget?.sessionId === session.id && <div className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex min-h-[30px] items-center gap-2 rounded-full pl-3.5 pr-1.5 text-xs text-muted-foreground" role="status">
                    <ListChecks size={12} aria-hidden="true" />
                    <span>{`Revising plan v${autoRevisionTarget.revision} : send changes in the composer`}</span>
                    <Button
                      variant="quiet"
                      size="icon-xs"
                      onClick={() => setAutoRevisionTarget(null)}
                      aria-label="Cancel plan revision"
                    >
                      <X size={12} aria-hidden="true" />
                    </Button>
                  </div>
                </div>}
                {session.kind === "harness_subagent" ? <div className="mx-auto flex max-w-conversation items-center gap-3 px-4 py-3 text-meta text-muted-foreground sm:px-6">
                  <span className="flex-1">Started by {harnessLabel(session.harness)} in its parent chat. Runs with that chat’s permissions. Not a Bridge worker.</span>
                  {(turnActive || session.status === "waiting") && <Button variant="outline" size="xs" onClick={() => void stopWorker(session.id).catch(value => setError(errorMessage(value)))}>Stop subagent</Button>}
                </div> : isWorkerView ? <div className="mx-auto max-w-conversation px-4 sm:px-6">
                  <div className="u-glass-soft flex items-center gap-2.5 rounded-card px-4 py-2.5 text-meta text-muted-foreground"><Bot size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" /><span>This is a background worker. It takes its objective from its orchestrator. Steer it here to amend that objective.</span></div>
                  <SteerComposer sessionId={session.id} steerable={!!workerSteerable} onSteer={steerWorker} className="pt-2" trailing={contextRing}/>
                </div> : <ComposerPill
                    layout="dock"
                    popover={
                      agentShortcutOpen ? <div id="agent-shortcut-listbox" role="listbox" aria-label="Specialist agents" className="u-glass-popover rounded-float overflow-hidden flex flex-col max-h-[min(420px,55vh)]">
                        <div className="shrink-0 px-3 py-1.5 text-caption text-muted-foreground/70 border-b border-border flex items-center gap-2 font-medium">
                          <span>Dispatch a specialist</span>
                          <span className="normal-case tracking-normal text-muted-foreground/50">{agentShortcutMatches.length}</span>
                        </div>
                        <div ref={agentShortcutListRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain" onWheel={e => e.stopPropagation()}>
                          {agentShortcutMatches.map((candidate, index) => {
                            const agent = candidate.agent;
                            const model = agent.model ?? (agent.harness === "bridge" ? "automatic model" : "default model");
                            const access = agent.role === "implementation" ? "isolated write" : "read only";
                            return <RowButton id={`agent-shortcut-option-${index}`} role="option" aria-selected={index === agentShortcutIndex} key={agent.id ?? `${agent.name}:${agent.role}`} size="lg" shape="flush" data-agent-shortcut-index={index} onMouseEnter={() => setAgentShortcutIndex(index)} onMouseDown={e => { e.preventDefault(); applyAgentShortcut(candidate); }} className="items-start">
                              <Bot size={13} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                              <span className="min-w-0 flex-1">
                                <span className="flex items-baseline gap-2"><b className="font-mono text-meta font-medium text-foreground">#{candidate.token}</b><span className="truncate text-caption text-muted-foreground">{agent.name}</span></span>
                                <small className="mt-0.5 block truncate text-micro leading-4 text-muted-foreground">{agent.role} · {agent.harness} / {model} · {access} · {agent.effort} effort</small>
                              </span>
                            </RowButton>;
                          })}
                        </div>
                      </div> : mentionOpen ? <FileMentionMenu id="file-mention-listbox" optionIdPrefix="file-mention-option-" files={fileMatches} query={mentionQuery ?? ""} activeIndex={mentionIndex} changes={mentionChanges} triggers={COMPOSER_MENTION_TRIGGERS} listRef={mentionListRef} className="max-h-[min(420px,55vh)]" onActiveIndexChange={setMentionIndex} onPick={applyFileMention} />
                      : slashOpen ? <div id="slash-listbox" role="listbox" aria-label="Commands and skills" className="u-glass-popover rounded-float overflow-hidden flex flex-col max-h-[min(420px,55vh)]">
                        <div className="shrink-0 px-3 py-1.5 text-caption text-muted-foreground/70 border-b border-border flex items-center gap-2 font-medium">
                          <span>Commands & skills</span>
                          <span className="normal-case tracking-normal text-muted-foreground/50">{slashMatches.length}</span>
                        </div>
                        <div ref={slashListRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain" onWheel={e => e.stopPropagation()}>
                          {slashMatches.map((command, index) => <RowButton id={`slash-option-${index}`} role="option" aria-selected={index === slashIndex} key={`${command.harness}:${command.kind}:${command.name}`} size="lg" shape="flush" data-slash-index={index} onMouseEnter={() => setSlashIndex(index)} onMouseDown={e => { e.preventDefault(); void applySlash(command); }}>
                            <span className="font-mono text-meta text-foreground whitespace-nowrap">/{command.name}</span>
                            <span className="flex-1 min-w-0 text-caption text-muted-foreground whitespace-nowrap overflow-hidden text-ellipsis">{command.description}</span>
                            <Tip label={command.harness === "bridge" ? "Runs locally in Bridge" : "Provider-owned command"}><span className="shrink-0 text-micro text-muted-foreground border border-border rounded-sm px-1 py-px font-medium">{slashOwnershipBadge(command.harness)}</span></Tip>
                          </RowButton>)}
                        </div>
                      </div> : harnessShortcutOpen ? <div className="u-glass-popover rounded-float overflow-hidden flex flex-col max-h-[min(420px,55vh)]">
                        <div className="shrink-0 px-3 py-1.5 text-caption text-muted-foreground/70 border-b border-border flex items-center gap-2 font-medium">
                          <span>Talk to a harness directly</span>
                          <span className="normal-case tracking-normal text-muted-foreground/50">{harnessShortcutMatches.length}</span>
                        </div>
                        <div ref={harnessShortcutListRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain" onWheel={e => e.stopPropagation()}>
                          {harnessShortcutMatches.map((adapter, index) => <RowButton key={adapter.id} size="lg" shape="flush" active={index === harnessShortcutIndex} data-harness-shortcut-index={index} onMouseEnter={() => setHarnessShortcutIndex(index)} onMouseDown={e => { e.preventDefault(); applyHarnessShortcut(adapter); }}>
                            <span className="font-mono text-meta text-foreground whitespace-nowrap">${adapter.id}</span>
                            <span className="flex-1 min-w-0 text-caption text-muted-foreground whitespace-nowrap overflow-hidden text-ellipsis">Starts a new {adapter.label} chat with what follows</span>
                          </RowButton>)}
                        </div>
                      </div> : undefined
                    }
                    value={composer}
                    onChange={value => { setComposer(value); setHarnessShortcutFailure(undefined); setSlashDismissed(false); setSlashIndex(0); setMentionDismissed(false); setMentionIndex(0); setAgentShortcutDismissed(false); setAgentShortcutIndex(0); setHarnessShortcutDismissed(false); setHarnessShortcutIndex(0); refreshReferences(value); }}
                    onSelectionChange={(start, end) => setComposerSelection(current => current?.[0] === start && current[1] === end ? current : [start, end])}
                    onSubmit={() => void sendPrompt()}
                    onKeyDown={onComposerKeyDown}
                    onPaste={handleComposerPaste}
                    onAttachFiles={attachComposerFiles}
                    attachments={attachments}
                    browserSelections={browserSelections.filter(context => context.sessionId === session.id)}
                    onRemoveBrowserSelection={id => setBrowserSelections(current => current.filter(context => context.id !== id))}
                    onRemoveAttachment={id => setAttachments(current => current.filter(attachment => attachment.id !== id))}
                    replyTo={replyTo}
                    onCancelReply={() => { setReplyTo(undefined); composerRef.current?.focus(); }}
                    onRevealReply={replyTo?.entryId ? () => revealConversationEntry(replyTo.entryId!) : undefined}
                    autocomplete={slashOpen ? {
                      controls: "slash-listbox", activeDescendant: `slash-option-${Math.min(slashIndex, slashMatches.length - 1)}`,
                    } : agentShortcutOpen ? {
                      controls: "agent-shortcut-listbox",
                      activeDescendant: `agent-shortcut-option-${agentShortcutIndex}`,
                    } : mentionOpen ? {
                      controls: "file-mention-listbox",
                      activeDescendant: `file-mention-option-${mentionIndex}`,
                    } : undefined}
                    suggestion={draftSuggestion?.suggestion}
                    onAcceptSuggestion={acceptSuggestion}
                    references={referenceChips}
                    onRemoveReference={removeReference}
                    placeholder={`${turnActive ? "Send a follow-up…" : "Message Bridge…"} / skills & commands · $ provider · @ files · # agents${shellFolder ? " · ! shell" : ""}`}
                    shell={shellFolder ? { folder: shellFolder } : undefined}
                    disabled={!session}
                    working={turnActive}
                    activeAction={activeAction}
                    activeActionNote={activeTurnInput === "steer" && !adapters.find(adapter => adapter.id === session.harness)?.capabilities.includes("steering") ? "Steer interrupts the current turn and continues with your guidance." : undefined}
                    stopping={stopping}
                    agentsWorking={stoppableAgentIds.length > 0}
                    onStop={session ? stopChat : undefined}
                    voiceAvailable={voice.available}
                    voiceState={voice.state}
                    voicePreview={voice.preview}
                    voiceDraftPreview={voice.draftPreview}
                    voiceSegments={voice.segments}
                    voiceAudioLevel={voice.audioLevel}
                    voiceStartingPhase={voice.startingPhase}
                    voiceNotice={voice.notice}
                    voiceError={voice.error}
                    voiceUnavailableReason={voice.unavailableReason}
                    voiceRecovery={voice.recovery}
                    voiceProviderLabel={activeVoiceProviderLabel}
                    onVoiceStart={() => void beginVoiceDictation()}
                    onVoiceStop={() => void voice.stop()}
                    onVoiceCancel={voice.cancel}
                    onVoiceRetry={voice.retry}
                    onVoiceSetup={() => { setSettingsSection("voice"); setView("settings"); }}
                    onVoicePrewarm={voice.prewarm}
                    inputRef={composerRef}
                    caretRequest={composerCaretRequest}
                    onCaretRequestApplied={clearComposerCaret}
                    header={<ChatWorkShelf sessionId={session.id} harness={session.harness} prs={chatPrs.prs} onOpen={showWorkInDock} onFix={draftPullRequestFix} />}
                    leading={contextRing}
                    modelControl={composerHasModelPicker
                      ? <ChatModelControl adapters={adapters} accounts={providerAccounts} account={session.account ?? null} harness={session.harness} model={session.model ?? null} disabled={busy || turnActive} disabledReason={turnActive ? "Wait for the current response before switching models" : undefined} onChange={(harness, model, account) => void changeChatModel(harness, model, account)} compact roleLabel={session.kind === "orchestrator" ? "Orchestrator" : "Chat"} effort={session.effort} onEffortChange={effort => void changeChatEffort(effort)} speed={session.speed ?? null} onSpeedChange={speed => void changeChatSpeed(speed)} onRefresh={async () => { await bridgeApi.refreshModelCatalogs(); await invalidateHealth(); }} accessControl={accessModeControl} />
                      : <ComposerHarnessLabel harness={session.harness} />}
                    accessControl={accessControl}
                    footer={<ComposerContextStrip
                      workspaces={state.workspaces}
                      workspace={workspace ?? null}
                      worktree={worktreeOn}
                      locked={conversationStarted || forest === undefined}
                      lockReason={forest === undefined ? "Chat context is loading." : undefined}
                      onNewChat={workspace ? () => openWorkspaceDraft(workspace.id) : undefined}
                      branches={branchWorkspaceId === workspace?.id ? workspaceBranches : []}
                      currentBranch={branchWorkspaceId === workspace?.id ? workspaceBranchCurrent : workspace?.branch ?? null}
                      branchBusy={branchWorkspaceId === workspace?.id && branchBusy}
                      branchError={branchWorkspaceId === workspace?.id ? branchError : null}
                      onSelectWorkspace={id => { if (id === workspace?.id) return; void retargetWorkspace(id, worktreeOn); }}
                      onRequestBranches={() => { if (workspace) void requestWorkspaceBranches(workspace.id); }}
                      onSelectBranch={branch => { if (workspace) void switchWorkspaceBranch(workspace.id, branch); }}
                      onToggleWorktree={() => { if (!workspace) return; void retargetWorkspace(workspace.id, !worktreeOn); }}
                      trailing={<ComposerKeyHints state={shellFolder && shellCommand(composer) !== null ? "shell" : turnActive ? activeAction : "idle"} />}
                    />}
                    status={(completion.error || harnessShortcutFailure) ? <>
                      <ComposerSuggestionStatus error={completion.error} onRetry={completion.retry} />
                      {harnessShortcutFailure && <p role="alert" className="mt-1 text-caption text-destructive">{harnessShortcutFailure}</p>}
                    </> : undefined}
                  />}
              </div>
            </>
          </div>
          <SessionDock
            state={dock}
            panes={dockPanes}
            hiddenPanes={dockStrip.hidden}
            onAddPane={pane => { addDockPane(pane); dispatchDock({ type: "open-pane", pane }); }}
            availableWidth={dockSectionWidth}
            sheet={dockSheet}
            concealed={fullscreen}
            onAction={dispatchDock}
            overview={overviewPreferred}
            onHideOverview={() => setOverviewPreferred(false)}
            pullRequests={chatPrs.prs}
            onOpenPullRequest={showWorkInDock}
            onConnectFolder={workspace && !hasRepo ? () => void connectFolder(workspace.id) : undefined}
          >
            {pane => {
              if (pane === "work") return <ChatWorkPane
                key={session.id}
                sessionId={session.id}
                harness={session.harness}
                prs={chatPrs.prs}
                refreshing={chatPrs.refreshing}
                focus={workFocus}
                onAttach={chatPrs.attach}
                openPullRequest={chatGitActions && workspace && remoteReady === true ? <GitActions sessionId={session.id} branch={checkout?.branch} dirtyFiles={checkout?.dirtyFiles} turnActive={turnActive} remoteReady={remoteReady} onlyPullRequest onChanged={() => { refreshRemote(); void refreshWorkspaceStats(workspace.id); void chatPrs.reload(true); }} /> : undefined}
                onRetry={() => void chatPrs.reload(true)}
                onFix={draftPullRequestFix}
                onOpenGithub={hasRepo && workspace ? (number, tab) => openGithubPane({ kind: "pull", number, tab }) : undefined}
                onEscape={() => (document.querySelector<HTMLElement>("[data-work-shelf-open]") ?? composerRef.current)?.focus()}
                overview={<ChatOverview session={session} workspace={hasRepo ? workspace : undefined} projectName={projectName} entries={forest?.entries} activeLeafId={forest?.head?.activeEntryId ?? null} events={sessionEvents} completion={forest?.completion} turnActive={turnActive} visible={dock.open && dock.pane === "work" && !fullscreen} onOpenPane={pane => dispatchDock({ type: "open-pane", pane })} onOpenTurn={revealEntryInConversation} />}
              />;
              if (pane === "tasks") return <TasksPane
                key={session.id}
                chatSessionId={session.id}
                sessions={visibleSessions}
                runtimes={forest?.workerRuntimes}
                queue={forest?.workerQueue}
                terminalActivity={terminalActivity}
                pinned={pinnedAgents}
                onTogglePin={togglePinnedAgent}
                focus={agentFocus}
                liveEvents={agentEvents}
                reasons={forest?.reasons ?? []}
                onOpenSession={openSession}
                onSteer={steerWorker}
                onStopWorker={stopWorker}
                onOpenTerminal={() => dispatchDock({ type: "open-pane", pane: "terminal" })}
              />;
              if (pane === "browser") return <BrowserPane
                key={session.id}
                sessionId={session.id}
                visible={dock.open && dock.pane === "browser" && !fullscreen && !modal && !loginTarget && !newProjectOpen && !forkDraft && !shortcutsOpen && !contextLensFor && !githubLinkChoice && !recallOpen && !navOpen}
                onAttachSelection={attachBrowserSelection}
                onInvalidateSelection={(tabId, navigationId) => invalidateBrowserSelection(session.id, tabId, navigationId)}
              />;
              if (pane === "device") return <DevicePane key={session.id} sessionId={session.id} visible={dock.open && dock.pane === "device" && !fullscreen} onAttachPicture={file => attachComposerFiles([file])} />;
              if (pane === "transcript") return <TranscriptPane
                key={session.id}
                sessionId={session.id}
                events={sessionEvents}
                entries={forest?.entries}
                head={forest?.head}
                leaves={forest?.leaves}
                loadOlder={request => bridgeApi.replaySessionEvents(
                  session.id,
                  request.tail ? 0 : Math.max(0, (request.beforeSequence ?? 1) - 1 - TRANSCRIPT_PAGE_SIZE),
                  TRANSCRIPT_PAGE_SIZE,
                  request.tail,
                )}
                onRevealEntry={revealEntryInConversation}
              />;
              if (pane === "inbox") return <ConnectorPane key="inbox" visible focusItemKey={connectorFocus} onUnreadChange={setConnectorUnread} onClose={() => dispatchDock({ type: "toggle" })} />;
              if (!workspace) return null;
              if (pane === "github") return <GitHubPane key={workspace.id} workspaceId={workspace.id} workspaceBranch={workspace.branch ?? null} sessionId={session?.id} intent={githubIntent} onJumpToFile={jumpToReviewComment} />;
              if (pane === "changes") return <ChangesPanel key={`${workspace.id}:${session.id}`} workspace={workspace} sessionId={session.id} chatSignal={chatChanges.signal} visible={dock.open && dock.pane === "changes"} gitActions={chatGitActions} checkout={checkout} turnActive={turnActive} remoteReady={remoteReady} onRemoteChange={recordRemote} onQuote={quoteToComposer} onOpenFile={openFileInDock} onSaved={() => { refreshRemote(); void refreshWorkspaceStats(workspace.id); void chatPrs.reload(true); }} />;
              if (pane === "code") return <Suspense fallback={<PanelLoading label="Loading editor"/>}><CodePanel key={workspace.id} workspaceId={workspace.id} visible={dock.open && dock.pane === "code"} reveal={codeReveal} driftSignal={`${workspace.dirtyFiles}:${workspace.additions}:${workspace.deletions}`} onSaved={() => void refreshWorkspaceStats(workspace.id)}/></Suspense>;
              return <Suspense fallback={<PanelLoading label="Loading terminal"/>}><TerminalPane key={workspace.id} workspaceId={workspace.id} workspacePath={workspace.path ?? undefined} chatId={session?.id} visible={dock.open && dock.pane === "terminal" && !fullscreen} onActivity={setTerminalActivity}/></Suspense>;
            }}
          </SessionDock>
        </section>
      </> : <Welcome
        seed={appChatRequest}
        onSeedTaken={takeAppChatRequest}
        accessControl={accessControl}
        modelAccessControl={accessModeControl}
        onVoiceSetup={() => { setSettingsSection("voice"); setView("settings"); }}
        adapters={adapters}
        harness={welcomeHarness}
        model={welcomeModel}
        knownLabel={welcomeKnownLabel}
        loading={draftSettings.loading}
        accounts={providerAccounts}
        account={draftSettings.settings?.model.account ?? null}
        effort={draftSettings.settings?.effort ?? undefined}
        onSelectEffort={effort => patchDraft({effort:{value:effort}})}
        speed={draftSpeed}
        onSelectSpeed={setDraftSpeed}
        onSelectModel={(harness, model, account) => patchDraft({model:{harness,model,...(account ? {account} : {})},effort:{value:carryEffort(supportedEffortLevelsOf(adapters,harness,model).filter(value => draftSettings.settings?.target.kind !== "agent" || WORKER_EFFORTS.includes(value)),draftSettings.settings?.effort) ?? null}})}
        slashCommands={slashCommands}
        suggestionSettings={suggestionSettings}
        canStartChat={adaptersReady}
        busy={busy}
        workspaces={state.workspaces}
        workspace={welcomeWorkspace}
        projectName={welcomeWorkspace?.projectId ? state.projects.find(project => project.id === welcomeWorkspace.projectId)?.name : undefined}
        worktree={draftSettings.settings?.createWorktree ?? false}
        sessionKind={draftSettings.settings?.target.kind === "direct" ? "direct" : "orchestrator"}
        onSelectSessionKind={kind => patchDraft({target:{kind}})}
        autoMode={newChatDraft?.autoMode ?? false}
        onSelectAutoMode={setDraftAutoMode}
        incognito={newChatDraft?.incognito ?? false}
        onLeaveIncognito={leaveIncognito}
        voiceProvider={voiceProvider}
        voiceProviderLabel={activeVoiceProviderLabel}
        branches={branchWorkspaceId === welcomeWorkspace?.id ? workspaceBranches : []}
        currentBranch={branchWorkspaceId === welcomeWorkspace?.id ? workspaceBranchCurrent : welcomeWorkspace?.branch ?? null}
        branchBusy={branchWorkspaceId === welcomeWorkspace?.id && branchBusy}
        branchError={branchWorkspaceId === welcomeWorkspace?.id ? branchError : null}
        onSelectWorkspace={id => { writeLastWorkspaceId(id); setWelcomeWorkspaceId(id); retargetNewChatDraft(id); }}
        onRequestBranches={() => { if (welcomeWorkspace) void requestWorkspaceBranches(welcomeWorkspace.id); }}
        onSelectBranch={branch => { if (welcomeWorkspace) void switchWorkspaceBranch(welcomeWorkspace.id, branch); }}
        agents={configuredAgents}
        selectedAgent={configuredAgents.find(agent => draftSettings.settings?.target.kind === "agent" && agent.id === draftSettings.settings.target.agentId) ?? null}
        onSelectAgent={agent => {
          const model = newChatDraft?.overrides?.model;
          if (agent?.id) setNewChatDraft(current => current && { ...current, incognito: false });
          patchDraft({target:agent?.id ? {kind:"agent",agentId:agent.id} : {kind:"orchestrator"}, ...(agent?.id && model?.account ? {model:{harness:model.harness,model:model.model}} : {})});
        }}
        defaultsNotice={draftSettings.error ?? undefined}
        defaultsLoading={draftSettings.loading}
        onToggleWorktree={() => {
          const createWorktree = !(draftSettings.settings?.createWorktree ?? false);
          if (firstRunArmed) firstRunIsolationOff.current = !createWorktree;
          patchDraft({createWorktree});
        }}
        onStartChat={(text, initialAttachments) => startChatOrShortcut(text, initialAttachments)}
        harnessShortcutFailure={harnessShortcutFailure}
        onDraftChange={() => { setHarnessShortcutFailure(undefined); chatPrewarm.touch(); }}
        onNewWorkspace={() => void createWorkspaceFromFolder()}
        onOpenAgents={() => setView("saved-setups")}
        onHealthChange={invalidateHealth}
        firstRun={firstRun ? {
          progress: firstRun,
          plainFolder: !firstRun.chat && welcomeWorkspace?.path && !welcomeWorkspace.projectId ? welcomeWorkspace.title : null,
          worktree: draftSettings.loading ? undefined : draftSettings.settings?.createWorktree,
          onChooseAnotherFolder: () => void createWorkspaceFromFolder(MOCK_OTHER_DEMO_FOLDER),
          onOpenChat: () => { if (firstRun.chat) openSession(firstRun.chat.id); },
          onDismiss: () => closeFirstRun("dismissed"),
          onClose: () => closeFirstRun("done"),
        } : undefined}
      />}
    </main></AppChromeContext.Provider>
    </div>
    {error && (() => {
      const described = describeError(error, {
        provider: session ? harnessLabel(session.harness) : undefined,
        snapshot: session ? usageByProvider[session.harness as UsageProvider] : undefined,
      });
      return <TransientAlert
        title={described.title}
        message={described.message}
        variant={described.tone === "wait" ? "warning" : "error"}
        action={isCodexVersionError(error) || error.startsWith("Codex update failed:") ? { label: "Update Codex", onClick: codexUpdate.start } : undefined}
        onDismiss={() => setError(undefined)}
      />;
    })()}
    {archiveNotice && <TransientAlert
      title={archiveNotice.title ?? "Chat archived"}
      message={archiveNotice.message}
      variant={archiveNotice.retained ? "warning" : "success"}
      onDismiss={() => setArchiveNotice(undefined)}
    />}
    {codexUpdateOverlays}
    {githubLinkChoice && <GithubLinkDestinationDialog
      subject={describeGithubLink(githubLinkChoice.link)}
      repository={`${githubLinkChoice.link.owner}/${githubLinkChoice.link.name}`}
      url={githubLinkChoice.url}
      onOpenInline={() => void confirmGithubLinkInline()}
      onOpenInBrowser={() => { void openInSystemBrowser(githubLinkChoice.url); setGithubLinkChoice(undefined); }}
      onCancel={() => setGithubLinkChoice(undefined)}
    />}

    {floatingNotices && <NoticeSlot host={noticeHost} floating />}
    <NoticeTray host={noticeHost}>
    {!floatingNotices && <div className="flex flex-col gap-1.5 px-5 has-data-[slot=alert]:border-b has-data-[slot=alert]:border-foreground/8 has-data-[slot=alert]:py-2">{windowBanners}</div>}
    <AttentionToasts
      toasts={attentionToasts}
      onOpen={toast => {
        setAttentionToasts(current => current.filter(item => item.key !== toast.key));
        openSession(toast.sessionId);
      }}
      onDismiss={key => setAttentionToasts(current => current.filter(toast => toast.key !== key))}
      onAction={toast => {
        void bridgeApi.deliverQueuedInput(toast.sessionId)
          .then(() => setAttentionToasts(current => current.filter(item => item.key !== toast.key)))
          .catch(error => setError(errorMessage(error)));
      }}
    />
    {INBOX_PANE_ENABLED && <ConnectorToasts
      toasts={connectorToasts}
      suppressed={dock.open && dock.pane === "inbox"}
      onOpen={toast => openConnectorItem(toast.itemKey)}
      onDismiss={key => setConnectorToasts(current => reduceToasts(current, { type: "dismiss", key }))}
    />}
    <TrailToasts
      toasts={trailToasts}
      onOpen={toast => { setTrailToasts(current => current.filter(item => item.key !== toast.key)); openTrail(toast.added.trailId); }}
      onUndo={toast => {
        setTrailToasts(current => current.filter(item => item.key !== toast.key));
        void bridgeApi.removeTrailMember(toast.added.trailId, toast.added.member).catch(error => setError(errorMessage(error)));
      }}
      onDismiss={key => setTrailToasts(current => current.filter(item => item.key !== key))}
    />
    {importToast && <ImportToast
      job={importToast}
      onOpen={() => { setImportToast(null); setSettingsSection("import"); setView("settings"); }}
      onDismiss={() => setImportToast(null)}
    />}
    <GithubToasts
      toasts={githubToasts}
      reviewToasts={reviewToasts}
      hint={githubJumpHint}
      onOpen={openCiToast}
      onOpenReview={openReviewToast}
      onDismiss={key => {
        setGithubToasts(current => current.filter(toast => toast.key !== key));
        setReviewToasts(current => current.filter(toast => toast.key !== key));
      }}
      onDismissHint={() => setGithubJumpHint(undefined)}
    />
    {availableUpdate && (
      <UpdateToast
        key={`${availableUpdate.channel}:${availableUpdate.version}`}
        update={availableUpdate}
        onInstall={installUpdateAndRestart}
        onDismiss={() => setAvailableUpdate(undefined)}
      />
    )}
    </NoticeTray>

    <ProviderSignInDialog
      provider={loginTarget?.provider ?? null}
      account={loginTarget?.account}
      label={loginTarget ? signInLabel(loginTarget, providerAccounts) : ""}
      onRetry={retryAfterSignIn}
      onAuthChanged={() => void invalidateHealth()}
      onClose={() => { setLoginTarget(null); setLoginRetry(null); void invalidateHealth(); }}
    />
    <OrchestratorCreateDialog
      open={modal === "orchestrator"}
      workspaceTitle={state.workspaces.find(item => item.id === pendingWorkspaceId)?.title ?? "workspace"}
      canCreateWorktree={!!state.workspaces.find(item => item.id === pendingWorkspaceId)?.projectId}
      busy={busy}
      onCreateWorktree={() => void newWorkspaceSession(true)}
      onUseCurrentFolder={() => void newWorkspaceSession(false)}
      onClose={() => { if (!busy) { closeModal(); setPendingWorkspaceId(undefined); } }}
    />
    {addToTrail && <AddToTrailDialog
      member={addToTrail.member}
      title={addToTrail.title}
      workspaceId={addToTrail.workspaceId}
      trails={trailSummaries}
      onDone={refreshTrails}
      onClose={() => setAddToTrail(null)}
    />}
    {askWarmStart && <WarmStartDialog
      key={askWarmStart}
      name={askWarmStartName}
      onChoose={on => warmStart.choose(askWarmStart, on)}
      onDismiss={() => setWarmStartDismissed(dismissed => new Set(dismissed).add(askWarmStart))}
    />}
    <NewProjectDialog
      open={newProjectOpen}
      busy={busy}
      canStartChat={adaptersReady}
      onClose={() => setNewProjectOpen(false)}
      onStartChat={() => { setNewProjectOpen(false); void openNewChat(); }}
      onChooseFolder={() => { setNewProjectOpen(false); void createWorkspaceFromFolder(); }}
    />
    <RouterSettingsDialog open={modal === "router"} workspaceId={workspace?.id} adapters={adapters} databasePath={health.database} onModelSetupChange={acceptModelSetup} onClose={closeModal} onError={setError} />
    <ForkDialog
      open={forkDraft !== null}
      sessionLabel={state.sessions.find(candidate => candidate.id === forkDraft?.sessionId)?.label ?? "chat"}
      sessionId={forkDraft?.sessionId ?? ""}
      entryId={forkDraft?.entryId ?? ""}
      busy={forkBusy}
      error={forkError}
      onFork={(title, worktree) => void runFork(title, worktree)}
      onClose={() => { if (!forkBusy) { setForkDraft(null); setForkError(null); } }}
    />
    <ShortcutsSheet open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    <LookProvider look="app"><AppLauncher
      open={launcherOpen}
      onClose={() => setLauncherOpen(false)}
      apps={launcherApps}
      personal={launcherPersonal}
      badges={appBadges}
      pins={pins}
      chats={launcherChats}
      chatOpen={view === "workspace" && !!session}
      onOpenApp={openApp}
      onOpenChat={openSession}
      onSearchThisChat={() => commandRef.current("open-recall")}
      onSearchChats={searchAllChats}
      onTogglePin={id => togglePin(id, pins)}
      onRunCommand={(id, index) => commandRef.current(id, index)}
      dockPanes={dockPanes}
      numberedChats={launcherNumberedChats}
    /></LookProvider>
    {session && <ContextLensDialog open={contextLensFor === session.id} sessionId={session.id} refreshKey={session.contextPercent} onClose={() => setContextLensFor(null)} onCompact={async id => { await bridgeApi.submitInput(id, "/compact"); }} />}
    {devCapture.enabled && devCapture.activeCapture && (
      <DevCaptureOverlay
        snapshotDataUri={devCapture.activeCapture.snapshotDataUri}
        appState={devCapture.activeCapture.appState}
        onCancel={devCapture.cancelCapture}
        onComplete={devCapture.completeCapture}
      />
    )}
    {devCapture.enabled && (devCapture.recording || devCapture.pendingRecording) && (
      <DevRecordingControls
        recording={devCapture.recording}
        recordingBusy={devCapture.recordingBusy}
        pendingRecording={devCapture.pendingRecording}
        onStop={devCapture.stopRecording}
        onCancel={devCapture.cancelRecording}
        onDiscardPending={devCapture.discardPendingRecording}
        onCompletePending={devCapture.completeRecording}
      />
    )}
    {devCapture.enabled && (
      <DevCaptureInbox
        open={devCapture.inboxOpen}
        onOpenChange={devCapture.setInboxOpen}
        records={devCapture.records}
        workspaces={devCaptureWorkspaces}
        targetWorkspaceId={devCapture.targetWorkspaceId}
        onSelectTargetWorkspace={devCapture.selectTargetWorkspace}
        sessions={devCaptureSessions}
        activeSessionId={session?.id ?? null}
        bridgeRepoPath={devCapture.bridgeRepoPath}
        recordingActive={!!devCapture.recording || !!devCapture.recordingBusy}
        onStartCapture={() => void devCapture.startCapture()}
        onStartRecording={fullScreen => void devCapture.startRecording(fullScreen)}
        onDiscussNewChat={devCapture.discussInNewChat}
        onAttachToSession={devCapture.attachToSession}
        onLinkSession={devCapture.linkSession}
        onUnlinkSession={devCapture.unlinkSession}
        onOpenSession={openSession}
        onUpdateStatus={devCapture.updateStatus}
        onUpdateNote={devCapture.updateNote}
        onDelete={devCapture.removeCapture}
        onFileGithubIssue={devCapture.fileGithubIssue}
      />
    )}
  </div></WindowLook></AppNavigationContext.Provider>;
}

function PanelLoading({ label }: { label: string }) {
  return <SkeletonPanel label={label} className="absolute inset-0" />;
}

function AppShellSkeleton() {
  return <SkeletonRegion label="Loading Bridge" className="flex h-[100dvh]">
    <div className="flex w-64 shrink-0 flex-col gap-3 border-r border-border p-4">
      <Skeleton className="h-6 w-28" />
      <SkeletonRows rows={6} meta={false} framed={false} density="menu" />
    </div>
    <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
      <Skeleton className="h-5 w-48" />
      <Skeleton className="h-28 w-full max-w-2xl rounded-card" />
    </div>
  </SkeletonRegion>;
}

function localAccountName(...paths: Array<string | null | undefined>): string {
  for (const path of paths) {
    if (!path) continue;
    const macOrLinux = path.match(/^\/(?:Users|home)\/([^/]+)/);
    if (macOrLinux?.[1]) return macOrLinux[1];
    const windows = path.match(/^[A-Za-z]:\\Users\\([^\\]+)/i);
    if (windows?.[1]) return windows[1];
  }
  return "Local user";
}

const NEW_CHAT_VOICE_OWNER = "new-chat";

function Welcome({ seed, onSeedTaken, defaultsLoading, adapters, accounts, account, harness, model, knownLabel, loading, slashCommands, suggestionSettings, effort, onSelectEffort, speed, onSelectSpeed, onSelectModel, busy, canStartChat, onStartChat, harnessShortcutFailure, onDraftChange, onNewWorkspace, onHealthChange, workspaces, workspace, projectName, worktree, sessionKind, onSelectSessionKind, autoMode, onSelectAutoMode, incognito, onLeaveIncognito, voiceProvider = "local", voiceProviderLabel: welcomeVoiceProviderLabel, branches, currentBranch, branchBusy, branchError, onSelectWorkspace, onRequestBranches, onSelectBranch, onToggleWorktree, accessControl, modelAccessControl, agents, selectedAgent, onSelectAgent, defaultsNotice, onOpenAgents, onVoiceSetup, firstRun }: {
  firstRun?: Omit<ComponentProps<typeof FirstRunGuide>, "showAddProject" | "canUseExample" | "onAddProject" | "onUseExample">;
  onOpenAgents: () => void;
  agents: AgentDefinition[];
  selectedAgent: AgentDefinition | null;
  onSelectAgent: (agent:AgentDefinition | null) => void;
  defaultsNotice?: string;
  defaultsLoading?: boolean;
  onVoiceSetup: () => void;
  slashCommands: import("./types").SlashCommand[];
  suggestionSettings?: SuggestionSettingsSnapshot;
  adapters: import("./types").AdapterDescriptor[];
  harness: Harness;
  model: string | null;
  knownLabel?: string | null;
  seed?: string | null;
  onSeedTaken?: () => void;
  loading?: boolean;
  effort?: string;
  onSelectEffort: (effort: string) => void;
  speed?: string | null;
  onSelectSpeed?: (speed: string) => void;
  onSelectModel: (harness: Harness, model: string | null, account: string | null) => void;
  accounts: readonly AccountChoice[];
  account: string | null;
  busy: boolean;
  canStartChat: boolean;
  onStartChat: (text?: string, attachments?: ComposerAttachment[]) => Promise<boolean>;
  harnessShortcutFailure?: string;
  onDraftChange: () => void;
  onNewWorkspace: () => void;
  onHealthChange: () => void;
  workspaces: Workspace[];
  workspace: Workspace | null;
  projectName?: string;
  worktree: boolean;
  sessionKind: WorkspaceSessionKind;
  onSelectSessionKind: (kind: WorkspaceSessionKind) => void;
  autoMode: boolean;
  onSelectAutoMode: (autoMode: boolean) => void;
  incognito: boolean;
  onLeaveIncognito: () => void;
  voiceProvider?: "local" | "cloud";
  voiceProviderLabel?: string;
  branches: string[];
  currentBranch: string | null;
  branchBusy: boolean;
  branchError: string | null;
  onSelectWorkspace: (id: string) => void;
  onRequestBranches: () => void;
  onSelectBranch: (branch: string) => void;
  onToggleWorktree: (draft?: string) => void;
  accessControl?: ReactNode;
  modelAccessControl?: ReactNode;
}) {
  const heroProject = projectName ?? workspace?.title;
  const greeting = welcomeHeadline(heroProject);
  const heroLines = useMemo(() => projectGreetingLines(heroProject), [heroProject]);
  const sessionModeHintId = useId();
  const autoModeHintId = useId();
  const [draft, setDraftValue] = useState("");
  const draftRef = useRef({ text: "", revision: 0 });
  const setDraft = useCallback((change: string | ((current: string) => string)) => {
    const current = draftRef.current;
    const text = typeof change === "function" ? change(current.text) : change;
    draftRef.current = { text, revision: current.revision + 1 };
    setDraftValue(text);
  }, []);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    if (seed === null || seed === undefined) return;
    setDraft(current => current.trim() ? `${current.trimEnd()}\n${seed}` : seed);
    onSeedTaken?.();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [seed, onSeedTaken, setDraft]);
  const guideAddProject = workspaces.length === 0;
  const guidePlainFolder = firstRun?.plainFolder ?? null;
  const guideAction = useRef<"add" | "another" | null>(null);
  const focusComposer = () => requestAnimationFrame(() => inputRef.current?.focus());
  useEffect(() => {
    const pending = guideAction.current;
    if ((pending === "add" && !guideAddProject) || (pending === "another" && !guidePlainFolder)) {
      guideAction.current = null;
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [guideAddProject, guidePlainFolder]);
  const voice = useVoiceDictation({
    ownerKey: NEW_CHAT_VOICE_OWNER,
    provider: voiceProvider,
    readDraft: () => {
      const current = draftRef.current;
      const textarea = inputRef.current;
      return { ...current, ownerKey: NEW_CHAT_VOICE_OWNER,
        selectionStart: textarea?.selectionStart ?? current.text.length,
        selectionEnd: textarea?.selectionEnd ?? current.text.length };
    },
    commit: (text, caret) => {
      setDraft(text);
      const revision = draftRef.current.revision;
      requestAnimationFrame(() => {
        if (draftRef.current.revision === revision && inputRef.current?.value === text) inputRef.current.setSelectionRange(caret, caret);
      });
    },
  });
  const beginVoice = () => {
    if (!voice.available || voice.isActive()) return;
    if (draftRef.current.text.trim() === "/voice") setDraft("");
    void voice.start();
  };
  const [selection, setSelection] = useState<[number, number]>();
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const slashToken = composerSlashToken(draft, selection?.[0] ?? draft.length, selection?.[1] ?? draft.length);
  const slashMatches = composerSlashMatches(slashCommandsForHarness(slashCommands, harness), slashToken);
  const slashOpen = !!slashToken && slashMatches.length > 0 && !slashDismissed;
  const completion = useComposerSuggestion(draft, suggestionSettings, `welcome:${harness}`, slashToken !== undefined || /^\s*[$#@]/.test(draft));
  const [welcomeCaretRequest, requestWelcomeCaret, clearWelcomeCaret] = useCaretRequest();
  const applySlash = (command: import("./types").SlashCommand) => {
    if (!slashToken) return;
    const inserted = insertComposerSlash(draft, slashToken, command.name);
    setDraft(inserted.text);
    setSelection([inserted.caret, inserted.caret]);
    requestWelcomeCaret(inserted.text, inserted.caret);
    setSlashDismissed(true);
  };
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [composerError, setComposerError] = useState<string>();
  const agent = selectedAgent;
  const submit = () => {
    if (voice.isActive()) { void voice.stop(); return; }
    const typed = draft.trim();
    const text = typed;
    if (defaultsNotice || defaultsLoading) return;
    if (typed === "/voice" && attachments.length === 0) { beginVoice(); return; }
    const started = text || attachments.length > 0 ? onStartChat(text, attachments) : onStartChat();
    void started.then(cleared => { if (cleared) { setDraft(""); setAttachments([]); } });
  };
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files = imageFilesFromClipboard(items);
    if (files.length === 0) return;
    event.preventDefault();
    attachFiles(files);
  };
  const attachFiles = (files: Array<{ type: string; size?: number }>) => {
    setComposerError(undefined);
    void Promise.all(files.map(async file => ({
      id: crypto.randomUUID(),
      ...(await prepareImage(file)),
    })))
      .then(pasted => setAttachments(current => [...current, ...pasted]))
      .catch(error => setComposerError(friendlyError(error, "Couldn't attach the image.")));
  };
  const failure = composerError ?? harnessShortcutFailure;
  const modeToggle = !!workspace && !agent;
  return <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-6 sm:px-10 sm:py-8 animate-page-enter">
    <div className="flex min-h-8 shrink-0 justify-center">
      {!incognito && <AutoModeToggle
        value={autoMode ? "auto" : "normal"}
        onChange={next => onSelectAutoMode(next === "auto")}
        disabled={busy || !canStartChat}
        describedBy={autoModeHintId}
      />}
    </div>
    <div className="mx-auto my-auto w-full max-w-3xl pb-viewport-lg pt-8">
    {!adapters.some(adapter => adapter.available && adapter.id !== "bridge") && <div className="mb-10 rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-medium">Connect your first agent</h2>
      <p className="mt-1 mb-3 text-ui text-muted-foreground">Install an agent and sign in here. Bridge handles the setup commands.</p>
      <ManagedAgentsPanel adapters={adapters} onChanged={onHealthChange} />
    </div>}
    {incognito ? <IncognitoIntro harness={harness} onLeave={onLeaveIncognito} disabled={busy} /> : <h1 className="mb-7 text-balance text-center font-display text-2xl font-medium leading-tight tracking-tight text-foreground sm:text-3xl">
      {heroLines.length
        ? <StreamingGreeting key={heroProject} lines={heroLines} projectClassName="font-semibold" />
        : greeting.headline}
    </h1>}
    {firstRun && !incognito && <FirstRunGuide
      {...firstRun}
      showAddProject={guideAddProject}
      canUseExample={!draft.trim() && attachments.length === 0}
      onAddProject={() => { guideAction.current = "add"; onNewWorkspace(); }}
      onChooseAnotherFolder={() => { guideAction.current = "another"; firstRun.onChooseAnotherFolder(); }}
      onUseExample={() => {
        setDraft(FIRST_RUN_EXAMPLE_TASK);
        focusComposer();
      }}
      onDismiss={() => { firstRun.onDismiss(); focusComposer(); }}
      onClose={() => { firstRun.onClose(); focusComposer(); }}
    />}
    <div className="relative">
    {slashOpen && <ComposerSlashMenu id="welcome-slash-listbox" commands={slashMatches} index={Math.min(slashIndex, slashMatches.length - 1)} onIndex={setSlashIndex} onSelect={applySlash} />}
    <ComposerPill
      layout="hero"
      value={draft}
      inputRef={inputRef}
      caretRequest={welcomeCaretRequest}
      onCaretRequestApplied={clearWelcomeCaret}
      onChange={value => { setDraft(value); setSlashDismissed(false); setSlashIndex(0); onDraftChange(); }}
      onSelectionChange={(start, end) => setSelection([start, end])}
      autocomplete={slashOpen ? { controls: "welcome-slash-listbox", activeDescendant: `welcome-slash-listbox-option-${Math.min(slashIndex, slashMatches.length - 1)}` } : undefined}
      suggestion={completion.result?.suggestion}
      onAcceptSuggestion={() => { if (completion.result?.suggestion) setDraft(current => current + completion.result!.suggestion); completion.clear(); }}
      onSubmit={submit}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (slashOpen) {
          if (event.key === "ArrowDown") { event.preventDefault(); setSlashIndex(index => Math.min(index + 1, slashMatches.length - 1)); return; }
          if (event.key === "ArrowUp") { event.preventDefault(); setSlashIndex(index => Math.max(index - 1, 0)); return; }
          if (event.key === "Escape") { event.preventDefault(); setSlashDismissed(true); return; }
          if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) { event.preventDefault(); applySlash(slashMatches[Math.min(slashIndex, slashMatches.length - 1)]); return; }
        }
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); submit(); }
      }}
      onPaste={handlePaste}
      onAttachFiles={attachFiles}
      attachments={attachments}
      onRemoveAttachment={id => setAttachments(current => current.filter(attachment => attachment.id !== id))}
      voiceAvailable={voice.available}
      voiceState={voice.state}
      voicePreview={voice.preview}
      voiceDraftPreview={voice.draftPreview}
      voiceSegments={voice.segments}
      voiceAudioLevel={voice.audioLevel}
      voiceStartingPhase={voice.startingPhase}
      voiceNotice={voice.notice}
      voiceError={voice.error}
      voiceUnavailableReason={voice.unavailableReason}
      voiceRecovery={voice.recovery}
      voiceProviderLabel={welcomeVoiceProviderLabel}
      onVoiceStart={beginVoice}
      onVoiceStop={() => void voice.stop()}
      onVoiceCancel={voice.cancel}
      onVoiceRetry={voice.retry}
      onVoiceSetup={onVoiceSetup}
      onVoicePrewarm={voice.prewarm}
      placeholder={canStartChat ? (incognito ? "Ask anything. Bridge keeps nothing of this chat once it ends" : autoMode ? "Describe a task — Auto inspects the repo, drafts a plan for approval, then runs unattended" : "Ask Bridge anything, or type / for commands") : "Paste a repo, or install an agent…"}
      disabled={busy}
      modelControl={<ChatModelControl adapters={adapters} accounts={agent ? undefined : accounts} account={account} harness={harness} model={model} knownLabel={knownLabel} loading={loading} disabled={busy || !canStartChat} onChange={onSelectModel} effort={effort} allowedEfforts={agent ? WORKER_EFFORTS : undefined} onEffortChange={onSelectEffort} speed={speed} onSpeedChange={agent ? undefined : onSelectSpeed} compact roleLabel="Chat" onRefresh={async () => { await bridgeApi.refreshModelCatalogs(); }} accessControl={modelAccessControl} />}
      accessControl={accessControl}
      footer={workspaces.length > 0 && !incognito ? <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1"><ComposerContextStrip
        workspaces={workspaces}
        workspace={workspace}
        worktree={worktree}
        locked={busy}
        branches={branches}
        currentBranch={currentBranch}
        branchBusy={branchBusy}
        branchError={branchError}
        onSelectWorkspace={onSelectWorkspace}
        onRequestBranches={onRequestBranches}
        onSelectBranch={onSelectBranch}
        onToggleWorktree={() => onToggleWorktree(draft.trim() || undefined)}
        agents={agents.filter(item => item.enabled && item.role !== "orchestrator")}
        agent={agent}
        onCreateAgent={onOpenAgents}
        onSelectAgent={onSelectAgent}
        /></div>
        {modeToggle && <SessionModeToggle value={sessionKind} onChange={onSelectSessionKind} disabled={busy || !canStartChat} describedBy={sessionModeHintId} />}
      </div> : undefined}
    />
    <div className="mt-1.5 min-h-5 px-2.5 text-left">
      {defaultsNotice ? <p role="status" className="text-caption text-muted-foreground">{defaultsNotice}</p> : defaultsLoading && <SkeletonRegion label="Loading project defaults" className="py-1"><Skeleton className="h-2.5 w-32" /></SkeletonRegion>}
      {failure && <p role="alert" className="text-caption text-destructive">{failure}</p>}
      <ComposerSuggestionStatus error={completion.error} onRetry={completion.retry} />
    </div>
    </div>
    {!incognito && <span id={autoModeHintId} className="sr-only">{chatRunModeDescription(autoMode ? "auto" : "normal")}</span>}
    {modeToggle && <span id={sessionModeHintId} className="sr-only">{sessionModeDescription(sessionKind)}</span>}
    {incognito ? null : workspaces.length === 0 ? !firstRun && <div className="mt-6 flex justify-center">
      <Button variant="outline" size="sm" onClick={onNewWorkspace}><Plus size={13} aria-hidden="true" />Add project</Button>
    </div> : <section aria-label="Choose a project" className="mt-10">
      <div className="mb-1 flex items-center justify-between pl-2.5">
        <h2 className="text-caption font-medium text-faint">Projects</h2>
        <Button variant="quiet" size="xs" onClick={onNewWorkspace}><Plus size={12} aria-hidden="true" />Add project</Button>
      </div>
      <ul className="flex flex-col">{workspaces.slice(0, 4).map(item => {
        const selected = workspace?.id === item.id;
        return <li key={item.id}><RowButton size="lg" shape="card" disabled={busy} onClick={() => onSelectWorkspace(item.id)} aria-pressed={selected}>
          <FolderGit2 size={14} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 shrink truncate text-ui text-foreground">{item.title}</span>
          {item.branch && <span className="min-w-0 flex-1 truncate text-caption text-faint">{item.branch}</span>}
          {selected && <Check size={14} className="ml-auto shrink-0 text-muted-foreground" aria-hidden="true" />}
        </RowButton></li>;
      })}</ul>
    </section>}
    </div>
  </div>;
}
