import { defaultsFromSettings, harnessLaunchOverrides, WORKER_EFFORTS } from "./chatDefaults";
import { useResolvedChatDraft } from "./useChatDefaults";
import { createChatWarmup, lastUsedAt, useWarmOpenChat } from "./chatWarmup";
import { useChatPrewarm, type ChatPrewarmRequest } from "./useChatPrewarm";
import { ChatOptionsControl } from "./components/ChatOptionsControl";
import type { ActiveTurnInput, AppshotDestination, ArrangeChatsParams, ArrangeProjectsParams, ChatDefaults, ChatSearchHit, ChatSessionSettings, ChatToolSelection, CreateProjectGroupParams, ProjectItem, SessionPullRequest } from "./protocol/generated/protocol";
import { needsProviderSignIn, providerSignInForEvent, signInLabel, signInRetryPayload, signInTarget, userPromptPayload, type SignInRetry, type SignInTarget } from "./providerLogin";
import { ManagedAgentsPanel } from "./components/ManagedAgentsPanel";
import { adoptWarming, createChatPrefetch, type HistoryRead, type WarmingRead } from "./chatPrefetch";
import { ForestCache } from "./forestCache";
import { chatFolder, MENTION_MAX_AGE_MS, useWorkspaceFiles, WorkspaceFileCache } from "./workspaceFiles";
import { decideForestPoll, EMPTY_FOREST_KEYS, SAFETY_NET_POLL_INTERVAL, type ForestDigestPair, type ForestPollKeys } from "./forestPoll";
import { FIRST_HISTORY_PAGE, HistoryCursors, OLDER_HISTORY_PAGE, RECONNECT_PAGES, detailsMatchHistory, foldHistory, forestFromHistory, historyFromSnapshot, joinsHeld, newestHistorySequence, withDetails } from "./sessionHistory";
import { useEarlierHistory } from "./earlierHistory";
import { useSessionStops } from "./sessionStop";
import { useEscapeStop } from "./useEscapeStop";
import { ESCAPE_STOP_KEYS, useEscapeStopBehavior } from "./escapeStopSettings";
import { type ClipboardEvent, type ComponentProps, lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { appendFileMention, appendFileMentions, applyFileMention as insertFileMention, fileMentionQuery, mentionCandidates, rankFileMentions } from "./fileMentions";
import { useChatChangedFiles } from "./chatChangedFiles";
import { COMPOSER_MENTION_TRIGGERS, FileMentionMenu } from "./components/FileMentionMenu";
import { findReferences, insertMention, referenceAlias, removeReferenceToken, type ReferenceChipModel } from "./referenceChip";
import type { AccountStatus, ImportContinuation, ImportJob, ResolveReferenceResult, WorkflowDraft, WorkflowRun } from "./protocol/generated/protocol";
import { workflowNotification } from "./components/workflows/notify";
import { agentMentionQuery, agentShortcutCandidates, configuredAgentMention, type AgentShortcutCandidate } from "./agentMention";
import { closestHarnessShortcut, harnessShortcutQuery, parseHarnessShortcut } from "./harnessShortcut";
import { Activity, Bot, Braces, Bug, Check, Clock3, FileCode2, FileDiff, FolderGit2, FolderTree, History, Inbox, ListChecks, Monitor, Plus, Smartphone, SquarePen, X } from "lucide-react";
import { BUILT_IN_HARNESSES, registryAgentName } from "./acpRegistry";
import { asksBeforeWarmStart, mayWarmStart, useWarmStart } from "./warmStart";
import { WarmStartDialog } from "./components/WarmStartDialog";
import { BridgeCommandDialog } from "./components/BridgeCommandDialog";
import { useBridgeCommandQuestion } from "./bridgeCommand";
import { FolderTrustToast } from "./components/FolderTrustToast";
import { useFolderTrust } from "./folderTrust";
import { watchLinkCards } from "./linkCard";
import { MOCK_DEMO_FOLDER, MOCK_OTHER_DEMO_FOLDER, backendMode, bridgeApi, isMissingMethod, watchDaemonConnection } from "./api";
import { continuationNotice, importedChatBadge, importSourceLabel } from "./importSources";
import { abandonFlight, beginNewChat, beginSend, bindNewChat, markFlight, markSubmitted } from "./sendLatency";
import { canPickFiles, pickPath } from "./pathPicker";
import { shownMachine } from "./machines";
import { PathPrompt } from "./components/PathPrompt";
import { MachineMenu } from "./components/MachineMenu";
import { pickAttachments } from "./pickAttachments";
import { isTransportError } from "./webDaemon";
import { useVoiceConfig } from "./useVoiceConfig";
import { useVoiceDictation } from "./useVoiceDictation";
import { voiceProviderLabel } from "./voiceDictation";
import { type ComposerAttachment, imageFilesFromClipboard, prepareImage } from "./pasteAttachments";
import { appshotAttachment, appshotCaret, appshotField, appshotTargetKey, appshotTargetOf, hasPicture, pendingAttachments, resolveAppshotDestination, type AppshotEvent, type AppshotTarget } from "./appshots";
import { deliverAppshot, useAppshotInbox } from "./appshotInbox";
import { scrollBehavior } from "./motion";
import { ComposerDrafts, EMPTY_DRAFT, isEmptyDraft, NEW_CHAT_DRAFT, mergeFailedAttachments, mergeFailedReply, mergeFailedSend, mergeFailedText, restoreFailedTurnAttachments, restoreFailedTurnText, withoutSent, withoutSentAttachments, withoutSentReply, withoutSentText, type ComposerDraft } from "./composerDrafts";
import type { NewChatChoices } from "./draftFile";
import { indexedDbDraftImages } from "./draftImages";
import { addReplyTarget, formatReplyPrompt, parseReplyPrompt, REPLY_TOTAL_LIMIT, replyTargetFits, replyTargetFor, withReplyEntry, type ReplyTarget } from "./replyTo";
import { openExternalUrl, openInSystemBrowser, setInternalLinkRouter, type LinkClick } from "./externalLinks";
import { isLocalUrl } from "./externalUrl";
import { parseNoteLink } from "./noteLinks";
import { parseArtifactLink, setPagesOrigin } from "./artifactLinks";
import { parseInsightLink } from "./insightLinks";
import { AllEventsFeed, ChatEventsFeed, createLiveEvents, useChatEvents } from "./liveEvents";
import { createDisplayScheduler } from "./displayScheduler";
import { createLiveReplay } from "./liveReplay";
import type { AgentDefinition, AgentEvent, ApprovalDecision, AttentionItem, AutoSandboxSetup, BridgeState, Harness, HarnessConfig, ModelSetupState, PermissionPolicy, Session, SessionEntry, SessionForestSnapshot, SessionHistoryPage, SessionStatus, WorkerRepositoryBinding, Workspace, WorkspaceSessionKind } from "./types";
import { requestFollow } from "./chatViewState";
import { addSession, upsertSession } from "./sessionState";
import { AgentConversation } from "./components/AgentConversation";
import { ApprovalSlot } from "./components/ApprovalDock";
import { appendContinuation, CONTINUATION_TEXT, continuesInComposer } from "./components/InterruptedMarker";
import { BridgeSidebar, type SidebarTrailGrouping } from "./components/BridgeSidebar";
import { deriveSidebarSelection } from "./components/sidebarSelection";
import { HealthWarnings } from "./components/HealthWarnings";
import { DaemonConnectionBanner } from "./components/DaemonConnectionBanner";
import { CloudChatNeeds } from "./components/cloud/CloudChatNeeds";
import { CloudDraftNote } from "./components/cloud/CloudDraftNote";
import { isAgent } from "../shared/cloud-projects/agents";
import { SET_UP_MESSAGE } from "./cloudProjects";
import { ComposerContextStrip } from "./components/ComposerContextStrip";
import { ProjectsScreen } from "./components/ProjectsScreen";
import { NewProjectDialog } from "./components/NewProjectDialog";
import type { GithubRepository, QuestionAction, ReviewJob, SuggestionSettingsSnapshot } from "./protocol/generated/protocol";
import { byRecency, chatName, importedSubagents, isHiddenSession, isWorkerSession, liveAgentSessions, readChatView } from "./components/sidebarChats";
import { runningDigest } from "./sidebarRunning";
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
import { addPaneToChat, splitDockPanes, useAddedPanes } from "./dockVisibility";
import { SessionToolbar } from "./components/SessionToolbar";
import { ChatModelControl } from "./components/ChatModelControl";
import { modelDisplayName } from "./modelLabels";
import { carryEffort, supportedEffortLevelsOf } from "./components/effort/effortLevels";
import { speedTiersOf } from "./components/effort/SpeedToggle";
export { ChatModelControl };
import { SessionDock, type DockPaneDescriptor } from "./components/SessionDock";
import { BrowserPane } from "./components/BrowserPane";
import { LinkMenu, type BridgeLinkTarget } from "./components/LinkMenu";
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
import { MergeRain, useMergeRain } from "./components/MergeRain";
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
import { TrailToasts, trailToastsFor, type TrailToast } from "./components/trails/TrailToasts";
import { rememberTrailHint, TRAIL_HINT_MIN, trailHintSeen } from "./components/trails/TrailGroupingHint";
import { AddToTrailDialog } from "./components/trails/AddToTrailDialog";
import { TrailsScreenSkeleton } from "./components/trails/TrailSkeletons";
import type { TrailStartRequest } from "./components/TrailsScreen";
import type { TrailGroupingPreview, TrailMemberRef, TrailSuggestion, TrailSummary } from "./protocol/generated/protocol";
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
import { HandoffNotice, HandoffToast, type HandoffArrival } from "./components/HandoffNotice";
import type { HandoffCopy } from "./handoff";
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
import { TasksPane, agentsBadge, type AgentFocus } from "./components/TasksPane";
import { usePinnedAgents } from "./pinnedAgents";
import { useAgentSpawns } from "./agentSpawns";
import type { HunkRange } from "./components/DiffView";
import { DOCK_PANES, DOCK_SHEET_THRESHOLD, useDockLayout } from "./dockLayout";
import { SessionRecallSearch } from "./components/SessionRecallSearch";
import { AppTitleBar } from "./components/AppTitleBar";
import { ThemeEditorHost } from "./components/themes/ThemeEditorHost";
import { ThemeBackdrop } from "./components/ThemeBackdrop";
import { ThemesHint } from "./components/themes/ThemesHint";
import { LinkedThemeToast } from "./components/themes/LinkedThemeToast";
import { TrialBar } from "./components/themes/TrialBar";
import { addFromLink, type LinkedTheme } from "./themes/fromLink";
import { WindowHistoryChevrons, WindowHomeButton, WindowPanelButton } from "./components/WindowNavButtons";
// The connector Inbox pane is unmounted until it works end to end. The code
// stays; flip this to bring the tab and its toasts back.
const INBOX_PANE_ENABLED = false;
const AgentFleet = lazy(() => import("./components/AgentFleet").then(module => ({ default: module.AgentFleet })));
const TrailsScreen = lazy(() => import("./components/TrailsScreen").then(module => ({ default: module.TrailsScreen })));
const MissionControl = lazy(() => import("./components/MissionControl").then(module => ({ default: module.MissionControl })));
import { AccessControl, type AccessMode } from "./components/AccessControl";
import { accessWordsOnScreen, settleAccessNotice } from "./accessNotice";
import type { Section as SettingsSection } from "./components/SettingsScreen";
import { overviewUsage } from "./usageOverview";
import { SteerComposer } from "./components/SteerComposer";
import { ComposerHarnessLabel, ComposerPill, useCaretRequest } from "./components/ComposerPill";
import { AutoModeToggle, AutoRunStatePill, SessionModeToggle, chatRunModeDescription, sessionModeDescription } from "./components/SessionModeToggle";
import { IncognitoBadge, IncognitoIntro, IncognitoNotice } from "./components/IncognitoChat";
import { useActiveTurnInput } from "./activeTurnSettings";
import { activeTurnAction, EMPTY_FOLLOW_UP_QUEUE, followUpQueue, type FollowUpAction } from "./sessionInput";
import { OrchestratorCreateDialog } from "./components/OrchestratorCreateDialog";
import { ForkDialog } from "./components/ForkDialog";
import { RouterSettingsDialog } from "./components/RouterSettingsDialog";
import { LearnFromChatDialog, learnableChats, type LearnChat } from "./components/LearnFromChat";
import { MemoryDialog } from "./components/MemoryDialog";
import { MemoryUsedChip } from "./components/MemoryUsedChip";
import { ModelSetupWizard } from "./components/ModelSetupWizard";
import { ProviderSignInDialog } from "./components/ProviderSignInDialog";
import { ChatUsageDot } from "./components/UsageDot";
import { LimitsPrompt } from "./components/LimitsPrompt";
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
import { composerSlashMatches, composerSlashToken, insertComposerSlash, isLocalSlashCommand } from "./composerSlash";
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
import { useRotatingHeadline } from "./greetingSettings";
import { StreamingGreeting } from "./components/StreamingGreeting";
import { useThemePreference } from "./theme";
import { startAppPreferenceSync } from "./appPreferences";
import { themes } from "./themes/store";
import { recordPlace, type AppPlace, type AppView } from "./navigationHistory";
import { NoticeSlot } from "@/components/ui/app-page";
import { AppScreenLoading } from "./components/AppScreen";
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
import { NotePageSkeleton } from "./components/notes/NotesSkeleton";
import { blockFixMessage, fixChat, type NoteBlockFix } from "./blockFix";
import { chatOfActor, pageOpenings, pageRequests, readChatPage, rememberChatPage, useChatPage } from "./chatPages";
import { StorageCopilot, type StorageCopilotHost } from "./components/settings/StorageCopilot";
import { isGitAddress, repoCloneTarget, selectedFolder, typedFolder, workspaceForFolder, workspaceTitleFromFolder } from "./workspaceFolder";
import { FLUSH_WINDOW_EVENT, isFlushWindowDocument, notifyLayoutFullscreen, setLayoutFullscreenDocument } from "./windowChrome";
import { isTypingTarget, isWindowLevel, matchShortcut, type CommandId } from "./keymap";
import { approvalTarget, type LaunchRequest } from "./launch";
import { WEB_NOTIFICATION_OPEN } from "./webNotify";
import { ACTION_EVENT, parseNotificationAction } from "./nativeNotify";
import { installZoom, nudgeZoom, ownsZoom, resetZoom } from "./zoom";
import { isRecordingChord, menuAccelerators, useShortcutRevision } from "./shortcutSettings";
import { ShortcutsSheet } from "./components/ShortcutsSheet";
import { cn } from "@/lib/utils";
import { extractUsageSnapshot, type UsageProvider, type UsageSnapshot } from "./usage";
import { citesAccountLimits, describeError, errorMessage, friendlyError, unavailableHarnessText } from "./errors";
import { isCodexVersionError } from "./codexUpdate";
import { useCodexUpdate } from "./useCodexUpdate";
import { CodexUpdateDialog } from "./components/CodexUpdateDialog";
import { useStableCallback } from "./useStableProps";
import { startAccountUsagePoll } from "./accountUsagePoll";
import { createCoalescedRefresh, startSerialPoll, subscribeWindowWake } from "./polling";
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
import type { BenchRequest } from "./bench";
import { useBridgeServerState } from "./serverState";
import { startPresenceTracking } from "./screenTime";

const WorkflowsScreen = lazy(() => import("./components/WorkflowsScreen").then(module => ({ default: module.WorkflowsScreen })));
const MarketplaceScreen = lazy(() => import("./components/MarketplaceScreen").then(module => ({ default: module.MarketplaceScreen })));
const AgentsScreen = lazy(() => import("./components/AgentsScreen").then(module => ({ default: module.AgentsScreen })));
const UsageScreen = lazy(() => import("./components/UsageScreen").then(module => ({ default: module.UsageScreen })));
const ReviewsScreen = lazy(() => import("./components/reviews/ReviewsScreen").then(module => ({ default: module.ReviewsScreen })));
const BenchPage = lazy(() => import("./components/BenchPage").then(module => ({ default: module.BenchPage })));
const NotesScreen = lazy(() => import("./components/NotesScreen").then(module => ({ default: module.NotesScreen })));
import { NotesScreenSkeleton } from "./components/notes/NotesSkeleton";
import { Skeleton, SkeletonPanel, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { NoteChatRequest, NotesCopilotHost } from "./components/NotesScreen";
import { useLatest } from "./useLatest";
import { plainFolderId, usePlainFolderWatch } from "./usePlainFolderWatch";
/** Longest rest between two state reads triggered by `state-changed`. Ten
 *  running chats send one on every turn start and usage update, and slow
 *  reads used to run end to end for as long as the chats did. */
const STATE_RELOAD_MAX_PAUSE_MS = 750;
/** Views drawn by SettingsScreen, which replaces the sidebar while open. */
const SETTINGS_VIEWS: ReadonlySet<AppView> = new Set<AppView>(["settings", "archives"]);
/** Any full-screen view other than a chat: every app, a
 *  personal app, and the grid of chats. Settings pages are checked first. */
function isAppView(view: AppView, paradigm: "single" | "grid"): boolean {
  return view !== "workspace" || paradigm === "grid";
}
/** Below this the sidebar is a drawer (`sm` in BridgeSidebar). */
const isDrawerWidth = () => typeof window.matchMedia === "function" && window.matchMedia("(width < 40rem)").matches;
const SettingsScreen = lazy(() => import("./components/SettingsScreen").then(module => ({ default: module.SettingsScreen })));
const PagePane = lazy(() => import("./components/notes/PagePane").then(module => ({ default: module.PagePane })));
const TerminalPane = lazy(() => import("./components/TerminalPane").then(module => ({ default: module.TerminalPane })));
const CodePanel = lazy(() => import("./components/CodePanel").then(module => ({ default: module.CodePanel })));
// Lazy for the same reason as CodePanel: CodeMirror is a large dependency, and
// a static import here would drag it into the startup bundle for everyone,
// including sessions that never open a diff.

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

// A new chat remains an unstarted draft. Only explicit overrides live here;
// inherited values are resolved by the host for the selected workspace. The
// choices are saved with the unsent words they were made for.
type NewChatDraft = NewChatChoices & {
  /** Start the chat on a trail, carrying these brief items first. */
  trailCarry?: { trailId: string; items: string[] };
  /** A temporary direct chat outside any project: Bridge erases it when it ends. */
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

/** A chat's newest history page, settled so it can be started before it is awaited. */
const readNewestPage = (sessionId: string): HistoryRead =>
  bridgeApi.sessionHistory(sessionId, FIRST_HISTORY_PAGE).then(page => ({ page }), error => ({ error }));

export function App() {
  const [queryClient] = useState(createBridgeQueryClient);
  return <QueryClientProvider client={queryClient}><AppContent /></QueryClientProvider>;
}

function AppContent() {
  // One watcher for the whole app, started before any early return below so the
  // startup screens see a lost or refused connection too.
  useEffect(() => watchDaemonConnection(), []);
  const modal = useUiStore(state => state.modal);
  const openModal = useUiStore(state => state.openModal);
  const closeModal = useUiStore(state => state.closeModal);
  const {
    health, healthError, modelSetup, modelSetupError, acceptModelSetup, invalidateHealth,
  } = useBridgeServerState();
  const [state, setState] = useState<BridgeState>(emptyState);
  const [stateLoaded, setStateLoaded] = useState(false);
  const [liveEvents] = useState(createLiveEvents);
  const [selectedSessionId, setSelectedSessionId] = useState<string>();
  const [view, setView] = useState<AppView>("workspace");
  // The terminal the sidebar or Archived chats asked Agent Fleet to show.
  const [fleetFocus, setFleetFocus] = useState<FleetFocus | null>(null);
  // The personal app on screen in the `personal-app` view.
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
    try { localStorage.setItem("bridge.sidebar.collapsed", sidebarCollapsed ? "1" : "0"); } catch { /* storage unavailable */ }
  }, [sidebarCollapsed]);
  // Mission Control opens full screen like every app, but its board takes chats
  // dragged from the sidebar. Its own state, so a look at the list there never
  // changes whether chats show their sidebar.
  const [missionSidebarOpen, setMissionSidebarOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  // `/find` hands its query to the sidebar search; the nonce repeats a
  // request for the same words.
  const [sidebarSearch, setSidebarSearch] = useState<ChatSearchRequest>();
  // An archived chat chosen from the sidebar search, and the way back to
  // that search. Memory only: leaving Settings another way, or another
  // account's data, drops it.
  const [searchReturn, setSearchReturn] = useState<{ chat: ArchivedReadTarget; snapshot: ChatSearchSnapshot; place: AppPlace }>();
  const inSettings = SETTINGS_VIEWS.has(view);
  useResetOnChange([inSettings], () => { if (!inSettings) setSearchReturn(undefined); });
  useResetOnChange([health?.database], () => setSearchReturn(undefined));
  // Two ways to look at the workspace: the classic single-session view, or the
  // Agent Fleet grid where every live agent is its own window at once.
  const [paradigm, setParadigm] = useState<"single" | "grid">("single");
  const [dockSectionWidth, setDockSectionWidth] = useState(1280);
  // Fullscreen only squares the native frame. The sidebar and canvas keep the
  // same side-by-side geometry as windowed mode; native fullscreen and zoom
  // arrive as `data-flush-window` from the shell.
  const [fullscreen, setFullscreen] = useState(false);
  const [flushWindow, setFlushWindow] = useState(isFlushWindowDocument);
  /// The worker whose full activity feed is open over the chat. Owned here, not
  /// in the conversation, because the overlay covers the whole session pane and
  /// has to survive the transcript re-rendering underneath it.
  // Tabs mount on first visit and then stay mounted. Unmounting the Changes
  // and Code panels on every tab switch would throw away open files, expanded
  // diffs, and — now that both tabs can edit — unsaved text.
  // A too-long "Remember this" lands here so the dialog opens pre-filled for
  // trimming; it is never saved on the user's behalf.
  const [memoryDraft, setMemoryDraft] = useState<string | null>(null);
  // Bumped by `toggle-notes-list` while Notes is open.
  const noticeHost = useNoticeHost();
  const [notesListToggle, setNotesListToggle] = useState(0);
  // ⌘B inside Agent Fleet folds its session history, not the hidden sidebar.
  const [fleetHistoryToggle, setFleetHistoryToggle] = useState(0);
  // Bumped by `capture-note`: Notes opens with its capture box focused.
  const [noteCaptureRequest, setNoteCaptureRequest] = useState(0);
  // A `bridge://p/<id>` link clicked anywhere: Notes opens on that page.
  const [noteOpenRequest, setNoteOpenRequest] = useState<{ id: string; nonce: number } | undefined>();
  const [artifactOpenRequest, setArtifactOpenRequest] = useState<{ url: string; nonce: number } | undefined>();
  // Notes acts on a link's request once; a later visit to Notes must not replay it.
  const consumeNoteOpenRequest = useCallback(() => setNoteOpenRequest(undefined), []);
  const consumeArtifactOpenRequest = useCallback(() => setArtifactOpenRequest(undefined), []);
  // A `bridge://insights/<org>?scope=` link clicked anywhere: Usage opens on
  // the Organization insights panel with that scope chosen. Never a run.
  const [insightRequest, setInsightRequest] = useState<import("./components/OrgInsights").InsightRequest | undefined>();
  // Acted on once: a later visit to Usage opens where it always does.
  useEffect(() => { if (view !== "usage") setInsightRequest(undefined); }, [view]);
  const [notesChatDefault, setNotesChatDefault] = useState<string | null>(null);
  // Each harness's saved defaults (Settings, Coding agents), for chats started
  // on a harness other than the composer's.
  const [harnessConfigs, setHarnessConfigs] = useState<HarnessConfig[]>([]);
  const [packetAudit, setPacketAudit] = useState<import("./types").MemoryPacketAudit | null>(null);
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<string>();
  const worktreeBySessionRef = useRef(new Map<string, boolean>());
  const [composer, setComposerValue] = useState("");
  // Keep a revision even for an edit-away-and-back in one React batch. Async
  // dictation must observe mutations immediately, not only after a render.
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
  // Extra Claude Code and Codex sign-ins, offered as their own picker groups.
  const [providerAccounts, setProviderAccounts] = useState<AccountChoice[]>([]);
  const [busy, setBusy] = useState(false);
  const [terminalActivity, setTerminalActivity] = useState<TerminalActivity>();
  const [pinnedAgents, togglePinnedAgent] = usePinnedAgents();
  const [approvalSlot, setApprovalSlot] = useState<HTMLElement | null>(null);
  const [recallOpen, setRecallOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [highlightEntryId, setHighlightEntryId] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  // Screen Time: report the minutes this window is in front and in use. The
  // minutes stay in the local database; the Time tab under Usage reads them.
  // Each minute also names the chat open then, so the tab can split your
  // time by project.
  const presenceChatRef = useRef<string | null>(null);
  useEffect(() => startPresenceTracking(presence => bridgeApi.recordPresence(presence), window, () => presenceChatRef.current), []);

  const codexVersion = health?.adapters.find(adapter => adapter.id === "codex")?.version ?? undefined;
  const codexUpdate = useCodexUpdate({ installed: codexVersion, setError, invalidateHealth });
  const [forkDraft, setForkDraft] = useState<{ sessionId: string; entryId: string } | null>(null);
  const [forkBusy, setForkBusy] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);
  const [loadedForest, setForest] = useState<SessionForestSnapshot>();
  // Completion blocks while a child's changes live only in its own worktree, so
  // the user must be able to see and resolve that here — otherwise the session
  // waits forever with no visible cause.
  const [pendingAdoptions, setPendingAdoptions] = useState<WorkerRepositoryBinding[]>([]);
  const [pending, setPending] = useState<{ key: string; sessionId: string; text: string; after?: number; delivery?: "steered" | "queued"; attachments: string[]; windows: string[] }[]>([]);
  // Image attachments pasted into the composer, waiting to ride the next send.
  // Cleared on success, restored on failure — a refused send must not eat the
  // user's clipboard work.
  const [loginTarget, setLoginTarget] = useState<SignInTarget | null>(null);
  // What to resend once sign-in succeeds. A failed send knows its exact
  // payload. A failed turn's prompt is read from the transcript at retry time,
  // when the forest has caught up with it.
  const [loginRetry, setLoginRetry] = useState<SignInRetry | null>(null);
  const [agentOnboardingComplete, setAgentOnboardingComplete] = useState(readAgentOnboardingComplete);
  // The first-run guide opens only when the setup wizard finishes here, so
  // someone who already had Bridge data never sees it.
  const [firstRunMark, setFirstRunMark] = useState<FirstRunMark | null>(readFirstRun);
  const finishAgentOnboarding = useCallback((setup?: ModelSetupState) => {
    writeAgentOnboardingComplete();
    setAgentOnboardingComplete(true);
    setFirstRunMark(armFirstRun());
    if (setup) acceptModelSetup(setup);
  }, [acceptModelSetup]);
  // The pending unstarted new chat, if any. Non-null ⇒ the empty-state surface is a
  // draft: the choices are held here and the session is created on first submit.
  const [newChatDraft, setNewChatDraft] = useState<NewChatDraft | null>(null);
  /** Changes when the new-chat composer must start over from the saved draft. */
  const [welcomeRun, setWelcomeRun] = useState(0);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  // The replies and cited passages the next message answers, in the order
  // they were chosen. Part of the chat's draft, so they wait with that chat's
  // words when another chat is opened. Never an empty list.
  const [replyTo, setReplyTo] = useState<ReplyTarget[] | undefined>();
  // Why the last Cite text added nothing. It goes with the next change to the list.
  const [replyNotice, setReplyNotice] = useState<string>();
  useEffect(() => { setReplyNotice(undefined); }, [replyTo]);
  // Draft context belongs to its task. It is intentionally not persisted: a
  // reloaded page must be selected again instead of reusing stale DOM evidence.
  const [browserSelections, setBrowserSelections] = useState<BrowserSelectionContext[]>([]);
  const browserSelectionsRef = useRef(browserSelections);
  browserSelectionsRef.current = browserSelections;
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;
  // Drafts belong to their chat. The composer's state is the draft of the chat
  // that owns it (`draftOwnerRef`), copied to `drafts` as it changes; every
  // other chat's draft waits there until that chat is opened again. One
  // composer shared by every chat used to carry half-written text and pasted
  // images into whichever chat was opened next, and Enter sent them there.
  const [drafts] = useState(() => new ComposerDrafts({ machine: shownMachine()?.id, images: indexedDbDraftImages() }));
  const [draftsReady, setDraftsReady] = useState(() => !drafts.awaitsImages);
  const draftIds = useSyncExternalStore(drafts.subscribe, drafts.ids);
  const refusedImages = useSyncExternalStore(drafts.subscribe, drafts.withRefusedImages);
  const draftOwnerRef = useRef<string | undefined>(undefined);
  const liveDraftRef = useRef<ComposerDraft>(EMPTY_DRAFT);
  liveDraftRef.current = { text: composer, attachments, ...(replyTo ? { replyTo } : {}) };
  // The text from the ref, not this render: the composer hands App its
  // keystrokes in a transition, so a chat opened mid-word can render before
  // the last ones land.
  const holdOpenDraft = useCallback(() => {
    if (draftOwnerRef.current) drafts.put(draftOwnerRef.current, { ...liveDraftRef.current, text: composerDraftRef.current.text });
  }, [drafts]);
  // A layout effect, so the swap lands before paint: the chat never shows
  // another chat's draft, even for a frame.
  useLayoutEffect(() => {
    if (!draftsReady) return;
    holdOpenDraft();
    if (draftOwnerRef.current === selectedSessionId) return;
    draftOwnerRef.current = selectedSessionId;
    drafts.flush();
    const next = selectedSessionId ? drafts.peek(selectedSessionId) : EMPTY_DRAFT;
    setComposer(next.text);
    setAttachments(next.attachments);
    setReplyTo(next.replyTo);
    setReplyNotice(undefined);
    setComposerSelection(undefined);
    refreshReferences(next.text);
    // `refreshReferences` is new on every render and must not run the swap.
  }, [selectedSessionId, composer, attachments, replyTo, drafts, draftsReady, holdOpenDraft, setComposer]);
  const draftSessionsRef = useLatest(state.sessions);
  useEffect(() => {
    // Reads the chat list when it saves: a chat not listed yet may turn out to be incognito.
    drafts.maySave = id => id === NEW_CHAT_DRAFT || draftSessionsRef.current.some(item => item.id === id && !item.incognito);
    let open = true;
    void drafts.loadImages().then(() => { if (open) setDraftsReady(true); });
    const save = () => { holdOpenDraft(); drafts.flush(); };
    const saveWhenHidden = () => { if (document.visibilityState === "hidden") save(); };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", saveWhenHidden);
    return () => {
      open = false;
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", saveWhenHidden);
      save();
    };
  }, [drafts, draftSessionsRef, holdOpenDraft]);
  // A draft is only worth holding while its chat exists.
  useEffect(() => {
    if (stateLoaded && drafts.size) drafts.retain(new Set(state.sessions.map(item => item.id)));
  }, [drafts, state.sessions, stateLoaded]);
  /** Take what a send used out of the chat's draft, keeping anything added since. */
  const consumeDraft = (sessionId: string | undefined, sent: ComposerDraft) => {
    if (draftOwnerRef.current === sessionId) {
      setComposer(current => withoutSentText(current, sent.text));
      setAttachments(current => withoutSentAttachments(current, sent.attachments));
      if (sent.replyTo) setReplyTo(current => withoutSentReply(current, sent.replyTo));
    } else if (sessionId) {
      drafts.put(sessionId, withoutSent(drafts.peek(sessionId), sent));
    }
  };
  /** Hand a failed send back to the chat it came from, ahead of anything typed since. */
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
  // Appshots. The caret is the composer with focus, or the one that had it
  // when Bridge left the front; a click elsewhere in Bridge clears it.
  const appshotCaretRef = useRef<AppshotTarget | null>(null);
  const lastUsedChatRef = useRef<{ sessionId: string; atMs: number } | null>(null);
  const [appshotNotice, setAppshotNotice] = useState<{ title: string; message: string; tone: "warning" | "error" }>();
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = appshotTargetOf(event.target);
      appshotCaretRef.current = target;
      if (target?.kind === "chat") lastUsedChatRef.current = { sessionId: target.sessionId, atMs: Date.now() };
    };
    const onFocusOut = () => window.setTimeout(() => {
      if (!document.hasFocus()) return;
      if (!appshotTargetOf(document.activeElement)) appshotCaretRef.current = null;
    }, 0);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);
  /** A model switch in flight, so the conversation can narrate it honestly. */
  const [modelSwitch, setModelSwitch] = useState<{ sessionId: string; harness: string; label: string } | null>(null);
  /** Exact source/aside ownership and lifecycle - see `openHarnessShortcut`. */
  const [asideLifecycle, setAsideLifecycle] = useState<AsideLifecycle>();
  // The rail opens blank; earlier storage chats stay one click away in Recent.
  const [storageChatId, setStorageChatId] = useState<string | null>(null);
  const [storageChatHistory, setStorageChatHistory] = useState(readStorageChatHistory);
  const [storageChatStarting, setStorageChatStarting] = useState(false);
  const [notesChatId, setNotesChatId] = useState(readNotesChatId);
  const [notesChatStarting, setNotesChatStarting] = useState(false);
  const [askOriginChat, setAskOriginChat] = useState(readAskOriginChat);
  // The composer's inline typeahead. Loaded once and kept fresh by Settings'
  // own save path (`onSuggestionSettingsChange`) — off by default, so no
  // request fires until the user opts in.
  const [suggestionSettings, setSuggestionSettings] = useState<SuggestionSettingsSnapshot>();
  // Reference chips: `brio_…` aliases and `@session:` mentions in the draft are
  // resolved before send and shown as chips above the composer. An unresolved
  // token stays plain text — the chip is never a broken promise.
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
      .catch(() => { /* a failed resolve leaves the token as literal text */ });
  };
  // Chips are a preview, not an action: the backend attaches the referenced
  // chat's history to the turn on send. The only thing to do here is remove
  // the token again.
  const removeReference = (chip: ReferenceChipModel) => {
    resolvedReferences.current.delete(chip.token);
    setReferenceChips(current => current.filter(candidate => candidate.token !== chip.token));
    setComposer(current => removeReferenceToken(current, chip.token));
  };
  // Sidebar "Mention in current chat": drop the alias into the draft and
  // resolve it right away so the chip appears before the person types more.
  const mentionChat = (chat: Session) => {
    setComposer(current => {
      const next = insertMention(current, chat.id);
      refreshReferences(next);
      return next;
    });
  };
  // Workflow runs, app-wide: the sidebar count, Mission Control's strip, and a
  // native notification once per run and status (see workflows/notify.ts).
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRun[]>([]);
  const [workflowNames, setWorkflowNames] = useState<Map<string, string>>(() => new Map());
  const [focusWorkflowRun, setFocusWorkflowRun] = useState<{ workflowId: string; runId: string } | null>(null);
  // A review row in the sidebar's Active group names the job the Reviews
  // screen opens on. The screen clears it once taken, so a later visit to
  // Reviews opens on the overview.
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
        // Workflows are optional: an older daemon without them leaves the count at zero.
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
        // No session: a run's chat is hidden, so a notification only raises Bridge.
        if (notice) void notifyAttention(notice.title, notice.body);
      });
    }).then(stop => disposed ? stop() : stops.push(stop));
    return () => { disposed = true; stops.forEach(stop => stop()); };
  }, []);
  const openWorkflowRun = useCallback((run: WorkflowRun) => {
    setFocusWorkflowRun({ workflowId: run.workflowId, runId: run.id });
    setView("workflows");
  }, []);

  // Sidebar "Save as workflow…": draft from the chat (no model call) and open
  // the Workflows page with the editor prefilled. Nothing is saved yet.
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

  // Sidebar "Learn from this chat": the window reads it and shows what it taught.
  const [learnFrom, setLearnFrom] = useState<LearnChat | null>(null);
  // Bench opens on its setup, from the model picker or chats picked in the
  // sidebar. Opened from the launcher it has no request and lists its runs.
  const [benchRequest, setBenchRequest] = useState<BenchRequest | null>(null);
  const openBench = useCallback((request: Omit<BenchRequest, "key">) => {
    setBenchRequest(current => ({ ...request, key: (current?.key ?? 0) + 1 }));
    setView("bench");
  }, []);
  const clearBenchRequest = useCallback(() => setBenchRequest(null), []);
  const benchmarkModel = useCallback((harness: Harness, model: string, effort: string | null, workspaceId?: string) => openBench({ harness, model, effort: effort ?? undefined, workspaceId }), [openBench]);
  const benchProjectName = useCallback((workspaceId: string) => {
    const workspace = state.workspaces.find(item => item.id === workspaceId);
    return state.projects.find(project => project.id === workspace?.projectId)?.name ?? workspace?.title;
  }, [state.workspaces, state.projects]);

  // Sidebar "Fork chat…": the dialog needs an entry to fork at, so resolve the
  // chat's head first. A chat with no messages has nothing to fork.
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

  // Shown once per fallback episode, not on every debounce firing while the
  // configured model stays in cooldown.
  const [fallbackNotice, setFallbackNotice] = useState<string>();
  const [agentDispatchNotice, setAgentDispatchNotice] = useState<string>();
  const [archiveNotice, setArchiveNotice] = useState<{ title?: string; message: string; retained: boolean }>();
  const archivingChatIds = useRef(new Set<string>());
  const fallbackNoticeShownRef = useRef(false);
  const [usageByProvider, setUsageByProvider] = useState<Partial<Record<UsageProvider, UsageSnapshot>>>({});
  // These handlers must be initialized before the startup effects subscribe.
  // The first render returns the loading shell, so handlers declared below
  // that return leave the tray listener with an uninitialized closure forever.
  const refreshMeter = useCallback(() => {
    Promise.all([bridgeApi.refreshMeter(), bridgeApi.refreshUsageOverview()])
      .catch(value => setError(errorMessage(value)));
  }, []);
  // The meter lives in the menu bar, in its own window. Opening it from the
  // Usage screen opens that same panel rather than a second, in-app copy —
  // one meter, one surface, wherever you ask for it from.
  const openMeter = useCallback(() => {
    void bridgeApi.openMeterPanel().catch(value => setError(errorMessage(value)));
    refreshMeter();
  }, [refreshMeter]);
  const startedRef = useRef<Set<string>>(new Set());
  // The first message of a just-created chat, tagged with its target session id so
  // the delivery effect can only ever hand it to that chat — never to a session that
  // became active while the create awaited (#350).
  const pendingWelcomeMessageRef = useRef<{ sessionId: string; text: string; attachments: ComposerAttachment[]; sawAccessWords: boolean } | null>(null);
  const forestKeyRef = useRef<ForestPollKeys>(EMPTY_FOREST_KEYS);
  // One entry per session, so switching back to a chat that already loaded its
  // forest shows it immediately instead of flashing to empty while the poll
  // refetches. Never read across sessions.
  const forestCacheRef = useRef(new ForestCache());
  // Where each chat's history pages back from, as the daemon handed it out.
  const historyCursorsRef = useRef(new HistoryCursors());
  // A chat whose history could not be read and has nothing on screen. The
  // poll keeps trying; Try again starts the open over at once.
  const [historyFailure, setHistoryFailure] = useState<{ sessionId: string; message: string } | null>(null);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const retryHistory = useCallback(() => setHistoryAttempt(attempt => attempt + 1), []);
  // A cold chat's first history read, started at the moment it is selected:
  // the selection commit of an app this size takes tens of milliseconds, and
  // the read runs beside it rather than after it. The open path takes it once.
  // `warming` is a hover's read that was still out at the click instead.
  const earlyHistoryRef = useRef<{ sessionId: string; read?: HistoryRead; warming?: WarmingRead } | null>(null);
  // Pointing at a chat in the sidebar reads its newest turns into the cache,
  // so the click that usually follows paints from memory. History alone: no
  // Git, workspace rows or adoptions, so the open still reads its details.
  const [chatPrefetch] = useState(() => createChatPrefetch({
    skip: id => id === selectedSessionIdRef.current || earlyHistoryRef.current?.sessionId === id
      || forestCacheRef.current.has(id) || !forestCacheRef.current.hasRoomToWarm(),
    digests: id => bridgeApi.sessionForestDigests(id),
    history: id => bridgeApi.sessionHistory(id, FIRST_HISTORY_PAGE),
    store: (id, page, digest) => {
      historyCursorsRef.current.remember(id, page);
      forestCacheRef.current.warm(id, forestFromHistory(id, page.entries, page.head ?? null, undefined, page.trimmedPayloads), digest?.historyDigest);
    },
  }));
  const prefetchSession = useCallback((sessionId: string) => {
    chatPrefetch.want(sessionId);
    return () => chatPrefetch.cancel(sessionId);
  }, [chatPrefetch]);
  const startHistoryRead = useCallback((sessionId: string) => {
    const warming = chatPrefetch.take(sessionId);
    if (sessionId === selectedSessionIdRef.current || forestCacheRef.current.has(sessionId) || earlyHistoryRef.current?.sessionId === sessionId) return;
    earlyHistoryRef.current = warming ? { sessionId, warming } : { sessionId, read: readNewestPage(sessionId) };
  }, [chatPrefetch]);
  // Durable frames the live channel dropped, put back from each session's
  // cursor. The forest poll alone was too slow to be the only recovery.
  const [liveReplay] = useState(() => createLiveReplay({
    replay: (sessionId, afterSequence, limit) => bridgeApi.replaySessionEvents(sessionId, afterSequence, limit),
    deliver: liveEvents.append,
  }));
  const browserSessionRef = useRef<string>();

  const reloadCoalesced = useMemo(() => createCoalescedRefresh<boolean>(async (withConfig) => {
    const [, config] = await Promise.all([
      // Drawn as it lands: held back for a slow config read, it could replace
      // a newer state that another read drew meanwhile.
      bridgeApi.state().then(setState),
      withConfig ? bridgeApi.configState() : Promise.resolve(undefined),
    ]);
    setStateLoaded(true);
    if (config) {
      // Re-read with the state it was published alongside: `save_permission_policy`
      // publishes StateChanged precisely so the badge repaints, and another window
      // flipping the switch has to reach this one too.
      setPermissionPolicy(config.permissionPolicy);
      setAgentShortcutTargets(config.agents);
      const enabledHarnesses = new Set(config.harnesses.filter(harness => harness.enabled).map(harness => harness.id));
      setConfiguredAgents(config.agents.filter(agent => enabledHarnesses.has(agent.harness)));
      setProviderAccounts(accountChoices(config.harnesses));
      setHarnessConfigs(config.harnesses);
    }
  }, {
    maxPauseMs: STATE_RELOAD_MAX_PAUSE_MS,
    merge: (pending, incoming) => Boolean(pending || incoming),
  }), []);
  const reload = useCallback((withConfig = true) => reloadCoalesced(withConfig), [reloadCoalesced]);
  // The first reload can fail because a browser tab's daemon was not up yet.
  // When it attaches, load again and drop an error that only said so.
  useEffect(() => bridgeApi.onBackendAttached(() => {
    void reload(true)
      .then(() => setError(current => isTransportError(current) ? undefined : current))
      .catch(value => setError(errorMessage(value)));
  }), [reload]);
  // Returning to the window catches up state and config at once.
  useEffect(() => subscribeWindowWake(() => {
    void reload(true).catch(value => setError(errorMessage(value)));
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
    void bridgeApi.onStateChanged(scope => {
      void reload(scope !== "sessions").catch(value => { if (active) setError(errorMessage(value)); });
    }).then(fn => {
      if (!active) { fn(); return; }
      offState = fn;
    });
    // The provider-login flow runs as an ordinary PTY under the "provider-login"
    // pseudo-workspace; when the vendor process exits, re-read health so a
    // completed sign-in populates the widget without a restart.
    void bridgeApi.onTerminalExited(exit => {
      if (active && exit.sessionId === "provider-login") reloadHealth();
    }).then(fn => {
      if (!active) { fn(); return; }
      offProviderLogin = fn;
    });
    // Adapter availability can change after startup (OpenCode catalog discovery
    // runs in the background) — re-read health when the backend says so.
    void bridgeApi.onAdaptersChanged(reloadHealth).then(fn => {
      if (!active) { fn(); return; }
      offAdapters = fn;
      // Fetch only after the listener is installed: discovery can complete
      // during startup, and Tauri events are not buffered for the webview.
      reloadHealth();
    }).catch(value => {
      if (!active) return;
      setError(errorMessage(value));
      reloadHealth();
    });
    const display = createDisplayScheduler(liveEvents.append, {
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
      // Frames were dropped: refill them now, and make the next forest poll
      // refetch instead of trusting a digest it may already have seen.
      forestKeyRef.current = EMPTY_FOREST_KEYS;
      liveReplay.lagged();
    }).then(fn => {
      if (!active) { fn(); return; }
      offLagged = fn;
    });
    void bridgeApi.onAccountUsage(payload => {
      if (!active) return;
      // Codex quota comes from the versioned shared overview. A legacy
      // rollout tick must not overwrite it with an inferred fresh zero.
      if (payload.provider === "codex") return;
      const snapshot = extractUsageSnapshot({ rateLimits: payload.rateLimits });
      // An unreadable frame means the provider has no current limits — its
      // last window reset with nothing running, say. Dropping the snapshot
      // keeps error explanations from using a limit that has expired.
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
    // Native tray (menu-bar meter companion): left-click opens the meter
    // popover, the tray menu's refresh triggers a shared usage refresh. Both
    // route through the same handler as the Usage screen refresh.
    let offMeter: (() => void) | undefined;
    // The tray opens the panel itself, natively — the app is not involved in
    // showing the meter, which is what stops a menu-bar click raising the
    // window. All the app does is service the refresh the tray asks for.
    void bridgeApi.onMeterTray(action => {
      if (active && action === "refresh") refreshMeter();
    }).then(fn => { if (!active) { fn(); return; } offMeter = fn; });
    return () => {
      active = false;
      offState?.(); offAgent?.(); offLagged?.(); offUsage?.(); offAdapters?.(); offProviderLogin?.(); offMeter?.();
      display.dispose();
    };
  }, [invalidateHealth, liveEvents, liveReplay, openMeter, refreshMeter, reload]);
  // A browser notification clicked (web client): open the chat it was about.
  useEffect(() => {
    const open = (event: Event) => {
      const sessionId = (event as CustomEvent<{ sessionId?: unknown }>).detail?.sessionId;
      if (typeof sessionId === "string" && sessionId) openSessionRef.current(sessionId);
    };
    window.addEventListener(WEB_NOTIFICATION_OPEN, open);
    return () => window.removeEventListener(WEB_NOTIFICATION_OPEN, open);
  }, []);
  // A notification button clicked: resolve through the in-app card's path.
  useEffect(() => {
    // Linux (notify-rust) and macOS (Notification Center) both report clicks.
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
  // Attention notifications come from the core ledger: core decides what a
  // person should know about (a worker finishing is its orchestrator's
  // business; a worker asking for approval is the person's), and the feed
  // hands over each new row once. `decide` turns it into a toast, an OS
  // banner, or nothing: nothing for the chat on screen in a focused window,
  // and a banner only while Bridge is in the background. On Linux the row's
  // approval id lets the banner answer it in place.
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
    // Newest per chat wins, like the ledger itself.
    if (decision.toast) setAttentionToasts(current => [...current.filter(existing => existing.sessionId !== sessionId), toast].slice(-TOAST_QUEUE_MAX));
    if (decision.banner) void notifyAttention(copy.headline, copy.detail, { sessionId, approvalEventId: item.approvalEventId ?? null });
    if (decision.sound) playAttentionSound(item.kind, item.severity);
  }, []);
  useAttentionFeed(showAttention);
  // Opening a chat is seeing it, on every client. Keyed on the view too: the
  // selection survives a trip to Memory or Settings, and coming back to the
  // chat is seeing what landed meanwhile. `openSession` also stamps directly,
  // for an open that changes neither.
  useEffect(() => {
    if (selectedSessionId && view === "workspace") void bridgeApi.markAttentionSeen(selectedSessionId).catch(() => undefined);
  }, [selectedSessionId, view]);
  // Everything a human may meet. Filtered once, here, because the rail, Agent Fleet
  // and default selection disagreeing about what exists is how a briefing run ends up
  // on a grid nobody can focus.
  const visibleSessions = useMemo(() => state.sessions.filter(s => !isHiddenSession(s)), [state.sessions]);
  const visibleSessionIds = useMemo(() => new Set(visibleSessions.map(s => s.id)), [visibleSessions]);
  // What is still unread: the sidebar dots and the dock badge. Keyed on the
  // visible session ids too, because archiving a chat changes the count without
  // moving the ledger, while background runs must not re-trigger unread polls.
  const sessionIdsKey = useMemo(() => visibleSessions.map(item => item.id).sort().join(","), [visibleSessions]);
  const unread = useUnreadSummary(sessionIdsKey);
  // Keyed on needsYou too: the native menu bar wakes on this event and words
  // its row from it, so a finished chat that starts waiting at the same total
  // must still be sent. The Dock just sets the same count again.
  useEffect(() => { void bridgeApi.setUnreadBadge(unread.total).catch(() => undefined); }, [unread.total, unread.needsYou]);
  // A chat on screen in a focused window never stays unread: a turn that
  // ends while you watch, or one that ended while Bridge was in the
  // background, is seen once you are looking at it. On screen is the chat
  // open in the single view, or every tile on Mission Control's stage: a tile
  // shows the conversation and takes replies, so reading it there is reading
  // the chat.
  const windowFocused = useWindowFocused();
  const [missionStage, setMissionStage] = useState<string[]>([]);
  const onScreenKey = view === "workspace" && paradigm !== "grid" ? selectedSessionId ?? "" : missionStage.join(",");
  const onScreenIds = useMemo(() => onScreenKey ? onScreenKey.split(",") : [], [onScreenKey]);
  // Mark as unread on a chat you are looking at holds it unread until it
  // leaves the screen; otherwise the stamp below would undo the click at once.
  const heldUnreadRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const held = [...heldUnreadRef.current].filter(id => onScreenIds.includes(id));
    if (held.length !== heldUnreadRef.current.size) heldUnreadRef.current = new Set(held);
  }, [onScreenIds]);
  // Core names one client to post OS banners, so a second client on the same
  // daemon does not raise a second banner for the same event.
  const bannerOwner = useBannerOwner(windowFocused);
  presenceRef.current = { focused: windowFocused, onScreen: new Set(onScreenIds), bannerOwner };
  useEffect(() => {
    if (!windowFocused) return;
    for (const id of onScreenIds) {
      if (unread.bySession[id] && !heldUnreadRef.current.has(id)) void bridgeApi.markAttentionSeen(id).catch(() => undefined);
    }
  }, [windowFocused, onScreenIds, unread]);
  // The row menu's Mark as read clears the chat's dot, so it stamps every
  // unread session in the chat's tree: a worker's request or post rolls up to
  // the chat, and opening the chat alone does not stamp it.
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
  // A refused arrange already puts core's layout back on screen.
  const arrangeSidebarChats = useCallback((params: ArrangeChatsParams) => {
    void arrangeChats(params).then(result => { if (!result.ok) setError(result.message); });
  }, []);
  const markChatUnread = useCallback((chatId: string) => {
    if (onScreenIds.includes(chatId)) heldUnreadRef.current = new Set([...heldUnreadRef.current, chatId]);
    void bridgeApi.markAttentionUnread(chatId).catch(() => undefined);
  }, [onScreenIds]);
  const { preference: modePreference, setPreference: setModePreference } = useThemePreference();
  // The chosen color themes live in the core, and any window can change them.
  useEffect(() => themes.start(), []);
  useEffect(() => { setNavOpen(false); setRecallOpen(false); setHighlightEntryId(null); }, [view, selectedSessionId]);
  // The choices of an unstarted chat only live on the single-chat empty surface
  // (workspace view, no session selected). Leaving it drops them, unless words
  // wait with them: those come back with their choices.
  const newChatOpen = !selectedSessionId && view === "workspace" && paradigm === "single";
  const savedNewChatRef = useLatest(savedNewChat);
  useLayoutEffect(() => {
    if (!newChatOpen) setNewChatDraft(null);
    else if (stateLoaded && draftsReady && !newChatDraft) setNewChatDraft(savedNewChatRef.current());
  }, [newChatOpen, newChatDraft, stateLoaded, draftsReady, savedNewChatRef]);
  useEffect(() => {
    if (view !== "memory") setMemoryDraft(null);
  }, [view]);
  // Read each time Notes opens, so a default changed in Settings is the one
  // the pickers start from.
  useEffect(() => {
    if (view !== "notes") return;
    let current = true;
    bridgeApi.getChatDefaults()
      .then(defaults => { if (current) setNotesChatDefault(defaults.application.defaults.model?.harness ?? null); })
      .catch(() => { if (current) setNotesChatDefault(null); });
    return () => { current = false; };
  }, [view]);

  // Re-applies the remembered zoom level and answers pinch gestures. The chords
  // are in the command table below; the wheel listener is ours because turning
  // off `zoomHotkeysEnabled` also removes the polyfill's own, and losing pinch
  // to fix a pinch that overshoots would be a poor trade.
  useEffect(() => installZoom(), []);
  // Theme, skin and transcript display follow the core's record, so a chat
  // (settings_change) or another window can change them while this one is open.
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
    if (place.sessionId) startHistoryRead(place.sessionId);
    setView(place.view);
    if (place.view === "personal-app") setPersonalAppId(place.appId ?? null);
    setSelectedSessionId(place.sessionId ?? undefined);
    setParadigm(place.paradigm);
  }, [startHistoryRead]);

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
  // Settings' Back row returns to the last place that was not a settings page,
  // so a hop from Archived chats to Permissions still leaves in one click.
  const leaveSettings = useCallback(() => {
    const place = navPlaces.stack.slice(0, navPlaces.index).reverse().find(entry => !SETTINGS_VIEWS.has(entry.view))
      ?? { view: "workspace" as const, sessionId: selectedSessionId ?? null, paradigm: "single" as const };
    if (place.view === "personal-app") setPersonalAppId(place.appId ?? null);
    setSelectedSessionId(place.sessionId ?? undefined);
    setParadigm(place.paradigm);
    setView(place.view);
  }, [navPlaces, selectedSessionId]);
  // An app's Home button returns to the last chat on screen before it, so a
  // hop from Notes to Usage still lands back in that chat in one click.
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
  // Logos and names of agents installed from the ACP Registry, for every place
  // that draws a harness. Read again only when the set of such harnesses
  // changes (an install or a removal), not on every availability event.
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
  // Resolve across every session, not just top-level ones: a worker can be
  // opened directly (from Agent Fleet or a blocked-approval link) so its own
  // conversation — and the approval card that lives on it — is reachable.
  const session = state.sessions.find(s => s.id === selectedSessionId && s.harness !== "shell" && !isHiddenSession(s));
  const composerOwnerRef = useRef<string>();
  composerOwnerRef.current = view === "workspace" && paradigm !== "grid" ? session?.id : undefined;
  presenceChatRef.current = view === "workspace" ? session?.id ?? null : null;
  // Selection changes before the history effect runs. Never paint the prior
  // chat under the new header, even for that first render: until the effect
  // adopts it, a chat held in the cache is drawn straight from the cache, on
  // the very commit that selects it, so a return to a chat shows no skeleton.
  const forest = loadedForest?.sessionId === session?.id
    ? loadedForest
    : session ? forestCacheRef.current.read(session.id) : undefined;
  const workspace = session?.workspaceId ? state.workspaces.find(w => w.id === session.workspaceId) : undefined;
  // The new-thread hero names the project when it can, dotted-underlined.
  const projectName = (workspace?.projectId ? state.projects.find(p => p.id === workspace.projectId)?.name : undefined) ?? workspace?.title ?? undefined;
  const hasRepo = !!workspace?.path;
  // Where a `!` command runs: the chat's own folder, named by its last part.
  const shellFolder = folderName(session?.cwd ?? workspace?.path);
  // The workspace a GitHub link could be routed into, if any — the same
  // condition that decides whether the pane is available at all.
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
  // An imported chat is history: the next message continues it in a new chat,
  // natively when the tool still has the session. Say which before the send.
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
  const [handoffCopies, setHandoffCopies] = useState<HandoffCopy[]>([]);
  const handoffCopy = handoffCopies.find(copy => copy.sessionId === session?.id);

  // The dock is a workspace possession: width, active pane, and expand state
  // belong to the tree being worked on, so direct chats key by session instead.
  const dockKey = workspace?.id ?? session?.id;
  const [dock, dispatchDock] = useDockLayout(dockKey);
  const dockRef = useRef(dock);
  dockRef.current = dock;
  const dockSheet = dockSectionWidth < DOCK_SHEET_THRESHOLD;
  // The Overview card stands in for the shut dock beside a wide conversation.
  const [overviewPreferred, setOverviewPreferred] = useOverviewPreference();
  // A callback ref, so the observer is keyed to the element itself: the
  // section unmounts and remounts on view and paradigm switches while the
  // session id stays put, and an effect keyed on the id would keep watching
  // the detached node — freezing the width and with it the sheet threshold.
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
  const dockTaskBadge = useMemo(
    () => session ? agentsBadge(session.id, visibleSessions, forest?.workerRuntimes ?? []) : { running: 0, attention: false },
    [session, forest?.workerRuntimes, visibleSessions],
  );
  // Connector inbox state, declared here because the dock descriptor below
  // reads its unread count. The rest of the glue is further down.
  const [connectorToasts, setConnectorToasts] = useState<ConnectorToast[]>([]);
  const [connectorUnread, setConnectorUnread] = useState(0);
  const [connectorFocus, setConnectorFocus] = useState<string>();
  const connectorAttention = connectorToasts.some(toast => !toast.settled);
  // The composer ring opens the Context lens over the chat it belongs to.
  // Switching chats closes it, so a stale chat's windows are never shown.
  const [contextLensFor, setContextLensFor] = useState<string | null>(null);
  useEffect(() => setContextLensFor(null), [selectedSessionId]);

  // The PRs this chat opened (or had attached), kept live after the turn ends.
  // The shelf above the composer and the Work pane in the dock say how those
  // PRs and the agent's background work are doing; neither draws in the
  // transcript.
  const listPrs = useSidebarPullRequests();
  const chatPrs = useChatPullRequests(session?.id, workspace?.id, session && listPrs[session.id]);
  // Commit, push and open-pull-request act on a top-level chat's own checkout.
  // One gate for the evidence read and the controls, so no chat shows a row
  // whose evidence was never read.
  const chatGitActions = hasRepo && !session?.parentSessionId && session?.kind !== "worker";
  const { ready: remoteReady, checkout, refresh: refreshRemote, record: recordRemote } = useRemoteBranch(session?.id, workspace?.id, workspace?.branch, chatGitActions);
  // Every chat's PRs for the chat list. The open chat's own read is fresher
  // (it refreshes on open and polls), so it wins for that one row.
  const sidebarPrs = useMemo(
    () => (session?.id && chatPrs.loaded ? { ...listPrs, [session.id]: chatPrs.prs } : listPrs),
    [listPrs, session?.id, chatPrs.loaded, chatPrs.prs],
  );
  const { owed: mergeRainOwed, settle: settleMergeRain } = useMergeRain(sidebarPrs);
  const openChatId = session?.id;
  const endMergeRain = useCallback(() => { if (openChatId) settleMergeRain(openChatId); }, [openChatId, settleMergeRain]);
  const backgroundTaskCount = useBackgroundTaskCount(session?.id);
  // What this chat's own turns changed, for the Review badge and the dock's
  // Changes count. The folder's whole uncommitted state is the fallback.
  const chatChanges = useChatChanges(session?.id, hasRepo && !!workspace);
  // The checkout's files, for `@file` suggestions and the transcript's file
  // links, shared by every chat in the same folder.
  const [fileLists] = useState(() => new WorkspaceFileCache(id => bridgeApi.listWorkspaceFiles(id)));
  const filesFolder = hasRepo ? chatFolder(session, workspace) : undefined;
  const workspaceFiles = useWorkspaceFiles(fileLists, filesFolder, session?.id);
  useEffect(() => { fileLists.sync(state.sessions, state.workspaces); }, [fileLists, state.sessions, state.workspaces]);
  useEffect(() => bridgeApi.onBackendAttached(() => fileLists.expire()), [fileLists]);
  const gitSignal = workspace && `${workspace.branch ?? ""}:${workspace.dirtyFiles}`;
  const turnSignal = chatChanges.result && `${chatChanges.result.turns}:${chatChanges.result.changes?.totalFiles ?? chatChanges.result.changes?.files.length ?? 0}`;
  useEffect(() => {
    if (filesFolder === undefined) return;
    if (gitSignal !== undefined) fileLists.observe(filesFolder, `git:${workspace?.id}`, gitSignal);
    if (turnSignal !== undefined) fileLists.observe(filesFolder, `chat:${session?.id}`, turnSignal);
  }, [fileLists, filesFolder, workspace?.id, gitSignal, session?.id, turnSignal]);
  const review = workspace ? reviewBadge(chatChanges.result, chatChanges.loaded, workspace) : null;
  // The same count, for the cut-off warning's Review action. Kept stable so
  // the memoized transcript does not redraw on every poll.
  const reviewScope = review?.scope;
  const reviewFiles = review?.files;
  const cutOffReview = useMemo(() => reviewScope && reviewFiles ? { scope: reviewScope, files: reviewFiles } : undefined, [reviewScope, reviewFiles]);
  const dockPanes: DockPaneDescriptor[] = [
    // First in the strip, always available: a chat's PRs and background work
    // need no repository of their own to be listed.
    { id: "work", label: "Work", icon: ListChecks, available: true, badge: (chatPrs.prs.length + backgroundTaskCount) || undefined, alert: chatPrs.prs.some(pr => ["failing", "conflicts"].includes(chatPrStatus(pr).phase)) || undefined },
    { id: "changes", label: "Changes", icon: FileCode2, available: hasRepo && !!workspace, unavailableReason: "Changes needs a repository. This chat has no worktree to diff.", badge: review?.files || undefined },
    { id: "code", label: "Files", icon: FolderTree, available: hasRepo && !!workspace, unavailableReason: "Files needs a repository. This chat has no worktree to read files from." },
    { id: "terminal", label: "Terminal", icon: APP_GLYPHS.terminals, available: hasRepo && !!workspace, unavailableReason: "The terminal needs a repository. This chat has no worktree to run a shell in.", badge: terminalActivity?.running || undefined, alert: terminalActivity?.attention || undefined },
    // One browser: your own pages.
    { id: "browser", label: "Browser", icon: Monitor, available: true },
    { id: "device", label: "Device", icon: Smartphone, available: true },
    { id: "page", label: "Page", icon: APP_GLYPHS.notes, available: true },
    { id: "transcript", label: "Transcript", icon: Braces, available: true },
    { id: "tasks", label: "Agents", icon: Activity, available: true, badge: dockTaskBadge.running || undefined, alert: dockTaskBadge.attention || undefined },
    { id: "github", label: "GitHub", icon: APP_GLYPHS.pulls, available: hasRepo && !!workspace, unavailableReason: "GitHub needs a repository. This chat has no worktree with a remote." },
    // Always available: an inbox is about an account, not a repository, so
    // gating it on a worktree would hide it exactly where a direct chat is.
    ...(INBOX_PANE_ENABLED ? [{ id: "inbox" as const, label: "Inbox", icon: Inbox, available: true, badge: connectorUnread || undefined, alert: connectorAttention || undefined }] : []),
  ];
  // The strip shows what this chat uses; the rest waits behind the + menu.
  const [addedDockPanes, addDockPane] = useAddedPanes(session?.id);
  const dockStrip = splitDockPanes(dockPanes, { active: dock.pane, added: addedDockPanes, visited: dock.visited });
  // A dock persisted on the Inbox would otherwise open onto an empty pane.
  useEffect(() => {
    if (!INBOX_PANE_ENABLED && dock.open && dock.pane === "inbox") dispatchDock({ type: "open-pane", pane: "transcript" });
  }, [dock.open, dock.pane, dispatchDock]);
  // The note this chat writes, beside it (A15). A change names the chat that
  // made it, so the page opens for the chat on screen and waits in its tab for
  // any other.
  const [chatPage, setChatPage] = useChatPage(session?.id);
  const [askForPage] = useState(pageRequests);
  const showChatPage = useCallback((page: string) => {
    if (session?.id) askForPage(session.id);
    setChatPage(page);
  }, [askForPage, session?.id, setChatPage]);
  const chatOnScreen = !!session && view === "workspace" && paradigm !== "grid";
  const [mayOpenPage] = useState(pageOpenings);
  useEffect(() => watchLinkCards(), []);
  const pageHost = useLatest({ chat: chatOnScreen ? session?.id : undefined, mayOpen: !fullscreen && !dockSheet, turn: session?.activeTurnId ?? null, browsing: dock.open && dock.pane === "browser", dispatchDock });
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void bridgeApi.onNotesPageChanged(async ({ pageId, actor }) => {
      const chat = chatOfActor(actor);
      if (!chat) return;
      const newest = askForPage(chat);
      // A row is shown in its database, not as a page of its own.
      const page = pageId === readChatPage(chat) ? pageId : await bridgeApi.readNotePage(pageId).then(read => read.databaseId ?? pageId, () => pageId);
      if (!alive || !newest()) return;
      const { chat: shown, mayOpen, turn, browsing, dispatchDock: dispatch } = pageHost.current;
      const inPane = chat === shown && !!document.activeElement?.closest("[data-page-pane]");
      // The page the person is working in is not swapped under them.
      if (!inPane || !readChatPage(chat)) rememberChatPage(chat, page);
      addPaneToChat(chat, "page");
      // A browser tab is its own webview: typing in it leaves this document
      // with no focus rather than an element inside the dock.
      if (chat !== shown || !mayOpen || document.activeElement?.closest("aside[aria-label='Dock']") || (browsing && !document.hasFocus())) return;
      if (mayOpenPage(chat, turn, page)) dispatch({ type: "open-pane", pane: "page" });
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; unlisten?.(); };
  }, [pageHost, mayOpenPage, askForPage]);
  const dockExpandedVisible = dock.open && dock.expanded && !fullscreen;
  // The overview card floats over the conversation, whose scroll runs under it.
  const overviewShown = overviewPreferred && !dock.open && !dockSheet && !fullscreen;

  // Cross-pane intents. Quoting names what a message is about instead of
  // describing it; revealing hands a file from the diff to the editor. The
  // nonce distinguishes "open it again" from a re-render.
  const [codeReveal, setCodeReveal] = useState<{ path: string; line?: number; nonce: number }>();
  const revealNonce = useRef(0);
  // The intent names a path in one worktree; a remounted CodePanel in another
  // workspace resets its nonce guard and would honour it against the wrong
  // tree. Changing workspaces retires the request.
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
  // A follow-up a visual proposed: it lands in the composer for the reader to
  // edit or send. Nothing a view asks for is ever sent on its own.
  const followUpToComposer = useCallback((text: string) => {
    setComposer(current => current.trim() ? `${current.trimEnd()}\n${text}` : text);
    composerRef.current?.focus();
  }, [setComposer]);
  // Continue a chat Bridge closed mid-turn: a note lands in the composer and
  // waits for Send. A draft already there is kept; the note joins it below.
  const continueToComposer = useCallback(() => {
    setComposer(current => appendContinuation(current));
    composerRef.current?.focus();
  }, [setComposer]);
  // Reply on an earlier agent message: the composer answers that message
  // next. One target per chat, so a second Reply replaces the first. Nothing
  // is sent until the user presses Send.
  const replyToComposer = useCallback((item: ConversationItem) => {
    const target = replyTargetFor(item);
    if (!target) return;
    setReplyTo(current => addReplyTarget(current ?? [], target));
    composerRef.current?.focus();
  }, []);
  // Text selected in the transcript joins the list after what is there. Past
  // the total limit it adds nothing and says so; the earlier ones stay.
  const replyToRef = useLatest(replyTo);
  const citeToComposer = useCallback((target: ReplyTarget) => {
    const current = replyToRef.current ?? [];
    if (replyTargetFits(current, target)) setReplyTo(addReplyTarget(current, target));
    else setReplyNotice(`One message can quote up to ${REPLY_TOTAL_LIMIT.toLocaleString("en-US")} characters. Remove a passage to cite another.`);
    composerRef.current?.focus();
  }, [replyToRef]);
  // Stable for the transcript's memoized rows: a reply card in a user bubble
  // jumps back to the message it answers through this.
  const revealEntryRef = useRef<(entryId: string) => void>(() => {});
  revealEntryRef.current = revealEntryInConversation;
  const revealConversationEntry = useCallback((entryId: string) => revealEntryRef.current(entryId), []);
  function revealEntryInConversation(entryId: string) {
    // The conversation sits beside the dock, so reveal scrolls and highlights
    // rather than navigates — the same jump recall search uses. An expanded
    // pane steps aside first: scrollIntoView on a hidden column is a no-op.
    if (dockRef.current.expanded) dispatchDock({ type: "toggle-expanded" });
    setHighlightEntryId(entryId);
    requestAnimationFrame(() => {
      document.getElementById(`forest-entry-${entryId}`)?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
    });
    // The highlight is a pointer, not a state: it fades once it has done its
    // job, instead of marking the entry until the next navigation.
    window.setTimeout(() => {
      setHighlightEntryId(current => current === entryId ? null : current);
    }, 3000);
  }
  // A shell block's Run: the dock shows the terminal and its active shell
  // takes the command. Stable per workspace so code blocks don't re-render.
  const runWorkspaceId = hasRepo ? workspace?.id : undefined;
  const runInTerminal = useCallback((command: string) => {
    if (!runWorkspaceId) return Promise.reject(new Error("This chat has no terminal."));
    dispatchDock({ type: "open-pane", pane: "terminal" });
    return requestTerminalRun(runWorkspaceId, command);
  }, [runWorkspaceId, dispatchDock]);
  // A turn's changes card hands off to the Changes pane, where the header's
  // Review goes too. Stable so a settled turn's card does not redraw.
  const reviewTurnChanges = useCallback(() => dispatchDock({ type: "open-pane", pane: "changes" }), [dispatchDock]);
  function openFileInDock(path: string, line?: number) {
    revealNonce.current += 1;
    setCodeReveal({ path, line, nonce: revealNonce.current });
    dispatchDock({ type: "open-pane", pane: "code" });
  }
  // An agent is watched in the Agents pane, with its chat open. The dock goes
  // there on its own when the orchestrator starts one, and from the
  // transcript's pointer row; closing the dock is how the person says no.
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
  // A fan-out card's opener: the pane on its lineage, not on whichever
  // agent's chat it last showed.
  const showAgentsInDock = useCallback(() => {
    agentFocusNonce.current += 1;
    setAgentFocus({ sessionId: null, nonce: agentFocusNonce.current });
    dispatchDock({ type: "open-pane", pane: "tasks" });
  }, [dispatchDock]);

  // ── GitHub surface glue ────────────────────────────────────────────────────
  // Deep links into the GitHub dock pane (CI toasts, GitHub links clicked
  // anywhere in the app), the CI-finished notification stack, and
  // jump-to-diff from a review comment.
  const githubIntentNonce = useRef(0);
  const [githubIntent, setGithubIntent] = useState<{ view: GithubLinkView; nonce: number }>();
  const [githubToasts, setGithubToasts] = useState<CiToast[]>([]);
  const [reviewToasts, setReviewToasts] = useState<ReviewToast[]>([]);
  // A background import ended: say so wherever the person is in Bridge, and
  // with a system notification when Bridge is in the background.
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
  // Trails: the list feeds the sidebar badge and a chat's trail chip; the
  // Trails view shows one trail when `trailId` is set.
  const [trailSummaries, setTrailSummaries] = useState<TrailSummary[]>([]);
  const [trailSuggestions, setTrailSuggestions] = useState<TrailSuggestion[]>([]);
  // What grouping the sidebar by trail would make, offered once.
  const [trailOffer, setTrailOffer] = useState<TrailGroupingPreview>();
  const [trailId, setTrailId] = useState<string | null>(null);
  const [linkedTheme, setLinkedTheme] = useState<LinkedTheme | null>(null);
  const [handoffArrival, setHandoffArrival] = useState<HandoffArrival | null>(null);
  const [trailToasts, setTrailToasts] = useState<TrailToast[]>([]);
  // A chat (its menu) or a note (its page's menu) on its way onto a trail.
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

  // A shelf click names the PR to open the Work pane on.
  const [workFocus, setWorkFocus] = useState<WorkFocus>();
  const workFocusNonce = useRef(0);
  useEffect(() => setWorkFocus(undefined), [session?.id]);
  const showWorkInDock = useCallback((number?: number) => {
    workFocusNonce.current += 1;
    setWorkFocus({ number, nonce: workFocusNonce.current });
    dispatchDock({ type: "open-pane", pane: "work" });
  }, [dispatchDock]);
  const draftPullRequestFix = useCallback((pr: SessionPullRequest) => followUpToComposer(fixPrompt(pr)), [followUpToComposer]);

  // Which repository a workspace is on is read when the link is clicked and
  // again when the reader confirms the inline destination. The pane resolves
  // the repository itself, server-side and at call time, from the workspace's
  // remote — so an identity remembered across either pause could route the
  // same number into a different repository and expose its write actions.
  const githubWorkspaceIdRef = useRef(githubWorkspaceId);
  githubWorkspaceIdRef.current = githubWorkspaceId;
  const resolveGithubRepository = useCallback(async (id: string): Promise<GithubRepository | null> => {
    try {
      const status = await bridgeApi.githubStatus(id);
      return status.availability.status === "available" ? status.repository ?? null : null;
    } catch {
      // No `gh`, signed out, no remote: nothing to route into.
      return null;
    }
  }, []);

  // A GitHub link the pane can render belongs in the pane, not in the OS
  // browser. Anything else — another repository, a view the pane does not
  // have, a chat with no worktree — is declined here and leaves the app
  // exactly as it did before.
  // A GitHub link the pane could render is a question, not a decision: the
  // reader is asked where to open it. Only a link with somewhere to go inline
  // is worth asking about — another repository, a view the pane does not have,
  // a chat with no worktree — those have one destination, so they take it
  // silently and leave, exactly as they did before any of this.
  const [githubLinkChoice, setGithubLinkChoice] = useState<{ url: string; link: GithubLink; workspaceId: string }>();
  const routeGithubLink = useCallback(async (url: string): Promise<boolean> => {
    const link = parseGithubLink(url);
    if (!link || !githubWorkspaceId) return false;
    const repository = await resolveGithubRepository(githubWorkspaceId);
    // Resolving can take a `gh` round-trip, and the reader may have moved on
    // in the meantime; a pane intent aimed at the workspace they left would
    // open the wrong repository's PR under the same number.
    if (githubWorkspaceIdRef.current !== githubWorkspaceId) return false;
    if (!githubLinkMatchesRepository(link, repository)) return false;
    // Taken: the question is now on screen, so nothing may open behind it.
    setGithubLinkChoice({ url, link, workspaceId: githubWorkspaceId });
    return true;
  }, [githubWorkspaceId, resolveGithubRepository]);

  const openGithubLinkInline = useCallback(async (choice: { url: string; link: GithubLink; workspaceId: string }): Promise<void> => {
    setGithubLinkChoice(undefined);

    const repository = githubWorkspaceIdRef.current === choice.workspaceId
      ? await resolveGithubRepository(choice.workspaceId)
      : null;
    if (
      githubWorkspaceIdRef.current !== choice.workspaceId
      || !githubLinkMatchesRepository(choice.link, repository)
    ) {
      // The link no longer has an inline destination. Preserve the click by
      // taking the same system-browser fallback as a route declined up front.
      await openInSystemBrowser(choice.url);
      return;
    }
    openGithubPane(choice.link.view);
  }, [openGithubPane, resolveGithubRepository]);

  // A page the chat's Browser pane was asked to show, until the pane takes it.
  const [browserRequest, setBrowserRequest] = useState<{ sessionId: string; page: { url: string } }>();
  const takeBrowserRequest = useCallback(() => setBrowserRequest(undefined), []);
  // Where the link menu can show a link inside Bridge. Both panes are in the
  // chat's dock, so without one on screen there is nowhere.
  const linkSessionId = chatOnScreen && !fullscreen ? session?.id : undefined;
  const bridgeLinkTarget = useCallback((url: string): BridgeLinkTarget | undefined | Promise<BridgeLinkTarget> => {
    if (!linkSessionId) return undefined;
    const browser: BridgeLinkTarget = {
      leads: isLocalUrl(url),
      open: () => {
        setBrowserRequest({ sessionId: linkSessionId, page: { url } });
        dispatchDock({ type: "open-pane", pane: "browser" });
      },
    };
    const link = parseGithubLink(url);
    if (!link || !githubWorkspaceId) return browser;
    return resolveGithubRepository(githubWorkspaceId).then(repository => githubLinkMatchesRepository(link, repository)
      ? { leads: true, open: () => void openGithubLinkInline({ url, link, workspaceId: githubWorkspaceId }) }
      : browser);
  }, [linkSessionId, githubWorkspaceId, resolveGithubRepository, openGithubLinkInline, dispatchDock]);

  const openInNotes = useCallback((id: string) => {
    setView("notes");
    setNoteOpenRequest(current => ({ id, nonce: (current?.nonce ?? 0) + 1 }));
  }, []);
  const routeInternalLink = useCallback((url: string, click?: LinkClick): boolean | Promise<boolean> => {
    // A shared Bridge page opens in Notes: the page itself when this Mac
    // has it, otherwise the reader.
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
    // A note named in the chat opens beside it; with Command, in Notes.
    if (chatOnScreen && click && !click.command && click.anchor.closest("[data-conversation-content], [data-approval-dock]")) {
      showChatPage(noteId);
      addDockPane("page");
      dispatchDock({ type: "open-pane", pane: "page" });
    } else openInNotes(noteId);
    return true;
  }, [routeGithubLink, chatOnScreen, showChatPage, addDockPane, dispatchDock, openInNotes]);

  useEffect(() => {
    setInternalLinkRouter(routeInternalLink);
    return () => setInternalLinkRouter(undefined);
  }, [routeInternalLink]);

  // A `bridge://a/` link clicked inside a browser tab: the shell keeps the
  // tab where it was and hands the link here, to open in Notes.
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void bridgeApi.onBrowserArtifactLink(url => { if (parseArtifactLink(url)) routeInternalLink(url); })
      .then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; unlisten?.(); };
  }, [routeInternalLink]);

  const [bridgeAccount, setBridgeAccount] = useState<AccountStatus>();
  // Which web links are shared Bridge pages depends on this build's pages
  // host, which the account status names. Notes reads them only for someone
  // signed in, so signed out they stay web links: a public link still opens
  // in the browser instead of failing in Notes.
  useEffect(() => {
    let live = true;
    let stop: (() => void) | undefined;
    // The latest read wins: a hint can arrive while an older read is in flight.
    let ticket = 0;
    const read = () => {
      const mine = ++ticket;
      void bridgeApi.accountStatus().then(
        status => {
          if (!live || mine !== ticket) return;
          setBridgeAccount(status);
          setPagesOrigin(status.state === "signed_in" ? status.pagesOrigin : null);
        },
        cause => { console.warn("[bridge] accountStatus refresh failed", cause); },
      );
    };
    // Read once the hint is wired, so a change between the two is not missed.
    void bridgeApi.onAccountChanged(read).then(
      unlisten => { if (live) stop = unlisten; else unlisten(); },
      () => undefined,
    ).finally(() => { if (live) read(); });
    return () => { live = false; stop?.(); };
  }, []);

  /** Open a PR of any workspace in the GitHub pane: land in one of that
   *  workspace's chats first so the pane reads the right repo. */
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

  // A review job drafted, posted or failed: say so wherever the person is in
  // Bridge, and with a system notification when Bridge is in the background.
  // Only a change of status counts (see `reviewNotice`).
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    const seen = new Map<string, ReviewJob["status"]>();
    void bridgeApi.onReviewJobUpdated(({ job }) => {
      if (!active) return;
      const notice = reviewNotice(seen.get(job.id), job);
      seen.set(job.id, job.status);
      if (!notice) return;
      // A notice only comes on a change of status, so the same one again (a
      // second failed post) is new news: it replaces the old card and
      // restarts its timer.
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
      // The poller dedups per terminal check set; this guard only keeps a
      // re-delivered payload from stacking the same card twice.
      setGithubToasts(current => current.some(item => item.key === key) ? current : [...current.slice(-3), { key, payload }]);
    }).then(unlisten => { if (active) off = unlisten; else unlisten(); });
    return () => { active = false; off?.(); };
  }, []);

  // ── Trails glue ─────────────────────────────────────────────────────────────
  const refreshTrails = useCallback(() => {
    bridgeApi.listTrails(true).then(result => {
      setTrailSummaries(result.trails);
      setTrailSuggestions(result.suggestions ?? []);
    }).catch(() => undefined);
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
        const fresh = trailToastsFor(payload.added)
          .filter(toast => !current.some(item => item.key === toast.key));
        return [...current, ...fresh].slice(-6);
      });
    }).then(unlisten => { if (active) off = unlisten; else unlisten(); });
    return () => { active = false; off?.(); };
  }, [refreshTrails]);

  useEffect(() => {
    let active = true;
    const wanted = readChatView().groupBy === "trail";
    const offerable = !wanted && !trailHintSeen();
    void bridgeApi.getTrailGrouping(offerable).then(async result => {
      if (!active) return;
      // The sidebar's saved view is the person's choice. A daemon with a fresh
      // data folder has not heard it yet, and one left on would go on reading
      // chats for a sidebar that shows nothing of it.
      if (wanted !== result.enabled) {
        await bridgeApi.setTrailGrouping(wanted);
        if (active) refreshTrails();
      }
      if (active && offerable && result.preview && result.preview.trails >= TRAIL_HINT_MIN) setTrailOffer(result.preview);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [refreshTrails]);

  /** Undo a trail. Its page, when open, goes back to the list first: the trail
   *  is gone by the time the page would read it again. */
  const ungroupTrail = useCallback((id: string) => {
    setTrailId(current => current === id ? null : current);
    return bridgeApi.dissolveTrail(id);
  }, []);

  const trailGrouping = useMemo<SidebarTrailGrouping>(() => {
    // Also after a failure: what was changed here ahead of the answer comes back.
    const act = (work: Promise<unknown>) => void work.catch(error => setError(errorMessage(error))).then(refreshTrails);
    const offerDone = () => { rememberTrailHint(); setTrailOffer(undefined); };
    return {
      suggestions: trailSuggestions,
      offer: trailOffer,
      onOfferDone: offerDone,
      onChoose: enabled => { offerDone(); act(bridgeApi.setTrailGrouping(enabled)); },
      onAnswer: (sessionId, accept) => {
        setTrailSuggestions(current => current.filter(question => question.sessionId !== sessionId));
        act(bridgeApi.answerTrailSuggestion(sessionId, accept));
      },
      onArchive: id => act(bridgeApi.updateTrail(id, { archived: true })),
      onUngroup: id => act(ungroupTrail(id)),
      onTakeOff: (id, sessionId) => act(bridgeApi.removeTrailMember(id, { kind: "session", ref: sessionId })),
      onAddTo: chat => setAddToTrail({ member: { kind: "session", ref: chat.id }, title: chatName(chat), workspaceId: chat.workspaceId ?? null }),
    };
  }, [trailSuggestions, trailOffer, refreshTrails, ungroupTrail]);

  function openTrail(id: string | null) {
    setTrailId(id);
    setView("trails");
  }

  // ── Connector surface glue ─────────────────────────────────────────────────
  // Inbound connector notifications and the deep link from a toast into the
  // Inbox dock pane. The stack is reduced by `connectorSurface.reduceToasts`,
  // which upgrades a toast in place when its card lands rather than stacking a
  // second card for the same message.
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
    // The authoritative unread count, read here rather than only inside the
    // pane. The pane mounts lazily — it does not exist until the dock has shown
    // it once — and arrival events are transient and never replayed, so a launch
    // with unresolved items from a previous session showed neither a badge nor a
    // toast until the user happened to open Inbox.
    const hydrate = () => {
      void bridgeApi.connectorInbox().then(inbox => {
        if (active) setConnectorUnread(inbox.unreadCount);
      }).catch(() => undefined);
    };
    hydrate();
    track(bridgeApi.onConnectorInboxChanged(() => { if (active) hydrate(); }));
    return () => { active = false; for (const stop of stops) stop(); };
  }, []);

  // ── App update notification ────────────────────────────────────────────────
  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo>();
  // A dismissed notice leaves the update in the sidebar's last row. One the
  // person asks for from there is drawn first, where the tray never folds it.
  const [updateChoice, setUpdateChoice] = useState<{ key: string; notice: "dismissed" | "recalled" }>();
  const updateNotice = availableUpdate && updateChoice?.key === updateKey(availableUpdate) ? updateChoice.notice : "new";
  const offerUpdate = useCallback((update: UpdateInfo | undefined) => {
    setUpdateChoice(undefined);
    setAvailableUpdate(update);
  }, []);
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

  // The fallback hint is a pointer, not a state — it fades on its own.
  useEffect(() => {
    if (!githubJumpHint) return;
    const timer = window.setTimeout(() => setGithubJumpHint(undefined), 8000);
    return () => window.clearTimeout(timer);
  }, [githubJumpHint]);

  /** Jump-to-diff from a review comment: open the editor at the commented
   * file/line. When the PR head branch is not what this workspace has checked
   * out, the file still opens (read it, don't edit it) with a hint saying so. */
  /** Pulls has no chat of its own: open the newest chat in the comment's
   * workspace and jump there, or start one when the workspace has none. */
  function jumpFromPulls(workspaceId: string, path: string, line: number | undefined, headBranch: string) {
    const chat = topSessions
      .filter(candidate => candidate.workspaceId === workspaceId)
      .sort((a, b) => Date.parse(b.startedAt ?? "") - Date.parse(a.startedAt ?? ""))[0];
    setPendingPullsJump({ workspaceId, path, line, headBranch });
    if (chat) {
      openSession(chat.id);
      return;
    }
    // No chat yet: open a draft there. The jump waits for the first message
    // to create the chat, then opens the file in it.
    void startChatInWorkspace(workspaceId);
    setGithubJumpHint(`Send a first message and ${path} opens in this chat.`);
  }

  function jumpToReviewComment(path: string, line: number | undefined, headBranch: string) {
    openFileInDock(path, line);
    setGithubJumpHint(jumpFallbackHint(workspace?.branch ?? null, headBranch) ?? undefined);
  }
  // A focused worker is watchable, its approvals are resolvable, and it can be
  // steered — the composer says "steer", not "message", because the worker still
  // answers to the objective its orchestrator gave it.
  const isWorkerView = isWorkerSession(session);
  const workerRuntime = useMemo(
    () => forest?.workerRuntimes.find(runtime => runtime.sessionId === session?.id),
    [forest?.workerRuntimes, session?.id],
  );
  // The three durable facts the backend gate reads, mirrored so the composer is
  // not offered for a steer that is going to be refused.
  const workerSteerable = isWorkerView
    && workerRuntime?.resultStatus !== "reported"
    && workerRuntime?.lifecycleState !== "checkpointing"
    && liveStatuses.includes(session?.status ?? "stopped");
  const sessionConnected = !!session && !session.endedAt && liveStatuses.includes(session.status);
  const asideSession = useMemo(() => {
    if (!asideLifecycle || asideLifecycle.sourceSessionId !== session?.id) return undefined;
    return state.sessions.find(candidate => candidate.id === asideLifecycle.sessionId);
  }, [asideLifecycle, session?.id, state.sessions]);
  // A side chat may run in a worktree of its own.
  const asideWorkspace = asideSession && state.workspaces.find(item => item.id === asideSession.workspaceId);
  const asideFolder = hasRepo ? chatFolder(asideSession, asideWorkspace) : undefined;
  const asideFiles = useWorkspaceFiles(fileLists, asideFolder, asideSession?.id);
  const freshenAsideFiles = useCallback(() => {
    if (asideFolder !== undefined && asideSession?.id) fileLists.freshen(asideFolder, asideSession.id, MENTION_MAX_AGE_MS);
  }, [fileLists, asideFolder, asideSession?.id]);
  // Git and change counts are polled for the open chat alone, so a side chat's
  // own turns say when its files may have moved.
  useEffect(() => {
    if (asideFolder !== undefined && asideSession?.id) fileLists.observe(asideFolder, `turn:${asideSession.id}`, asideSession.activeTurnId ?? "");
  }, [fileLists, asideFolder, asideSession?.id, asideSession?.activeTurnId]);
  const asidePending = useMemo(
    () => pending.filter(item => item.sessionId === asideLifecycle?.sessionId),
    [pending, asideLifecycle?.sessionId],
  );
  const storageSession = useMemo(() => storageChatId ? state.sessions.find(candidate => candidate.id === storageChatId) : undefined, [storageChatId, state.sessions]);
  const storagePending = useMemo(() => pending.filter(item => item.sessionId === storageChatId), [pending, storageChatId]);
  const notesSession = useMemo(() => notesChatId ? state.sessions.find(candidate => candidate.id === notesChatId) : undefined, [notesChatId, state.sessions]);
  const pendingForSession = useMemo(() => pending.filter(p => p.sessionId === session?.id), [pending, session?.id]);
  // Props for the open chat's transcript. Composer text lives in this
  // component, so every keystroke renders it; one new function or array among
  // these props was enough to re-render and re-reduce the whole transcript.
  const conversationOpenSession = useStableCallback(openSession);
  const conversationOpenAgent = useStableCallback(showAgentInDock);
  const conversationOpenFile = useStableCallback(openFileInDock);
  const conversationRetryCompaction = useStableCallback(() => session ? retryCompaction(session.id) : Promise.resolve());
  const conversationAskAside = useStableCallback((quoted: string) => {
    // Selecting transcript prose and asking aside: the same side-chat
    // contract as /btw, with the excerpt quoted as the side chat's first
    // message.
    if (session) void openSideChat(quoted, session.id).catch(() => undefined);
  });
  const conversationForkSession = useStableCallback((snapshotSessionId: string, entryId: string) => {
    setForkError(null);
    setForkDraft({ sessionId: snapshotSessionId, entryId });
  });
  const conversationRewindEntry = useStableCallback((snapshotSessionId: string, entryId: string) => {
    // Naming the entry id here told the reader nothing: it is a uuid.
    // Describe the effect instead.
    if (window.confirm("Rewind to this message? Everything after it becomes inactive. Your history is kept and no files are changed.")) {
      void rewindSessionEntry(snapshotSessionId, entryId);
    }
  });
  // The forest is re-read on a timer; key on the ids so an unchanged set of
  // leaves stays the same array.
  const leafKey = forest ? forest.leaves.map(entry => entry.id).join("\n") : undefined;
  const leafEntryIds = useMemo(() => leafKey === undefined ? undefined : leafKey ? leafKey.split("\n") : [], [leafKey]);
  const openMemoryView = useCallback(() => setView("memory"), []);
  const memoryUsedChip = useMemo(() => <MemoryUsedChip audit={packetAudit} onOpenMemory={openMemoryView} />, [packetAudit, openMemoryView]);
  // Chats with a send on its way: the sidebar's Running group counts them as
  // a turn in flight, as `turnActive` below does for the open chat.
  const sendingChatIds = useMemo(() => new Set(pending.map(item => item.sessionId)), [pending]);
  const sidebarDigest = useCallback((events: readonly AgentEvent[]) => runningDigest(topSessions, sendingChatIds, events), [topSessions, sendingChatIds]);
  const conversationStarted = useMemo(() => {
    if (!session) return false;
    if (session.activeTurnId || session.status === "working") return true;
    if (pendingForSession.length > 0) return true;
    const durable = forest?.entries?.length ? projectSessionConversationCached(forest.entries, forest.head?.activeEntryId ?? null) : [];
    return durable.some(item => item.type === "message" && item.role === "user");
  }, [forest, pendingForSession.length, session]);
  // Three signals, oldest to newest: the provider acknowledged a turn, Bridge
  // delivered one and marked the session working, or the send is still on its
  // way. The middle one is what covers a provider that takes its time between
  // receiving a message and starting on it.
  const turnActive = !!session?.activeTurnId || session?.status === "working" || pendingForSession.length > 0;
  // Agents still running under each chat. The sidebar reads the whole map; the
  // composer reads this chat's slice to stay stoppable after the turn ends.
  const liveAgents = useMemo(() => liveAgentSessions(visibleSessions), [visibleSessions]);
  const subagents = useMemo(() => importedSubagents(visibleSessions), [visibleSessions]);
  const chatAgents = useMemo(() => (session ? liveAgents.get(session.id) ?? [] : []), [liveAgents, session]);
  useAgentSpawns(session?.id, chatAgents, showAgentInDock);
  const [worktreeOn, setWorktreeOn] = useState(false);
  const [welcomeWorkspaceId, setWelcomeWorkspaceId] = useState<string | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  /** The speed picked on the new-chat screen, applied to the chat it creates. */
  const [draftSpeed, setDraftSpeed] = useState<string | null>(null);
  // The harness/model the last new chat was confirmed on. Read once at mount and
  // updated through `rememberDraftChoice`, so a new chat paints the real model
  // before provider catalogs finish discovering instead of a fallback guess.
  const [lastDraftChoice, setLastDraftChoice] = useState<LastDraftModel | null>(() => readLastDraftModel());
  const lastDraftChoiceRef = useRef(lastDraftChoice);
  lastDraftChoiceRef.current = lastDraftChoice;
  const rememberDraftChoice = useCallback((harness: Harness, model: string | null, label?: string | null) => {
    const previous = lastDraftChoiceRef.current;
    const next: LastDraftModel = {
      harness,
      model,
      // Keep the remembered label while the model is unchanged: a catalog that
      // has not loaded yet must not erase the name the pill is showing.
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
  // The same project with nothing chosen: what the model picker resets to.
  const homeSettings = useResolvedChatDraft(session ? session.workspaceId ?? null : resolvedWelcomeWorkspaceId, NO_OVERRIDES, adaptersReady && view === "workspace").settings;
  // Boot the Claude harness, or an ACP agent the person chose to warm, while
  // the first message is typed. The draft's own overrides decide eligibility
  // before the host answers, so a switch to another harness, Auto mode, a
  // worktree or an agent cancels at once.
  const warmStart = useWarmStart();
  const prewarmOverrides = newChatDraft?.overrides ?? {};
  const prewarmTarget = prewarmOverrides.target ?? draftSettings.settings?.target;
  const prewarmHarness = prewarmOverrides.model?.harness ?? draftSettings.settings?.model.harness;
  const prewarmRequest: ChatPrewarmRequest | null | undefined = !draftSettings.settings || !prewarmHarness ? undefined
    : !mayWarmStart(prewarmHarness, warmStart.choices)
      || prewarmTarget?.kind === "agent"
      || (prewarmOverrides.createWorktree ?? draftSettings.settings.createWorktree)
      || newChatDraft?.autoMode || newChatDraft?.incognito || newChatDraft?.cloud || newChatDraft?.carryFromSessionId || newChatDraft?.trailCarry ? null
    : {
      workspaceId: resolvedWelcomeWorkspaceId,
      overrides: prewarmOverrides,
      expectedRevision: draftSettings.settings.revision,
      ...(newChatDraft?.toolSelection ? { toolSelection: newChatDraft.toolSelection } : {}),
      ...(draftSpeed ? { speed: draftSpeed } : {}),
    };
  const draftOpen = adaptersReady && !selectedSessionId && view === "workspace" && paradigm === "single";
  const chatPrewarm = useChatPrewarm(draftOpen, prewarmRequest);
  const [chatWarmup] = useState(() => createChatWarmup());
  // The first new chat on an ACP agent asks once whether to warm it. Closing
  // the dialog saves nothing and keeps it closed until the app restarts.
  const [warmStartDismissed, setWarmStartDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const askWarmStart = draftOpen && asksBeforeWarmStart(prewarmHarness) && warmStart.choices !== undefined
    && warmStart.choices[prewarmHarness] === undefined && !warmStartDismissed.has(prewarmHarness) ? prewarmHarness : undefined;
  const askWarmStartName = askWarmStart ? adapters.find(adapter => adapter.id === askWarmStart)?.label ?? registryAgentName(askWarmStart) ?? askWarmStart : "";
  // Asked on the new-chat screen, once it is known that the warm-start question isn't coming.
  const bridgeCommand = useBridgeCommandQuestion(draftOpen && !draftSettings.loading && warmStart.choices !== undefined && !askWarmStart && !newProjectOpen);
  const folderTrust = useFolderTrust(
    draftOpen && prewarmHarness === "claude" ? resolvedWelcomeWorkspaceId : null,
    (prewarmOverrides.model ?? draftSettings.settings?.model)?.account,
  );
  // Every settled resolution is what the next new chat should start on, and it
  // carries the catalog label the pill can show before discovery lands.
  const resolvedDraftHarness = draftSettings.settings?.model.harness as Harness | undefined;
  const resolvedDraftModel = draftSettings.settings?.model.model ?? null;
  useEffect(() => {
    if (!resolvedDraftHarness) return;
    // A draft carrying an explicit pick is a one-off override, not a default:
    // remembering it would make the next chat promise a model the host will not
    // create. Only the host's own answer predicts the next answer.
    if (newChatDraft?.overrides?.model) return;
    rememberDraftChoice(resolvedDraftHarness, resolvedDraftModel, catalogLabelFor(resolvedDraftHarness, resolvedDraftModel));
  }, [resolvedDraftHarness, resolvedDraftModel, catalogLabelFor, rememberDraftChoice, newChatDraft?.overrides?.model]);
  // What the Welcome pill paints before the host answers: the last confirmed
  // choice, with the label it was confirmed under. When there is nothing
  // confirmed yet the pill says it is loading instead of naming a guess.
  const draftFallback = resolveDraftHarnessModel();
  const welcomeHarness = resolvedDraftHarness ?? draftFallback.harness;
  const welcomeModel = resolvedDraftHarness ? resolvedDraftModel : draftFallback.model;
  const welcomeKnownLabel = lastDraftChoice && lastDraftChoice.harness === welcomeHarness && lastDraftChoice.model === welcomeModel
    ? lastDraftChoice.label ?? null
    : null;
  const [chatConfiguration, setChatConfiguration] = useState<{sessionId:string; value:ChatSessionSettings}>();
  const currentChatConfiguration = chatConfiguration?.sessionId === session?.id ? chatConfiguration?.value : undefined;
  // Re-read when the chat, its model or effort, or its first event changes.
  const configuredSessionId = session && !session.parentSessionId ? session.id : undefined;
  // A start reopens a chat that has ended and clears its notice of a cut-off turn, so such a chat waits for a keystroke.
  const warmsOnOpen = windowFocused && view === "workspace" && paradigm === "single" && !session?.endedAt;
  useWarmOpenChat(chatWarmup, warmsOnOpen ? configuredSessionId : undefined, lastUsedAt(forest?.entries));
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
  // A cloud chat is a direct chat with an agent that runs in the cloud. Going back drops what it needed, so
  // the project's own defaults return.
  function setDraftCloud(cloud: boolean) {
    const first = adapters.find(adapter => adapter.available && isAgent(adapter.id)) ?? adapters.find(adapter => isAgent(adapter.id));
    const model = draftSettings.settings?.model;
    setNewChatDraft(current => {
      const { target: _target, createWorktree: _createWorktree, model: _model, effort, ...overrides } = current?.overrides ?? {};
      const draft = { ...(current ?? { workspaceId: resolvedWelcomeWorkspaceId }), cloud, autoMode: false, incognito: false, toolSelection: undefined };
      if (!cloud) return { ...draft, overrides };
      const kept = model && isAgent(model.harness) ? { model: { harness: model.harness, model: model.model }, ...(effort ? { effort } : {}) } : { model: resolveDraftHarnessModel(first), effort: { value: null } };
      return { ...draft, overrides: { ...overrides, ...kept, target: { kind: "direct" }, createWorktree: false } };
    });
  }
  // A fresh incognito draft: a direct chat outside any project, with nothing
  // carried in and no harness warmed for it.
  function openIncognitoChat() {
    if (newChatPendingRef.current) return;
    // Pressed again on its own draft, the button goes back to an ordinary chat.
    if (!session && newChatDraft?.incognito) { leaveIncognito(); return; }
    if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return; }
    setView("workspace"); setParadigm("single");
    draftSettings.reload();
    setNewChatDraft({ workspaceId: null, incognito: true, overrides: { target: { kind: "direct" } } });
    setSelectedSessionId(undefined);
  }
  // Back to an ordinary new chat on the person's usual project and defaults.
  function leaveIncognito() {
    draftSettings.reload();
    setNewChatDraft(null);
  }
  const [autoRevisionTarget, setAutoRevisionTarget] = useState<{ sessionId: string; planId: string; revision: number } | null>(null);
  const currentSessionId = session?.id ?? null;
  useEffect(() => {
    setAutoRevisionTarget(current => (current && current.sessionId === currentSessionId ? current : null));
  }, [currentSessionId]);
  const handleLoadAutoSandbox = useCallback((planId: string) => currentSessionId
    ? bridgeApi.getAutoSandbox(currentSessionId, planId)
    : Promise.reject(new Error("No chat is open")), [currentSessionId]);
  const handleApproveAutoPlan = useCallback(async (planId: string, sandbox?: AutoSandboxSetup) => {
    if (!currentSessionId) return;
    const result = await bridgeApi.approveAutoPlan(currentSessionId, planId, sandbox);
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
  /** Point a draft at another folder. An isolated worktree chosen for a
   *  repository cannot follow it to a plain folder, where the core refuses it. */
  function retargeted(draft: NewChatDraft, workspaceId: string, workspaces: readonly Workspace[]): NewChatDraft {
    const repository = !!workspaces.find(item => item.id === workspaceId)?.projectId;
    // Only a repository can be worked on in the cloud.
    const cloud = draft.cloud && repository;
    if (repository || draft.overrides?.createWorktree !== true) return { ...draft, workspaceId, incognito: false, cloud };
    const overrides = { ...draft.overrides };
    delete overrides.createWorktree;
    return { ...draft, workspaceId, overrides, incognito: false, cloud };
  }
  function retargetNewChatDraft(workspaceId: string, workspaces: readonly Workspace[] = state.workspaces) {
    const saved = savedNewChat(workspaces);
    setNewChatDraft(current => {
      const draft = current ?? saved;
      return draft && retargeted(draft, workspaceId, workspaces);
    });
  }
  /** The choices waiting with an unsent new chat. One made for a project that
   *  is gone moves to the person's usual one. */
  function savedNewChat(workspaces: readonly Workspace[] = state.workspaces): NewChatDraft | null {
    const saved = drafts.peek(NEW_CHAT_DRAFT).newChat;
    if (!saved?.workspaceId || workspaces.some(item => item.id === saved.workspaceId)) return saved ?? null;
    const fallback = resolveNewChatWorkspaceId({ activeWorkspaceId: welcomeWorkspaceId, lastWorkspaceId: readLastWorkspaceId(), workspaces: [...workspaces] });
    return fallback ? retargeted(saved, fallback, workspaces) : { ...saved, workspaceId: null };
  }
  /** Show the new-chat screen with these choices. Incognito words stay behind:
   *  only leaving incognito on purpose turns them into an ordinary draft. */
  function showNewChat(draft: NewChatDraft) {
    if (newChatDraft?.incognito) setWelcomeRun(run => run + 1);
    setNewChatDraft(draft);
    setSelectedSessionId(undefined);
  }
  /** Take what a created chat used out of the new chat's draft. */
  function consumeNewChatDraft(text: string, sentAttachments: ComposerAttachment[] = []) {
    const current = drafts.peek(NEW_CHAT_DRAFT);
    drafts.put(NEW_CHAT_DRAFT, { ...withoutSent(current, { text, attachments: sentAttachments }), newChat: current.newChat });
    drafts.flush();
  }

  // The first-run guide. Every step is read from recorded state: a project,
  // the first chat in it, and Bridge's own measure of that chat's changes.
  const firstRunArmed = firstRunMark === "armed";
  const firstRunChatSession = useMemo(() => firstRunArmed ? firstRunChat(state.workspaces, visibleSessions) : null, [firstRunArmed, state.workspaces, visibleSessions]);
  const firstRunChatOpen = !!session && session.id === firstRunChatSession?.id;
  const firstRunOnNewChat = firstRunArmed && !session && view === "workspace" && paradigm === "single";
  // The open chat is already measured for its header badge; the new-chat
  // screen measures the guide's chat itself, and only while that can still
  // tick the last step: once changes are measured it stops, keeping the result.
  const firstRunProbe = useChatChanges(firstRunChatSession?.id, firstRunOnNewChat && !!firstRunChatSession, 5000, firstRunChangesMeasured);
  const firstRunReady = firstRunChangesReady(firstRunChatOpen ? chatChanges.result : firstRunProbe.result, firstRunChatSession);
  const firstRun: FirstRunProgress | null = useMemo(() => firstRunArmed
    ? firstRunProgress({ workspaces: state.workspaces, sessions: visibleSessions, selectedWorkspaceId: resolvedWelcomeWorkspaceId, changesReady: firstRunReady })
    : null, [firstRunArmed, state.workspaces, visibleSessions, resolvedWelcomeWorkspaceId, firstRunReady]);
  // While the guide is open and there is no first chat yet, every new draft on
  // a repository starts with an isolated worktree selected, unless the person
  // switched it off on a draft in this window. A draft that already carries a
  // choice keeps it. Later chats keep the stored default, and the core still
  // decides.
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

  // A review-comment jump from Pulls: the file lives in a worktree, so the
  // jump waits until a chat in that workspace is the one on screen, through a
  // draft's first message if it has to. Declared after the workspace-change
  // reset of the code reveal, so it runs after it.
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
  // Read from config rather than held in component state: the badge has to agree
  // with what the host stored, including after another window changed it.
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy>();
  // Which settings section to open on. The badge is the one entry point that has
  // an opinion: sending someone hunting through Agents for the switch they just
  // clicked "click to change" on is the wrong end of the promise.
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const [settingsRow, setSettingsRow] = useState<{ page: "themes"; row: string }>();
  useEffect(() => { if (view !== "settings") setSettingsRow(undefined); }, [view]);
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
  const [voiceConfig, refreshVoiceConfig] = useVoiceConfig();
  const voiceProvider: "local" | "cloud" = voiceConfig?.provider === "cloud" ? "cloud" : "local";
  const activeVoiceProviderLabel = voiceProviderLabel(voiceConfig);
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
        // A navigation or edit between commit and paint owns the selection now.
        if (composerOwnerRef.current === owner && composerDraftRef.current.revision === revision && composerRef.current?.value === text) {
          composerRef.current.setSelectionRange(caret, caret);
        }
      });
    },
  });
  // Folded from the durable event feed, so a reconnect reports the same waiting
  // follow-ups the composer showed before it.
  const followUps = useMemo(
    () => (session ? followUpQueue(session.id, state.events) : EMPTY_FOLLOW_UP_QUEUE),
    [session, state.events],
  );
  const queuedFollowUpCount = followUps.waiting.length;
  // Send now stops the running step and runs this follow-up next; Remove takes
  // it out of the queue. The event feed retires the row either way, so only a
  // failure needs saying.
  const actOnQueuedFollowUp = useCallback((sessionId: string, queueId: string, action: FollowUpAction) => {
    const request = action === "send"
      ? bridgeApi.deliverQueuedInput(sessionId, queueId)
      : bridgeApi.discardQueuedInput(sessionId, queueId);
    void request.catch(value => setError(errorMessage(value)));
  }, []);
  const actOnOwnQueuedFollowUp = useCallback(
    (queueId: string, action: FollowUpAction) => { if (session) actOnQueuedFollowUp(session.id, queueId, action); },
    [session, actOnQueuedFollowUp],
  );
  const slashToken = composerSlashToken(composer, composerSelection?.[0] ?? composer.length, composerSelection?.[1] ?? composer.length);
  const slashQuery = slashToken?.query;
  const slashMatches = composerSlashMatches(slashCommandsForHarness(slashCommands, session?.harness), slashToken);
  const slashOpen = slashQuery != null && slashMatches.length > 0 && !slashDismissed;
  const slashListRef = useRef<HTMLDivElement>(null);
  // @file mention: match a token being typed at the end of the composer, at the
  // start or after whitespace (so email-style name@host fragments are ignored).
  const mentionQuery = fileMentionQuery(composer);
  const workspaceFileOptions = useMemo(() => mentionCandidates(workspaceFiles), [workspaceFiles]);
  const fileMatches = useMemo(() => mentionQuery == null ? [] : rankFileMentions(workspaceFileOptions, mentionQuery), [mentionQuery, workspaceFileOptions]);
  const mentionOpen = !slashToken && mentionQuery != null && fileMatches.length > 0 && !mentionDismissed;
  const mentionListRef = useRef<HTMLDivElement>(null);
  // Files this chat already wrote, marked M or A in the menu. Read only while it is open.
  const mentionEvents = useChatEvents(liveEvents, mentionOpen ? session?.id : undefined);
  const mentionChanges = useChatChangedFiles({ enabled: mentionOpen, sessionId: session?.id, entries: forest?.entries, activeLeafId: forest?.head?.activeEntryId, events: mentionEvents, roots: [session?.cwd, workspace?.path] });
  // #agent shortcut: leading-only, and only while the target token is being
  // typed. The host resolves the selected token again from persisted config;
  // these rows are discovery, never execution authority.
  const agentShortcutQueryValue = agentMentionQuery(composer);
  const agentShortcutMatches = useMemo(() => {
    if (agentShortcutQueryValue == null || !session?.workspaceId) return [];
    return agentShortcutCandidates(configuredAgents, agentShortcutQueryValue);
  }, [agentShortcutQueryValue, configuredAgents, session?.workspaceId]);
  const agentShortcutOpen = agentShortcutQueryValue != null && agentShortcutMatches.length > 0 && !agentShortcutDismissed;
  const agentShortcutListRef = useRef<HTMLDivElement>(null);
  // $harness shortcut: a bare `$token` at the start of the composer with
  // nothing typed after it yet offers the available harnesses to complete to.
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

  // The inline typeahead's own settings — loaded once; Settings' save path
  // keeps this fresh via `onSuggestionSettingsChange`.
  useEffect(() => { void bridgeApi.getSuggestionSettings().then(setSuggestionSettings).catch(value => setError(`Could not load composer settings. ${friendlyError(value, "")}`.trim())); }, []);

  // A new configured model/provider earns its own one-time fallback notice.
  useEffect(() => { fallbackNoticeShownRef.current = false; }, [suggestionSettings?.settings.provider, suggestionSettings?.settings.model]);

  const completion = useComposerSuggestion(composer, suggestionSettings, session?.id,
    slashToken !== undefined || mentionQuery != null || agentShortcutQueryValue != null || harnessShortcutQueryValue != null);
  const draftSuggestion = completion.result;

  // The fallback chip: shown once per episode, not re-shown on every debounce
  // firing while the configured model stays in its cooldown window.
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

  // Typing `@` is when a list a little out of date would show.
  const mentioning = mentionQuery != null;
  useEffect(() => {
    if (mentioning && filesFolder !== undefined && session?.id) fileLists.freshen(filesFolder, session.id, MENTION_MAX_AGE_MS);
  }, [fileLists, mentioning, filesFolder, session?.id]);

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

  // The selected chat's history past its snapshot window, paged in as the
  // reader scrolls up. The first page of a long chat is not a window yet.
  const earlierHistory = useEarlierHistory(session?.id, forest?.entries, forest?.head?.activeEntryId, !!forest, historyCursorsRef.current);
  const historyError = useMemo(() => historyFailure && historyFailure.sessionId === session?.id
    ? { message: historyFailure.message, retry: retryHistory }
    : undefined, [historyFailure, retryHistory, session?.id]);
  // Pages the reader scrolled back through are cached with the chat, so a
  // return lands on the row they were reading rather than on the newest page.
  useEffect(() => {
    const id = session?.id;
    const entries = earlierHistory.entries;
    if (!id || forest?.sessionId !== id || !entries || entries === forest.entries) return;
    const cached = forestCacheRef.current.peek(id);
    forestCacheRef.current.set(id, { ...forest, entries }, cached?.digest, cached?.historyDigest);
  }, [earlierHistory.entries, forest, session?.id]);
  const pendingStopIds = useMemo(() => new Set(pending.map(item => item.sessionId)), [pending]);
  const sessionStops = useSessionStops(state.sessions, pendingStopIds,
    id => bridgeApi.interruptTurn(id),
    (_id, error) => setError(`Couldn't stop the chat. ${friendlyError(error, "")}`.trim()),
    id => bridgeApi.getSession(id),
  );
  const stopping = sessionStops.has(session?.id);
  const requestStop = useCallback(() => {
    if (session) sessionStops.request(session);
  }, [session, sessionStops]);
  const chatIsNearestLayer = chatOnScreen && !isWorkerView && session?.kind !== "harness_subagent"
    && !fullscreen && !(dock.open && dock.expanded) && !recallOpen && !asideSession;
  const [escapeStopBehavior] = useEscapeStopBehavior();
  const escapeStopTarget = chatIsNearestLayer && turnActive && !stopping ? `${session?.id}:${session?.activeTurnId ?? ""}` : undefined;
  const escapeStopArmed = useEscapeStop({ target: escapeStopTarget, behavior: escapeStopBehavior, composer: composerRef, onStop: requestStop });

  useEffect(() => {
    const sessionId = session?.id;
    forestKeyRef.current = EMPTY_FOREST_KEYS;
    setPendingAdoptions([]);
    setHistoryFailure(null);
    if (!sessionId) { setForest(undefined); return; }
    // The render already drew this chat from the cache on the commit that
    // selected it; adopt that same value, so a durable card (a pending
    // approval among them) never blinks out while the refresh is in flight.
    const cached = forestCacheRef.current.peek(sessionId);
    setForest(cached?.value);
    // A forest cached with its details under a known digest needs no reread
    // while the digest holds: reopening an unchanged chat costs one digest read.
    // One warmed from the sidebar holds its history but no details yet.
    forestKeyRef.current = cached && !cached.partial
      ? { digest: cached.digest ?? "", ...(cached.historyDigest !== undefined ? { historyDigest: cached.historyDigest } : {}) }
      : EMPTY_FOREST_KEYS;
    if (cached) liveReplay.seed(sessionId, newestHistorySequence(cached.value.entries));
    let active = true;
    let pollsSinceFullFetch = 0;
    let opening = true;
    // What this chat last drew, to tell whether newer turns join it, and the
    // newest details read, for history that lands after them.
    let shown: SessionForestSnapshot | undefined = cached?.value;
    let latestDetails: SessionForestSnapshot | undefined;
    const cursors = historyCursorsRef.current;
    const readHistory = async (early?: HistoryRead): Promise<{ page: SessionHistoryPage; entries: SessionEntry[]; details?: SessionForestSnapshot }> => {
      let page: SessionHistoryPage;
      try {
        const started = early ? await early : undefined;
        if (started?.error !== undefined) throw started.error;
        page = started?.page ?? await bridgeApi.sessionHistory(sessionId, FIRST_HISTORY_PAGE);
      } catch (error) {
        // A daemon from before history pages, or a history read that failed:
        // the snapshot still carries the newest entries, its details with
        // them. It checks Git, which is why it is the fallback.
        const snapshot = await bridgeApi.sessionForest(sessionId, { limit: FIRST_HISTORY_PAGE.maxEntries }).catch(() => { throw error; });
        return { page: historyFromSnapshot(snapshot), entries: snapshot.entries, details: snapshot };
      }
      cursors.remember(sessionId, page);
      let entries = page.entries;
      let cursor = page.olderCursor ?? undefined;
      const held = shown?.sessionId === sessionId && shown.entries.length ? shown.entries : undefined;
      // A chat that ran far ahead since it was drawn: walk back until the new
      // turns join the ones on screen, or show the newest on their own.
      for (let walked = 0; held && cursor && !joinsHeld(entries, held) && walked < RECONNECT_PAGES; walked += 1) {
        const older = await bridgeApi.sessionHistory(sessionId, { cursor, ...OLDER_HISTORY_PAGE });
        if (!active) break;
        cursors.remember(sessionId, older);
        entries = [...older.entries, ...entries];
        cursor = older.olderCursor ?? undefined;
      }
      return { page, entries };
    };
    const readDetails = () => Promise.all([
      // The details read still checks Git; it is never in the way of the paint.
      bridgeApi.sessionForest(sessionId, { limit: 1 }).catch(() => undefined),
      bridgeApi.pendingWorkerAdoptions(sessionId).catch(() => []),
    ]);
    const showDetails = (details: SessionForestSnapshot) => {
      latestDetails = details;
      // History not drawn yet: it picks these details up when it lands.
      setForest(current => {
        if (current?.sessionId !== sessionId) return current;
        const value = withDetails(current, details);
        shown = value;
        forestCacheRef.current.set(sessionId, value);
        return value;
      });
    };
    const showHistory = (history: Awaited<ReturnType<typeof readHistory>>) => {
      setForest(current => {
        // Details already drawn stay; history drawn first takes the newest read.
        const details = current?.sessionId === sessionId ? undefined : history.details ?? latestDetails;
        const value = foldHistory(current, sessionId, history.entries, history.page.head ?? null, details, history.page.trimmedPayloads);
        shown = value;
        forestCacheRef.current.set(sessionId, value);
        return value;
      });
      // The snapshot fallback read the details too.
      if (history.details) showDetails(history.details);
      setHistoryFailure(current => current?.sessionId === sessionId ? null : current);
      liveReplay.seed(sessionId, newestHistorySequence(history.entries));
    };
    // Nothing on screen and nothing to draw: say so, rather than leave the
    // skeleton up. Every poll still tries again.
    const historyFailed = (error: unknown) => {
      if (shown?.sessionId === sessionId) return;
      setHistoryFailure({ sessionId, message: friendlyError(error, "Bridge will keep trying.") });
    };
    const trust = (next: ForestDigestPair) => {
      forestKeyRef.current = next;
      setForest(current => {
        if (current?.sessionId === sessionId) forestCacheRef.current.set(sessionId, current, next.digest, next.historyDigest);
        return current;
      });
    };
    const readDetailsOnly = async (next: ForestDigestPair) => {
      const [details, adoptions] = await readDetails();
      if (!active) return;
      setPendingAdoptions(adoptions);
      if (details) {
        showDetails(details);
        pollsSinceFullFetch = 0;
        trust(next);
      }
    };
    // The history read is the paint; the details (still Git) and adoptions
    // run beside it and land whenever they do. `trusted` says whether the pair
    // may be keyed by `digest`.
    const readBoth = async (history: Promise<Awaited<ReturnType<typeof readHistory>>>, digest: ForestDigestPair | undefined, trusted: (read: Awaited<ReturnType<typeof readHistory>>, details: SessionForestSnapshot) => boolean) => {
      const shownHistory = history.then(value => {
        if (active) showHistory(value);
        return value;
      }, error => {
        if (active) historyFailed(error);
        return undefined;
      });
      const [details, adoptions] = await readDetails();
      if (!active) return;
      setPendingAdoptions(adoptions);
      if (details) showDetails(details);
      const read = await shownHistory;
      if (!active) return;
      pollsSinceFullFetch = 0;
      const both = read && (read.details ?? details);
      if (read && both && digest !== undefined && trusted(read, both)) trust(digest);
      else forestKeyRef.current = EMPTY_FOREST_KEYS;
    };
    // First open with nothing cached. The history read starts at once and is
    // the paint; the digest and the details follow beside it. The pair is
    // trusted under the digest only when the details, read after it, saw the
    // very history drawn; otherwise the next poll reads both again.
    const openFresh = async () => {
      const early = earlyHistoryRef.current?.sessionId === sessionId ? earlyHistoryRef.current : undefined;
      earlyHistoryRef.current = null;
      const warming = early?.warming;
      const started = warming ? undefined : readHistory(early?.read);
      // Settled here as well, so a failure is never an unhandled rejection
      // while the digest is read.
      void started?.catch(() => undefined);
      const digest = await bridgeApi.sessionForestDigests(sessionId).catch(() => undefined);
      if (!active) return;
      const history = started ?? readHistory(warming && adoptWarming(warming, digest, () => readNewestPage(sessionId), isMissingMethod));
      await readBoth(history, digest, (read, details) => detailsMatchHistory(details, read.page));
    };
    const refresh = async () => {
      const firstPoll = opening;
      opening = false;
      if (firstPoll && !cached) return openFresh();
      // Read the digest before the history and details. If state changes in
      // between, they are newer than their key and the next poll safely
      // reads again; reading the key afterwards could acknowledge state they
      // never saw.
      const digest = await bridgeApi.sessionForestDigests(sessionId).catch(() => undefined);
      if (!active) return;
      const action = decideForestPoll(forestKeyRef.current, digest, pollsSinceFullFetch);
      if (action === "none") {
        if (digest?.historyDigest !== undefined && forestKeyRef.current.historyDigest === undefined) {
          trust(digest);
        }
        pollsSinceFullFetch += 1;
        // Adoptions are not cached: a reopen served from the cache still
        // needs them once.
        if (firstPoll) {
          const adoptions = await bridgeApi.pendingWorkerAdoptions(sessionId).catch(() => []);
          if (active) setPendingAdoptions(adoptions);
        }
        return;
      }
      if (action === "details" && digest) {
        await readDetailsOnly(digest);
        return;
      }
      // Both reads start after the digest, so the pair may carry its key.
      await readBoth(readHistory(), digest, () => true);
    };
    const stop = startSerialPoll(refresh, 3000, {
      hiddenIntervalMs: 15_000,
      wakeOnFocus: true,
      onWake: wake => bridgeApi.onBackendAttached(() => {
        pollsSinceFullFetch = SAFETY_NET_POLL_INTERVAL;
        wake();
      }),
    });
    return () => { active = false; stop(); };
  }, [liveReplay, session?.id, historyAttempt]);

  // Keep git stats fresh for the selected chat's connected workspace.
  useEffect(() => {
    const workspaceId = workspace?.id;
    if (!workspaceId || !hasRepo || backendMode() === "mock") return;
    let active = true;
    const stop = startSerialPoll(async () => {
      const next = await bridgeApi.refreshWorkspaceStats(workspaceId).catch(() => undefined);
      if (active && next) setState(current => withWorkspace(current, next));
    }, 5000, {
      hiddenIntervalMs: 30_000,
      wakeOnFocus: true,
      onWake: wake => bridgeApi.onBackendAttached(wake),
    });
    return () => { active = false; stop(); };
  }, [workspace?.id, hasRepo]);

  /** Pull the workspace's Git stats now, rather than waiting out the poll —
   *  a save should move the Changes badge immediately. */
  const refreshWorkspaceStats = useCallback(async (workspaceId: string) => {
    const next = await bridgeApi.refreshWorkspaceStats(workspaceId).catch(() => undefined);
    if (next) setState(current => withWorkspace(current, next));
  }, []);

  // A plain folder can become a repository at any time, from a chat, a
  // terminal or another app. The open chat's poll above notices; these are the
  // two screens that offer a branch or a worktree with no chat open.
  const worktreeChoiceWorkspaceId = modal === "orchestrator" ? pendingWorkspaceId
    : !session && view === "workspace" && paradigm === "single" ? resolvedWelcomeWorkspaceId
    : undefined;
  usePlainFolderWatch(
    backendMode() === "mock" ? undefined : plainFolderId(state.workspaces.find(item => item.id === worktreeChoiceWorkspaceId)),
    refreshWorkspaceStats,
  );

  // Poll real subscription usage for every provider, independent of the chat on screen.
  useEffect(() => {
    if (backendMode() === "mock") return;
    return startSerialPoll(async () => {
      // Preserve the main window's usage updates on every platform, including
      // when the native menu or its provider is disabled. Hidden windows leave
      // collection cadence to the menu's own saved preferences.
      if (document.visibilityState !== "hidden") await bridgeApi.refreshUsageOverview();
    }, 30_000);
  }, [adaptersReady]);
  useEffect(() => {
    if (backendMode() === "mock") return;
    return startAccountUsagePoll(() => bridgeApi.refreshAccountUsage());
  }, [adaptersReady]);
  // A message about a limit cites the account's windows, so read them now.
  const limitError = citesAccountLimits(error);
  useEffect(() => {
    if (limitError) void bridgeApi.refreshAccountUsage().catch(() => undefined);
  }, [limitError]);

  // Drop an optimistic message once its real user turn arrives from the
  // backend. Judged per row in the row's own session and re-run on the global
  // stream: an aside's pending rows used to be checked against the *selected*
  // session's slice, so they never reconciled and the aside's startup row
  // counted forever under an already-answered reply.
  // Follows the stream only while a message is on its way.
  const sendsOnTheWay = pending.length > 0;
  useEffect(() => {
    if (!sendsOnTheWay) return;
    const reconcile = () => setPending(current => {
      if (!current.length) return current;
      const durableRows = forest?.entries?.length ? projectSessionConversationCached(forest.entries, forest.head?.activeEntryId ?? null) : [];
      return undeliveredPending(current, liveEvents.current(), { sessionId: session?.id, durableRows });
    });
    reconcile();
    return liveEvents.subscribe(reconcile);
  }, [liveEvents, sendsOnTheWay, forest, session?.id]);

  // Load available slash commands + skills from signed-in providers. Guarded
  // against staleness: switching sessions while a slower scan is still in
  // flight must not let its response land after a newer session's, which
  // would leave the menu showing the wrong session's commands. Also refetches
  // on a harness switch within the same session — the server scopes the
  // catalog to session.harness, so a stale response would otherwise filter
  // down to nothing but Bridge builtins until the user navigates away and back.
  useEffect(() => {
    let active = true;
    void bridgeApi.listSlashCommands(session?.id)
      .then(commands => { if (active) setSlashCommands(commands); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [adaptersReady, session?.id, session?.harness]);

  // An aside can open on a different harness than the chat it floats over
  // (`$claude …` from a Codex session, say), so it needs its own server-scoped
  // catalog rather than reusing the parent's — the parent's is scoped to the
  // parent's harness and would filter down to nothing for the aside.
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

  // Always land on the Agent tab: focusing a session (especially a blocked
  // worker from Agent Fleet) must reveal its conversation and approval card,
  // not whatever tab — Changes/Terminal — happened to be open before.
  function openSession(id: string) {
    startHistoryRead(id);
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

  // Rewind a conversation head to an earlier entry. The confirmation lives
  // at the call site (window.confirm in the hover affordance); this runs the
  // rewind and refreshes the aggregate state.
  async function rewindSessionEntry(sessionId: string, entryId: string) {
    try {
      await bridgeApi.activateSessionEntry(sessionId, entryId);
      setState(await bridgeApi.state());
      // The branch moved: what was cached and every cursor page the old one.
      forestCacheRef.current.delete(sessionId);
      historyCursorsRef.current.forget(sessionId);
      forestKeyRef.current = EMPTY_FOREST_KEYS;
      setForest(undefined);
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't rewind to that message."));
    }
  }

  // Fork the active chat at a message. The backend guarantees the parent is
  // untouched; the UI switches to the fork as soon as it exists.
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

  // The backend stops the hidden family before reclaiming its owned checkout.
  // Keep the archive result visible even if the subsequent refresh fails.
  const archiveChat = useCallback(async (chat: Session) => {
    if (archivingChatIds.current.has(chat.id)) return;
    const name = chat.title?.trim() || chat.label || "this chat";
    // Ending an incognito chat erases it: there is nothing to archive or restore.
    const prompt = chat.incognito
      ? `End ${name}? Bridge erases this incognito chat and keeps nothing of it. This cannot be undone.`
      : `Archive ${name}? Any running session will stop automatically. Its history is kept, and its worktree is reclaimed if nothing is unsaved there.`;
    if (!window.confirm(prompt)) return;
    archivingChatIds.current.add(chat.id);
    setArchiveNotice(undefined);
    try {
      const result = await bridgeApi.archiveChat(chat.id);
      // A root archive hides workers and asides as well as the root row.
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
      // Why the checkout stayed is the reclaim's own refusal; shown only when it reads as a sentence.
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

  // A whole project: every chat in it goes through the chat archive, then the
  // project leaves the rail. Nothing is deleted and its folder is not touched.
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
        // Worked out here, not inside the state updater: React may run that
        // after the selection updater below has already read it.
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
      // Core's words say "this project": with several, name the one it means.
      setError(targets.length > 1 ? `${at.title} was not archived. ${errorMessage(value)}` : errorMessage(value));
      // What was archived before a failure is archived: show what is left.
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
  // A repository: every checkout, the main one last, so a refusal part way
  // leaves the project standing rather than its worktrees on their own.
  const archiveRepository = useCallback(async (projectId: string) => {
    const project = state.projects.find(item => item.id === projectId);
    if (!project) return;
    const own = state.workspaces.filter(item => item.projectId === projectId);
    await archiveWorkspaces(project.name, [...own.filter(item => !isMainCheckout(project, item)), ...own.filter(item => isMainCheckout(project, item))]);
  }, [archiveWorkspaces, state.projects, state.workspaces]);

  // Preserve the current direct chat's harness/model so switching to OpenCode also
  // changes the next-chat default; otherwise the last confirmed choice, then the
  // configured standard profile. Snapshotted at draft-open time, while the session
  // being left is still selected, so the carry-over survives deselecting it.
  function resolveDraftHarnessModel(harnessOverride?: import("./types").AdapterDescriptor): { harness: Harness; model: string | null } {
    return resolveNewChatModel({
      adapters,
      setup: modelSetup,
      session,
      harnessOverride,
      stored: lastDraftChoiceRef.current,
    });
  }

  // The single create-on-submit path (#350). Turns a draft into a real session —
  // workspace orchestrator or non-workspace direct chat — carries the handoff brief,
  // then hands the first message to the pending-message effect on selection. Guarded
  // by `newChatPendingRef` so a fast second submit cannot produce two sessions.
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
      // A chat comes into existence only when it has something in it (#350): an empty
      // submit is a no-op, never a zero-entry placeholder row. The draft stays open.
      if (!text && initialAttachments.length === 0) return undefined;
      setBusy(true); setError(undefined);
      const latency = beginNewChat();
      const sawAccessWords = fromDraftSurface && accessWordsOnScreen();
      // The draft's warm harness, if any. The create uses the id only while
      // the host still holds it; the host adopts the process only when the
      // created chat launches exactly as it was warmed.
      const reservedId = fromDraftSurface && !draft.incognito ? chatPrewarm.consume() : undefined;
      try {
        const overrides = draft.overrides ?? {};
        const reviewed = draftSettings.settings?.workspaceId === draft.workspaceId ? draftSettings.settings : undefined;
        const settings = draftSettings.settingsFor(draft.workspaceId, overrides)
          ?? await bridgeApi.resolveChatSettings({workspaceId:draft.workspaceId,overrides,expectedRevision:reviewed?.revision});
        markFlight(latency, "resolve_chat_settings");
        if (draft.cloud && initialAttachments.length > 0) throw new Error("A cloud chat cannot take images yet. Remove them, or start the chat here.");
        const agent = settings.target.kind === "agent" ? settings.target : undefined;
        const mention = configuredAgentMention(text, agentShortcutTargets);
        if ((agent || mention) && (initialAttachments.length > 0 || !text)) {
          throw new Error("Agents need a text objective and workspace file references. Remove image attachments before sending to an agent.");
        }
        // The tool choice commits in the create, so a choice for another
        // harness or account fails here and nothing starts.
        const result = await bridgeApi.createConfiguredChatSession({workspaceId:draft.workspaceId,overrides,expectedRevision:settings.revision,title:null,...(draft.toolSelection ? {toolSelection:draft.toolSelection} : {}),...(draft.autoMode ? {autoMode:true} : {}),...(draft.incognito ? {incognito:true} : {}),...(draft.cloud ? {cloud:true} : {}),...(reservedId ? {reservedId} : {})});
        markFlight(latency, "create_configured_chat");
        const created = result.session;
        // The state this render closed over is older than the awaits above,
        // so the chat is added to whatever the app holds when this commits.
        let next: BridgeState | undefined;
        // A faster speed picked before the first message. The chat has no
        // process yet, so this only records the choice its first turn starts on.
        if (!agent && draftSpeed && created.model && speedTiersOf(adapters, created.harness, created.model).some(tier => tier.id === draftSpeed)) {
          next = await bridgeApi.updateChatModel(created.id, created.harness, created.model, undefined, undefined, draftSpeed).catch(() => undefined);
        }
        bindNewChat(latency, created.id);
        setChatConfiguration({sessionId:created.id,value:result.configuration});
        const firstMessage = agent && !mention ? `#${agent.agentId} ${text}` : text;
        // Carry before selecting: the welcome-message effect fires on session-id
        // change, and the brief must be in the forest before the first cold start
        // compiles its prompt.
        if (created && draft.carryFromSessionId && draft.carryFromSessionId !== created.id) {
          try { await bridgeApi.carrySessionHandoff(created.id, draft.carryFromSessionId); }
          catch { /* context carry is best-effort; the chat starts regardless */ }
        }
        // A trail brief lands in the forest before the first cold start, like
        // the handoff above. If it fails, the chat still joins the trail and
        // starts, and the person is told it started without the brief.
        // The person chose what this chat starts with, so it never starts
        // without it: a failed carry archives the still-empty chat, sends
        // nothing, and hands the error back to the Continue dialog.
        if (created && draft.trailCarry) {
          try { await bridgeApi.carryTrailBrief(draft.trailCarry.trailId, created.id, draft.trailCarry.items); }
          catch (carryError) {
            await bridgeApi.archiveChat(created.id).catch(() => undefined);
            throw new TrailStartError(errorMessage(carryError));
          }
        }
        if (draft.workspaceId) writeLastWorkspaceId(draft.workspaceId);
        // Tag the message with the created session so it can only land there, even if
        // another session became active while the create awaited.
        if (created) pendingWelcomeMessageRef.current = { sessionId: created.id, text:firstMessage, attachments: initialAttachments, sawAccessWords };
        const fresh = next;
        if (fromDraftSurface && !draft.incognito) consumeNewChatDraft(text, initialAttachments);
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

  // Open an unstarted draft — no session row is created (#350). This is the
  // non-workspace path: the `$harness` shortcut and the no-workspace fallback.
  // A pinned harness ($harness) always carries an `initialMessage`, so it creates on
  // send immediately, exactly like a submit; otherwise the draft surface just opens.
  async function openNewChat(initialMessage?: string, harnessOverride?: import("./types").AdapterDescriptor, alreadyLocked = false, carryFromSessionId?: string): Promise<string | undefined> {
    if (!adaptersReady) { setError("No model adapter is available. Install or sign in to Codex, Claude, or OpenCode, then retry model setup."); return; }
    const { harness, model } = resolveDraftHarnessModel(harnessOverride);
    const draft: NewChatDraft = { workspaceId: null, carryFromSessionId, overrides: harnessOverride ? {target:{kind:"direct"},model:{harness,model},effort:{value:null}} : {target:{kind:"direct"}} };
    const message = initialMessage?.trim();
    if (message) return submitNewChatDraft(draft, message, alreadyLocked);
    setView("workspace"); setParadigm("single");
    draftSettings.reload();
    showNewChat((harnessOverride || carryFromSessionId ? null : savedNewChat()) ?? draft);
    chatPrewarm.arm();
    return undefined;
  }

  // Start a task (or any page) from Notes: a direct chat with no project, or a
  // chat in the chosen project, on the chosen harness, with the brief as its
  // first message. Notes stays open; the row then offers Open chat.
  async function startChatFromNote({ message, workspaceId, harness }: NoteChatRequest): Promise<string | undefined> {
    const scope = workspaceId ?? null;
    return submitNewChatDraft({ workspaceId: scope, overrides: await launchOverrides(scope, harness) }, message);
  }
  // What a chat started from Notes or a trail asks for: the composer's own
  // defaults for that scope, model and effort included, when it is on the
  // composer's harness, else that harness's saved defaults. A direct chat has
  // no repository to branch, whatever the saved defaults say about worktrees.
  async function launchOverrides(workspaceId: string | null, harness: string): Promise<ChatDefaults> {
    const base: ChatDefaults = workspaceId ? {} : { target: { kind: "direct" }, createWorktree: false };
    const defaults = await bridgeApi.resolveChatSettings({ workspaceId, overrides: base }).catch(() => null);
    return { ...base, ...harnessLaunchOverrides(harness, defaults, adapters, harnessConfigs) };
  }
  async function startChatOnTrail({ trail, text, harness, items }: TrailStartRequest): Promise<void> {
    // The selection was made against an earlier preview. Re-read it first, so
    // an item that left the trail stops the start before a chat exists.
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
  // The harness every Notes picker preselects: the saved application chat
  // default (Settings, Chat defaults), the same one the core's note passes
  // fall back to. With none saved, each picker starts on its first choice.
  const notesDefaultHarness = adapters.some(adapter => adapter.available && adapter.id === notesChatDefault) ? notesChatDefault : null;

  // The model a Storage or Notes side chat starts on: the composer's default
  // for a direct chat, effort included. If the host cannot resolve one, the
  // last confirmed new-chat choice.
  async function sideChatModel(): Promise<{ harness: Harness; model: string | null; effort: string | null }> {
    const settings = await bridgeApi.resolveChatSettings({ workspaceId: null, overrides: { target: { kind: "direct" }, createWorktree: false } }).catch(() => null);
    if (settings) return { harness: settings.model.harness as Harness, model: settings.model.model ?? null, effort: settings.effort ?? null };
    return { ...resolveDraftHarnessModel(), effort: null };
  }
  // The Storage page's standing chat: reuse it while it lives, else start a
  // direct chat (no project, a private scratch dir) and remember it.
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
    // A visit starts on a blank rail, unless a reply is still coming in.
    onVisit: () => { if (!storageWorking) setStorageChatId(null); },
    render: (brief, selectedCount) => <StorageCopilot
      selectedCount={selectedCount}
      starting={storageChatStarting}
      recent={storageRecent}
      onOpenRecent={setStorageChatId}
      onAsk={question => void askStorage(brief(question)).catch(e => setError(errorMessage(e)))}
      chat={storageSession && <ChatEventsFeed store={liveEvents} sessionId={storageSession.id}>{events => <AsideChat
        docked
        tag="storage"
        placeholder="Ask about your storage…"
        headerActions={<Button
          variant="ghost"
          size="icon"
          onClick={() => setStorageChatId(null)}
          disabled={storageWorking}
          tooltip="New chat"
          aria-label="New storage chat"
        ><SquarePen size={14} aria-hidden="true" /></Button>}
        session={storageSession}
        adapters={adapters}
        accounts={providerAccounts}
        events={events}
        pendingMessages={storagePending}
        followUps={followUpQueue(storageSession.id, state.events)}
        onQueuedFollowUp={(queueId, action) => actOnQueuedFollowUp(storageSession.id, queueId, action)}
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
      />}</ChatEventsFeed>}
    />,
  };

  // The Notes page's standing chat, the same way: reuse it while it lives,
  // else start a direct `notes` purpose chat and remember it.
  // Resolves to whether the prompt reached the chat, so the panel knows the
  // page it carried has been seen.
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
  // Ask a chat from the Notes panel: deliver to it, folding the page on.
  const notesPanelChat = (chatSession: Session, send: (text: string, deliver: (message: string) => Promise<unknown>) => Promise<void>) => <ChatEventsFeed store={liveEvents} sessionId={chatSession.id}>{events => <AsideChat
        docked
        tag={chatSession.id === notesSession?.id ? "notes" : "chat"}
        session={chatSession}
        adapters={adapters}
        events={events}
        pendingMessages={pending.filter(item => item.sessionId === chatSession.id)}
        followUps={followUpQueue(chatSession.id, state.events)}
        onQueuedFollowUp={(queueId, action) => actOnQueuedFollowUp(chatSession.id, queueId, action)}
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
      />}</ChatEventsFeed>;
  const notesCopilot: NotesCopilotHost = {
    render: (page, onClose) => {
      // An agent wrote this page from a chat that is still here: ask that chat
      // by default, so the person carries on with the agent that has the
      // context. The switch goes back to the standing Notes chat.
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

  const blockFix: NoteBlockFix = {
    available: note => !!fixChat(note, state.sessions, notesSession?.id),
    send: async (note, block, problem) => {
      const chat = fixChat(note, state.sessions, notesSession?.id);
      if (!chat) throw new Error("The chat that wrote this note is gone.");
      await deliverPrompt(chat, blockFixMessage({ id: note.id, title: noteDisplayTitle(note), block, problem }));
      return chatName(chat);
    },
  };

  // A `$harness` prefix (e.g. `$codex are we right?`) bypasses whatever
  // session is open and starts a fresh direct chat pinned to that harness,
  // handing it the rest of the text as its first message — plus a projected
  // handoff brief of this conversation, so the question has its context.
  // The discriminated result keeps a command-shaped typo distinct from normal
  // chat text. Callers must consume unknown or unavailable harnesses without
  // clearing the draft or falling through to a provider.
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
    // Inside a conversation the shortcut is a delegation the user makes, not a
    // navigation: the new agent opens as an aside floating over this chat, and
    // this chat stays put. Only the Welcome surface, with nothing to stay in,
    // still becomes the new chat.
    if (session) {
      await openAside(adapter, shortcut.rest, session.id);
      return { kind: "opened" };
    }
    if (await openNewChat(shortcut.rest, adapter, alreadyLocked)) consumeNewChatDraft(text);
    return { kind: "opened" };
  }

  // Create the aside session, hand it the projected brief of the conversation
  // it was asked from, send it the question, and float it over the chat. The
  // aside is a real standalone chat: it lives in the sidebar afterwards, and
  // closing the panel never ends it.
  async function openAside(adapter: import("./types").AdapterDescriptor, text: string, carryFromSessionId: string, sentAttachments?: ComposerAttachment[]): Promise<void> {
    // The same double-submit lock every create path takes: a second Enter
    // while the create awaits must not make a second aside.
    if (newChatPendingRef.current) return;
    // The model the side chat begins on: carry the model of the chat it was
    // asked from when the harness matches, else that harness's Standard model —
    // never the bare adapter default (Codex's is a Fast model; OpenCode's is
    // null until a provider loads, which is what used to make codex/opencode
    // asides start on the wrong model or fail to cold start). See
    // `resolveAsideModel`. A null result is still valid: every adapter can run
    // on its own provider default, exactly like a normal new chat — the old
    // "no model available" refusal here broke asides whenever an adapter's
    // health payload carried no catalog (the $codex aside never opened).
    const source = state.sessions.find(item => item.id === carryFromSessionId);
    const model = resolveAsideModel(adapter, source ? { harness: source.harness, model: source.model ?? null } : null);
    newChatPendingRef.current = true;
    setError(undefined);
    setAsideLifecycle({ sourceSessionId: carryFromSessionId, phase: "creating" });
    try {
      // Let the shared naming pipeline choose a concise title after the turn.
      // Passing the prompt here would mark it as a user-chosen, permanent name.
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
  // Open a side chat beside this conversation (`/btw`, `/side`, or a quoted
  // transcript selection). The side chat is delegated to the chat it was asked
  // from — its harness, so a Codex chat gets a Codex side chat and can use the
  // provider's native thread fork — and reads that chat's context, but it
  // never appends to it: the aside session is a separate forest, and the only
  // thing written to the parent is nothing. Returns whether the side chat
  // actually opened: refusals (no question, harness unavailable, create lock
  // held) report why and leave the caller's composer exactly as it was, so a
  // rejected ask never costs the user their draft or attachments.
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
  // Entry point for the Welcome screen's own composer, which has no session
  // to skip past — a `$harness` prefix there is the only branch either way.
  // Returns whether the welcome composer should clear its draft. Only a
  // resolved project needs this: it updates workspace state but creates no
  // session, so <Welcome> stays mounted and would otherwise keep showing the
  // URL that was just resolved. Every other path either creates a session
  // (which unmounts <Welcome> and takes the sent words out of its draft) or fails
  // (leaving the draft in place so the user can fix and resubmit it) —
  // both already behaved correctly before this flag existed.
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
      // A bare repo URL or "owner/repo" typed into the welcome composer is a
      // project to open, not a chat message — resolve and land in it directly
      // instead of making the user go through a separate "add a project" flow.
      const cloneTarget = text && initialAttachments.length === 0 ? repoCloneTarget(text) : undefined;
      if (cloneTarget) {
        setBusy(true); setError(undefined);
        try {
          acceptOnboardedProject(await bridgeApi.cloneWorkspaceRepo(cloneTarget));
          return true;
        } catch (e) { setError(errorMessage(e)); return false; }
        finally { setBusy(false); }
      }
      // Submit the open draft's choices; on the fresh welcome surface (no draft yet)
      // resolve them from the welcome workspace, just as this path used to.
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
      reopenNewChat(workspaceId);
    } finally {
      newChatPendingRef.current = false;
    }
  }

  // An unsent new chat comes back as it was, in its own project. Without one,
  // a new chat opens in `workspaceId`.
  function reopenNewChat(workspaceId: string) {
    const saved = savedNewChat();
    if (!saved) { openWorkspaceDraft(workspaceId); return; }
    draftSettings.reload();
    setView("workspace"); setParadigm("single");
    showNewChat(saved);
    chatPrewarm.arm();
  }

  // Same unstarted-draft flow as `startChatInCurrentRepo`, but for a
  // caller that already knows exactly which project it means — a sidebar
  // project group's own "+" — so there is no workspace to resolve or
  // picker to show.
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

  // Open an unstarted workspace draft (#350) — no row until the first submit.
  // Unsent words move to this project with their other choices.
  function openWorkspaceDraft(workspaceId: string) {
    draftSettings.reload();
    setView("workspace"); setParadigm("single");
    setWelcomeWorkspaceId(workspaceId);
    const saved = savedNewChat();
    showNewChat(saved ? retargeted(saved, workspaceId, state.workspaces) : { workspaceId });
    chatPrewarm.arm();
  }

  async function retargetWorkspace(workspaceId: string, createWorktree: boolean) {
    const previousId = session && forest !== undefined && !conversationStarted ? session.id : undefined;
    const createdId = await newWorkspaceSession(createWorktree, workspaceId);
    if (previousId && createdId && previousId !== createdId) {
      try { setState(await bridgeApi.stopSession(previousId)); } catch { /* the empty chat we replaced */ }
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
        // Checkout already committed; a stale menu is not a failed switch.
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
    // Deliver only to the session the message was created for — never to whatever
    // session happened to become active in the meantime (#350).
    if (!pending || session?.id !== pending.sessionId) return;
    pendingWelcomeMessageRef.current = null;
    void sendPromptRef.current(pending.text, pending.attachments, pending.sawAccessWords);
  }, [session?.id]);
  // Workspace "+": ask whether this orchestrator should get an isolated worktree.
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
      showNewChat({workspaceId,overrides:{createWorktree}});
      closeModal();setPendingWorkspaceId(undefined);
      return undefined;
    } finally {
      if (!alreadyLocked) newChatPendingRef.current = false;
    }
  }
  async function changeChatModel(harness: Harness, model: string | null, account: string | null) {
    if (!session) return;
    setBusy(true); setError(undefined);
    // The switch can take seconds (the outgoing provider may be asked for a
    // handoff summary); the narration row wears this instead of claiming the
    // old model is reading a message that does not exist.
    // A null model means the adapter's default; "Switching to Automatic"
    // names nothing, so the harness carries the label instead.
    setModelSwitch({ sessionId: session.id, harness, label: model ? modelDisplayName(adapters, harness, model) : harnessLabel(harness) });
    // Explicit either way: the harness id is the user's own login.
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
  /** Fast mode, Fast or Ultrafast, or back to standard. Like effort it is a
   *  launch option: the next turn starts on it. */
  async function changeChatSpeed(speed: string) {
    if (!session) return;
    setBusy(true); setError(undefined);
    try { setState(await bridgeApi.updateChatModel(session.id, session.harness, session.model ?? null, undefined, undefined, speed)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function connectNewWorkspaceFolder(value: string) {
    setBusy(true); setError(undefined);
    let unconnected: string | undefined;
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
      // The folder of an archived project: adding it again brings that
      // project back rather than making a second one on the same folder.
      const archived = workspaceForFolder((await bridgeApi.listArchivedProjects()).projects, value);
      if (archived) {
        const restored = await bridgeApi.unarchiveProject(archived.id);
        const next = await bridgeApi.state();
        setState(next);
        setArchiveNotice({ title: "Project restored", message: unarchiveProjectNote(archived.title, restored), retained: false });
        writeLastWorkspaceId(archived.id);
        setWelcomeWorkspaceId(archived.id);
        retargetNewChatDraft(archived.id, next.workspaces);
        setSelectedSessionId(undefined);
        setView("workspace");
        setParadigm("single");
        return;
      }

      const createdState = await bridgeApi.createWorkspace(workspaceTitleFromFolder(value));
      const created = createdState.workspaces.find(item => !state.workspaces.some(workspace => workspace.id === item.id));
      if (!created) throw new Error("Bridge could not create the selected project.");
      unconnected = created.id;
      const next = await bridgeApi.connectWorkspaceFolder(created.id, value);
      unconnected = undefined;
      setState(next);
      writeLastWorkspaceId(created.id);
      setWelcomeWorkspaceId(created.id);
      retargetNewChatDraft(created.id, next.workspaces);
      setSelectedSessionId(undefined);
      setView("workspace");
      setParadigm("single");
    } catch (e) {
      setError(errorMessage(e));
      // A folder that could not be opened leaves no project without one.
      if (unconnected) await bridgeApi.archiveProject(unconnected).then(() => reload()).catch(() => undefined);
    }
    finally { setBusy(false); }
  }
  /** `demoPath` is what mock mode's picker answers with; the real picker ignores it. */
  async function createWorkspaceFromFolder(demoPath = MOCK_DEMO_FOLDER) {
    const value = selectedFolder(await pickPath({ directory: true, title: "Choose a project folder", cloneable: true }, demoPath));
    if (!value) return;
    const machine = shownMachine();
    if (!machine) return connectNewWorkspaceFolder(value);
    const cloneTarget = repoCloneTarget(value);
    if (!cloneTarget) {
      if (!isGitAddress(value)) return connectNewWorkspaceFolder(typedFolder(value, health?.database));
      setError(`Bridge can clone from GitHub only. Clone this repository on ${machine.name} yourself, then add its folder.`);
      return;
    }
    setBusy(true); setError(undefined);
    try { acceptOnboardedProject(await bridgeApi.cloneWorkspaceRepo(cloneTarget)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  function acceptOnboardedProject(next: BridgeState) {
    const created = next.workspaces.find(item => !state.workspaces.some(workspace => workspace.id === item.id));
    setState(next);
    if (created) { writeLastWorkspaceId(created.id); setWelcomeWorkspaceId(created.id); retargetNewChatDraft(created.id, next.workspaces); setSelectedSessionId(undefined); setView("workspace"); setParadigm("single"); }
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
  // Send a message. The agent starts lazily on the first message, like a normal
  // chat app — there is no explicit "start" step. Slash commands belonging to
  // another provider auto-switch the direct-chat harness first. A `$harness`
  // prefix skips this session entirely — see `openHarnessShortcut`.
  // The composer's paste policy: clipboard images become removable preview
  // attachments (and the paste is intercepted before text insertion); every
  // other paste — text, file-less markup — falls through untouched. Images
  // too large for a provider are resized on the way in, never refused.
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

  const pickComposerFiles = async () => {
    try {
      const { images, paths } = await pickAttachments();
      setAttachments(current => [...current, ...images]);
      setComposer(current => appendFileMentions(current, paths));
    } catch (error) { setError(errorMessage(error)); }
    composerRef.current?.focus();
  };

  /// The newest user turn with `text` this chat already has, from what the app
  /// holds for it: the live stream always, and the forest when it is the open
  /// chat's. The pending bubble for a new send waits for a turn newer than
  /// this, so repeating an earlier message ("yes", "continue") still shows it.
  /** The chat's durable transcript, when it is the one loaded: rows that carry entry ids. */
  function durableConversation(sessionId: string): ConversationItem[] {
    return forest?.sessionId === sessionId && forest.entries?.length
      ? projectSessionConversationCached(forest.entries, forest.head?.activeEntryId ?? null) : [];
  }
  function sendWatermark(sessionId: string, text: string): number | undefined {
    const live = reduceConversation(liveEvents.current().filter(event => event.sessionId === sessionId));
    return userTurnWatermark(text, live, durableConversation(sessionId));
  }
  /// The delivery core both composers share: prepare, cold-start if needed,
  /// submit, with optimistic pending bookkeeping. Slash-command handling stays
  /// in `sendPrompt` - an aside is pinned to its harness on purpose.
  async function deliverPrompt(target: Session, submittedText: string, sentAttachments?: ComposerAttachment[]): Promise<void> {
    // An imported chat never changes. The message goes to a new chat that
    // continues it, natively when the tool still has the session.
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
    // The bubble lands before the first round-trip, not after it: the user
    // should see their words the instant they press Send, and the daemon may
    // take a while to prepare the turn. If preparation rewrites the text, the
    // same row is updated in place.
    // Read now: an updater can run after this send's own turn is in the stream.
    const after = sendWatermark(target.id, submittedText);
    setPending(current => [...current, { key, sessionId: target.id, text: submittedText, after, ...pendingAttachments(sentAttachments ?? []) }]);
    requestFollow(target.id);
    try {
      if (flight.ready) await flight.ready;
      if (flight.cancelled) return;
      const prepared = await bridgeApi.prepareTurn(target.id, submittedText);
      markFlight(latency, "prepare_turn");
      if (flight.cancelled) return;
      const text = prepared.text;
      if (text !== submittedText) {
        const rewrittenAfter = sendWatermark(target.id, text);
        setPending(current => current.map(item => item.key === key ? { ...item, text, after: rewrittenAfter } : item));
      }
      const isAutoPlanGate = target.autoMode === true && target.autoRunState === "awaiting_plan_approval";
      if (!isAutoPlanGate && !liveStatuses.includes(target.status)) {
        flight.starting();
        startedRef.current.add(target.id);
        const started = await bridgeApi.startChatSession(target.id);
        setState(current => upsertSession(current, started.session));
        markFlight(latency, "start_chat");
        if (flight.cancelled) { flight.stopIfCancelled(); return; }
      }
      // One call whatever the session is doing. The backend decides between
      // starting a turn, steering the live one, and durably queueing, and says
      // which — so the message can be shown in the state it is actually in.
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
      // A send that never reached submit has no first output to time.
      if (!latency.submitted) abandonFlight(latency);
      flight.finish();
    }
  }
  async function beginVoiceDictation() {
    if (!voice.available || voice.isActive()) return;
    if (composerDraftRef.current.text.trim() === "/voice") setComposer("");
    await voice.start();
  }

  // `sawAccessWords`: the composer this was typed in spelled Full access out.
  // Only such a send, once it has gone out, settles the access notice.
  async function sendPrompt(forcedText?: string, forcedAttachments?: ComposerAttachment[], sawAccessWords = forcedText === undefined && accessWordsOnScreen()) {
    if (voice.isActive()) { await voice.stop(); return; }
    const submittedText = (forcedText ?? composer).trim();
    const sentAttachments = forcedAttachments ?? attachments;
    // The chat whose composer this came from. Every await below can end with
    // another chat on screen, so whatever the send does to a draft afterwards
    // (empty it, or hand words back) is done to this chat's.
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
    // `/find` searches every chat from the sidebar. It is never a turn: the
    // words go to the search field, which runs the deep stage, and nothing
    // is written to the open chat.
    const find = parseFindCommand(submittedText);
    if (find !== null) {
      setSidebarCollapsed(false);
      setNavOpen(true);
      setSidebarSearch(current => ({ query: find, nonce: (current?.nonce ?? 0) + 1, deep: true }));
      setComposer("");
      return;
    }
    // `/btw` and `/side` are Bridge's side-chat commands, not turns for the
    // open chat: the question opens beside this conversation with its context,
    // and the chat underneath is untouched. Images on the composer ride along
    // as the side chat's first-message attachments — the same delivery the
    // aside's own composer uses — instead of being stranded on a chat the user
    // has stopped looking at. With no chat open there is nothing to consult
    // beside, so the text falls through like any other message.
    const sideChat = parseSideChatCommand(submittedText);
    if (sideChat && session) {
      try {
        // Only a genuinely opened side chat spends the composer. A refused
        // ask (no question, unavailable harness, create in flight) keeps both
        // the draft and its attachments so the user can complete and retry.
        if (await openSideChat(sideChat.query, session.id, sentAttachments)) consumeDraft(origin, { text: submittedText, attachments: sentAttachments });
      } catch {
        // The aside lifecycle owns the inline recovery state. Keep the source
        // draft and its attachments so Enter is also a valid retry path.
      }
      return;
    }
    // A harness shortcut is a chat launcher, not a turn — `$codex fix the lint`
    // opens a chat whose first message is that text. An image has nowhere to
    // go in that handoff, so with attachments in hand the words route into the
    // session like any other message.
    if (submittedText && sentAttachments.length === 0) {
      try {
        const shortcut = await openHarnessShortcut(submittedText);
        if (shortcut.kind !== "notShortcut") {
          if (shortcut.kind === "opened") {
            setHarnessShortcutFailure(undefined);
            // The new chat is on screen by now; the words were typed here.
            consumeDraft(origin, { text: submittedText, attachments: [] });
          } else {
            setHarnessShortcutFailure(harnessShortcutError(shortcut));
          }
          return;
        }
      } catch {
        // The aside lifecycle owns the inline recovery state. Keep the source
        // draft untouched so Enter is also a valid retry path.
        return;
      }
    }
    if (!session) return;
    // `!` runs the rest of the line in the chat's folder, the way Claude
    // Code's CLI does. Never a turn: nothing is steered, queued or stopped,
    // and no bubble is drawn; the run's own card arrives on the event stream.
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
        if (sawAccessWords) settleAccessNotice();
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
      // Dispatched. A refresh that fails now is an error to show, not a reason
      // to hand the words back for a second dispatch.
      await reload().catch(value => setError(errorMessage(value)));
      return;
    }
    // Replies ride in front of the user's words. Only a composer send takes
    // the chat's reply targets, and never a command: `/compact` answers no one.
    // A resend (Retry, the sign-in retry) already carries its reply in its text.
    const fromComposer = forcedText === undefined && forcedAttachments === undefined;
    const sentReply = fromComposer && !submittedText.startsWith("/") ? replyTo : undefined;
    const resentReply = fromComposer ? null : parseReplyPrompt(submittedText);
    const promptBody = sentReply ? formatReplyPrompt(sentReply.map(target => withReplyEntry(target, target.entryId ? [] : durableConversation(session.id))), submittedText) : submittedText;
    // What a send that does not land hands back: the user's own words and the
    // reply target, never the raw quote.
    const failedDraft = (sent: string): ComposerDraft => {
      const parsed = sentReply || resentReply ? parseReplyPrompt(sent) : null;
      return parsed
        ? { text: parsed.text, attachments: sentAttachments, replyTo: sentReply ?? parsed.targets }
        : { text: sent, attachments: sentAttachments };
    };
    const key = crypto.randomUUID();
    let target = session;
    // An imported chat never changes: the message goes to a new chat that
    // continues it, natively when the tool still has the session.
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
    // Stop before submission means the words never left. Their bubble goes
    // and they are back in the composer, as if Send had not been pressed.
    const latency = beginSend(target.id);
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
      // A retry resends a payload its failure already put back in the
      // composer. Take that copy out, and leave anything typed since.
      setComposer(current => withoutSentText(current, resentReply?.text ?? submittedText));
      setAttachments(current => withoutSentAttachments(current, sentAttachments));
      if (resentReply) setReplyTo(current => withoutSentReply(current, resentReply.targets));
    }
    setSlashIndex(0);
    // The optimistic row lands synchronously, before the first round-trip: the
    // user sees their bubble (and the image) the instant they press Send. The
    // durable row the backend persists carries the same attachment data, so a
    // reload replays it identically. If preparation rewrites the text, the
    // same row is updated in place rather than re-added.
    // Read now: an updater can run after this send's own turn is in the stream.
    const after = sendWatermark(target.id, promptBody);
    setPending(current => [...current, { key, sessionId: target.id, text: promptBody, after, ...pendingAttachments(sentAttachments) }]);
    requestFollow(target.id);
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
      markFlight(latency, "prepare_turn");
      if (flight.cancelled) return;
      const text = prepared.text;
      retryText = selectedBrowserContexts.length ? promptBody : text;
      if (text !== promptBody) {
        const rewrittenAfter = sendWatermark(target.id, text);
        setPending(current => current.map(item => item.key === key ? { ...item, text, after: rewrittenAfter } : item));
      }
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
      localOnly = isLocalSlashCommand(text);
      if (!localOnly && !liveStatuses.includes(target.status)) {
        flight.starting();
        startedRef.current.add(target.id);
        const started = await bridgeApi.startChatSession(target.id);
        setState(current => upsertSession(current, started.session));
        markFlight(latency, "start_chat");
        if (flight.cancelled) { flight.stopIfCancelled(); return; }
      }
      // One call whatever the session is doing. The backend decides between
      // starting a turn, steering the live one, and durably queueing, and says
      // which — so the message can be shown in the state it is actually in.
      if (selectedBrowserContexts.length) await validateSelectedPage();
      if (flight.cancelled) return;
      const stillSelected = selectedBrowserContexts.filter(context => browserSelectionsRef.current.some(current => current.id === context.id));
      if (stillSelected.length !== selectedBrowserContexts.length) throw new Error("The selected browser page changed before sending. Select the element again and retry.");
      const promptText = text;
      flight.submitted();
      markSubmitted(latency);
      const outcome = await bridgeApi.submitInput(target.id, promptText, sentAttachments, activeTurnInput);
      markFlight(latency, "submit_input");
      localOnly ||= outcome.handled === true;
      if (sawAccessWords && !localOnly) settleAccessNotice();
      // A local command, steered or queued input has no first output of its own.
      if (localOnly || outcome.disposition !== "startedNewTurn") abandonFlight(latency);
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
        // Stopped mid-submission and refused: not delivered, so not lost.
        if (!flight.withdrawn) {
          setPending(current => current.filter(item => item.key !== key));
          restoreFailedSend(origin ?? target.id, failedDraft(retryText));
        }
        return;
      }
      // Back where it was typed, never over what was typed since, and never
      // dropped because another chat is on screen now.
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
      // A send that never reached submit has no first output to time.
      if (!latency.submitted) abandonFlight(latency);
      flight.finish();
    }
    // A local command has run once it is submitted. Its refresh failing is an
    // error to show, not a reason to hand the command back for a second run.
    if (localOnly) await reload().catch(value => setError(errorMessage(value)));
  }
  // The transcript is projected only when a failed turn is waiting on it.
  const retryPayload = useMemo(() => signInRetryPayload(
    loginRetry,
    session?.id,
    loginRetry && !loginRetry.payload && forest?.entries?.length ? projectSessionConversationCached(forest.entries, forest.head?.activeEntryId ?? null) : [],
  ), [forest, loginRetry, session?.id]);
  const retryAfterSignIn = retryPayload ? () => { void sendPrompt(retryPayload.text, retryPayload.attachments); } : undefined;
  // A failed turn's two ways back, offered on its error card. Retry is an
  // ordinary send of the same words and images; Edit hands them back to the
  // composer, ahead of anything typed since, and sends nothing. Both stay
  // stable so the one row that carries them is not redrawn on every render.
  const sendPromptRef = useRef(sendPrompt);
  sendPromptRef.current = sendPrompt;
  const retryFailedTurn = useCallback((prompt: ConversationItem) => {
    const { text, attachments } = userPromptPayload(prompt);
    return sendPromptRef.current(text, attachments);
  }, []);
  const continueCutOffChat = useCallback(() => sendPromptRef.current(CONTINUATION_TEXT, []), []);
  const editFailedTurn = useCallback((prompt: ConversationItem) => {
    const failed = userPromptPayload(prompt);
    // A failed reply comes back as its words and its target, not the raw quote.
    const reply = parseReplyPrompt(failed.text);
    setComposer(current => restoreFailedTurnText(current, reply ? reply.text : failed.text));
    setAttachments(current => restoreFailedTurnAttachments(current, failed.attachments));
    if (reply) setReplyTo(current => mergeFailedReply(current, reply.targets));
    composerRef.current?.focus();
  }, [setComposer]);
  // Rethrow without also raising the global corner alert: the approval/question
  // card renders the failure itself.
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
  // The "Recalled N memories" note is audit-backed: what this session's prompt actually
  // received, re-read on every memory change.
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

  // Proposals waiting for review, for the sidebar badge. Re-read on every
  // memory-changed hint; a failed read leaves the last count rather than a toast.
  const [launcherOpen, setLauncherOpen] = useState(false);
  // Core owns the apps: which are on, the pins and the badges.
  const coreApps = useApps();
  // Pinned chats and the order the person arranged chats in, as core keeps them.
  const chatLayout = useChatLayout();
  // Project groups and where each project, folder and checkout sits. A
  // refused change already puts core's layout back on screen; the error says why.
  const projectLayout = useProjectLayout();
  // A move sends the order on screen, so none is offered until it is core's.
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
  // Bench is in beta: nothing offers it until it is on in the Store.
  const benchOn = launcherApps.some(app => app.id === "bench");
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
  // What ⌘1-9 opens, in the order the jump-to-chat handler indexes.
  const launcherNumberedChats = useMemo(() => topSessions.slice(0, 9).map(chat => ({
    id: chat.id,
    title: chatName(chat),
    detail: state.workspaces.find(item => item.id === chat.workspaceId)?.title,
  })), [topSessions, state.workspaces]);

  // "Remember this" on an assistant message opens Memory with the reply as a
  // draft to cut down to the one thing worth keeping. It never saves the reply:
  // a one-click verbatim save is how status updates ended up in every chat's
  // memory, ahead of the rules that were meant to be there.
  const rememberMessage = useCallback((text: string) => {
    setMemoryDraft(text);
    setView("memory");
  }, []);

  /// Send guidance into a running worker.
  ///
  /// The same `submitInput` every other session uses: the backend decides
  /// between steering the live turn and queueing for the next boundary, and it
  /// is what tells the orchestrator a human redirected its worker. Deliberately
  /// not `startChat` first — a worker with no process is refused, because
  /// launching one is the worker pool's decision.
  const steerWorker = useCallback(async (childSessionId: string, text: string) => {
    await bridgeApi.submitInput(childSessionId, text);
  }, []);
  // Re-run a failed worker's objective because the user asked. The reason it
  // failed is on the card next to this action, which is the point: Bridge no
  // longer spends this turn on a cause it cannot show has changed.
  // Stopping a worker goes through the same seam the user's "End session"
  // does, so a worker ends one way regardless of which surface asked.
  const stopWorker = useCallback(async (childSessionId: string) => {
    setState(await bridgeApi.stopSession(childSessionId));
  }, []);
  const stoppableAgentIds = useMemo(() => chatAgents.filter(id =>
    state.sessions.find(item => item.id === id)?.kind !== "harness_subagent"), [chatAgents, state.sessions]);
  // Stop cancels this chat's turn and its Bridge workers. Provider-owned
  // children use the Stop on their own row.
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
      forestKeyRef.current = EMPTY_FOREST_KEYS;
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
    // Out-of-band fetch: reset the digest so the next poll reconciles.
    forestKeyRef.current = EMPTY_FOREST_KEYS;
    forestCacheRef.current.set(session.id, next);
    setForest(next);
    setPendingAdoptions(adoptions);
  }, [session]);
  // The "refresh" half of a stale-base warning. A strict fast-forward, so it
  // refuses rather than rewrites when the workspace has its own commits.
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
  // The `+` control: the system file dialog, so any file on the machine can be
  // attached to any chat — including one with no folder connected. The chosen
  // paths become `@path` mentions, which the backend reads as bounded,
  // secret-sanitized, untrusted context at submit time. The draft is never
  // touched, only added to.
  // Replace the @token being typed at the end of the composer with the picked
  // path, preserving any leading whitespace the mention started after.
  function applyFileMention(path: string) {
    setComposer(current => insertFileMention(current, path));
    setMentionIndex(0);
    setMentionDismissed(true);
  }
  // Complete the `$token` being typed to `$id `, ready for the message that
  // follows — picking one doesn't send anything by itself.
  function applyHarnessShortcut(adapter: import("./types").AdapterDescriptor) {
    setComposer(`$${adapter.id} `);
    setHarnessShortcutIndex(0);
    setHarnessShortcutDismissed(true);
  }
  // Selecting a worker only completes the directive. Sending remains an
  // explicit second action, so the user can write and review the objective.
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
    // Esc in an empty composer lets go of every reply and cited passage.
    // They are the nearest layer, so the window's Escape (an expanded
    // dock, fullscreen) waits for the next press.
    if (e.key === "Escape" && replyTo && !composer.trim()) { e.preventDefault(); e.stopPropagation(); setReplyTo(undefined); return; }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendPrompt(); }
  }

  // Every chord in the app resolves through `src/keymap.ts`: this dispatcher,
  // the shell's menu items, and the shortcuts sheet all read the one table, so
  // a binding cannot mean different things in three places. Held in a ref
  // rather than a callback because the commands close over half the component
  // and the window listener must never run yesterday's copy of them.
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
        // Reachable mid-sentence, so it has to be inert when nothing is running.
        if (turnActive) requestStop();
        return;
      case "open-launcher":
        setLauncherOpen(open => !open);
        return;
      case "open-recall":
        if (!session) return;
        // Recall reads the conversation, so an expanded pane steps aside first.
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
        // Nothing open yet: step onto the end the direction came from.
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
        // An app's full-screen view has no chat sidebar; ⌘B folds the app's
        // own side panel where it has one. Mission Control borrows the sidebar.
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
      case "open-themes":
        openThemes();
        return;
      case "cycle-mode":
        setModePreference(modePreference === "light" ? "dark" : modePreference === "dark" ? "system" : "light");
        return;
      case "default-theme":
        // Drawn before anything is asked of the core, so it works when little else does.
        themes.useDefault().catch(error => setError(friendlyError(error, "Couldn't save the default theme.")));
        return;
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const inTerminal = event.target instanceof HTMLElement
        && event.target.closest("[data-terminal-workspace]");
      const match = matchShortcut(event, isTypingTarget(event.target));
      // A browser tab zooms itself; leave its keys alone.
      if (match?.shortcut.id.startsWith("zoom-") && !ownsZoom()) return;
      // The terminal pane suppresses commands so its own keys are not stolen,
      // but zoom presents the window rather than acting on its contents, and the
      // polyfill this replaces answered it from the terminal too. Reading wide
      // output is a fair reason to want the window larger.
      if (match && (!inTerminal || isWindowLevel(match.shortcut.id))) {
        event.preventDefault();
        commandRef.current(match.shortcut.id, match.index);
        return;
      }
      if (inTerminal) return;
      if (event.key === "Escape") {
        // Topmost layer first. The meter is no longer one of these layers: it
        // is a separate menu-bar window with its own dismissal.
        // An expanded dock is the nearer layer: the first Escape restores it,
        // the next one leaves fullscreen.
        if (dockRef.current.open && dockRef.current.expanded) dispatchDock({ type: "toggle-expanded" });
        else setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dispatchDock]);

  // `/bridge` in another agent: bring that chat over and open the copy.
  async function openHandoff({ harness, nativeSessionId }: HandoffArrival) {
    const arrival = { harness, nativeSessionId };
    const isThis = (current: HandoffArrival | null) => current?.harness === harness && current.nativeSessionId === nativeSessionId;
    setHandoffArrival(arrival);
    try {
      const continued = await bridgeApi.continueNativeSession(harness, nativeSessionId);
      setState(await bridgeApi.state());
      openSessionRef.current(continued.sessionId);
      if (continued.mode !== "native") {
        const copy: HandoffCopy = { sessionId: continued.sessionId, harness, nativeSessionId, reason: continued.reason ?? undefined };
        setHandoffCopies(current => [...current.filter(item => item.sessionId !== copy.sessionId), copy]);
      }
      setHandoffArrival(current => isThis(current) ? null : current);
    } catch (reason) {
      const error = friendlyError(reason, "Bridge couldn't open this chat.");
      setHandoffArrival(current => isThis(current) ? { ...arrival, error } : current);
    }
  }

  // Command-line launches (desktop actions, notifications, the Omarchy bar).
  const launchRef = useRef<(launch: LaunchRequest) => void>(() => {});
  launchRef.current = launch => {
    if (launch.kind === "open") openSession(launch.sessionId);
    else if (launch.kind === "continue") void openHandoff(launch);
    else if (launch.kind === "approvals") {
      const waiting = approvalTarget(visibleSessions);
      if (waiting) openSession(waiting);
      else { setView("mission-control"); setParadigm("single"); }
    } else if (launch.kind === "mission-control") { setView("mission-control"); setParadigm("single"); }
    else if (launch.kind === "theme") {
      addFromLink(launch.link).then(setLinkedTheme, error => setError(friendlyError(error, "Couldn't add this theme.")));
    }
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

  const shortcutRevision = useShortcutRevision();
  useEffect(() => { bridgeApi.setMenuAccelerators(menuAccelerators()); }, [shortcutRevision]);

  // A menu pick carries the same command id a chord does, so both land on the
  // same handler. Outside the desktop shell there is no menu and no listener.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void bridgeApi.onMenuCommand(id => { if (!isRecordingChord()) commandRef.current(id); }).then(dispose => {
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
  // The loading and startup-error screens have no column to put it in, so it floats at the top,
  // out of the layout. The outer wrapper takes no clicks; the inner box takes them and is opaque,
  // so nothing behind it shows through. The setup screen's root is z-50 as well and its header row
  // sits where a floating banner would land, so that screen passes the banner to the wizard as a
  // notice and it flows above the header instead.
  const startupBanner = <div className="pointer-events-none fixed inset-x-0 top-0 z-50"><div className="pointer-events-auto mx-auto mt-4 w-[calc(100%-2rem)] max-w-3xl rounded-panel bg-background"><DaemonConnectionBanner /></div></div>;
  const openApp = (key: AppKey) => {
    const personal = personalIdOf(key);
    if (personal !== null) { setPersonalAppId(personal); setView("personal-app"); return; }
    const id = key as Exclude<AppKey, `personal:${string}`>;
    // Trails opens on its list, the way its old row did.
    if (id === "trails") { openTrail(null); return; }
    const { view: target } = appById(id);
    if (target === "agent-fleet" || target === "mission-control") setParadigm("single");
    setView(target);
  };
  // A personal app's card, row or pane asks for a chat to build or revise an
  // app in: a new top-level chat with the request in its composer, unsent.
  // The chat that was open keeps its own unsent text (drafts swap per chat).
  // The new chat's composer keeps its own text until the chat exists, so the
  // request is handed to it and taken once.
  const [appChatRequest, setAppChatRequest] = useState<string | null>(null);
  const takeAppChatRequest = useCallback(() => setAppChatRequest(null), []);
  const startAppChat = (request: string, connection?: AppConnection) => {
    if (!connection || !adaptersReady) {
      void openNewChat();
      if (adaptersReady) setAppChatRequest(request);
      return;
    }
    // A saved app is revised where its server lives: its project, agent and
    // account. Whatever is not here is named, so the agent asks first.
    const restored = restoreConnection(connection, state.workspaces, adapters);
    const launch = restored.harness ? harnessLaunchOverrides(restored.harness, null, adapters, harnessConfigs) : {};
    const model = launch.model ? { ...launch.model, ...(connection.account ? { account: connection.account } : {}) } : undefined;
    draftSettings.reload();
    setView("workspace"); setParadigm("single");
    if (restored.workspaceId) setWelcomeWorkspaceId(restored.workspaceId);
    showNewChat({ workspaceId: restored.workspaceId, overrides: { ...(restored.workspaceId ? {} : { target: { kind: "direct" as const } }), ...(model ? { model, effort: launch.effort } : {}) } });
    chatPrewarm.arm();
    setAppChatRequest(request + missingConnectionNote(restored.missing));
  };
  // Another open while Settings is up goes there too: the row is a new object each time.
  const openThemes = () => { setSettingsSection("themes"); setSettingsRow({ page: "themes", row: "theme" }); setView("settings"); };
  const appNavigationRef = useLatest({ openApp, startAppChat });
  const appNavigation = useMemo<AppNavigation>(() => ({
    openApp: key => appNavigationRef.current.openApp(key),
    startAppChat: (request, connection) => appNavigationRef.current.startAppChat(request, connection),
  }), [appNavigationRef]);
  const focusAppshotComposer = (target: AppshotTarget, frames = 20) => window.requestAnimationFrame(() => {
    const field = appshotField(target);
    if (field) field.focus();
    else if (frames > 0) focusAppshotComposer(target, frames - 1);
  });
  const attachAppshot = (target: AppshotTarget, attachment: ComposerAttachment) => {
    if (target.kind === "chat") {
      setView("workspace");
      setParadigm("single");
      if (draftOwnerRef.current === target.sessionId) {
        setAttachments(current => [...current, attachment]);
      } else {
        const existing = drafts.peek(target.sessionId);
        drafts.put(target.sessionId, { ...existing, attachments: [...existing.attachments, attachment] });
        openSession(target.sessionId);
      }
      lastUsedChatRef.current = { sessionId: target.sessionId, atMs: Date.now() };
    } else {
      const mounted = !!appshotField(target);
      deliverAppshot(appshotTargetKey(target), attachment);
      if (target.kind === "newChat" && !mounted) void openNewChat();
    }
    appshotCaretRef.current = target;
    focusAppshotComposer(target);
  };
  const takeAppshot = async (event: AppshotEvent) => {
    // Where it goes is decided now, before anything waits.
    const open = state.sessions.find(item => item.id === selectedSessionIdRef.current);
    const routing = {
      caret: appshotCaret(appshotCaretRef.current),
      lastUsed: lastUsedChatRef.current,
      // A worker or subagent on screen has no composer to attach to.
      currentChat: open && !isWorkerSession(open) && open.kind !== "harness_subagent" ? open.id : null,
      liveSessions: new Set(state.sessions.map(item => item.id)),
      nowMs: Date.now(),
    };
    const made = appshotAttachment(event, `appshot-${crypto.randomUUID()}`);
    if ("refused" in made) {
      setAppshotNotice({ title: "Nothing attached", message: made.refused, tone: "error" });
      return;
    }
    let destination: AppshotDestination;
    let attachment = made.attachment;
    try {
      destination = (await bridgeApi.getEverywhereSettings()).settings.appshotDestination ?? "automatic";
      if (hasPicture(attachment)) {
        const picture = await (await fetch(attachment.dataUri)).blob();
        attachment = { ...attachment, ...await prepareImage(picture) };
      }
    } catch (value) {
      setAppshotNotice({ title: "Nothing attached", message: friendlyError(errorMessage(value), "Bridge couldn't attach the window."), tone: "error" });
      return;
    }
    const choice = resolveAppshotDestination(destination, routing);
    if (choice.target.kind === "newChat" && !adaptersReady && !appshotField(choice.target)) {
      setAppshotNotice({ title: "Nothing attached", message: "Bridge can't open a new chat until a model is available. Sign in to Codex, Claude or OpenCode, then try again.", tone: "error" });
      return;
    }
    attachAppshot(choice.target, attachment);
    const notice = [choice.notice, made.notice].filter(Boolean).join(" ");
    setAppshotNotice(notice ? { title: "Appshot attached", message: notice, tone: "warning" } : undefined);
  };
  const takeAppshotRef = useLatest(takeAppshot);
  useEffect(() => {
    const unlisten = bridgeApi.onAppshot(event => void takeAppshotRef.current(event));
    return () => { void unlisten.then(stop => stop()); };
  }, [takeAppshotRef]);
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
  // Until the sidebar is there: a machine that stopped answering must not be
  // the only one this window can show.
  const machineMenu = <div className="absolute bottom-3 left-3 z-10 w-56"><MachineMenu awayOnly={!startupError} /></div>;
  if (!health || !modelSetup || !stateLoaded || !draftsReady) return startupError
    ? <div className="relative grid h-[100dvh] place-items-center overflow-hidden bg-background text-muted-foreground">{startupBanner}<div role="alert" className="relative z-10 flex max-w-md items-center gap-2 px-6 text-center text-xs"><X size={14} className="text-destructive" aria-hidden="true" />{friendlyError(startupError, "Bridge couldn't finish starting. Restart Bridge to try again.")}</div>{machineMenu}</div>
    : <>{startupBanner}<AppShellSkeleton />{machineMenu}</>;
  const hasExistingBridgeData = state.projects.length > 0 || state.workspaces.length > 0 || visibleSessions.length > 0;
  if (shouldShowAgentOnboarding(modelSetup, agentOnboardingComplete, hasExistingBridgeData)) return <div className="relative h-[100dvh] overflow-hidden bg-background"><ModelSetupWizard
    adapters={health.adapters}
    onHealthChange={invalidateHealth}
    onComplete={finishAgentOnboarding}
    onError={setError}
    notice={<DaemonConnectionBanner className="mb-4" />}
    onUpdateCodex={codexUpdate.start}
  />{machineMenu}{error && <TransientAlert title="Setup failed" message={friendlyError(error, "Setup didn't finish. Try again.")} variant="error" action={isCodexVersionError(error) ? { label: "Update Codex", onClick: codexUpdate.start } : undefined} onDismiss={() => setError(undefined)} className="z-[60]" />}{codexUpdateOverlays}</div>;
  // Only the New chat screen still uses the title bar: a chat has its session
  // toolbar, every app draws its own, and Settings has its rail.
  const chromeTitle = session ? chatName(session) : "New Chat";
  // A session view mounts SessionToolbar as its one chrome row.
  const isSessionChrome = view === "workspace" && paradigm !== "grid" && !!session;
  // Settings takes the sidebar's place with its own rail and title strip.
  const settingsView = SETTINGS_VIEWS.has(view);
  // Every app opens full screen the same way: the chat sidebar steps aside
  // and the app's toolbar carries Home and the history chevrons instead.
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
  const openAgentSettings = () => { setSettingsSection("codingAgents"); setView("settings"); };
  const effectiveSettings = session ? currentChatConfiguration?.settings : draftSettings.settings;
  const accessModeProps = {disabled:busy,policy:effectiveSettings ? {...(permissionPolicy ?? {workerPromptProposalRoles:[],updatedAt:""}),autoApproveProviderPermissions:effectiveSettings.access === "full"} : undefined,onChange:(mode: AccessMode) => void changeChatOptions(mode)};
  const composerHasModelPicker = !session || session.kind === "direct" || session.kind === "orchestrator";
  const draftAgent = configuredAgents.find(agent => draftSettings.settings?.target.kind === "agent" && agent.id === draftSettings.settings.target.agentId) ?? null;
  const selectDraftAgent = (agent: AgentDefinition | null) => {
    // A specialist runs as a worker on the user's own login, so an
    // account picked earlier in this draft goes with the switch.
    const model = newChatDraft?.overrides?.model;
    if (agent?.id) setNewChatDraft(current => current && { ...current, incognito: false });
    patchDraft({target:agent?.id ? {kind:"agent",agentId:agent.id} : {kind:"orchestrator"}, ...(agent?.id && model?.account ? {model:{harness:model.harness,model:model.model}} : {})});
  };
  // An incognito chat runs outside any project, with no agent to pick.
  const draftAgents = !session && state.workspaces.length > 0 && !newChatDraft?.incognito ? {
    agents:configuredAgents.filter(item => item.enabled && item.role !== "orchestrator"),
    selected:draftAgent,
    onSelect:selectDraftAgent,
    onCreate:() => setView("saved-setups"),
  } : undefined;
  // A cloud chat's agent is signed in on its own computer, with nothing of this one to allow.
  const inCloud = session ? session.cloud === true : newChatDraft?.cloud === true;
  const composerAdapters = inCloud ? adapters.filter(adapter => isAgent(adapter.id)) : adapters;
  const composerAccounts = inCloud ? [] : providerAccounts;
  const openCloudSettings = () => { setSettingsSection("cloud"); setView("settings"); };
  const chatTools = inCloud ? undefined : session
    ? !session.parentSessionId && session.kind !== "worker" ? {sessionId:session.id,harness:session.harness,account:session.account ?? null} : undefined
    : draftSettings.settings ? {
      draft:{harness:draftSettings.settings.model.harness,account:draftSettings.settings.model.account ?? null,workspaceId:draftSettings.settings.workspaceId ?? null},
      choice:newChatDraft?.toolSelection ?? null,
      disabled:busy,
      onChoiceChange:setDraftToolSelection,
    } : undefined;
  const accessControl = <><AccessControl {...accessModeProps} />
    <ChatOptionsControl key={session?.id ?? "new-chat"} settings={effectiveSettings} disabled={busy} tools={chatTools} agents={draftAgents} onNewChat={session && workspace ? () => openWorkspaceDraft(workspace.id) : undefined} onInputChange={input => {if(session) void changeChatOptions(effectiveSettings?.access ?? "ask",input);else patchDraft({activeTurnInput:input});}} onOpenDefaults={() => {setSettingsSection("chatDefaults");setView("settings");}} onContinue={session ? () => {
      const source=session.id;const workspaceId=session.workspaceId;
      showNewChat({workspaceId:workspaceId ?? null,carryFromSessionId:source,overrides:effectiveSettings ? defaultsFromSettings(effectiveSettings) : {}});
      setWelcomeWorkspaceId(workspaceId ?? null);setView("workspace");
    } : undefined} />
  </>;
  // Account quota lives in the sidebar rail, reading the same provider
  // overviews the menu-bar meter does. The composer shows the model's own
  // context window instead: the two are different things.
  const usageDot = <ChatUsageDot rail adapters={health?.adapters} onOpenUsage={() => setView("usage")} onSignIn={provider => setLoginTarget({ provider })} />;
  const contextRing = session ? <ContextRing
    percent={session.contextPercent}
    model={session.model ? modelLabel(session.model) : null}
    active={contextLensFor === session.id}
    onOpen={() => setContextLensFor(session.id)}
  /> : null;
  // With the rail hidden there is no sidebar header to hold them, so the panel
  // toggle and the history chevrons move onto whichever chrome row is mounted.
  // They are the only pointer route back to the sidebar; the keymap keeps ⌘B.
  const sidebarNav = sidebarCollapsed ? (
    <>
      <WindowPanelButton collapsed onToggleCollapsed={() => setSidebarCollapsed(value => !value)} />
      <WindowHistoryChevrons canBack={canBack} canForward={canForward} onBack={goBack} onForward={goForward} />
    </>
  ) : undefined;
  // An app screen that draws its own toolbar takes over the title bar's
  // duties through this context.
  // An app's own toolbar takes over the title bar's leading cluster, so it
  // carries the same Home and history controls while the sidebar steps aside.
  // Mission Control adds the panel button. Its open sidebar has that button and
  // the chevrons in its own header, except at drawer width, where it is away.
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
  // Every app opens the way its old sidebar row did. Terminals and Mission
  // Control also leave the grid paradigm, as their rows always had.
  const activeApp: AppKey | null = view === "personal-app" && personalAppId ? personalKey(personalAppId) : appForView(view, paradigm);
  /** Show one terminal in Agent Fleet, reopening it there when it was closed. */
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
    // The launcher's ordinary search starts with the index, like typing in
    // the field; only `/find` asks for the deep stage up front.
    // The search lives in the chat sidebar, which an app's view hides.
    if (appView) goHome();
    setSidebarCollapsed(false);
    setNavOpen(true);
    setSidebarSearch(current => ({ query, nonce: (current?.nonce ?? 0) + 1 }));
  };
  // A chosen search hit. App state holds no archived chat, so an archived one
  // opens read-only in Archived chats by its ID, never through `openSession`,
  // which would land on New Chat. A live hit that has since gone reports
  // false and the search stays open.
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
  // Back from an archived result: the place the search was open in, and the
  // search itself with the same answer, row and scroll.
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

  const unsentNewChat = {
    drafts,
    onOpen: () => reopenNewChat(resolvedWelcomeWorkspaceId ?? ""),
    onDiscard: () => { drafts.put(NEW_CHAT_DRAFT, EMPTY_DRAFT); drafts.flush(); },
  };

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
  const updateToast = availableUpdate && (
    <UpdateToast
      key={updateKey(availableUpdate)}
      update={availableUpdate}
      onInstall={installUpdateAndRestart}
      onDismiss={() => setUpdateChoice({ key: updateKey(availableUpdate), notice: "dismissed" })}
    />
  );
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
    <AllEventsFeed store={liveEvents} digest={sidebarDigest}>{events => <BridgeSidebar
      mobileOpen={navOpen}
      onCloseMobile={() => setNavOpen(false)}
      chats={topSessions}
      liveAgents={liveAgents}
      sessions={visibleSessions}
      liveEvents={events}
      sendingChatIds={sendingChatIds}
      subagents={subagents}
      unread={unread.byChat}
      draftIds={draftIds}
      newChatDraft={draftIds.has(NEW_CHAT_DRAFT) && (!newChatOpen || newChatDraft?.incognito) ? unsentNewChat : undefined}
      pullRequests={sidebarPrs}
      trails={trailSummaries}
      onOpenTrail={openTrail}
      trailGrouping={trailGrouping}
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
      account={bridgeAccount}
      onOpenAccount={() => { setSettingsSection("account"); setView("settings"); }}
      onSignOut={() => void bridgeApi.signOutAccount().catch(cause => setError(friendlyError(cause, "Couldn't sign out.")))}
      updateVersion={updateNotice === "dismissed" ? availableUpdate?.version : undefined}
      onShowUpdate={() => { if (availableUpdate) setUpdateChoice({ key: updateKey(availableUpdate), notice: "recalled" }); }}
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
      // Only while a chat is open: the Welcome screen owns its own draft, so
      // a mention there would land in a composer nobody can see.
      onMentionChat={session ? mentionChat : undefined}
      onForkChat={chat => void forkChatFromSidebar(chat)}
      onSaveChatAsWorkflow={chat => void saveChatAsWorkflow(chat)}
      onLearnFromChat={chat => setLearnFrom({ id: chat.id, title: chatName(chat) })}
      onBenchmarkChats={benchOn ? sessionIds => openBench({ sessionIds }) : undefined}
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
    />}</AllEventsFeed>
  );
  const welcomeWorkspace = state.workspaces.find(item => item.id === resolvedWelcomeWorkspaceId) ?? null;
  const floatingNotices = !settingsView && !appView;
  const windowBanners = <>
    {!adaptersReady && !settingsView && <Alert variant="warning" glass={floatingNotices} size="sm"><AlertTitle>No model adapters available</AlertTitle><AlertDescription>Bridge remains accessible, but chats and orchestrators are disabled until Codex, Claude, or OpenCode is installed and signed in.</AlertDescription></Alert>}
    {!settingsView && <HealthWarnings warnings={health.warnings ?? []} glass={floatingNotices} />}
    {/* Last: its always-mounted status region must not add a gap above the rest. */}
    <DaemonConnectionBanner glass={floatingNotices} />
  </>;

  // Chrome is not text: a double click on empty canvas or a label selects
  // nothing. Content opts back in with `select-text`, and editing surfaces stay
  // selectable through the base layer in index.css.
  return <AppNavigationContext.Provider value={appNavigation}><div data-fullscreen={chromeFullscreen ? "" : undefined} className="u-app-shell relative flex h-[100dvh] flex-row select-none overflow-hidden text-foreground">
    <ThemeBackdrop />
    {/* Hidden rather than unmounted, so its search and scroll survive a visit
        to Settings. */}
    <div className={settingsView || (appView && !missionSidebarShown && !(missionView && navOpen)) ? "hidden" : "contents"}>{sidebar}</div>
    <div data-open-canvas={settingsView || appView ? undefined : ""} className="u-vibrancy-canvas relative z-10 flex min-h-0 min-w-0 flex-1 flex-col bg-background">
    {!isSessionChrome && !settingsView && !appView && <AppTitleBar
      flush
      hideBrand
      title={chromeTitle}
      navOpen={navOpen}
      onOpenNav={() => setNavOpen(true)}
      leading={sidebarNav}
      sidebarHidden={sidebarCollapsed}
    />}
    {/* Over a chat, notices float on glass instead of pushing it down: in the
        title row's empty middle, or under the session's toolbar. An app screen
        and Settings give them a row of their own (NoticeTray). */}
    {!settingsView && !appView && <div className={cn("pointer-events-none absolute inset-x-0 top-1.5 traffic:top-2.5 z-30 mx-auto flex w-full max-w-[min(36rem,calc(100%-18rem))] flex-col gap-1.5 *:pointer-events-auto", isSessionChrome && "top-13 traffic:top-15 max-w-[min(36rem,calc(100%-2rem))]")}>{windowBanners}</div>}
    <AppChromeContext.Provider value={appChrome}><main className="@container/main relative z-10 min-w-0 flex-1 overflow-hidden flex flex-col contain-layout animate-page-mount">
      {view === "projects" ? <ProjectsScreen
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
        onOpenNote={openInNotes}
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
        blockFix={blockFix}
      /></Suspense> : view === "memory" ? <MemoryDialog
        open
        initialBody={memoryDraft}
        adapters={adapters}
        chats={learnableChats(state.sessions)}
        canOpenChat={sessionId => visibleSessionIds.has(sessionId)}
        onOpenChat={openSession}
        onClose={() => {
          setMemoryDraft(null);
          if (navPlaces.index > 0) goBack();
          else setView("workspace");
        }}
        onError={setError}
      /> : view === "workflows" ? <Suspense fallback={<AppScreenLoading app="workflows" />}><WorkflowsScreen projects={state.projects} onContinueInChat={result => { setState(result.state); openSession(result.sessionId); }} initialDraft={workflowDraft} onDraftOpened={clearWorkflowDraft} focusRun={focusWorkflowRun} onRunFocused={clearFocusWorkflowRun} /></Suspense> : view === "marketplace" ? <Suspense fallback={<AppScreenLoading app="store" />}><MarketplaceScreen onOpenApp={openApp} /></Suspense> : view === "personal-app" && personalAppId ? <PersonalAppSurface key={personalAppId} appId={personalAppId} onOpenSettings={() => { setSettingsSection("permissions"); setView("settings"); }} /> : view === "usage" ? <Suspense fallback={<AppScreenLoading app="usage" />}><UsageScreen onError={setError} onOpenMeter={openMeter} insightRequest={insightRequest} /></Suspense> : view === "reviews" ? <Suspense fallback={<AppScreenLoading app="reviews" />}><ReviewsScreen focusJob={reviewFocus} onJobFocused={clearReviewFocus} onOpenChat={sessionId => openSession(sessionId)} /></Suspense> : view === "bench" ? <Suspense fallback={<AppScreenLoading app="bench" />}><BenchPage adapters={adapters} projectName={benchProjectName} request={benchRequest} onRequestOpened={clearBenchRequest} onOpenChat={sessionId => openSession(sessionId)} /></Suspense> : view === "pulls" ? <PullsScreen
        workspaces={state.workspaces}
        projects={state.projects}
        onJumpToFile={jumpFromPulls}
        onAddProject={() => setNewProjectOpen(true)}
      /> : view === "saved-setups" ? <Suspense fallback={<AppScreenLoading app="agents" />}><AgentsScreen adapters={adapters} onOpenSettings={openAgentSettings} onError={setError} /></Suspense> : settingsView ? <Suspense fallback={<SettingsScreenSkeleton />}><SettingsScreen projects={state.projects} onExit={leaveSettings} adapters={adapters} autoApprovals={autoApprovals} key={view} initialSection={view === "archives" ? "archives" : settingsSection} onModelSetupChange={acceptModelSetup} onSuggestionSettingsChange={setSuggestionSettings} onVoiceChanged={() => { refreshVoiceConfig(); voice.retry(); }} onHealthChange={invalidateHealth} availableUpdate={availableUpdate} onUpdate={offerUpdate} onError={setError} storageCopilot={storageCopilot} onOpenTerminal={openTerminal} onMakeInChat={startAppChat} archiveRead={archiveRead} showRow={settingsRow} /></Suspense> : view === "agent-fleet" ? <Suspense fallback={<AppScreenLoading app="terminals" />}><AgentFleet
        workspaces={state.workspaces}
        initialWorkspaceId={workspace?.id ?? welcomeWorkspaceId}
        focus={fleetFocus}
        chatTitle={terminalChatTitle}
        historyToggleRequest={fleetHistoryToggle}
        onOpenChat={openSession}
        onOpenProjects={() => setView("projects")}
        onError={setError}
      /></Suspense> : view === "mission-control" || paradigm === "grid" ? <Suspense fallback={<MissionControlSkeleton sessions={visibleSessions} />}><AllEventsFeed store={liveEvents}>{events => <MissionControl
        sessions={visibleSessions}
        workspaces={state.workspaces}
        projects={state.projects}
        events={events}
        activeSessionId={session?.id}
        onFocusSession={openSession}
        onStopWorker={stopWorker}
        onNewChat={workspaceId => void startChatInWorkspace(workspaceId)}
        onOpenWork={(sessionId, number) => { openSession(sessionId); showWorkInDock(number); }}
        workflowRuns={workflowRuns}
        workflowNames={workflowNames}
        onOpenWorkflowRun={openWorkflowRun}
        onStageChange={setMissionStage}
      />}</AllEventsFeed></Suspense> : session ? <>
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
            // The toggle swaps the Overview card for the dock and back; only a
            // card the reader hid comes back first.
            if (!dock.open && !dockSheet && !overviewPreferred) setOverviewPreferred(true);
            else dispatchDock({ type: "toggle" });
          }}
          dockPanes={dockPanes}
          activePane={dock.pane}
          onOpenPane={pane => dispatchDock({ type: "open-pane", pane })}
          browserOpen={dock.open && dock.pane === "browser"}
          onToggleBrowser={() => dispatchDock(
            // The menu item is a checkbox, so it has to close what it opened:
            // a second activation collapses the dock instead of re-opening the
            // pane that is already showing.
            dock.open && dock.pane === "browser" ? { type: "toggle" } : { type: "open-pane", pane: "browser" },
          )}
          fullscreen={fullscreen}
          onToggleFullscreen={toggleLayoutFullscreen}
          onOpenRouterSettings={!isDirectChat && workspace ? () => openModal("router") : undefined}
          onToggleRecall={() => {
            // Recall reads the conversation, so an expanded pane steps aside first.
            if (dockRef.current.expanded) dispatchDock({ type: "toggle-expanded" });
            setRecallOpen(open => !open);
          }}
          recallOpen={recallOpen}
          actions={hasRepo && workspace && review ? <Button
            variant="outline"
            onClick={() => dispatchDock({ type: "open-pane", pane: "changes" })}
            aria-label={review.scope === "chat"
              ? `Review this chat's changes in ${review.files} ${review.files === 1 ? "file" : "files"}`
              : `Review uncommitted changes in ${review.files} ${review.files === 1 ? "file" : "files"}`}
            // Say which number this is where the number is: the chat's own
            // turns, or (when the chat cannot be measured yet) the folder.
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
          {/* A user-made delegation floats over the chat it was asked from;
              the chat underneath never moves. See `openAside`. */}
          {asideSession && asideSession.id !== session.id && <ChatEventsFeed store={liveEvents} sessionId={asideSession.id}>{events => <AsideChat
            session={asideSession}
            adapters={adapters}
            accounts={providerAccounts}
            events={events}
            pendingMessages={asidePending}
            followUps={followUpQueue(asideSession.id, state.events)}
        onQueuedFollowUp={(queueId, action) => actOnQueuedFollowUp(asideSession.id, queueId, action)}
            working={!!asideSession.activeTurnId || asideSession.status === "working"}
            workspaceFiles={asideFiles}
            onMentionStart={freshenAsideFiles}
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
              // Same path the main chat's control uses, bound to the aside
              // session so the switch never touches the chat underneath —
              // and narrated the same way, inside the aside's conversation.
              // Rethrows so the panel can wear the failure itself.
              setAsideLifecycle(current => current && { ...current, phase: "switching", error: undefined });
              setModelSwitch({ sessionId: asideSession.id, harness, label: model ? modelDisplayName(adapters, harness, model) : harnessLabel(harness) });
              try {
                // Explicit either way, as in the main composer: the harness id
                // is the user's own login.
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
          />}</ChatEventsFeed>}
          <div data-workspace-area="conversation" className={cn("u-picture-column flex-1 min-w-0 flex flex-col relative", dockExpandedVisible && "hidden")}>
            <>
              {mergeRainOwed.has(session.id) && <MergeRain key={session.id} onDone={endMergeRain} />}
              {session.incognito && <div className="shrink-0 px-4 pt-3"><IncognitoNotice harness={session.harness} onEnd={() => void archiveChat(session)} busy={busy} /></div>}
              {recallOpen && (
                <SessionRecallSearch
                  sessionId={session.id}
                  onClose={() => { setRecallOpen(false); setHighlightEntryId(null); }}
                  onJump={entryId => new Promise<boolean>(resolve => {
                    // The highlight draws the whole transcript, so the row
                    // may only exist a frame later. One that still is not
                    // there sits outside this view (an unloaded page or
                    // another branch), and Find says so instead of moving.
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
                <ChatEventsFeed store={liveEvents} sessionId={session.id}>{events => <AgentConversation
                  besideOverview={overviewShown}
                  edgeFade
                  approvalSlot={approvalSlot}
                  session={session}
                  projectName={projectName}
                  onOpenSession={conversationOpenSession}
                  events={events}
                  forestEntries={earlierHistory.entries}
                  activeProcessEntries={forest?.activeProcessEntries}
                  entryWindow={forest?.entryWindow}
                  earlier={earlierHistory}
                  historyError={historyError}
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
                   followUps={followUps}
                   onQueuedFollowUp={actOnOwnQueuedFollowUp}
                   onResolve={resolveApproval}
                   onAnswerQuestion={resolveQuestion}
                   onApproveAutoPlan={session.autoMode ? handleApproveAutoPlan : undefined}
                   onLoadAutoSandbox={session.autoMode ? handleLoadAutoSandbox : undefined}
                   onRequestAutoPlanChanges={session.autoMode ? handleRequestAutoPlanChanges : undefined}
                   onRetryAutoPlan={session.autoMode ? handleRetryAutoPlan : undefined}
                   onCancelAutoRun={session.autoMode ? handleCancelAutoRun : undefined}
                   onFollowUp={session.kind === "harness_subagent" ? undefined : followUpToComposer}
                   onContinueNow={continuesInComposer(session) ? continueCutOffChat : undefined}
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
                  onRewindEntry={session.kind === "harness_subagent" || session.cloud ? undefined : conversationRewindEntry}
                  leafEntryIds={leafEntryIds}
                  stopping={stopping}
                  onInterrupt={session ? requestStop : undefined}
                  leading={memoryUsedChip}
                  onBackgroundWork={backgroundWork.publish}
                />}</ChatEventsFeed>
                {/* Soft fades into the top bar and the composer without a CSS
                    mask-image on the scroller ancestor, which triggers WKWebView
                    backing-store flashes when streaming lines grow the scroll
                    height. The top one waits until something is scrolled above. */}
                <div aria-hidden="true" data-edge-fade="top" className="pointer-events-none absolute inset-x-0 top-0 h-8 bg-gradient-to-b from-background to-transparent opacity-0 transition-opacity peer-data-[scrolled-from-top]/transcript:opacity-100 picture:hidden" />
                <div aria-hidden="true" data-edge-fade="bottom" className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background to-transparent picture:hidden" />
              </div>
              <div className="relative z-10 flex-none safe-bottom">
                {/* A follow-up the provider cannot take mid-turn is held, not
                    dropped. Saying so is the difference between a considered
                    queue and an agent that ignored you. */}
                {queuedFollowUpCount > 0 && <div data-own-look="" className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex items-center gap-2 h-[30px] px-3.5 rounded-full text-muted-foreground text-xs" role="status">
                    <Clock3 size={12} aria-hidden="true" />
                    <span>{`${queuedFollowUpCount} follow-up${queuedFollowUpCount === 1 ? "" : "s"} queued — sent when this step finishes`}</span>
                    <Button variant="ghost" size="compact" onClick={() => actOnOwnQueuedFollowUp(followUps.waiting[0], "send")}>{queuedFollowUpCount === 1 ? "Send now" : "Send next now"}</Button>
                    <Button variant="ghost" size="icon-compact" aria-label={queuedFollowUpCount === 1 ? "Remove the queued follow-up" : "Remove the next queued follow-up"} tooltip="Remove from the queue" onClick={() => actOnOwnQueuedFollowUp(followUps.waiting[0], "remove")}><X aria-hidden="true" /></Button>
                  </div>
                </div>}
                {!isWorkerView && <LimitRecoveryBanner sessionId={session.id} sessionStatus={session.status} adapters={adapters} onError={message => setError(message)} />}
                {handoffCopy && <HandoffNotice key={session.id} copy={handoffCopy} session={session} entries={forest?.entries ?? []} onDismiss={() => setHandoffCopies(current => current.filter(item => item !== handoffCopy))} />}
                {continuation && <div data-own-look="" className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div data-import-continuation={importContinuation?.plan.mode} className="u-glass-soft flex max-w-full items-start gap-2 rounded-card px-3.5 py-2 text-xs text-muted-foreground" role="status">
                    <History size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <span><span className="font-medium text-foreground">{continuation.headline}</span><span className="block">{continuation.detail}</span></span>
                  </div>
                </div>}
                {fallbackNotice && <div data-own-look="" className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex items-center gap-2 h-[30px] px-3.5 rounded-full text-muted-foreground text-xs" role="status">
                    <span>{fallbackNotice}</span>
                  </div>
                </div>}
                {refusedImages.has(session.id) && <div data-own-look="" className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex items-center gap-2 h-[30px] px-3.5 rounded-full text-muted-foreground text-xs" role="status">
                    <span>{IMAGE_NOT_SAVED}</span>
                  </div>
                </div>}
                {agentDispatchNotice && <div data-own-look="" className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex items-center gap-2 min-h-[30px] px-3.5 rounded-full text-muted-foreground text-xs" role="status">
                    <Bot size={12} aria-hidden="true" />
                    <span>{agentDispatchNotice}</span>
                  </div>
                </div>}
                {autoRevisionTarget?.sessionId === session.id && <div data-own-look="" className="mx-auto mb-2 flex max-w-conversation justify-center px-4 sm:px-6">
                  <div className="u-glass-soft inline-flex min-h-[30px] items-center gap-2 rounded-full pl-3.5 pr-1.5 text-xs text-muted-foreground" role="status">
                    <ListChecks size={12} aria-hidden="true" />
                    <span>{`Revising plan v${autoRevisionTarget.revision} : send changes in the composer`}</span>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setAutoRevisionTarget(null)}
                      aria-label="Cancel plan revision"
                    >
                      <X size={12} aria-hidden="true" />
                    </Button>
                  </div>
                </div>}
                <ApprovalSlot slotRef={setApprovalSlot} className="mx-auto max-w-conversation-frame px-4 sm:px-8" />
                {/* A worker gets a steering composer, not the chat composer: what
                    you type amends the objective its orchestrator gave it, and
                    the orchestrator is told so it does not fight the change. */}
                {session.kind === "harness_subagent" ? <div data-own-look="" className="mx-auto flex max-w-conversation items-center gap-3 px-4 py-3 text-meta text-muted-foreground sm:px-6">
                  <span className="flex-1">Started by {harnessLabel(session.harness)} in its parent chat. Runs with that chat’s permissions. Not a Bridge worker.</span>
                  {/* A child waiting on an approval has no turn of its own to interrupt. */}
                  {(turnActive || session.status === "waiting") && <Button variant="outline" onClick={() => void stopWorker(session.id).catch(value => setError(errorMessage(value)))}>Stop subagent</Button>}
                </div> : isWorkerView ? <div className="mx-auto max-w-conversation px-4 sm:px-6">
                  <div className="u-glass-soft flex items-center gap-2.5 rounded-card px-4 py-2.5 text-meta text-muted-foreground"><Bot size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" /><span>This is a background worker. It takes its objective from its orchestrator. Steer it here to amend that objective.</span></div>
                  <SteerComposer sessionId={session.id} steerable={!!workerSteerable} onSteer={steerWorker} className="pt-2" trailing={contextRing}/>
                </div> : <>
                  {session.cloud && <CloudChatNeeds key={session.id} sessionId={session.id} sessionStatus={session.status} />}
                  <ComposerPill
                    layout="dock"
                    appshotTarget={appshotTargetKey({ kind: "chat", sessionId: session.id })}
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
                    onChange={value => { setComposer(value); lastUsedChatRef.current = { sessionId: session.id, atMs: Date.now() }; if (value.trim() && !session.parentSessionId) chatWarmup.typed(session.id); setHarnessShortcutFailure(undefined); setSlashDismissed(false); setSlashIndex(0); setMentionDismissed(false); setMentionIndex(0); setAgentShortcutDismissed(false); setAgentShortcutIndex(0); setHarnessShortcutDismissed(false); setHarnessShortcutIndex(0); refreshReferences(value); }}
                    onSelectionChange={(start, end) => setComposerSelection(current => current?.[0] === start && current[1] === end ? current : [start, end])}
                    onSubmit={() => { lastUsedChatRef.current = { sessionId: session.id, atMs: Date.now() }; void sendPrompt(); }}
                    onKeyDown={onComposerKeyDown}
                    onPaste={handleComposerPaste}
                    onAttachFiles={attachComposerFiles}
                    onPickFiles={canPickFiles() ? () => void pickComposerFiles() : undefined}
                    attachments={attachments}
                    browserSelections={browserSelections.filter(context => context.sessionId === session.id)}
                    onRemoveBrowserSelection={id => setBrowserSelections(current => current.filter(context => context.id !== id))}
                    onRemoveAttachment={id => setAttachments(current => current.filter(attachment => attachment.id !== id))}
                    replyTo={replyTo}
                    replyNotice={replyNotice}
                    onCancelReply={index => { setReplyTo(current => withoutSentReply(current, current?.slice(index, index + 1))); composerRef.current?.focus(); }}
                    onRevealReply={revealConversationEntry}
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
                    stopKeys={ESCAPE_STOP_KEYS[escapeStopBehavior]?.tip}
                    escapeStopArmed={escapeStopArmed}
                    voiceAvailable={voice.available}
                    voiceState={voice.state}
                    voicePreview={voice.preview}
                    voiceDraftPreview={voice.draftPreview}
                    voiceSegments={voice.segments}
                    voiceMeter={voice.meter}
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
                      ? <ChatModelControl adapters={composerAdapters} accounts={composerAccounts} account={session.account ?? null} harness={session.harness} model={session.model ?? null} disabled={busy || turnActive} disabledReason={turnActive ? "Wait for the current response before switching models" : undefined} onChange={(harness, model, account) => void changeChatModel(harness, model, account)} compact roleLabel={session.kind === "orchestrator" ? "Orchestrator" : "Chat"} effort={session.effort} onEffortChange={effort => void changeChatEffort(effort)} speed={session.speed ?? null} onSpeedChange={speed => void changeChatSpeed(speed)} onRefresh={async () => { await bridgeApi.refreshModelCatalogs(); await invalidateHealth(); }} defaults={inCloud ? undefined : homeSettings} onSetUp={openAgentSettings} onBenchmark={benchOn ? (harness, model, effort) => benchmarkModel(harness, model, effort, hasRepo ? workspace?.id : undefined) : undefined} />
                      : <ComposerHarnessLabel harness={session.harness} />}
                    accessControl={accessControl}
                    footer={<ComposerContextStrip
                      workspaces={state.workspaces}
                      workspace={workspace ?? null}
                      worktree={worktreeOn}
                      cloud={inCloud}
                      locked={inCloud || conversationStarted || forest === undefined}
                      lockReason={forest === undefined ? "Chat context is loading." : undefined}
                      mode={session.kind === "orchestrator" || session.kind === "direct" ? session.kind : null}
                      branches={branchWorkspaceId === workspace?.id ? workspaceBranches : []}
                      currentBranch={branchWorkspaceId === workspace?.id ? workspaceBranchCurrent : workspace?.branch ?? null}
                      branchBusy={branchWorkspaceId === workspace?.id && branchBusy}
                      branchError={branchWorkspaceId === workspace?.id ? branchError : null}
                      onSelectWorkspace={id => { if (id === workspace?.id) return; void retargetWorkspace(id, worktreeOn); }}
                      onRequestBranches={() => { if (workspace) void requestWorkspaceBranches(workspace.id); }}
                      onSelectBranch={branch => { if (workspace) void switchWorkspaceBranch(workspace.id, branch); }}
                      onToggleWorktree={() => { if (!workspace) return; void retargetWorkspace(workspace.id, !worktreeOn); }}
                    />}
                    status={(completion.error || harnessShortcutFailure) ? <>
                      <ComposerSuggestionStatus error={completion.error} onRetry={completion.retry} />
                      {harnessShortcutFailure && <p role="alert" className="mt-1 text-caption text-destructive">{harnessShortcutFailure}</p>}
                    </> : undefined}
                  /></>}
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
                overview={<ChatEventsFeed store={liveEvents} sessionId={session.id}>{events => <ChatOverview session={session} workspace={hasRepo ? workspace : undefined} projectName={projectName} entries={forest?.entries} activeLeafId={forest?.head?.activeEntryId ?? null} events={events} completion={forest?.completion} turnActive={turnActive} visible={dock.open && dock.pane === "work" && !fullscreen} onOpenPane={pane => dispatchDock({ type: "open-pane", pane })} onOpenTurn={revealEntryInConversation} />}</ChatEventsFeed>}
              />;
              if (pane === "tasks") return <AllEventsFeed key={session.id} store={liveEvents}>{events => <TasksPane
                chatSessionId={session.id}
                sessions={visibleSessions}
                runtimes={forest?.workerRuntimes}
                queue={forest?.workerQueue}
                pinned={pinnedAgents}
                onTogglePin={togglePinnedAgent}
                focus={agentFocus}
                liveEvents={events}
                reasons={forest?.reasons ?? []}
                onOpenSession={openSession}
                onSteer={steerWorker}
                onStopWorker={stopWorker}
              />}</AllEventsFeed>;
              if (pane === "browser") return <BrowserPane
                key={session.id}
                sessionId={session.id}
                visible={dock.open && dock.pane === "browser" && !fullscreen && !modal && !loginTarget && !newProjectOpen && !forkDraft && !shortcutsOpen && !contextLensFor && !githubLinkChoice && !recallOpen && !navOpen}
                openRequest={browserRequest?.sessionId === session.id ? browserRequest.page : undefined}
                onOpenRequestTaken={takeBrowserRequest}
                onAttachSelection={attachBrowserSelection}
                onInvalidateSelection={(tabId, navigationId) => invalidateBrowserSelection(session.id, tabId, navigationId)}
              />;
              if (pane === "device") return <DevicePane key={session.id} sessionId={session.id} visible={dock.open && dock.pane === "device" && !fullscreen} onAttachPicture={file => attachComposerFiles([file])} />;
              if (pane === "transcript") return <ChatEventsFeed key={session.id} store={liveEvents} sessionId={session.id}>{events => <TranscriptPane
                sessionId={session.id}
                events={events}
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
              />}</ChatEventsFeed>;
              // Before the workspace guard: an inbox is about an account, not a
              // tree, and the dock advertises it as always available. Left
              // below this line it rendered nothing in exactly the direct-chat
              // case the always-available descriptor exists to support.
              if (pane === "inbox") return <ConnectorPane key="inbox" visible focusItemKey={connectorFocus} onUnreadChange={setConnectorUnread} onClose={() => dispatchDock({ type: "toggle" })} />;
              if (pane === "page") return <Suspense fallback={<NotePageSkeleton />}><PagePane
                key={session.id}
                pageId={chatPage}
                visible={dock.open && dock.pane === "page" && !fullscreen}
                adapters={adapters}
                workspaces={state.workspaces}
                sessions={visibleSessions}
                chatTitle={terminalChatTitle}
                blockFix={blockFix}
                onShowPage={showChatPage}
                onOpenInNotes={openInNotes}
                onOpenChat={openSession}
                onError={setError}
              /></Suspense>;
              if (!workspace) return null;
              /* Keyed on the workspace: these panes hold open buffers, shells,
                 and relative paths, and none of that survives a change of tree.
                 Without the key a save would aim the old path at the new
                 workspace. */
              if (pane === "github") return <GitHubPane key={workspace.id} workspaceId={workspace.id} workspaceBranch={workspace.branch ?? null} sessionId={session?.id} intent={githubIntent} onJumpToFile={jumpToReviewComment} />;
              if (pane === "changes") return <ChangesPanel key={`${workspace.id}:${session.id}`} workspace={workspace} sessionId={session.id} chatSignal={chatChanges.signal} visible={dock.open && dock.pane === "changes"} gitActions={chatGitActions} checkout={checkout} turnActive={turnActive} remoteReady={remoteReady} onRemoteChange={recordRemote} onQuote={quoteToComposer} onOpenFile={openFileInDock} onSaved={() => { refreshRemote(); void refreshWorkspaceStats(workspace.id); void chatPrs.reload(true); }} />;
              if (pane === "code") return <Suspense fallback={<PanelLoading label="Loading editor"/>}><CodePanel key={workspace.id} workspaceId={workspace.id} visible={dock.open && dock.pane === "code"} reveal={codeReveal} driftSignal={`${workspace.dirtyFiles}:${workspace.additions}:${workspace.deletions}`} onSaved={() => void refreshWorkspaceStats(workspace.id)}/></Suspense>;
              return <Suspense fallback={<PanelLoading label="Loading terminal"/>}><TerminalPane key={workspace.id} workspaceId={workspace.id} workspacePath={workspace.path ?? undefined} chatId={session?.id} visible={dock.open && dock.pane === "terminal" && !fullscreen} onActivity={setTerminalActivity}/></Suspense>;
            }}
          </SessionDock>
        </section>
      </> : <Welcome
        key={`new-chat-${welcomeRun}`}
        drafts={drafts}
        choices={newChatDraft}
        imagesRefused={refusedImages.has(NEW_CHAT_DRAFT)}
        onOpenThemes={openThemes}
        seed={appChatRequest}
        onSeedTaken={takeAppChatRequest}
        accessControl={accessControl}
        cloud={inCloud}
        onChooseCloud={setDraftCloud}
        onOpenCloudSettings={openCloudSettings}
        modelDefaults={draftAgent || inCloud ? undefined : homeSettings}
        onSetUpAgents={openAgentSettings}
        onBenchmark={benchOn ? benchmarkModel : undefined}
        onVoiceSetup={() => { setSettingsSection("voice"); setView("settings"); }}
        adapters={adapters}
        harness={welcomeHarness}
        model={welcomeModel}
        knownLabel={welcomeKnownLabel}
        loading={draftSettings.loading}
        accounts={composerAccounts}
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
        selectedAgent={draftAgent}
        defaultsNotice={draftSettings.error ?? undefined}
        defaultsLoading={draftSettings.loading}
        onToggleWorktree={() => {
          const createWorktree = !(draftSettings.settings?.createWorktree ?? false);
          // The guide's isolated default follows the person's own last choice.
          if (firstRunArmed) firstRunIsolationOff.current = !createWorktree;
          patchDraft({createWorktree});
        }}
        onStartChat={(text, initialAttachments) => startChatOrShortcut(text, initialAttachments)}
        harnessShortcutFailure={harnessShortcutFailure}
        onDraftChange={() => { setHarnessShortcutFailure(undefined); chatPrewarm.touch(); }}
        onNewWorkspace={() => void createWorkspaceFromFolder()}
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
    {appshotNotice && <TransientAlert
      title={appshotNotice.title}
      message={appshotNotice.message}
      variant={appshotNotice.tone}
      onDismiss={() => setAppshotNotice(undefined)}
    />}
    {archiveNotice && <TransientAlert
      title={archiveNotice.title ?? "Chat archived"}
      message={archiveNotice.message}
      variant={archiveNotice.retained ? "warning" : "success"}
      onDismiss={() => setArchiveNotice(undefined)}
    />}
    {codexUpdateOverlays}
    <LinkMenu bridgeTarget={bridgeLinkTarget} onError={reason => setError(friendlyError(reason, "Couldn't open the link."))} />
    {githubLinkChoice && <GithubLinkDestinationDialog
      subject={describeGithubLink(githubLinkChoice.link)}
      repository={`${githubLinkChoice.link.owner}/${githubLinkChoice.link.name}`}
      url={githubLinkChoice.url}
      onOpenInline={() => void openGithubLinkInline(githubLinkChoice)}
      onOpenInBrowser={() => { void openInSystemBrowser(githubLinkChoice.url); setGithubLinkChoice(undefined); }}
      onCancel={() => setGithubLinkChoice(undefined)}
    />}

    {/* One stack. Over a chat: top-right and below the chrome row, because
        bottom-right used to put connector and CI toasts over the composer's
        send button. On an app screen and in Settings: a row of the page. */}
    {floatingNotices && <NoticeSlot host={noticeHost} floating />}
    <NoticeTray host={noticeHost}>
    {updateNotice === "recalled" && updateToast}
    {!floatingNotices && <div className="flex flex-col gap-1.5 px-5 has-data-[slot=alert]:border-b has-data-[slot=alert]:border-foreground/8 has-data-[slot=alert]:py-2">{windowBanners}</div>}
    <AttentionToasts
      toasts={attentionToasts}
      onOpen={toast => {
        setAttentionToasts(current => current.filter(item => item.key !== toast.key));
        openSession(toast.sessionId);
      }}
      onDismiss={key => setAttentionToasts(current => current.filter(toast => toast.key !== key))}
      onAction={toast => {
        // The only remedy so far: deliver input stranded behind a stopped agent.
        // Any answer means the queue is handled; a failure rejects, and the
        // card stays so the person can try again.
        void bridgeApi.deliverQueuedInput(toast.sessionId)
          .then(() => setAttentionToasts(current => current.filter(item => item.key !== toast.key)))
          .catch(error => setError(errorMessage(error)));
      }}
    />
    {/* Above the CI stack: a person waiting on a reply outranks a check run. */}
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
        const undo = toast.added.newTrail
          ? ungroupTrail(toast.added.trailId)
          : bridgeApi.removeTrailMember(toast.added.trailId, toast.added.member);
        void undo.catch(error => setError(errorMessage(error)));
      }}
      onDismiss={key => setTrailToasts(current => current.filter(item => item.key !== key))}
    />
    {folderTrust.question && <FolderTrustToast
      key={folderTrust.question.folder}
      question={folderTrust.question}
      onAnswer={folderTrust.answer}
      onDismiss={folderTrust.dismiss}
    />}
    {linkedTheme && <LinkedThemeToast
      key={linkedTheme.theme.id}
      added={linkedTheme}
      onOpen={() => { setLinkedTheme(null); openThemes(); }}
      onUndo={() => {
        setLinkedTheme(null);
        linkedTheme.undo().catch(error => setError(friendlyError(error, "Couldn't put your theme back.")));
      }}
      onDismiss={() => setLinkedTheme(null)}
    />}
    {handoffArrival && <HandoffToast
      arrival={handoffArrival}
      onRetry={() => void openHandoff(handoffArrival)}
      onDismiss={() => setHandoffArrival(null)}
    />}
    {importToast && <ImportToast
      job={importToast}
      onOpen={() => { setImportToast(null); setSettingsSection("import"); setView("settings"); }}
      onDismiss={() => setImportToast(null)}
    />}
    {/* Behind the error alert on purpose: a failure to act outranks CI news. */}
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
    {/* Last: an update can wait behind anything happening now. */}
    {updateNotice === "new" && updateToast}
    </NoticeTray>

    {/* Once per agent: Cursor and Antigravity limits are off by default. */}
    <LimitsPrompt harness={session?.harness} />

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
    {learnFrom && <LearnFromChatDialog key={learnFrom.id} chat={learnFrom} onClose={() => setLearnFrom(null)} />}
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
    {bridgeCommand.overview && <BridgeCommandDialog overview={bridgeCommand.overview} onClose={bridgeCommand.close} />}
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
    <ShortcutsSheet open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} onCustomize={() => { setShortcutsOpen(false); setSettingsSection("shortcuts"); setView("settings"); }} />
    <AppLauncher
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
    />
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
    <PathPrompt />
    <ThemeEditorHost />
    <TrialBar />
  </div></AppNavigationContext.Provider>;
}

function PanelLoading({ label }: { label: string }) {
  return <SkeletonPanel label={label} className="absolute inset-0" />;
}

/** The window before state arrives: the sidebar and the composer, as placeholders. */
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

function updateKey(update: UpdateInfo): string {
  return `${update.channel}:${update.version}`;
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
const IMAGE_NOT_SAVED = "This image can't be saved with your draft. Send it before you close Bridge.";
const NO_OVERRIDES = {};

function Welcome({ drafts, choices, imagesRefused, onOpenThemes, seed, onSeedTaken, defaultsLoading, adapters, accounts, account, harness, model, knownLabel, loading, slashCommands, suggestionSettings, effort, onSelectEffort, speed, onSelectSpeed, onSelectModel, busy, canStartChat, onStartChat, harnessShortcutFailure, onDraftChange, onNewWorkspace, onHealthChange, workspaces, workspace, projectName, worktree, sessionKind, onSelectSessionKind, autoMode, onSelectAutoMode, incognito, onLeaveIncognito, voiceProvider = "local", voiceProviderLabel: welcomeVoiceProviderLabel, branches, currentBranch, branchBusy, branchError, onSelectWorkspace, onRequestBranches, onSelectBranch, onToggleWorktree, accessControl, modelDefaults, onSetUpAgents, onBenchmark, selectedAgent, defaultsNotice, onVoiceSetup, firstRun, cloud, onChooseCloud, onOpenCloudSettings }: {
  /** Holds this composer's words and images while another screen is open. */
  drafts: ComposerDrafts;
  /** The project, model and mode picked for this chat, saved with its words. */
  choices: NewChatChoices | null;
  /** An attached image could not be saved. */
  imagesRefused: boolean;
  onOpenThemes: () => void;
  /** The first-run guide, while it is open; the screen supplies the rest. */
  firstRun?: Omit<ComponentProps<typeof FirstRunGuide>, "showAddProject" | "canUseExample" | "onAddProject" | "onUseExample">;
  selectedAgent: AgentDefinition | null;
  defaultsNotice?: string;
  /** Project defaults still loading: submit waits, and the status line shows a placeholder. */
  defaultsLoading?: boolean;
  onVoiceSetup: () => void;
  slashCommands: import("./types").SlashCommand[];
  suggestionSettings?: SuggestionSettingsSnapshot;
  adapters: import("./types").AdapterDescriptor[];
  harness: Harness;
  model: string | null;
  /** A remembered label for `model`, shown until the catalog has the entry. */
  knownLabel?: string | null;
  /** Text for this composer that came from elsewhere in the window (the
   *  Store's "Build an MCP app"). It joins what is typed, unsent, and is
   *  taken once. */
  seed?: string | null;
  onSeedTaken?: () => void;
  /** The host is still resolving this draft's defaults. */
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
  /** Owning project name for the hero — resolved from `workspace.projectId`,
   *  which can differ from the workspace's own title. */
  projectName?: string;
  worktree: boolean;
  /** Only offered with a workspace; a chat without one is always direct. */
  sessionKind: WorkspaceSessionKind;
  onSelectSessionKind: (kind: WorkspaceSessionKind) => void;
  /** Whether the new chat starts in Auto mode (`Normal | Auto` top toggle). */
  autoMode: boolean;
  onSelectAutoMode: (autoMode: boolean) => void;
  /** Whether the new chat starts incognito: erased when it ends. */
  incognito: boolean;
  /** Turns the incognito draft back into an ordinary new chat. */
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
  /** The composer's access-mode control, owned by App so both composers agree. */
  accessControl?: ReactNode;
  /** What this project's new chats start on, for the model picker's reset. */
  modelDefaults?: ComponentProps<typeof ChatModelControl>["defaults"];
  /** Opens the settings where agents are installed and signed in. */
  onSetUpAgents: () => void;
  /** Whether the new chat's agent works on a cloud computer. */
  cloud: boolean;
  onChooseCloud: (cloud: boolean) => void;
  onOpenCloudSettings: () => void;
  onBenchmark?: (harness: Harness, model: string, effort: string | null) => void;
}) {
  // Names the owning project in the hero when one is selected, dotted-underlined.
  // Falls back to the workspace title only when it has no distinct project.
  const heroProject = projectName ?? workspace?.title;
  const greeting = welcomeHeadline(heroProject);
  const [rotatingHeadline] = useRotatingHeadline();
  const heroLines = useMemo(() => rotatingHeadline ? projectGreetingLines(heroProject) : [], [heroProject, rotatingHeadline]);
  const sessionModeHintId = useId();
  const autoModeHintId = useId();
  const [initialDraft] = useState(() => incognito ? EMPTY_DRAFT : drafts.peek(NEW_CHAT_DRAFT));
  const [draft, setDraftValue] = useState(initialDraft.text);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(initialDraft.attachments);
  // Same revisioned draft as the chat composer: dictation must see edits that
  // land between its start and its transcript.
  const draftRef = useRef({ text: initialDraft.text, revision: 0 });
  const toHold = useLatest({ attachments, choices, incognito, workspaceId: workspace?.id ?? null });
  const holdDraft = useCallback(() => {
    const { attachments, choices, incognito, workspaceId } = toHold.current;
    if (incognito) return;
    const newChat = choices ?? drafts.peek(NEW_CHAT_DRAFT).newChat ?? { workspaceId };
    drafts.put(NEW_CHAT_DRAFT, { text: draftRef.current.text, attachments, newChat });
  }, [drafts, toHold]);
  const setDraft = useCallback((change: string | ((current: string) => string)) => {
    const current = draftRef.current;
    const text = typeof change === "function" ? change(current.text) : change;
    draftRef.current = { text, revision: current.revision + 1 };
    setDraftValue(text);
    // Held now, not after a render: keystrokes arrive in a transition, and a
    // chat opened mid-word unmounts this composer before that one commits.
    holdDraft();
  }, [holdDraft]);
  // Turning the open composer incognito takes its words out of the saved draft.
  // Leaving incognito hands them back, after any draft that was waiting.
  const wasIncognito = useRef(incognito);
  useLayoutEffect(() => {
    const left = wasIncognito.current && !incognito;
    const entered = !wasIncognito.current && incognito;
    wasIncognito.current = incognito;
    if (entered) drafts.put(NEW_CHAT_DRAFT, EMPTY_DRAFT);
    const waiting = drafts.peek(NEW_CHAT_DRAFT);
    if (left && !isEmptyDraft(waiting)) {
      setAttachments(current => mergeFailedAttachments(current, waiting.attachments));
      setDraft(current => mergeFailedText(current, waiting.text));
    } else holdDraft();
  }, [draft, attachments, choices, incognito, drafts, holdDraft, setDraft]);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    if (seed === null || seed === undefined) return;
    setDraft(current => current.trim() ? `${current.trimEnd()}\n${seed}` : seed);
    onSeedTaken?.();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [seed, onSeedTaken, setDraft]);
  // With no folder yet, the screen's one "Add project" is the guide's first step.
  const guideAddProject = workspaces.length === 0;
  const guidePlainFolder = firstRun?.plainFolder ?? null;
  // When a guide button that started a folder pick is gone, its work is done
  // and focus would fall to the page: it goes to the composer instead.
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
  useAppshotInbox(appshotTargetKey({ kind: "newChat" }), arrived => setAttachments(current => [...current, ...arrived]));
  const [composerError, setComposerError] = useState<string>();
  const agent = selectedAgent;
  const submit = () => {
    if (voice.isActive()) { void voice.stop(); return; }
    const typed = draft.trim();
    // A chosen agent rides the same `#agent objective` directive the in-chat shortcut parses.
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
  const pickDraftFiles = async () => {
    setComposerError(undefined);
    try {
      const { images, paths } = await pickAttachments();
      setAttachments(current => [...current, ...images]);
      if (paths.length > 0) {
        setDraft(current => appendFileMentions(current, paths));
        onDraftChange();
      }
    } catch (error) { setComposerError(friendlyError(error, "Couldn't attach the file.")); }
    inputRef.current?.focus();
  };
  const failure = composerError ?? harnessShortcutFailure;
  const modeToggle = !!workspace && !agent && !cloud;
  return <div data-workspace-area="conversation" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-6 sm:px-10 sm:py-8 animate-page-enter">
    {/* An incognito chat is a plain direct chat, so Auto mode is not offered. */}
    <div className="flex min-h-8 shrink-0 justify-center">
      {!incognito && !cloud && <AutoModeToggle
        value={autoMode ? "auto" : "normal"}
        onChange={next => onSelectAutoMode(next === "auto")}
        disabled={busy || !canStartChat}
        describedBy={autoModeHintId}
      />}
    </div>
    <div className="mx-auto my-auto w-full max-w-3xl pb-viewport-lg pt-8 u-picture-panel picture:pb-8">
    {!adapters.some(adapter => adapter.available && adapter.id !== "bridge") && <div className="mb-10 rounded-xl border border-border bg-card p-4">
      <h2 className="text-sm font-medium">Connect your first agent</h2>
      <p className="mt-1 mb-3 text-ui text-muted-foreground">Install an agent and sign in here. Bridge handles the setup commands.</p>
      <ManagedAgentsPanel adapters={adapters} onChanged={onHealthChange} />
    </div>}
    {incognito ? <IncognitoIntro harness={harness} onLeave={onLeaveIncognito} disabled={busy} /> : <h1 className="mb-7 text-balance text-center font-display text-2xl font-medium leading-tight tracking-tight text-foreground sm:text-3xl">
      {heroLines.length
        ? <StreamingGreeting key={heroProject} lines={heroLines} projectClassName="font-semibold" />
        : greeting.parts.map((part, index) => <span key={index} className={part.kind === "project" ? "font-semibold" : undefined}>{part.text}</span>)}
    </h1>}
    {firstRun && !incognito && <FirstRunGuide
      {...firstRun}
      // With no folder yet, the screen's one "Add project" is the guide's first step.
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
    {/* Over what follows it, so an open picker is not painted through. */}
    <div className="relative z-10">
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
      onPickFiles={canPickFiles() ? () => void pickDraftFiles() : undefined}
      attachments={attachments}
      appshotTarget={appshotTargetKey({ kind: "newChat" })}
      onRemoveAttachment={id => setAttachments(current => current.filter(attachment => attachment.id !== id))}
      voiceAvailable={voice.available}
      voiceState={voice.state}
      voicePreview={voice.preview}
      voiceDraftPreview={voice.draftPreview}
      voiceSegments={voice.segments}
      voiceMeter={voice.meter}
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
      // Opening a project (typing a bare repo URL, or the folder `+` below)
      // needs no adapter — only starting an actual chat turn does, and
      // submitNewChatDraft already guards that with its own adaptersReady
      // check. Gating the whole composer on canStartChat would block adding
      // a project before any adapter is installed.
      disabled={busy}
      // The unstarted draft is a real chat-in-waiting: let the model be chosen
      // before the first message, the same picker the session composer uses.
      modelControl={<ChatModelControl adapters={cloud ? adapters.filter(adapter => isAgent(adapter.id)) : adapters} accounts={agent ? undefined : accounts} account={account} harness={harness} model={model} knownLabel={knownLabel} loading={loading} disabled={busy || !canStartChat} onChange={onSelectModel} effort={effort} allowedEfforts={agent ? WORKER_EFFORTS : undefined} onEffortChange={onSelectEffort} speed={speed} onSpeedChange={agent ? undefined : onSelectSpeed} compact roleLabel="Chat" onRefresh={async () => { await bridgeApi.refreshModelCatalogs(); }} defaults={modelDefaults} onSetUp={onSetUpAgents} restartNote={false} onBenchmark={onBenchmark} />}
      accessControl={accessControl}
      // ComposerFrame insets the footer to align with the inner column;
      // the mode toggle stays flush with the composer's right edge.
      // An incognito chat runs outside any project, so there is no project,
      // branch, worktree or agent to pick.
      footer={workspaces.length > 0 && !incognito ? <ComposerContextStrip
        workspaces={workspaces}
        workspace={workspace}
        worktree={worktree}
        locked={false}
        disabled={busy}
        branches={branches}
        currentBranch={currentBranch}
        branchBusy={branchBusy}
        branchError={branchError}
        onSelectWorkspace={onSelectWorkspace}
        onRequestBranches={onRequestBranches}
        onSelectBranch={onSelectBranch}
        onToggleWorktree={() => onToggleWorktree(draft.trim() || undefined)}
        cloud={cloud}
        onChooseCloud={agent ? undefined : onChooseCloud}
        trailing={modeToggle && <SessionModeToggle value={sessionKind} onChange={onSelectSessionKind} disabled={busy || !canStartChat} describedBy={sessionModeHintId} />}
      /> : undefined}
    />
    {/* One reserved line for status, so a notice that comes and goes on
        first load does not shift the centered hero. */}
    <div className="mt-1.5 min-h-5 px-2.5 text-left">
      {defaultsNotice ? <p role="status" className="text-caption text-muted-foreground">{defaultsNotice}</p> : defaultsLoading && <SkeletonRegion label="Loading project defaults" className="py-1"><Skeleton className="h-2.5 w-32" /></SkeletonRegion>}
      {cloud && <CloudDraftNote workspaceId={workspace?.id ?? null} harness={harness} onSetUp={() => void onStartChat(SET_UP_MESSAGE)} onOpenSettings={onOpenCloudSettings} />}
      {failure && <p role="alert" className="text-caption text-destructive">{failure}</p>}
      {imagesRefused && <p role="status" className="text-caption text-muted-foreground">{IMAGE_NOT_SAVED}</p>}
      <ComposerSuggestionStatus error={completion.error} onRetry={completion.retry} />
    </div>
    </div>
    {!incognito && !firstRun && <ThemesHint onOpen={onOpenThemes} />}
    {!incognito && <span id={autoModeHintId} className="sr-only">{chatRunModeDescription(autoMode ? "auto" : "normal")}</span>}
    {modeToggle && <span id={sessionModeHintId} className="sr-only">{sessionModeDescription(sessionKind)}</span>}
    {incognito ? null : workspaces.length === 0 ? !firstRun && <div className="mt-6 flex justify-center">
      <Button variant="outline" onClick={onNewWorkspace}><Plus size={13} aria-hidden="true" />Add project</Button>
    </div> : <section aria-label="Choose a project" className="mt-10">
      <div className="mb-1 flex items-center justify-between pl-2.5">
        <h2 className="text-caption font-medium text-faint">Projects</h2>
        <Button variant="ghost" onClick={onNewWorkspace}><Plus size={12} aria-hidden="true" />Add project</Button>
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
