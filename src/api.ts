import { errorMessage } from "./errors";
import { createAppStateReader } from "./appStateDelta";
import { mockDefaultsView, mockSaveDefaults, mockResolveSettings, mockSessionSettings } from "./chatDefaultsMock";
import { mockChatTools, mockSaveFirstToolChoice, mockUpdateChatTools } from "./chatToolsMock";
import type { GetChatToolsParams, GetChatToolsResult, UpdateChatToolsParams, UpdateChatToolsResult } from "./protocol/generated/protocol";
import type { ArrangeChatsParams, ChatLayout } from "./protocol/generated/protocol";
import type { DeviceList, DeviceShutDown, DeviceStream, RunShellCommandResult, StopBackgroundTaskResult, StopShellCommandResult } from "./protocol/generated/protocol";
import type { ArtifactStorageDeleted, ArtifactStorageList, ArtifactStorageValue, ArtifactStorageWritten, DeleteArtifactStorageParams, GetArtifactStorageParams, ListArtifactStorageParams, SetArtifactStorageParams } from "./protocol/generated/protocol";
import type { ApproveArtifactAppConnectionParams, ApproveArtifactAppConnectionResult, ArtifactAppConnection, CallArtifactAppToolParams, GetArtifactAppConnectionParams, OpenPageAppBlockParams } from "./protocol/generated/protocol";
import { mockDeleteArtifactStorage, mockGetArtifactStorage, mockListArtifactStorage, mockSetArtifactStorage } from "./artifactStorageMock";
import type { ActivePage, AddPageCommentParams, CommentDispatchDecision, NoteCommentsChanged, NotePresenceChanged, PageComments, SetActivePageParams } from "./protocol/generated/protocol";
import { mockAddPageComment, mockDecideCommentDispatch, mockDispatchCommentToAgent, mockListPageComments, mockResolvePageComment, onMockNotesCommentsChanged } from "./commentsMock";
import { mockArrangeChats, mockChatLayout, onMockChatLayoutChanged } from "./chatLayoutMock";
import type { ListOrgInsightsParams, RunOrgInsightParams, UsageListOrgInsightsResult, UsageRunOrgInsightResult } from "./protocol/generated/protocol";
import { mockListOrgInsights, mockRunOrgInsight } from "./orgInsightsMock";
import type { ArrangeProjectsParams, CreateProjectGroupParams, CreateProjectGroupResult, ProjectLayout, SetProjectCollapsedParams, UpdateProjectGroupParams } from "./protocol/generated/protocol";
import { mockArrangeProjects, mockCreateProjectGroup, mockDeleteProjectGroup, mockProjectLayout, mockSetProjectCollapsed, mockUpdateProjectGroup, onMockProjectLayoutChanged, resetMockProjectLayout } from "./projectLayoutMock";
import { projectWorld } from "./projectLayoutRules";
import type { CancelChatPrewarmResult, CreateConfiguredChatSessionParams, PrewarmChatParams, PrewarmChatResult } from "./protocol/generated/protocol";
import type { ChatDefaultsView, SaveChatDefaultsParams, ResolveChatSettingsParams, ResolvedChatSettings, CreateConfiguredChatParams, ConfiguredChatResult, ConfiguredChatSessionResult, ChatSessionSettings, StartChatSessionResult, UpdateChatOptionsParams } from "./protocol/generated/protocol";
import type { ActOnListedThemeParams, AppPreferences, AppPreferenceValues, BrowseThemeListParams, FolderTrust, GetThemeDraftParams, OpenVsxPack, OpenVsxSearchResult, PublishThemeParams, ReadListedPictureParams, RemoveThemeParams, SaveThemePackParams, SaveThemeParams, SearchOpenVsxParams, SelectThemesParams, SharedThemePage, ShareThemeParams, TakeLinkedThemeParams, TakeListedThemeParams, ThemeDraft, ThemeFile, ThemeLibrary, ThemeListing, ThemeListings, ThemeListPage, ThemeWriteResult, WaitingThemes } from "./protocol/generated/protocol";
import { SCENE_THEMES } from "./themes/active";
import { listsOf } from "./themes/lists";
import { createMockLists } from "./themes/mockLists";
import { createMockThemes, mockOpenVsx, mockThemeDrafts } from "./themes/mockThemes";
import type { UnavailableKind } from "./protocol/generated/protocol";
import type { AccountStatus, BeginAccountSignIn, TeamTelemetryStatus, CloudOwners, MyPlaybooks, Playbook, PlaybookDrafts, ProposePlaybookParams, ResolvePlaybookDraftParams, ResolvePlaybookDraftResult, ShareTasteRuleResult, SyncDevices, SyncStatus, DraftOrgPlaybookParams, UsageDraftOrgPlaybookResult } from "./protocol/generated/protocol";
import type { SharedCapabilities, SharedCapabilityKind } from "./protocol/generated/protocol";
import type { CompanionList, CompanionPairing, CompanionSettings, CompanionTestResult } from "./protocol/generated/protocol";
import type { ConnectSlackParams, SetSlackChannelParams, SetSlackPersonParams, SetSlackTeamKeyParams, SlackDirectory, SlackStatus } from "./protocol/generated/protocol";
import { mockConnectSlack, mockDisconnectSlack, mockSetSlackChannel, mockSetSlackPerson, mockSetSlackTeamKey, mockSlackDirectory, mockSlackStatus } from "./slackMock";
import { mockBeginCompanionPairing, mockListCompanions, mockRemoveCompanion, mockSaveCompanionSettings, mockSendCompanionTest } from "./companionMock";
import type { PhoneLinkSettings, PhoneLinkStatus, PhoneOffer } from "./protocol/generated/protocol";
import { mockCancelPhoneOffer, mockCreatePhoneOffer, mockPhoneLinkStatus, mockRenamePhoneDevice, mockResetPhoneLink, mockRevokePhoneDevice, mockSavePhoneLinkSettings } from "./phoneLinkMock";
import type { DeleteEverywhereHistoryResult, EverywhereHistoryScope, EverywhereOverview, EverywhereSettings, EverywhereSettingsSnapshot, ListEverywhereConnectorsResult, ListEverywhereSessionsResult } from "./protocol/generated/protocol";
import { mockDeleteEverywhereHistory, mockEverywhereConnectors, mockEverywhereNativeStatus, mockEverywhereOverview, mockEverywhereSessions, mockEverywhereSettings, mockSaveEverywhereSettings } from "./everywhereMock";
import { NATIVE_UNSUPPORTED, type EverywhereNativeStatus } from "./everywhere";
import { APPSHOT_EVENT, hasPicture, turnWindows, type AppshotEvent } from "./appshots";
import { mockAcknowledgeManagedNotice, mockAcknowledgeTelemetryNotice, mockDeleteCloudData, mockLeaveCloudOwner, mockDraftOrgPlaybook, mockListCloudOwners, mockListMyPlaybooks, mockListPlaybookDrafts, mockListSyncDevices, mockProposePlaybook, mockResolvePlaybookDraft, mockRevokeSyncDevice, mockSetSyncCollection, mockShareTasteRule, mockSyncStatus, onMockSyncChanged } from "./syncMock";
import { mockExecuteSharedSkillChange, mockListSharedSkills, mockPreviewSharedSkillChange, mockPreviewSharedSkillPublish, mockPublishSharedSkill, mockRemoveSharedSkill } from "./sharedSkillsMock";
import type { SharedSkill, SharedSkillList, SharedSkillPublishPreview } from "./protocol/generated/protocol";
import { mockAccountStatus, mockBeginAccountSignIn, mockCancelAccountSignIn, mockSignOutAccount, mockTelemetryStatus, onMockAccountChanged } from "./accountMock";
import type { ReviewFindingDecisionInput, ReviewFindingList, ReviewJob, ReviewJobDetail, ReviewJobList, ReviewJobResult, ReviewJobSettings, ReviewOverview, ReviewTrigger, ReviewActivityEntry, ReviewActivityList } from "./protocol/generated/protocol";
import type { AddTasteRuleParams, ChatLearning, PermissionSuggestionList, ExportTasteRulesParams, ExportTasteRulesResult, ImportTasteRulesParams, ImportTasteRulesResult, ListTasteRulesResult, TasteEvidence } from "./protocol/generated/protocol";
import type { LimitRecoverySettings, LimitRecoveryStatus } from "./protocol/generated/protocol";
import type { AlwaysAllowToolResult, RunWorkflowResult, ShareWorkflowResult, WorkflowDraftResult, WorkflowImportResult, SaveWorkflowResult, Workflow, WorkflowDefinition, WorkflowEventSample, WorkflowList, WorkflowOptions, WorkflowRun, WorkflowRunList, WorkflowRunSnapshot, WorkflowSettings, WorkflowSettingsSnapshot, WorkflowSnapshot, WorkflowSummary, WorkflowTemplate, WorkflowTemplateList, WorkflowTrigger, WorkflowTriggerPreview } from "./protocol/generated/protocol";
import type { DeliverQueuedInputResult, ListAttentionParams, ListAttentionResult, MarkAttentionSeenResult, MarkAttentionUnreadResult, ReportPresenceResult, UnreadSummary } from "./protocol/generated/protocol";
import { mockListAttention, mockMarkAttentionSeen, mockMarkAttentionUnread, mockUnreadSummary, onMockAttentionChanged, pushMockAttention } from "./attentionMock";
import { harnessLabel } from "./utils";
import { mockTerminalWorkspace, mockCreateTerminal, mockSnapshot, mockSaveLayout, mockRenameTerminal, mockCloseTerminal, mockTerminalHistory, mockReopenTerminal, mockDeleteTerminalHistory, mockSearchTerminalHistory } from "./terminal/mock";
import type { TerminalRecord, TerminalSearchHit, TerminalSnapshot, TerminalWorkspace, CreateTerminalParams, TerminalFrame } from "./terminal/types";
import { recordStreamReceipt } from "./streamTiming";
import { observeSendLatency, setLatencyReporter } from "./sendLatency";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { MENU_COMMAND_EVENT, type CommandId } from "./keymap";
import { LAUNCH_EVENT, LAUNCH_REQUEST_EVENT, parseLaunch, type LaunchRequest } from "./launch";
import { normalizeAgentToken } from "./agentMention";
import { createInvokeQueue, goesFirst, invokeLine } from "./invokeQueue";
import { activeWebDaemon } from "./webDaemon";
import { daemonCallStamp, getDaemonConnection, reportDaemonCallFailure, reportDaemonCallSuccess, reportDaemonReattached, reportWebDaemonStatus } from "./daemonConnection";
import { asWireKind, readWireKind } from "./transcript/wire";
import type { AdapterDescriptor, AgentDefinition, ArchiveChatResult, AgentEvent, ApprovalDecision, AutomationAction, AutomationActionResult, AutomationCatalog, AutomationProvider, BaseBranchDivergence, BridgeState, BrowserActionRequest, BrowserBridgeSnapshot, BrowserCloneSnapshot, BrowserFrame, BrowserRouteDecision, BrowserRouteRequest, BrowserSkill, CapabilitySuggestion, CompletionCheckRun, CompletionSummary, ConfigState, EarlierEntries, SessionHistoryPage, CompiledPromptPreviewResult, ExternalLearningTriggerKind, PermissionPolicy, Harness, HarnessConfig, Health, LearningRun, LearningSchedule, LearningState, ListMemoryProjectsResult, ListMemoryRecordsResult, LocalLearningTriggerKind, ReviewMemoryRecordsResult, MemoryRetentionSettings, MarketplaceAction, MarketplaceActionResult, MarketplaceAppAuthState, MarketplaceCatalog, MarketplaceProvider, MemoryCapabilities, MemoryChangedPayload, MemoryCleanUpResult, MemoryCleanupSuggestion, MemoryCleanupSuggestions, MemoryConsolidationSettings, MemoryDreamReport, MemoryDreamStarted, MemoryDreamUndoResult, MemoryExtractionSettings, MemoryInjectionSettings, MemoryModelChoice, MemoryModelSettings, MemoryModelSource, SkippedMemoryModel, MemoryPacketAudit, MemoryRecord, MemorySources, MemoryStory, MemoryTopics, NewChatMemories, ModelProfileDraft, ModelSetupState, OpenCodeCatalog, PromptProviderLayerStatus, PromptRevisionView, PromptSectionMutationResult, PromptSectionStatePayload, PromptStackView, PromptTargetChoice, RemoteBrowserConfig, RouterPreferences, SanitizedTurn, ExportSessionTranscriptResult, TranscriptExportScope, SearchSessionEntriesResult, SessionEntry, SessionStartupPayload, TerminalExit, SessionForestSnapshot, SkillAction, SkillActionResult, SkillCatalog, SkillPreview, SkillProvider, SlashCommand, SlashCommandResolve, TerminalChunk, VerifierCandidate, VerifierManifest, WorkerRepositoryBinding, WorktreeInventoryEntry, WorktreeReclaimResult, WorktreeSweepResult, WorktreeUsage, Workspace, WorkspaceSessionKind } from "./types";
import type { AutomationSaveResult, SaveAutomationParams } from "./types";
import type { AutoPlanProposal, AutoRunActionResult, AutoSandboxOffer, AutoSandboxSetup } from "./types";
import type { AgentArtifactChange, CloudAgentSignIn, CloudProjectsAnswer, CloudProjectsVerb, OrgChange, Artifact, ArtifactImage, ArtifactList, ArtifactReading, ArtifactVersion, ArtifactVersionList, ArtifactsChangedPayload, CopySharedPageResult, DecideArtifactAccessRequestParams, DuplicateArtifactResult, OpenArtifactLinkResult, PublishArtifactResult, RemoveSharedPageResult, ShareArtifactParams, SharedPage } from "./types";
import { isAgent } from "../shared/cloud-projects/agents";
import { mockCallCloudProjects, mockCloudTurn, mockSignInCloudAgent } from "./cloudProjectsMock";
import { mockCopySharedPage, mockDecideAgentArtifactChange, mockDecideOrgChange, mockGetAgentArtifactChange, mockGetOrgChange, mockPinSharedPage, mockRemoveSharedPage, mockSyncSharedPage, mockListArtifacts, mockOpenArtifactLink, mockReadArtifact, mockReadArtifactImage, mockDecideArtifactAccessRequest, mockDeleteArtifactVersion, mockListArtifactVersions, mockListPageArtifacts, mockNameArtifactVersion, mockPublishArtifact, mockResetArtifactLink, mockPutArtifactOgImage, mockRestoreArtifactVersion, mockRevokeArtifactInvite, mockShareArtifact, mockShareTheme, mockUnpublishArtifact } from "./artifactsMock";
import type { EarlyCompactionSettings } from "./types";
import type { CloneSettings, CloneSettingsSnapshot, CloneSignInPath, BrowserCloneStatus } from "./types";
import type { ApiKeysSnapshot, ChatApiKey, SaveApiKeyParams, SavedApiKey } from "./types";
import { guessKeyKind } from "./apiKeys";
import type { ScanHistoryParams, ScanHistoryResult, SetPriceOverrideParams, SummaryParams, UsageBucket, UsageHistorySource, UsagePriceOverride, UsagePricingStatus, UsageSummaryResult } from "./types";
import type { MeterRegistry, InsightsParams, UsageInsightsResult } from "./types";
import type { RecordPresenceParams, ScreenTimeParams, UsageRecordPresenceResult, UsageScreenTimeResult } from "./types";
import type { MemoryActivityEntry, MemoryInsightsResult, MemoryRecallStats } from "./types";
import type { DiskDeleteResult, DiskEntry, DiskListing, DiskOverview, EmptyTrashResult } from "./types";
import type { Note, NoteAsset, NoteAssetData, NoteAssetPart, NoteEditResult, NoteHistory, NotePage, NotePageExport, NotePageChangedPayload, NotePassProgressPayload, NotesList, NotesSettings, NoteVersionPage } from "./types";
import type { CreateDatabaseParams, CreatePageParams, DatabaseQueryResult, DeleteViewParams, EditPageParams, ListNotesParams, NoteDatabase, NoteDatabaseView, NoteJobQueued, QueryDatabaseParams, SaveNotesSettingsParams, SaveViewParams, UpdateNoteParams, UpdateSchemaParams } from "./protocol/generated/protocol";
import { mockCaptureNote, mockCreateDatabase, mockCreatePage, mockDeleteNote, mockDeleteView, mockQueryDatabase, mockSaveView, mockUpdateSchema, mockEditPage, mockExtractTasks, mockFinishAsset, mockListNotes, mockNotesSettings, mockPageHistory, mockPutAssetPart, mockReadAsset, mockReadPage, mockExportPage, mockReadVersion, mockRestoreVersion, mockSaveNotesSettings, mockSplitItem, mockStructureNote, mockUpdateNote, onMockNotesPageChanged, onMockNotesPassProgress } from "./notesMock";
import { deriveRecallStats, type PacketInjection } from "./memoryStats";
import { mockAddTrailMember, mockAnswerTrailSuggestion, mockCarryTrailBrief, mockCreateTrail, mockDissolveTrail, mockGetTrailGrouping, mockListTrailCandidates, mockListTrails, mockPreviewTrailBrief, mockReadTrail, mockRemoveTrailMember, mockSetTrailGrouping, mockUpdateTrail, onMockTrailsChanged } from "./trailsMock";
import type { AddTrailMemberResult, AnswerTrailSuggestionResult, CarryTrailBriefResult, CreateTrailResult, DissolveTrailResult, GetTrailGroupingResult, ListTrailCandidatesResult, ListTrailsResult, PreviewTrailBriefResult, ReadTrailResult, RemoveTrailMemberResult, SetTrailGroupingResult, TrailMemberKind, TrailMemberRef, UpdateTrailResult } from "./protocol/generated/protocol";
import type { TrailsChangedPayload } from "./trails";
import { mockDeletePersonalApp, mockListApps, mockSetAppEnabled, mockSetAppPinned, onMockAppsChanged, type MockBadgeCounts } from "./appsMock";
import { MOCK_APP_DRAFT_ID, MOCK_APP_HASH, MOCK_APP_OPEN_ID, mockCallPersonalAppTool, mockClosePersonalAppSurface, mockOpenPersonalAppSurface, mockGetPersonalAppDraft, mockGetPersonalAppOpen, mockLockPersonalApp, mockPreviewPersonalAppTool } from "./personalAppMock";
import type { ClosePersonalAppSurfaceResult, ListPersonalAppsResult, PersonalAppSurfaceOpen, CallPersonalAppToolParams, GetPersonalAppDraftParams, GetPersonalAppOpenParams, LockPersonalAppParams, LockPersonalAppResult, PersonalAppCallResult, PersonalAppDraft, PersonalAppOpen, PreviewPersonalAppToolParams } from "./protocol/generated/protocol";
import type { ListAppsResult } from "./protocol/generated/protocol";
import type { BenchProgress } from "./bench";
import { mockBenchCandidates, mockBenchEstimate, mockBenchResult, mockBenchRun, mockCancelBench, mockListBenchRuns, mockStartBench, onMockBenchProgress } from "./benchMock";
import type { BenchCandidates, BenchCandidatesParams, BenchEstimate, BenchEstimateParams, BenchResultDetail, BenchRun, BenchRunDetail, StartBenchParams } from "./protocol/generated/protocol";
import { MOCK_OUTGOING_ID, mockCopyOutgoing, mockDiscardOutgoing, mockListOutgoing, mockReadOutgoingAttachment, mockSendOutgoing, mockUpdateOutgoing, onMockOutgoingChanged } from "./outgoingMock";
import type { CopyOutgoingResult, DiscardOutgoingResult, ListOutgoingResult, ReadOutgoingAttachmentResult, SendOutgoingResult, UpdateOutgoingResult } from "./protocol/generated/protocol";
import { BRIDGE_METHODS, type BridgeMethod, type BridgeMethodParams, type BridgeMethodResults, type BridgeNotification, type ContextBreakdownResult, type ContextWindow, type ContextWindowsResult, type ForkSessionResult, type ListSessionsParams, type ListSessionsResult, type ResolveReferenceResult, type Session as WireSession } from "./protocol/generated/protocol";
import type { TurnImage, ArchiveProjectResult, ArchivedProjectsResult, UnarchiveProjectResult, ArchivedChatsResult, AttributionSettings, DelegationNotifyLevel, DelegationNotifySettingsView, ChatSearchHit, ChatSearchSettings, ReviewerSettings, ReviewerSettingsResult, SearchChatsResult, WorkerSettings } from "./protocol/generated/protocol";
import type { CloneSnapshot as WireCloneSnapshot, CloneBrowserKind, CloneInputEvent } from "./protocol/generated/protocol";
import type {
  VoiceCapabilitiesResult,
  VoiceCloudProviderId,
  VoiceConfigResult,
  VoiceConfigSetParams,
  VoiceLocalStatusResult,
  VoiceProviderId,
  VoiceStartResult,
  VoiceTranscriptEvent,
} from "./protocol/generated/protocol";
import type {
  CommitExternalImportParams,
  DiscoverExternalImportParams,
  ExternalImportCandidate,
  ExternalImportCommit,
  ExternalImportDiscovery,
  ExternalImportPlan,
  ExternalImportPreview,
  ImportSourcesDetection,
  ImportJob,
  ImportJobStatus,
  ImportContinuation,
  ContinuedImportedChat,
  PreviewExternalImportParams,
} from "./protocol/generated/protocol";
import type { ComposerAttachment } from "./pasteAttachments";
import type { AcpRegistrySnapshot } from "./protocol/generated/protocol";
import { mockAcpRegistry, rememberRegistryAgents } from "./acpRegistry";
import { accountsOf, normalizeAccount, supportsAccounts } from "./providerAccounts";
import { providerLoginTerminalId } from "./providerLoginPresentation";
import type { GithubCiFinishedPayload } from "./githubSurface";
import type {
  ManagedAgentInspection,
  ManagedAgentList,
  ManagedAgentOperationKind,
  ManagedAgentOperationResult,
  ManagedAgentStatus,
  ListWorkspaceBranchesResult,
  ReadImageFileResult,
  ReadWorkspaceFileResult,
  DispatchAgentShortcutResult,
  SubmitInputResult,
  WorkspaceChangesResult,
  WorkspaceSourceControlResult,
  WorkspaceFileDiffResult,
  SourceControlArea,
  SourceControlEntry,
  SessionChangesResult,
  WorkBoard,
  WorkBriefReceipt,
  WorkBriefingOptions,
  WorkSettings,
  WorkSettingsSnapshot,
  WorkTask,
  WorkTaskDraft,
  WriteWorkspaceFileResult,
  GithubAction,
  GithubActResult,
  GithubPrepareActResult,
  CommitSessionChangesResult,
  PreparePushSessionBranchResult,
  PushSessionBranchResult,
  GithubPrepareOpenPullRequestResult,
  GithubOpenPullRequestResult,
  GithubReviewResult,
  GithubCheckoutResult,
  GithubConnectResult,
  GithubAttachPrResult,
  GithubSessionPrsResult,
  GithubSidebarPrsResult,
  SessionPullRequest,
  SearchGithubReposResult,
  GithubChecksResult,
  GithubIssueResult,
  ConnectorActionRequest,
  ConnectorActResult,
  ConnectorDismissResult,
  ConnectorInboxItem,
  ConnectorInboxResult,
  ConnectorListResult,
  ConnectorRefreshResult,
  ConnectorSetSettingsResult,
  GithubIssuesResult,
  GithubMediaResult,
  GithubMergeConfigResult,
  GithubPullRequestResult,
  GithubPullRequestsResult,
  GithubRepositoryResult,
  GithubStatusResult,
  InteractionResolutionResult,
  CreateAsideChatResult,
  QuestionAction,
  SuggestCompletionResult,
  SuggestionSettings,
  SuggestionSettingsSnapshot,
} from "./protocol/generated/protocol";
import type { AccountUsagePayload } from "./usage";
import type { MenuBarSettings, UsageOverviewSnapshot, ProviderUsageOverviews, RedeemProviderUsageResetParams, RedeemProviderUsageResetResult, UsageResetCredits } from "./protocol/generated/protocol";
import type {
  ConnectorCardReadyPayload,
  ConnectorItemArrivedPayload,
  ConnectorItemResolvedPayload,
} from "./connectorSurface";
import { recommendedProfileDrafts } from "./modelProfiles";
import { mockDeckForest, mockDeckWorkers } from "./mockWorkerFanOut";

const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
/** The browser's daemon connection, when this tab has one. Never in Tauri. */
const webDaemon = () => (isTauri() ? null : activeWebDaemon());
/** A real backend answers: the desktop shell, or a daemon over WebSocket.
 *  Without one, everything below serves mock data. */
const hasBackend = () => isTauri() || webDaemon() !== null;
const REVIEWS_NEED_DESKTOP = "Reviewing pull requests requires the Bridge desktop app.";
// Browser preview's review job settings: the host's defaults, kept in memory.
export const emptyReviewOverview = (): ReviewOverview => ({
  jobs: [],
  stats: {
    reviews: 0, running: 0, waiting: 0, posted: 0, failed: 0, cancelled: 0,
    findings: { total: 0, critical: 0, major: 0, minor: 0, nit: 0 },
    kept: 0, edited: 0, dropped: 0, pending: 0, fixedLater: 0, agreed: 0, spendMicrousd: 0, tokensIn: 0, tokensOut: 0,
  },
  harnesses: [],
  findings: [],
  repositories: [],
});
let mockReviewJobSettings: ReviewJobSettings = { defaultHarnesses: [], fallbackHarnesses: [], maxConcurrentReviews: 2, postMode: "draft", maxReviewWorktrees: 8, handoff: "off" };
export type BackendMode = "tauri" | "web" | "mock";
/** Which transport this window is on, for the few surfaces outside api.ts
 *  that behave differently per host (folder pickers, polls, the demo shell). */
export const backendMode = (): BackendMode => (isTauri() ? "tauri" : webDaemon() ? "web" : "mock");
let mockMenuBarSettings: MenuBarSettings = {
  schemaVersion: 1, enabled: true, codexEnabled: true, claudeEnabled: true, cursorEnabled: false, opencodeEnabled: false, antigravityEnabled: false, selectedProvider: "codex", opencodeWorkspace: null, displayMode: "remaining", quotaWindow: "auto",
  showAccount: true, showTokens: true, showCost: true, refreshSeconds: 300,
};

// Mock-mode provider overviews so the chat's usage dot has something to draw
// under `bun run dev`: a Codex account with a quiet session window and a busy
// weekly one, and a Claude read that failed. Fresh at call time by design.
let mockResetsRedeemed = false;
function mockResetCredits(now: number): UsageResetCredits | undefined {
  const scenario = new URLSearchParams(window.location.search).get("resetMock") ?? "present";
  if (scenario === "absent") return undefined;
  if (scenario === "none" || mockResetsRedeemed) return { availableCount: 0, detailsKnown: true, credits: [], nextExpiresAt: null };
  if (scenario === "count-only") return { availableCount: 2, detailsKnown: false, credits: [], nextExpiresAt: null };
  const expiresAt = now + (scenario === "expiring" ? 12 * 3600 : 19 * 86400);
  return { availableCount: 2, detailsKnown: true, nextExpiresAt: expiresAt, credits: [{
    id: "mock-credit-1", title: "Banked reset", expiresAt, grantedAt: now - 86400,
    clears: ["session", "weekly"], usableNow: true, requiresLimit: false, program: null,
  }] };
}
function mockProviderUsageOverviews(): ProviderUsageOverviews {
  const now = Math.floor(Date.now() / 1000);
  const empty = { tokens: { status: "unavailable" as const }, costMicrousd: { status: "unavailable" as const }, models: [] };
  return {
    schemaVersion: 1,
    generatedAt: now,
    providers: [
      {
        schemaVersion: 1, generatedAt: now, provider: "codex", account: "dev@example.com", plan: "plus", observedAt: now - 30, coverage: "Mock data",
        windows: [
          { id: "session", label: "5-hour", usedPercent: { value: 4, source: "reported", status: "current" }, resetsAt: now + 4 * 3600, windowMinutes: 300 },
          { id: "weekly", label: "Weekly", usedPercent: { value: mockResetsRedeemed ? 0 : 63, source: "reported", status: "current" }, resetsAt: now + 3 * 86400, windowMinutes: 10080 },
        ],
        resetCredits: mockResetCredits(now),
        today: empty, month: empty, error: null,
      },
      {
        schemaVersion: 1, generatedAt: now, provider: "codex", account: "personal@example.com", plan: "pro", observedAt: now - 30, coverage: "Mock data",
        accountId: "personal", accountLabel: "Personal",
        windows: [
          { id: "session", label: "5-hour", usedPercent: { value: 27, source: "reported", status: "current" }, resetsAt: now + 2 * 3600, windowMinutes: 300 },
          { id: "weekly", label: "Weekly", usedPercent: { value: 41, source: "reported", status: "current" }, resetsAt: now + 5 * 86400, windowMinutes: 10080 },
        ],
        today: empty, month: empty, error: null,
      },
      { schemaVersion: 1, generatedAt: now, provider: "claude", observedAt: null, coverage: "Mock data", windows: [], today: empty, month: empty, error: "Claude Code usage SDK unavailable. Open Claude Code and check its sign-in." },
    ],
  };
}

// The typed protocol boundary. Every Tauri round-trip goes through these two
// helpers, so params, results, and event names all come from the generated
// contract: renaming a wire field breaks `bun run check`, not a user session.
const COMMAND_BY_METHOD = Object.fromEntries(
  BRIDGE_METHODS.map(entry => [entry.method, entry.command]),
) as Record<BridgeMethod, string>;

// Match daemon_host.rs's connection partitions. Sending the whole UI fan-out
// at once exhausted its 24-job limit; slow GitHub calls also need to stay out
// of the lanes used by settings, sessions, and health, and a send or a Stop
// must never wait behind either.
const invokeQueues = {
  general: createInvokeQueue(4),
  github: createInvokeQueue(2),
  input: createInvokeQueue(2),
  stop: createInvokeQueue(1),
};

function call<M extends BridgeMethod>(
  method: M,
  ...params: BridgeMethodParams[M] extends undefined ? [] : [BridgeMethodParams[M]]
): Promise<BridgeMethodResults[M]> {
  const line = invokeLine(method);
  const web = webDaemon();
  // A web page has no sockets to spare for sends and stops, so there they
  // share the general ones and go to the front.
  if (web) return invokeQueues[line === "github" ? line : "general"](() => web.call(method, params[0]) as Promise<BridgeMethodResults[M]>, goesFirst(method));
  // The one place the desktop learns whether the daemon is reachable: an
  // "unreachable" failure raises the banner, the next answered call clears it.
  return invokeQueues[line](async () => {
    // A failure from a call that began before newer proof of a live link is stale.
    const stamp = daemonCallStamp();
    let result: unknown;
    try {
      result = await invoke(COMMAND_BY_METHOD[method], params[0] as Record<string, unknown> | undefined);
    } catch (error) {
      reportDaemonCallFailure(error, stamp);
      throw error;
    }
    // Outside the try: reporting can never turn an answered call into a rejection.
    reportDaemonCallSuccess();
    return result;
  }, goesFirst(method)) as Promise<BridgeMethodResults[M]>;
}

/** The app state, read as changes since the last document this window holds:
 *  a state read follows every `state-changed`, and most change one chat. */
const readAppState = createAppStateReader(
  since => call("state/get_app_state_delta", since ? { since } : {}),
  () => call("state/get_app_state"),
  isMissingMethod,
);

/** A prewarm answer, with `unsupported` set when the host has no such method. */
export type PrewarmChatAnswer = PrewarmChatResult & { unsupported?: true };

const MISSING_METHOD = /method_not_found|unknown method|unknown command|not found/i;

/** Whether a rejection says the host does not have the method. */
export function isMissingMethod(error: unknown): boolean {
  return MISSING_METHOD.test(errorMessage(error));
}

/** How often the desktop asks the daemon a cheap question while it is shown as unreachable. */
const RECONNECT_PROBE_MS = 5_000;

/**
 * Keeps the daemon connection state current for the banner; returns the stop function.
 * Browser tab: follows the client's own status. Desktop: the host sends reconciliation
 * events once it re-attaches (`daemon_host.rs` `emit_reconciliation`), and while the state
 * is "reconnecting" a health read every few seconds clears it even when the person does
 * nothing. Mock mode has no daemon and stays connected.
 */
export function watchDaemonConnection(): () => void {
  const web = webDaemon();
  if (web) return web.onStatus(reportWebDaemonStatus);
  if (!isTauri()) return () => undefined;
  const offs = (["state-changed", "adapters-changed", "stream-lagged"] as const)
    .map(name => subscribe(name, reportDaemonReattached));
  // During an outage a probe waits about ten seconds for the link before it fails
  // (`CALL_LINK_WAIT`), longer than the interval, so never start one on top of another.
  let probing = false;
  const timer = window.setInterval(() => {
    if (probing || getDaemonConnection() !== "reconnecting") return;
    probing = true;
    void call("health/health").catch(() => undefined).finally(() => { probing = false; });
  }, RECONNECT_PROBE_MS);
  return () => {
    window.clearInterval(timer);
    for (const off of offs) void off.then(unlisten => unlisten()).catch(() => undefined);
  };
}

/** Daemon events are listened to as this window. The main window can show
 *  another machine while the meter stays on this one, and the shell can only
 *  keep their events apart when a listener names its window. */
const asThisWindow = () => ({ target: new URLSearchParams(window.location.search).get("window") ?? "main" });

const subscribe = <T,>(notification: BridgeNotification, handler: (payload: T) => void): Promise<UnlistenFn> => {
  const web = webDaemon();
  if (web) return Promise.resolve(web.subscribe(notification, payload => handler(payload as T)));
  return listen<T>(notification, event => handler(event.payload), asThisWindow());
};

/**
 * Presentation hints the desktop shell relays between its windows (main,
 * meter, menu bar). A browser tab is one window, so the same hints go through
 * a local bus instead: the surface that refreshed still tells the rest of the
 * page, and nothing reaches for a Tauri API that is not there.
 */
const localShellBus = new EventTarget();
async function shellEmit(name: string, payload?: unknown): Promise<void> {
  if (!isTauri()) {
    localShellBus.dispatchEvent(new CustomEvent(name, { detail: payload ?? null }));
    return;
  }
  const { emit } = await import("@tauri-apps/api/event");
  await emit(name, payload).catch(() => undefined);
}
function shellListen<T>(name: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  if (isTauri()) return listen<T>(name, event => handler(event.payload));
  const relay = (event: Event) => handler((event as CustomEvent<T>).detail);
  localShellBus.addEventListener(name, relay);
  return Promise.resolve(() => localShellBus.removeEventListener(name, relay));
}

/**
 * Shell-to-webview transport for the live agent stream, deliberately not a
 * protocol notification: `bridged` still speaks `agent-event`, one frame per
 * notification, and the daemon contract is unchanged. The Tauri shell batches
 * a flush window's worth of those into one message under this name
 * (`src-tauri/src/agent_batch.rs`), and `onAgentEvent` unpacks it.
 */
const AGENT_EVENT_BATCH = "agent-event-batch";

/** Adapt a contract `UnitResult` (null) to the `Promise<void>` the app uses. */
const unit = (result: Promise<null>): Promise<void> => result.then(() => undefined);
const now = new Date().toISOString();
export type StateChangeScope = "sessions" | "config";

/** Parse the optional scope carried by a `state-changed` notification. Anything
 *  absent or unrecognized reads as unscoped (`undefined`), meaning refresh all. */
export function parseStateChangeScope(payload: unknown): StateChangeScope | undefined {
  if (payload && typeof payload === "object" && "scope" in payload) {
    const scope = (payload as { scope?: unknown }).scope;
    if (scope === "sessions" || scope === "config") return scope;
  }
  return undefined;
}

const stateListeners = new Set<(scope?: StateChangeScope) => void>();
const memoryListeners = new Set<(payload: MemoryChangedPayload) => void>();
const mockThemes = createMockThemes();
// The mock person runs one organization, so they are an admin of its lists.
const mockThemeLists = createMockLists(list => listsOf(mockListCloudOwners().owners).some(({ id, admin }) => id === list && admin));
// Mock app preferences: the core's record, held in memory for browser mode.
let mockAppPreferences: AppPreferences = { revision: 0, values: {} };
const appPreferenceListeners = new Set<() => void>();
export type VoiceTranscriptPayload = VoiceTranscriptEvent;
type GithubChecksChangedPayload = { workspaceId: string; number: number };
const githubCiListeners = new Set<(payload: GithubCiFinishedPayload) => void>();
const sessionPrListeners = new Set<(payload: { sessionId: string }) => void>();
// Browser-mode stand-in for the daemon's global `agent-event` fan-out. Every
// surface that renders live turns (the aside panel above all — its optimistic
// pending rows reconcile only against this stream) subscribes here outside
// Tauri, so mock turns must be delivered, not just persisted to mock state.
const agentListeners = new Set<(event: AgentEvent) => void>();
const mockRouterPreferences = new Map<string, RouterPreferences>();
const mockVerifierManifests = new Map<string, VerifierManifest>();
let mockModelSetup: ModelSetupState = { complete: false, activeVersion: null, profiles: [] };
// Items a mock "Share" moved into the shared set, as `harness:kind:name`.
const mockAdopted = new Set<string>();
/** Browser-mode stand-in for `config/get_shared_capabilities`: a demo set and
 *  one item only on each of the agent's accounts. */
function mockSharedCapabilities(harness: string): SharedCapabilities {
  const codex = harness === "codex";
  const home = codex ? "~/.codex" : "~/.claude";
  const config = mockConfigState.harnesses.find(item => item.id === harness);
  const adopted = (kind: SharedCapabilityKind, name: string) => mockAdopted.has(`${harness}:${kind}:${name}`);
  const shared: SharedCapabilities["shared"] = [
    { kind: "skill", name: "review" },
    { kind: "skill", name: "ship" },
    { kind: "instructions", name: codex ? "AGENTS.md" : "CLAUDE.md" },
    { kind: "mcpServer", name: "railway" },
    ...(codex ? [] : [{ kind: "plugin" as const, name: "vercel@claude-plugins-official" }]),
  ];
  const accounts = accountsOf(config).filter(account => account.homePath || account.shadowHomePath).map(account => {
    const mine = `${account.id}-notes`;
    if (adopted("skill", mine)) shared.push({ kind: "skill", name: mine });
    return {
      id: account.id,
      label: account.label,
      home: account.homePath || home,
      layout: account.shadowHomePath && !account.homePath ? "shadowHome" as const : "linked" as const,
      onlyHere: adopted("skill", mine) ? [] : [
        { kind: "skill" as const, name: mine, status: "adoptable" as const },
        { kind: "mcpServer" as const, name: "railway", status: "conflict" as const },
      ],
      kept: ["Sign-in", "Chats and history"],
      ...(codex ? {} : { signedInAs: `you@${account.id}.example` }),
    };
  });
  return { harness, sharedHome: home, shared, accounts, ...(codex ? {} : { signedInAs: "you@company.example" }) };
}
let mockConfigState: ConfigState = {
  harnesses: [
    { id: "bridge", label: "Bridge", enabled: true, defaultModel: null, effort: null, systemPrompt: "", advanced: {}, isOverride: false },
    { id: "codex", label: "Codex", enabled: true, defaultModel: null, effort: null, systemPrompt: "", advanced: {}, isOverride: false },
    { id: "claude", label: "Claude Code", enabled: true, defaultModel: null, effort: null, systemPrompt: "", advanced: {}, isOverride: false },
    { id: "cursor", label: "Cursor", enabled: true, defaultModel: null, effort: null, systemPrompt: "", advanced: {}, isOverride: false },
    { id: "opencode", label: "OpenCode", enabled: true, defaultModel: null, effort: null, systemPrompt: "", advanced: {}, isOverride: false },
  ],
  agents: [
    { id: "bridge-orchestrator", name: "Bridge orchestrator", description: "Plans, routes, and owns the final answer.", role: "orchestrator", harness: "bridge", model: null, effort: "medium", systemPrompt: "", enabled: true, isDefault: true, isBuiltIn: true, createdAt: "", updatedAt: "" },
    { id: "bridge-research", name: "Research agent", description: "Collects scoped evidence and findings.", role: "research", harness: "bridge", model: null, effort: "medium", systemPrompt: "", enabled: true, isDefault: false, isBuiltIn: true, createdAt: "", updatedAt: "" },
    { id: "bridge-implementation", name: "Implementation agent", description: "Makes focused code changes.", role: "implementation", harness: "bridge", model: null, effort: "medium", systemPrompt: "", enabled: true, isDefault: false, isBuiltIn: true, createdAt: "", updatedAt: "" },
    { id: "bridge-verification", name: "Verification agent", description: "Tests outcomes independently.", role: "verification", harness: "bridge", model: null, effort: "high", systemPrompt: "", enabled: true, isDefault: false, isBuiltIn: true, createdAt: "", updatedAt: "" },
    { id: "bridge-planning", name: "Planning agent", description: "Turns ambiguous work into an executable plan.", role: "planning", harness: "bridge", model: null, effort: "high", systemPrompt: "", enabled: true, isDefault: false, isBuiltIn: true, createdAt: "", updatedAt: "" },
    { id: "bridge-documentation", name: "Documentation agent", description: "Produces concise project documentation.", role: "documentation", harness: "bridge", model: null, effort: "low", systemPrompt: "", enabled: true, isDefault: false, isBuiltIn: true, createdAt: "", updatedAt: "" },
  ],
  defaultAgentId: "bridge-orchestrator",
  permissionPolicy: { autoApproveProviderPermissions: false, workerPromptProposalRoles: [], updatedAt: "" },
};
let mockOpenCodeCatalog: OpenCodeCatalog = {
  executablePath: "/usr/local/bin/opencode",
  version: "1.18.3",
  providers: [{
    id: "opencode-go", name: "OpenCode Go", connected: true, source: "api",
    environmentVariables: [], defaultModel: "opencode-go/kimi-k2.5",
    authMethods: [{ kind: "api", label: "API key" }],
    models: [{ id: "opencode-go/kimi-k2.5", providerId: "opencode-go", modelId: "kimi-k2.5", label: "Kimi K2.5", reasoning: true, toolCall: true, attachment: true, contextWindow: 262144, outputLimit: 65536, inputCost: null, outputCost: null }],
  }],
};
let mockLearningState: LearningState = {
  schedule: { jobId: "default", enabled: false, cadenceMinutes: 1440, nextRunAt: null, runBudgetMicrousd: 100_000, runBudgetTokens: 50_000, mode: "manual" },
  latestRun: null,
  activePolicyVersion: 1,
  canaryPolicyVersion: null,
  rollbackTargetVersion: null,
};

// Prompt Studio browser-mode state: overrides keyed "target:sectionId" with
// an append-only revision list per key. Default texts are demo stand-ins, not
// the real Rust defaults.
type MockPromptRevision = PromptRevisionView;
const mockPromptSections = new Map<string, { state: PromptSectionStatePayload; revisions: MockPromptRevision[] }>();
let nextMockPromptRevisionId = 1;
const MOCK_PROMPT_MAX_DEPTH = 1; // delegation::DEFAULT_MAX_DEPTH
// prompt_studio::MAX_REVISIONS_IN_VIEW — the mock mirrors the native
// bounded history window so views cannot grow without limit.
const MOCK_PROMPT_MAX_REVISIONS_IN_VIEW = 50;
const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/// The patch the mock transcript's edit carries. Two hunks, so the dev preview
/// shows the first inline and folds the second behind the fold bar.
const MOCK_PATCH = [
  "@@ -18,8 +18,11 @@ export class TokenStore {",
  "   async read(scope: Scope): Promise<Token | null> {",
  "-    const row = await this.db.get(scope.id);",
  "-    return row ? JSON.parse(row.value) : null;",
  "+    // One read, one parse: the old pair of awaits could observe a write",
  "+    // landing between them and hand back a token for the previous scope.",
  "+    const row = await this.db.getScoped(scope);",
  "+    if (!row) return null;",
  "+    return Token.parse(row.value);",
  "   }",
  "@@ -44,4 +47,5 @@ export class TokenStore {",
  "   async revoke(scope: Scope): Promise<void> {",
  "+    await this.db.deleteScoped(scope);",
  "   }",
].join("\n");

const MOCK_PROMPT_DEFAULTS: Record<PromptTargetChoice, { id: string; text: string }[]> = {
  orchestrator: [
    { id: "bridge_role", text: "You are Bridge's starter orchestrator: a planner and router." },
    { id: "delegation_protocol", text: "## Delegating work\nEmit one fenced bridge-delegate JSON object after a short sentence naming the role and reason." },
    { id: "additional_guidance", text: "" },
  ],
  "worker:research": [{ id: "worker_contract", text: "You are a research worker. Collect scoped evidence and report back." }, { id: "additional_guidance", text: "" }],
  "worker:implementation": [{ id: "worker_contract", text: "You are an implementation worker. Make one focused change." }, { id: "additional_guidance", text: "" }],
  "worker:verification": [{ id: "worker_contract", text: "You are a verification worker. Verify outcomes independently." }, { id: "additional_guidance", text: "" }],
  "worker:planning": [{ id: "worker_contract", text: "You are a planning worker. Turn ambiguous work into an executable plan." }, { id: "additional_guidance", text: "" }],
  "worker:documentation": [{ id: "worker_contract", text: "You are a documentation worker. Produce concise project documentation." }, { id: "additional_guidance", text: "" }],
  direct_session: [],
};

function mockPromptDepth(depth?: number): number {
  const resolved = depth ?? 0;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > MOCK_PROMPT_MAX_DEPTH) {
    throw new Error(`worker depth ${resolved} is outside the supported range 0..=${MOCK_PROMPT_MAX_DEPTH}`);
  }
  return resolved;
}

function mockPromptCompilerRole(target: PromptTargetChoice): string {
  return target === "direct_session" ? "session" : target;
}

function mockPromptLint(sectionId: string, text: string | null) {
  if (text === null || sectionId !== "delegation_protocol") return [];
  return text.includes("bridge-delegate") ? [] : [{
    marker: "bridge-delegate",
    message: "Typed delegation may stop working because `bridge-delegate` is missing.",
  }];
}

function mockPromptStack(target: PromptTargetChoice, depth?: number): PromptStackView {
  return {
    target,
    depth: depth ?? 0,
    sections: MOCK_PROMPT_DEFAULTS[target].map(({ id, text }) => {
      const record = mockPromptSections.get(`${target}:${id}`);
      const state = record?.state ?? { state: "default" } as PromptSectionStatePayload;
      const effectiveText = state.state === "deleted" ? null : state.state === "overridden" ? state.text : text;
      const bytes = effectiveText === null ? 0 : utf8Bytes(effectiveText);
      return {
        id,
        state,
        defaultText: text,
        effectiveText,
        bytes,
        tokenEstimate: Math.ceil(bytes / 4),
        lintWarnings: mockPromptLint(id, effectiveText),
        revisions: (record?.revisions ?? []).slice(-MOCK_PROMPT_MAX_REVISIONS_IN_VIEW).map(revision => structuredClone(revision)),
      };
    }),
  };
}

function mockPromptMutation(
  target: PromptTargetChoice,
  sectionId: string,
  depth: number,
  state: PromptSectionStatePayload,
  restoredFromRevisionId?: number,
): PromptSectionMutationResult {
  if (!MOCK_PROMPT_DEFAULTS[target].some(section => section.id === sectionId)) {
    throw new Error(`prompt section "${sectionId}" is not available for target ${target}`);
  }
  const key = `${target}:${sectionId}`;
  const record = mockPromptSections.get(key) ?? { state: { state: "default" } as PromptSectionStatePayload, revisions: [] };
  const revision: MockPromptRevision = {
    id: nextMockPromptRevisionId++,
    operation: restoredFromRevisionId != null ? "restore" : state.state === "default" ? "reset" : "override",
    state: structuredClone(state),
    restoredFromRevisionId: restoredFromRevisionId ?? null,
    createdAt: new Date().toISOString(),
  };
  record.state = structuredClone(state);
  record.revisions.push(revision);
  mockPromptSections.set(key, record);
  return { revision, stack: mockPromptStack(target, depth) };
}

/** Settings-wide reset deletes every override but appends a reset revision per
 * touched key, exactly like the native path's append_reset_all_revisions. */
function mockPromptResetAll() {
  for (const [key, record] of [...mockPromptSections.entries()]) {
    if (record.state.state === "default") continue;
    record.revisions.push({
      id: nextMockPromptRevisionId++,
      operation: "reset",
      state: { state: "default" },
      restoredFromRevisionId: null,
      createdAt: new Date().toISOString(),
    });
    record.state = { state: "default" };
    mockPromptSections.set(key, record);
  }
}

async function mockPromptPreview(target: PromptTargetChoice, depth?: number): Promise<CompiledPromptPreviewResult> {
  const stack = mockPromptStack(target, depth);
  // Same envelope shape the real compiler serializes: sorted stable keys.
  const stableSections = Object.fromEntries(stack.sections.filter(section => section.effectiveText != null && section.effectiveText.trim() !== "").map(section => [section.id, section.effectiveText]));
  const envelope = JSON.stringify({ schemaVersion: 1, role: mockPromptCompilerRole(target), stableSections, toolSchemas: {}, projectRules: {} });
  const stablePrefix = `<bridge-stable-prompt schema="1">\n${envelope}\n</bridge-stable-prompt>`;
  const variableSuffix = '<bridge-variable-context>\n{"sections":[]}\n</bridge-variable-context>';
  const providerLayers: PromptProviderLayerStatus[] = [
    ["claude", "the Claude Agent SDK compiles the preset internally and never returns it"],
    ["codex", "no app-server method returns Codex's own base agent instructions"],
    ["opencode", "OpenCode's session API has no endpoint for its provider base system prompt"],
  ].map(([adapter, detail]) => ({ layer: "provider_base", adapter, source: "unavailable", bytes: null, detail }));
  // Real digest over the exact envelope bytes — no invented hashes.
  const prefixBytes = utf8Bytes(stablePrefix);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stablePrefix));
  const prefixHash = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return {
    target: stack.target,
    depth: stack.depth,
    stack,
    stablePrefix,
    variableSuffix,
    schemaVersion: 1,
    prefixId: `bridge-prompt-v1-${prefixHash.slice(0, 16)}`,
    prefixHash,
    prefixBytes,
    prefixTokenEstimate: Math.ceil(prefixBytes / 4),
    providerLayers,
  };
}
let nextEventId = 40;
let mockBrowserBridge: BrowserBridgeSnapshot = {
  transportConnected: false, extensionId: "jocamgijenfmpopdfecjfnjdnohhoool", extensionPath: "/path/to/browser-extension",
  nativeHostInstalled: false, nativeHostManifestPath: null, tabs: [], lease: null, status: "not_attached",
  captureActive: false, captureError: null,
  screenshot: null, screenshotRedactedRegions: 0, elements: [], viewport: null, promptInjectionSuspected: false,
  tokenAccounting: { snapshots: 0, fullSnapshots: 0, deltaSnapshots: 0, serializedBytes: 0, estimatedInputTokens: 0, screenshotCount: 0 },
  promptInjectionSignals: [], pendingApproval: null, audit: [], debugEvents: [], siteMetrics: [], remoteProvider: null,
};

// ── Browser clones: MOCK ONLY ────────────────────────────────────────────────
// No wire method exposes clones yet. The dock surface ships first, against this
// in-memory fixture; the protocol method and live-turn capability injection are
// a follow-up. Nothing here reaches Tauri: outside the desktop app the surface
// runs on this fixture, and inside it every read says "no clone" and every
// action refuses, so a shipped build never draws an invented clone. A wireframe
// stands in for the live frame, so the mock carries no page content.
const mockCloneFrame = (domain: string) => `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400"><rect width="640" height="400" fill="rgb(245,245,244)"/><rect x="200" y="70" width="240" height="250" rx="12" fill="rgb(255,255,255)" stroke="rgb(214,211,209)"/><text x="320" y="112" text-anchor="middle" font-family="sans-serif" font-size="16" fill="rgb(68,64,60)">Sign in to ${domain}</text><rect x="224" y="136" width="192" height="32" rx="6" fill="rgb(245,245,244)"/><rect x="224" y="182" width="192" height="32" rx="6" fill="rgb(245,245,244)"/><rect x="224" y="240" width="192" height="32" rx="6" fill="rgb(68,64,60)"/></svg>`,
)}`;
const noClone = (status: BrowserCloneSnapshot["status"] = "none"): BrowserCloneSnapshot => ({
  status, cloneId: null, domain: null, signInPath: null, pendingRequest: null, waitingReason: null, expiresAt: null,
  screenshot: null, screenshotRedactedRegions: 0, pendingApproval: null,
});
const defaultCloneSettings = (): CloneSettings => ({ defaultSignInPath: "import", ttlMinutes: 30, agentVision: true });
const cloneUnavailable = () => new Error("Browser clones are not connected to the runtime in this build yet.");
// The runtime's CloneSnapshot carries no cookie value; map it to what the dock
// surface renders. `null` (no clone for this session) becomes the empty state.
const cloneSnapshotFromWire = (wire: WireCloneSnapshot | null): BrowserCloneSnapshot => {
  if (!wire) return noClone();
  return {
    status: wire.status as BrowserCloneStatus,
    pendingRequest: wire.pendingRequest ?? null,
    pendingRequestId: wire.pendingRequestId ?? null,
    extensionPath: wire.extensionPath ?? null,
    additionalDomains: wire.additionalDomains ?? null,
    cloneId: wire.cloneId,
    domain: wire.domain,
    signInPath: wire.signInPath,
    waitingReason: wire.waitingReason ?? (wire.status === "waiting_for_you"
      ? "Sign in and finish two-factor, then hand the clone back."
      : null),
    expiresAt: new Date(Date.now() + wire.minutesLeft * 60_000).toISOString(),
    screenshot: wire.screenshot ?? null,
    screenshotRedactedRegions: wire.screenshotRedactedRegions,
    pendingApproval: null,
    agentVision: wire.agentVision ?? undefined,
    agentPointer: wire.agentPointer ? { x: wire.agentPointer.x, y: wire.agentPointer.y, action: wire.agentPointer.action, at: Date.now() - wire.agentPointer.ageMs } : null,
  };
};
// Starts on a login wall, the state a clone spends its interesting time in, so
// the surface's whole supervision loop (take over, hand back, destroy) is
// exercisable without the desktop app.
let mockBrowserClone: BrowserCloneSnapshot = {
  status: "waiting_for_you", cloneId: "mock-clone-1", domain: "example.com", signInPath: "sign_in_inside",
  waitingReason: "Sign in and finish two-factor, then hand the clone back.",
  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  screenshot: mockCloneFrame("example.com"), screenshotRedactedRegions: 2, pendingRequest: null, pendingApproval: null,
};
let mockCloneSettings: CloneSettings = defaultCloneSettings();

const mockApiKeys: { saved: SavedApiKey[]; chat: ChatApiKey[] } = {
  saved: [{ name: "OPENAI_API_KEY", kind: "openai", hosts: ["api.openai.com"], needsValue: false }],
  chat: [{ reference: "sec_3f9c2a71d4b84e0f9a1c6b2d7e5f8a90", kind: "github", hosts: ["api.github.com", "uploads.github.com"], sessionId: "mock-session", sessionLabel: "Triage open issues" }],
};
const mockApiKeysSnapshot = (): ApiKeysSnapshot => ({ canSave: true, proxyRunning: true, saved: mockApiKeys.saved.map(key => ({ ...key })), chat: mockApiKeys.chat.map(key => ({ ...key })) });

let mockState: BridgeState & { agentEvents: AgentEvent[] } = {
  projects: [{ id: "demo-project", name: "Bridge", path: "/Users/you/Developer/bridge", createdAt: now }],
  workspaces: [
    { id: "demo-1", projectId: "demo-project", city: "Kyoto", title: "Build session supervisor", branch: "bridge/session-supervisor", path: "/Users/you/bridge/Kyoto", status: "working", dirtyFiles: 4, additions: 284, deletions: 31, createdAt: now },
    { id: "demo-2", projectId: "demo-project", city: "Lisbon", title: "Polish the Deck shell", branch: "bridge/deck-shell", path: "/Users/you/bridge/Lisbon", status: "ready", dirtyFiles: 7, additions: 612, deletions: 88, createdAt: now },
    { id: "demo-3", projectId: "demo-project", city: "Reykjavik", title: "Add event ledger", branch: "bridge/event-ledger", path: "/Users/you/bridge/Reykjavik", status: "ready", dirtyFiles: 0, additions: 148, deletions: 12, createdAt: now }
  ],
  sessions: [
    { id: "session-1", workspaceId: "demo-1", harness: "codex", label: "Orchestrator", status: "working", startedAt: now, endedAt: null, contextPercent: 38, usagePercent: 24, metricSource: "reported", providerSessionId: "mock-thread-1", activeTurnId: "mock-turn-1", model: "gpt-5.6-luna", requestedTier: "fast", effort: null, parentSessionId: null, depth: 0, restorationMode: "hot", continuationFidelity: "native", kind: "orchestrator" },
    { id: "session-1w", workspaceId: "demo-1", harness: "claude", label: "Implementation · strong", title: "Refactor the auth module to use the new token store", status: "working", startedAt: now, endedAt: null, contextPercent: 21, usagePercent: 14, metricSource: "reported", providerSessionId: "mock-claude-1", activeTurnId: "mock-turn-1w", model: "fable", requestedTier: "strong", effort: "high", parentSessionId: "session-1", depth: 1, restorationMode: "native", continuationFidelity: "native", kind: "worker" },
    { id: "session-1w2", workspaceId: "demo-1", harness: "codex", label: "Verification · strong", status: "ready", startedAt: now, endedAt: null, contextPercent: 9, usagePercent: 6, metricSource: "reported", providerSessionId: "mock-codex-2", activeTurnId: null, model: "gpt-5.6-sol", requestedTier: "strong", effort: "xhigh", parentSessionId: "session-1", depth: 1, restorationMode: "checkpoint_restored", continuationFidelity: "projected_at_boundary", kind: "worker" },
    { id: "session-2", workspaceId: "demo-2", harness: "codex", label: "Orchestrator", status: "ready", startedAt: now, endedAt: null, contextPercent: 12, usagePercent: 8, metricSource: "reported", providerSessionId: "mock-thread-2", activeTurnId: null, model: "gpt-5.6-luna", requestedTier: "fast", effort: null, parentSessionId: null, depth: 0, restorationMode: "fresh", continuationFidelity: "native", kind: "orchestrator" },
    { id: "session-2w", workspaceId: "demo-2", harness: "opencode", label: "Docs · fast", title: "Sidebar running section", status: "working", startedAt: now, endedAt: null, contextPercent: 7, usagePercent: 3, metricSource: "reported", providerSessionId: "mock-opencode-2w", activeTurnId: "mock-turn-2w", model: "opencode/space-bunny-free", requestedTier: "fast", effort: null, parentSessionId: "session-2", depth: 1, restorationMode: "native", continuationFidelity: "native", kind: "worker" },
    ...mockDeckWorkers(now),
    // A chat Bridge closed mid-turn, so the cut-off marker and its Continue
    // button are reachable in the browser mock. It sits in its own workspace,
    // started an hour back, so it never becomes the chat the app opens on.
    { id: "session-interrupted", workspaceId: "demo-3", harness: "claude", label: "Orchestrator", title: "Write the event ledger migration", status: "stopped", stopReason: "interrupted", startedAt: new Date(Date.parse(now) - 3_600_000).toISOString(), endedAt: now, contextPercent: 17, usagePercent: 9, metricSource: "reported", providerSessionId: "mock-claude-interrupted", activeTurnId: null, model: "fable", requestedTier: "strong", effort: "high", parentSessionId: null, depth: 0, restorationMode: "native", continuationFidelity: "native", kind: "orchestrator" },
  ],
  events: [
    { id: 2, source: "git", kind: "workspace.changed", entityId: "demo-1", body: "4 files changed · +284 −31", createdAt: now },
    { id: 1, source: "gate", kind: "workspace.ready", entityId: "demo-3", body: "Tests and typecheck passed.", createdAt: now }
  ],
  agentEvents: [
    agentEvent(1, "session-1", "message.completed", { itemId: "user-1", role: "user", status: "completed", text: "Build the structured session supervisor." }),
    agentEvent(2, "session-1", "plan.updated", { title: "Implementation plan", status: "inProgress", data: { plan: [{ step: "Define normalized harness primitives", status: "completed" }, { step: "Build the native conversation GUI", status: "inProgress" }, { step: "Verify the real Codex adapter", status: "pending" }] } }),
    agentEvent(3, "session-1", "tool.started", { itemId: "tool-1", title: "Inspect workspace", status: "completed", data: { type: "commandExecution", cwd: "/Users/you/bridge/Kyoto", aggregatedOutput: "src/api.ts\nsrc/App.tsx\nsrc-tauri/src/lib.rs" } }),
    agentEvent(4, "session-1", "message.completed", { itemId: "assistant-1", role: "assistant", status: "completed", text: "This is high-risk implementation work, so I’m delegating it to a strong-tier implementation worker at high effort." }),
    agentEvent(5, "session-1", "delegation.spawned", { itemId: "spawn-1w", role: "system", status: "working", title: "Delegated to Implementation · strong", text: "Refactor the auth module to use the new token store, then verify.", data: { childSessionId: "session-1w", harness: "claude", requestedTier: "strong", model: "fable", modelLabel: "Fable", effort: "high", depth: 1 } }),
    agentEvent(6, "session-1w", "message.completed", { itemId: "user-1w", role: "user", status: "completed", text: "Refactor the auth module to use the new token store, then verify." }),
    agentEvent(7, "session-1w", "message.completed", { itemId: "assistant-1w", role: "assistant", status: "completed", text: "Refactor done. The typed result suggests a separate verification worker." }),
    agentEvent(8, "session-1", "delegation.spawned", { itemId: "spawn-1w2", role: "system", status: "working", title: "Delegated to Verification · strong", text: "Run the auth test suite and confirm the token store migration is correct.", data: { childSessionId: "session-1w2", harness: "codex", requestedTier: "strong", model: "gpt-5.6-sol", modelLabel: "GPT Sol", effort: "xhigh", depth: 1 } }),
    agentEvent(9, "session-1w2", "message.completed", { itemId: "assistant-1w2", role: "assistant", status: "completed", text: "All 42 auth tests pass. Token store migration verified." }),
    agentEvent(10, "session-1", "delegation.result", { itemId: "result-1w2", role: "system", status: "completed", title: "Worker result", text: "[worker result] Verification · strong (STRONG TIER, runtime GPT Sol, effort xhigh) finished:\n\nAll 42 auth tests pass. Token store migration verified.", data: { childSessionId: "session-1w2", delivered: true, status: "completed" } }),
    agentEvent(11, "session-1", "delegation.result", { itemId: "result-1w", role: "system", status: "completed", title: "Worker result", text: "[worker result] Implementation · strong (STRONG TIER, runtime Fable, effort high) finished:\n\nAuth module refactored to the new token store.", data: { childSessionId: "session-1w", delivered: true } }),
    // A second turn, so the demo carries the things the transcript pane exists
    // to show: a turn boundary with its stamped ordinal, a thought, a tool
    // call that failed, and the turn's usage. Without one of each, mock mode
    // renders an observability surface with nothing to observe.
    agentEvent(12, "session-1", "turn.started", { status: "inProgress", data: { turnIndex: 1 } }),
    agentEvent(13, "session-1", "message.completed", { itemId: "user-2", role: "user", status: "completed", text: "Run the full suite before we land this." }),
    agentEvent(14, "session-1", "reasoning.completed", { itemId: "thought-1", status: "completed", text: "The migration touched the refresh path, so the auth suite is the one that actually exercises it. Running that before the whole tree." }),
    agentEvent(15, "session-1", "tool.completed", { itemId: "tool-2", title: "bun test src/auth", status: "failed", data: { type: "commandExecution", exitCode: 1, durationMs: 8421, aggregatedOutput: "(fail) rotation invalidates the old token\n  expected: null\n  received: Token { scope: 'session' }\n\n 41 pass\n 1 fail" } }),
    agentEvent(16, "session-1", "usage.updated", { status: "completed", data: { input_tokens: 18432, output_tokens: 611, cache_read_tokens: 16384, reasoning_tokens: 240, context_percent: 9 } }),
    agentEvent(17, "session-1", "message.completed", { itemId: "assistant-2", role: "assistant", status: "completed", text: "One test fails: the old token still verifies after a rotate. Looking at the store now." }),
    agentEvent(18, "session-1", "turn.completed", { status: "completed" }),
    // A worker mid-edit, so the Agents pane has live steps in the browser mock.
    agentEvent(19, "session-1w", "tool.completed", { itemId: "tool-1w-read", status: "completed", title: "Read store.rs", data: { type: "readFile", path: "src/auth/store.rs" } }),
    agentEvent(20, "session-1w", "command.completed", { itemId: "tool-1w-rg", status: "completed", title: "rg family_id src/auth", data: { type: "commandExecution", command: "rg family_id src/auth", exitCode: 0, durationMs: 180 } }),
    agentEvent(21, "session-1w", "file_change.completed", { itemId: "tool-1w-client", status: "completed", title: "client.ts", data: { path: "src/auth/client.ts", additions: 4, deletions: 1, durationMs: 300 } }),
    agentEvent(22, "session-1w", "file_change.started", { itemId: "tool-1w-store", status: "inProgress", title: "store.rs", data: { path: "src/auth/store.rs", additions: 18, deletions: 6 } }),
    agentEvent(23, "session-2w", "tool.completed", { itemId: "tool-2w-read", status: "completed", title: "Read shell.md", data: { type: "readFile", path: "docs/deck/shell.md" } }),
    agentEvent(24, "session-2w", "file_change.started", { itemId: "tool-2w-edit", status: "inProgress", title: "shell.md", data: { path: "docs/deck/shell.md", additions: 12, deletions: 3 } }),
    // The cut-off chat: a turn that started, edited one file and never finished.
    agentEvent(25, "session-interrupted", "message.completed", { itemId: "user-cut-off", role: "user", status: "completed", text: "Write the migration that adds the event ledger table, then backfill it." }),
    agentEvent(26, "session-interrupted", "message.completed", { itemId: "assistant-cut-off", role: "assistant", status: "completed", text: "Adding the table first, then the backfill in batches of 500." }),
    agentEvent(27, "session-interrupted", "file_change.completed", { itemId: "tool-cut-off", status: "completed", title: "ledger.sql", data: { path: "migrations/ledger.sql", additions: 24, deletions: 0 } })
  ]
};

/**
 * `?mockFirstRun` starts the browser mock as a new install: no projects,
 * workspaces, chats or events, and model setup not done, so the setup wizard
 * shows first and the first-run guide after it. Every folder connected then is
 * a Git repository. With `?mockFirstRun=plain` the default demo folder is a
 * plain folder and any other folder is a repository, so both paths can be seen.
 * A turn in this scenario records one file change, and a chat's changes are
 * only what its turns recorded.
 */
function mockFirstRunScenario(): "repository" | "plain" | null {
  if (typeof location === "undefined") return null;
  const params = new URLSearchParams(location.search);
  if (!params.has("mockFirstRun")) return null;
  return params.get("mockFirstRun") === "plain" ? "plain" : "repository";
}
/** The folder mock mode's folder picker answers with. */
export const MOCK_DEMO_FOLDER = "/Users/you/Developer/project";
/** A second demo folder, for "Choose another folder". */
export const MOCK_OTHER_DEMO_FOLDER = "/Users/you/Developer/another-project";
if (mockFirstRunScenario()) {
  mockState = { projects: [], workspaces: [], sessions: [], events: [], agentEvents: [] };
  // A new install has no groups either.
  resetMockProjectLayout({ groups: [], places: [] });
}


function agentEvent(id: number, sessionId: string, kind: string, fields: Partial<AgentEvent> = {}): AgentEvent {
  return { id, sessionId, sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: null, role: null, status: null, title: null, text: null, data: {}, providerMeta: { adapter: "fake" }, createdAt: new Date().toISOString(), ...fields };
}
function forestEntry(id: string, sessionId: string, sequence: number, kind: string, payload: Record<string, unknown>, parentEntryId: string | null): SessionEntry {
  return { id, sessionId, parentEntryId, sequence, semanticSchemaVersion: 2, kind, payload, providerEventId: null, contextVisibility: "eligible", tokenEstimate: null, createdAt: now };
}
const MOCK_SPEND_DAYS = ["Sep 25", "Sep 26", "Sep 27", "Sep 28", "Sep 29", "Sep 30", "Oct 1"];
const MOCK_SPEND: [string, string, number[]][] = [
  ["Claude", "--chart-4", [0.12, 0.15, 0.08, 0.1, 0.18, 0.48, 0.14]],
  ["Codex", "--chart-2", [0.07, 0.09, 0.06, 0.1, 0.08, 0.21, 0.09]],
  ["OpenCode", "--chart-3", [0.02, 0.01, 0.03, 0.02, 0.01, 0.05, 0.02]],
];
/** A page the way an agent writes one for `html_render`: inline SVG, theme
 *  variables only, no background of its own. */
function mockSpendPage(): string {
  const width = 640, height = 220, left = 40, bottom = 24, top = 8, max = 0.8;
  const step = (width - left) / MOCK_SPEND_DAYS.length, bar = step * 0.56;
  const y = (usd: number) => top + (height - top - bottom) * (1 - usd / max);
  const bars = MOCK_SPEND_DAYS.map((day, at) => {
    let base = 0;
    const x = left + at * step + (step - bar) / 2;
    const rects = MOCK_SPEND.map(([name, color, usd]) => {
      const rect = `<rect x="${x.toFixed(1)}" y="${y(base + usd[at]).toFixed(1)}" width="${bar.toFixed(1)}" height="${(y(base) - y(base + usd[at])).toFixed(1)}" fill="var(${color})"><title>${name}, ${day}: $${usd[at].toFixed(2)}</title></rect>`;
      base += usd[at];
      return rect;
    }).join("");
    return `${rects}<text x="${(x + bar / 2).toFixed(1)}" y="${height - 6}" text-anchor="middle">${day}</text>`;
  }).join("");
  const grid = [0, 0.2, 0.4, 0.6, 0.8].map(usd => `<line x1="${left}" x2="${width}" y1="${y(usd).toFixed(1)}" y2="${y(usd).toFixed(1)}" class="grid"/><text x="${left - 6}" y="${(y(usd) + 4).toFixed(1)}" text-anchor="end">$${usd.toFixed(1)}</text>`).join("");
  const legend = MOCK_SPEND.map(([name, color]) => `<span><i style="background:var(${color})"></i>${name}</span>`).join("");
  return `<!doctype html><html><head><style>
p{margin:10px 0 0;color:var(--muted-foreground);font-size:12px}
svg{display:block;width:100%;height:auto}svg text{fill:var(--muted-foreground);font-size:11px;font-family:var(--font-sans)}
.grid{stroke:var(--border);stroke-width:1}.legend{display:flex;gap:16px;margin-top:8px;font-size:12px;color:var(--muted-foreground)}
.legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px}
</style></head><body>
<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Stacked bars of daily spend by harness">${grid}${bars}</svg>
<div class="legend">${legend}</div><p>Sep 25 to Oct 1, at API rates, from the usage ledger.</p></body></html>`;
}
const MOCK_HTML_RENDER = { html: mockSpendPage(), title: "Daily spend by harness", height: 290 };
/** One timed turn of the session-1 demo, between the drafted reply and the app turns. */
const retryTurnAt = (entry: SessionEntry, seconds: number): SessionEntry => ({ ...entry, createdAt: new Date(Date.parse(now) + seconds * 1000).toISOString() });
const RETRY_PATCHES = {
  policy: [
    "--- a/src-tauri/bridge-core/src/policy.rs",
    "+++ b/src-tauri/bridge-core/src/policy.rs",
    "@@ -88,3 +88,11 @@ pub struct PolicyLimits {",
    "     pub max_workers_per_turn: u32,",
    "     pub max_depth: u32,",
    "+    /// Failures a chat may absorb inside `retry_window` before it stops and asks.",
    "+    pub retry_budget: u32,",
    "+    pub retry_window: Duration,",
    " }",
    "+",
    "+impl PolicyLimits {",
    "+    pub const DEFAULT_RETRY_BUDGET: u32 = 3;",
    "+    pub const DEFAULT_RETRY_WINDOW: Duration = Duration::from_secs(600);",
    "+}",
  ].join("\n"),
  coordinator: [
    "--- a/src-tauri/bridge-core/src/policy_coordinator.rs",
    "+++ b/src-tauri/bridge-core/src/policy_coordinator.rs",
    "@@ -212,4 +212,9 @@ impl PolicyCoordinator {",
    "     fn on_worker_failed(&mut self, worker: &WorkerId) -> Decision {",
    "-        self.retries.entry(worker.chat()).or_default().push(Instant::now());",
    "-        Decision::Retry",
    "+        let failures = self.retries.entry(worker.chat()).or_default();",
    "+        failures.retain(|at| at.elapsed() < self.limits.retry_window);",
    "+        failures.push(Instant::now());",
    "+        if failures.len() as u32 >= self.limits.retry_budget {",
    "+            return Decision::AskUser(Reason::RetryBudgetSpent);",
    "+        }",
    "+        Decision::Retry",
    "     }",
  ].join("\n"),
  coordinatorTest: [
    "--- a/src-tauri/bridge-core/src/policy_coordinator.rs",
    "+++ b/src-tauri/bridge-core/src/policy_coordinator.rs",
    "@@ -301,2 +307,15 @@ mod tests {",
    "     use super::*;",
    "+",
    "+    #[test]",
    "+    fn a_spent_retry_budget_asks_instead_of_retrying() {",
    "+        let mut coordinator = PolicyCoordinator::with_limits(PolicyLimits::default());",
    "+        let worker = WorkerId::test(\"w1\");",
    "+        for _ in 0..2 {",
    "+            assert_eq!(coordinator.on_worker_failed(&worker), Decision::Retry);",
    "+        }",
    "+        assert_eq!(",
    "+            coordinator.on_worker_failed(&worker),",
    "+            Decision::AskUser(Reason::RetryBudgetSpent),",
    "+        );",
    "+    }",
    " }",
  ].join("\n"),
  card: [
    "--- a/src/components/PolicyCard.tsx",
    "+++ b/src/components/PolicyCard.tsx",
    "@@ -41,4 +41,4 @@ export function PolicyCard({ limits }: { limits: PolicyLimits }) {",
    "       <Row label=\"Workers per turn\" value={limits.maxWorkersPerTurn}/>",
    "       <Row label=\"Depth\" value={limits.maxDepth}/>",
    "-      <Row label=\"Retries\" value=\"Unlimited\"/>",
    "+      <Row label=\"Retry budget\" value={`${limits.retryBudget} in ${minutes(limits.retryWindowSecs)}`}/>",
    "     </dl>",
  ].join("\n"),
  contract: [
    "--- /dev/null",
    "+++ b/testing/feat-retry-budget.md",
    "@@ -0,0 +1,6 @@",
    "+# feat/retry-budget: Test Contract",
    "+",
    "+- A worker that fails three times in ten minutes stops and raises an approval card.",
    "+- Failures older than the window do not count.",
    "+- Routing can rank candidates but never grants an extra retry.",
    "+- `cargo test -p bridge-core policy::` passes.",
  ].join("\n"),
};
const MOCK_RETRY_TURN: SessionEntry[] = [
  retryTurnAt(forestEntry("entry-retry-user", "session-1", 25, "user.message", { text: "Add a retry budget to the policy engine. Workers should stop retrying after three failures in ten minutes and ask me instead. Run the policy tests.", itemId: "user-retry" }, "entry-20b"), 0),
  retryTurnAt(forestEntry("entry-retry-read", "session-1", 26, "tool.completed", { status: "completed", title: "Read policy.rs", data: { type: "readFile", path: "src-tauri/bridge-core/src/policy.rs", durationMs: 200 } }, "entry-retry-user"), 2),
  retryTurnAt(forestEntry("entry-retry-policy", "session-1", 27, "file_change.completed", { status: "completed", title: "policy.rs", data: { path: "src-tauri/bridge-core/src/policy.rs", additions: 8, deletions: 0, durationMs: 300, patch: RETRY_PATCHES.policy } }, "entry-retry-read"), 6),
  retryTurnAt(forestEntry("entry-retry-coordinator", "session-1", 28, "file_change.completed", { status: "completed", title: "policy_coordinator.rs", data: { path: "src-tauri/bridge-core/src/policy_coordinator.rs", additions: 7, deletions: 2, durationMs: 300, patch: RETRY_PATCHES.coordinator } }, "entry-retry-policy"), 10),
  retryTurnAt(forestEntry("entry-retry-coordinator-test", "session-1", 29, "file_change.completed", { status: "completed", title: "policy_coordinator.rs", data: { path: "src-tauri/bridge-core/src/policy_coordinator.rs", additions: 13, deletions: 0, durationMs: 300, patch: RETRY_PATCHES.coordinatorTest } }, "entry-retry-coordinator"), 13),
  retryTurnAt(forestEntry("entry-retry-card", "session-1", 30, "file_change.completed", { status: "completed", title: "PolicyCard.tsx", data: { path: "src/components/PolicyCard.tsx", additions: 1, deletions: 1, durationMs: 300, patch: RETRY_PATCHES.card } }, "entry-retry-coordinator-test"), 17),
  retryTurnAt(forestEntry("entry-retry-contract", "session-1", 31, "file_change.completed", { status: "completed", title: "feat-retry-budget.md", data: { path: "testing/feat-retry-budget.md", additions: 6, deletions: 0, durationMs: 200, patch: RETRY_PATCHES.contract } }, "entry-retry-card"), 20),
  retryTurnAt(forestEntry("entry-retry-test", "session-1", 32, "command.completed", { status: "completed", title: "cargo test -p bridge-core policy::", data: { type: "commandExecution", command: "cargo test -p bridge-core policy::", exitCode: 0, durationMs: 12_000, aggregatedOutput: "running 42 tests\n...\ntest result: ok. 42 passed; 0 failed; 0 ignored; 0 measured; 174 filtered out; finished in 11.82s" } }, "entry-retry-contract"), 22),
  retryTurnAt(forestEntry("entry-retry-reply", "session-1", 33, "assistant.message", { text: "Added a per-chat retry budget to the policy engine. A worker that fails three times in ten minutes now stops and raises an approval card instead of retrying.\n\nThe budget lives in `PolicyLimits` next to the existing concurrency gate, so routing can still rank candidates but can never grant an extra retry. `cargo test -p bridge-core policy::` passes, 42 tests." }, "entry-retry-test"), 36),
];
const demoEntries: SessionEntry[] = [
  forestEntry("entry-1", "session-1", 1, "user.message", { text: "Build the structured session supervisor.", itemId: "user-1" }, null),
  forestEntry("entry-2", "session-1", 2, "checkpoint", { schemaVersion: 1, summary: "Policy and schema decisions are durable", decisions: ["SQLite is authoritative"] }, "entry-1"),
  forestEntry("entry-3", "session-1", 3, "assistant.message", { text: "Delegating implementation and verification." }, "entry-2"),
  forestEntry("entry-4a", "session-1", 4, "user.message", { text: "Try the direct implementation path." }, "entry-3"),
  forestEntry("entry-5a", "session-1", 5, "assistant.message", { text: "This is the inactive branch." }, "entry-4a"),
  forestEntry("entry-4b", "session-1", 6, "user.message", { text: "Use isolated workers instead." }, "entry-3"),
  forestEntry("entry-5b", "session-1", 7, "compaction", { schemaVersion: 1, summary: "Workers own isolated paths", firstRetainedEntryId: "entry-6b", tokensBefore: 9200, filesTouched: ["src-tauri/src/lib.rs"], reason: "phase_boundary", sourceAgent: "session-1" }, "entry-4b"),
  forestEntry("entry-6b", "session-1", 8, "branch.summary", { summary: "Selected isolated-worker branch" }, "entry-5b"),
  forestEntry("entry-7b", "session-1", 9, "worker.result", { status: "completed", summary: "Lifecycle implementation verified", decisions: ["Keep SQLite authoritative"], tests: ["130 Rust tests"] }, "entry-6b"),
  // A pending write-scope approval: the normal cold-start state, carrying the
  // machine-readable reason and its remediation.
  forestEntry("entry-8b", "session-1", 10, "approval.requested", { status: "pending", approvalType: "delegation_path_scope", approvalId: "delegation-path-scope:mock-turn-1:src/**", title: "Approve delegation write scope", objective: "Render Mermaid, math, and sandboxed HTML inline in chat", reason: "owned_path_provenance_required", remediation: "these write paths were proposed by the agent and were not explicitly authorized. Approve once for this turn, narrow the paths, or delegate read-only. A user message line of the form `Write scope: src/**` authorizes a scope without a card.", requestedOwnedPaths: ["src/components/**", "src/index.css"], writeMode: "isolated", role: "implementation" }, "entry-7b"),
  // A background worker blocked on its own in-session approval, mirrored here
  // because its card renders on a conversation nobody is looking at.
  forestEntry("entry-9b", "session-1", 11, "delegation.blocked", { role: "system", status: "waiting", title: "Implementation · strong needs your approval", text: "Run bun install to add the renderer dependencies?", data: { childBlocked: true, childSessionId: "session-1w", label: "Implementation · strong", objective: "Render Mermaid, math, and sandboxed HTML inline in chat", command: "bun install", cwd: "/tmp/bridge/worker-1w", ownedPaths: ["src/components/**"], orchestratorNotified: true } }, "entry-8b"),
  // A workspace far behind its base branch, with the counts and the choice.
  forestEntry("entry-10b", "session-1", 12, "workspace.stale_base", { role: "system", status: "warning", title: "Workspace is 67 commits behind origin/main", text: "this workspace is 67 commit(s) behind and 1 ahead of origin/main, measured against a freshly fetched ref; that ref's newest commit is 0 day(s) old", data: { staleBase: true, phase: "workspace_open", choices: ["refresh", "continue"], divergence: { baseRef: "origin/main", baseCommit: "90ce51c", head: "2b43aaad9b36", branch: "bridge/task", ahead: 1, behind: 67, refAgeSeconds: 3600, fetchAttempted: true, fetched: true, dirty: false, unavailableReason: null } } }, "entry-9b"),
  // A read, a diff-bearing edit and a command that reports its exit code, so
  // `bun run dev` exercises the inline patch, the hunk fold bar, the "Explored"
  // group label and the exit chip — not only the shapes that predate them.
  forestEntry("entry-11b", "session-1", 13, "tool.completed", { status: "completed", title: "Read tokenStore.ts", data: { type: "readFile", path: "src/auth/tokenStore.ts" } }, "entry-10b"),
  forestEntry("entry-12b", "session-1", 14, "file_change.completed", { status: "completed", title: "tokenStore.ts", data: { path: "src/auth/tokenStore.ts", additions: 9, deletions: 4, durationMs: 400, patch: MOCK_PATCH } }, "entry-11b"),
  forestEntry("entry-13b", "session-1", 15, "command.completed", { status: "completed", title: "bun test src/auth", data: { type: "commandExecution", command: "bun test src/auth", exitCode: 0, durationMs: 2400, aggregatedOutput: "bun test v1.1.34\n\n 42 pass\n 0 fail\nRan 42 tests across 6 files. [2.41s]" } }, "entry-12b"),
  // Checks, so the dev mock shows the Verifying-style rows a build or test run
  // draws: a passing cargo suite and a vite build.
  forestEntry("entry-13c", "session-1", 16, "command.completed", { status: "completed", title: "cargo test -p bridge-core", data: { type: "commandExecution", command: "cargo test -p bridge-core", exitCode: 0, durationMs: 48200, aggregatedOutput: "running 216 tests\n...\ntest result: ok. 216 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 46.10s" } }, "entry-13b"),
  forestEntry("entry-13d", "session-1", 17, "command.completed", { status: "completed", title: "bun run build", data: { type: "commandExecution", command: "bun run build", exitCode: 0, durationMs: 7100, aggregatedOutput: "vite v5.4.0 building for production...\n✓ 2143 modules transformed.\n✓ built in 6.76s" } }, "entry-13c"),
  // The harness's own boundary, beside Bridge's `compaction` above. Two
  // different facts on purpose: this one is the provider's context actually
  // shrinking, that one is Bridge saving a summary for a later cold start.
  forestEntry("entry-14b", "session-1", 18, "context.compacted", { status: "completed", title: "Context compacted", data: { harness: "codex", trigger: "auto", preTokens: 184000, postTokens: 22500 } }, "entry-13d"),
  // A page shown by Bridge's own `html_render` tool, so `bun run dev` shows a
  // visual reply the way a Claude chat delivers it.
  forestEntry("entry-15b", "session-1", 19, "user.message", { text: "Chart what this week cost, by harness. Where did the spike come from?", itemId: "user-visual" }, "entry-14b"),
  forestEntry("entry-16b", "session-1", 20, "tool.completed", { status: "completed", title: "mcp__bridge__html_render", data: { type: "tool_use", name: "mcp__bridge__html_render", input: MOCK_HTML_RENDER, aggregatedOutput: "Shown to the reader above your reply as \"Daily spend by harness\" (290px tall). Do not mention or describe the page; reply with only what it does not already say." } }, "entry-15b"),
  forestEntry("entry-17b", "session-1", 21, "assistant.message", { text: "The spike is Sep 30, at roughly three times the daily average, and most of it is Claude: one long refactor that compacted twice." }, "entry-16b"),
  // A message drafted by Bridge's own `outgoing_draft` tool, so `bun run dev`
  // shows the Outgoing card the way a Claude chat delivers it.
  forestEntry("entry-18b", "session-1", 22, "user.message", { text: "Tell #dev in the deploy thread that staging is done and I'll watch errors before promoting.", itemId: "user-outgoing" }, "entry-17b"),
  forestEntry("entry-19b", "session-1", 23, "tool.completed", { status: "completed", title: "mcp__bridge__outgoing_draft", data: { type: "tool_use", name: "mcp__bridge__outgoing_draft", input: { to: { slack: { channel: "#dev", thread: "https://acme.slack.com/archives/C01/p1730000000" } }, body: "Deploy to staging is done \u2014 all checks green.", reason: "tell #dev the staging deploy finished" }, aggregatedOutput: JSON.stringify({ id: MOCK_OUTGOING_ID, state: "draft", destination: "Slack \u00b7 #dev \u00b7 thread" }) } }, "entry-18b"),
  forestEntry("entry-20b", "session-1", 24, "assistant.message", { text: "Drafted a reply for the #dev deploy thread. Edit or copy it from the card." }, "entry-19b"),
  // A settled turn that edits four files across three folders, one of them
  // twice and one of them new, then answers: `bun run dev` shows the turn's
  // changes card and the turn line under its reply. Timed, so the card's
  // caption and the Worked for header have a real span to agree on.
  ...MOCK_RETRY_TURN,
  forestEntry("entry-raw", "session-1", 34, "provider.unknown", { method: "provider/debug", raw: { trace: "collapsed" } }, "entry-retry-reply"),
  forestEntry("entry-app-user", "session-1", 35, "user.message", { text: "Build me a small app to find and message a teammate on Slack.", itemId: "user-app" }, "entry-raw"),
  forestEntry("entry-app-draft", "session-1", 36, "tool.completed", { status: "completed", title: "mcp__bridge__apps_draft", data: { type: "tool_use", name: "mcp__bridge__apps_draft", input: { name: "Slack DM" }, aggregatedOutput: JSON.stringify({ draftId: MOCK_APP_DRAFT_ID, contentHash: MOCK_APP_HASH }) } }, "entry-app-user"),
  forestEntry("entry-app-open-user", "session-1", 37, "user.message", { text: "Message Ada that the preview is ready.", itemId: "user-app-open" }, "entry-app-draft"),
  forestEntry("entry-app-open", "session-1", 38, "tool.completed", { status: "completed", title: "mcp__bridge__apps_open", data: { type: "tool_use", name: "mcp__bridge__apps_open", input: { app_id: "slack-dm" }, aggregatedOutput: JSON.stringify({ openId: MOCK_APP_OPEN_ID, contentHash: MOCK_APP_HASH }) } }, "entry-app-open-user")
];
// Seed memory for the mock host: a spread the Memory surface can actually
// render — pinned + accepted + proposed records, a supersession lineage, a
// conflict group, and a tombstone. `bun run dev` and component tests read this.
/** Core's page size for memory lists (`MAX_MEMORY_LIST_LIMIT`). */
export const MEMORY_PAGE_SIZE = 50;
/** Where a memory list page starts, from the previous page's `nextCursor`. */
export interface MemoryPageRequest { cursor?: string; limit?: number }

const MOCK_QUEUE_BODIES = [
  "Does ML research as an independent researcher, so compute cost matters.",
  "Asks for a review only once something works end to end.",
  "Prefers small PRs that each land green on CI.",
  "Keeps the main checkout on main and works in worktrees.",
  "Wants screenshots in every UI pull request.",
];
const MEMORY_KIND_ORDER = ["preference", "fact", "decision", "constraint"];
function memRecord(
  id: string,
  body: string,
  kind: string,
  status: string,
  provenance: string,
  extra: Partial<MemoryRecord> = {},
): MemoryRecord {
  const at = extra.createdAt ?? "2026-08-24T10:00:00Z";
  return {
    id, scopeKey: "account:local", kind, body, provenance, status,
    validFrom: at, createdAt: at, updatedAt: at, ...extra,
  };
}
const MOCK_AGENT_REPLIES = [
  "CI is rerunning on the latest commit. The earlier failures were my own test bug, and I've fixed it.",
  "These are missing node_modules in the fresh worktree, not related to my change. Let's install deps.",
  "The full suite passed. I'm bringing the branch onto current main and running the final checks there.",
];
const mockKeptMemories = new Set<string>();
/** Core compares a pin with its chat's transcript; the mock knows its own. */
const mockCleanupSuggestions = (): MemoryCleanupSuggestion[] => mockMemoryRecords
  .filter(record => record.status === "active" && !mockKeptMemories.has(record.id) && MOCK_AGENT_REPLIES.includes(record.body))
  .map(record => ({ record: structuredClone(record), reason: "agent_reply" }));
const mockTasteRules: MemoryRecord[] = [];
/** The chats the mock's memories came from or reached: id, title, day. */
const MOCK_MEMORY_CHATS: Record<string, [title: string, at: string]> = {
  "session-1": ["Checkout page redesign", "2026-08-24T10:00:00Z"],
  "session-2": ["Release checklist", "2026-08-22T09:30:00Z"],
  "chat-errors": ["Payments error handling", "2026-08-21T14:10:00Z"],
  "chat-search": ["Product search is slow", "2026-08-19T08:00:00Z"],
  "chat-cart": ["Cart page empty state", "2026-08-27T11:00:00Z"],
  "chat-refunds": ["Refund flow tests", "2026-08-26T16:20:00Z"],
  "chat-login": ["Fix the flaky login test", "2026-08-26T09:05:00Z"],
  "chat-banner": ["Homepage banner copy", "2026-08-25T13:45:00Z"],
};
/** Where a mock memory came from, what was said there, and who knew it later. */
const MOCK_STORIES: Record<string, { source: string; said?: string; later?: string[]; count?: number }> = {
  mem_a1c4: { source: "session-1", said: "just use tailwind classes, no css in js please", later: ["chat-cart", "chat-refunds", "chat-banner"], count: 12 },
  mem_a4d9: { source: "session-1", said: "keep it black and white, color only when it means something", later: ["chat-cart", "chat-banner"], count: 9 },
  mem_a5aa: { source: "session-1", said: "no orange. no purple. nothing loud", later: ["chat-cart"], count: 4 },
  mem_a2f7: { source: "session-2", said: "conventional commits, and leave the issue number out", later: ["chat-refunds", "chat-login", "chat-cart"], count: 14 },
  mem_c1f3: { source: "chat-errors", said: "we use bun here not npm", later: ["chat-login", "chat-refunds"], count: 6 },
  mem_u1c3: { source: "chat-search", said: "docs site is still on pnpm btw" },
  mem_p1a8: { source: "chat-errors", said: "the worker needs a token, it can't read the keychain" },
  mem_p2b5: { source: "chat-login", said: "only run the one test" },
  mem_p3c7: { source: "chat-search" },
  mem_k1a2: { source: "session-2", said: "sign it in CI, never on a laptop again", later: ["chat-login"], count: 3 },
  mem_k2b3: { source: "chat-errors", said: "validate first, then touch the database", later: ["chat-refunds"], count: 5 },
  mem_k3c4: { source: "chat-search", later: [] },
  mem_k4d5: { source: "chat-errors", said: "one retry only, we charged people twice" },
  mem_r1e4: { source: "session-2" },
  mem_r2b8: { source: "session-2", said: "reviews tuesday and thursday" },
};
const mockMemoryChat = (id: string) => ({ sessionId: id, title: MOCK_MEMORY_CHATS[id][0], at: MOCK_MEMORY_CHATS[id][1] });
/** The topics a dream would have sorted the mock's memories into. */
const MOCK_TOPICS: { id: string; name: string; summary: string; records: string[] }[] = [
  { id: "topic-design", name: "Design", summary: "You like quiet screens and one way to style them.", records: ["mem_a1c4", "mem_a4d9", "mem_a5aa", "mem_q004"] },
  { id: "topic-shipping", name: "Shipping", summary: "You keep changes small and commits tidy.", records: ["mem_a2f7", "mem_p2b5", "mem_q002", "mem_q003", "mem_q001"] },
  { id: "topic-setup", name: "Setup", summary: "You use bun and work in Indian time.", records: ["mem_a3b0", "mem_c1f3", "mem_u1c3", "mem_p1a8"] },
];
const mockChatLearnings = new Map<string, ChatLearning>();
const mockMemoryRecords: MemoryRecord[] = [
  memRecord("mem_a1c4", "Styles exclusively with Tailwind v4 utilities — no CSS-in-JS, no inline style a utility can express.", "preference", "active", "user_explicit", { confidenceBps: 9600 }),
  memRecord("mem_a2f7", "Ships every commit as Conventional Commits; never cites issue or PR numbers in the message.", "decision", "active", "user_explicit", { confidenceBps: 8800 }),
  memRecord("mem_a3b0", "Works in IST (UTC+5:30); schedule anything time-bound against that.", "fact", "active", "user_explicit", { confidenceBps: 9200 }),
  memRecord("mem_a4d9", "Graphite & Paper v2 is the locked chrome direction — achromatic, accents reserved for meaning.", "decision", "active", "user_explicit", { confidenceBps: 9600, conflictGroup: "design-direction" }),
  memRecord("mem_b1e2", "Accent color for the app is orange.", "decision", "superseded", "user_explicit", { confidenceBps: 4200, conflictGroup: "design-direction", createdAt: "2026-08-10T09:00:00Z", validTo: "2026-08-21T09:00:00Z" }),
  memRecord("mem_a5aa", "No loud accents in chrome — orange and purple were rejected for the resting surface.", "constraint", "active", "user_explicit", { confidenceBps: 9000, conflictGroup: "design-direction", supersedes: "mem_b1e2", createdAt: "2026-08-21T09:00:00Z" }),
  memRecord("mem_c1f3", "Uses bun (not npm) for this repo's install, dev, test, and build scripts.", "fact", "active", "model_proposal", { confidenceBps: 7400, rationale: "observed across 6 sessions" }),
  // An update from reconcile: approving it supersedes mem_c1f3.
  memRecord("mem_u1c3", "Uses bun for this repo's scripts and pnpm only for the docs site.", "fact", "proposed", "model_proposal", { confidenceBps: 8200, rationale: "[e41] Changed tooling", supersedes: "mem_c1f3" }),
  memRecord("mem_p1a8", "Read-only workers need an injected GH_TOKEN — the sandbox blocks the keychain.", "fact", "proposed", "model_proposal", { confidenceBps: 7100, rationale: "run 8821 · seen in 3 sessions" }),
  memRecord("mem_p2b5", "Prefers vitest -t filters over whole-file runs while triaging.", "preference", "proposed", "model_proposal", { confidenceBps: 6200, rationale: "run 8813" }),
  memRecord("mem_p3c7", "Check the upstream tracker before deep-diving a security-hunt candidate.", "constraint", "proposed", "agent_proposal", { rationale: "The person said to keep this for every future hunt." }),
  memRecord("mem_k1a2", "Release builds are signed in CI, because a laptop build once shipped with the wrong key.", "decision", "active", "model_proposal", { scopeKey: "project:acme/storefront", confidenceBps: 9100, createdAt: "2026-08-22T09:00:00Z" }),
  memRecord("mem_k2b3", "Every API route validates its input before it reads the database.", "constraint", "active", "model_proposal", { scopeKey: "project:acme/storefront", confidenceBps: 8800, createdAt: "2026-08-21T09:00:00Z" }),
  memRecord("mem_k3c4", "The export job writes Parquet, because CSV lost the column types.", "decision", "active", "model_proposal", { scopeKey: "project:acme/storefront", confidenceBps: 9000, createdAt: "2026-08-19T09:00:00Z" }),
  memRecord("mem_k4d5", "Checkout keeps one retry per payment, since two charged some customers twice.", "decision", "proposed", "model_proposal", { scopeKey: "project:acme/storefront", confidenceBps: 7900, createdAt: "2026-08-23T09:00:00Z" }),
  memRecord("mem_k5e6", "Search runs on Postgres until the catalog passes a million items.", "decision", "expired", "model_proposal", { scopeKey: "project:acme/storefront", createdAt: "2026-06-02T09:00:00Z", validTo: "2026-08-15T09:00:00Z" }),
  memRecord("mem_k6f7", "The docs site deploys from the release tag, never from main.", "constraint", "active", "model_proposal", { scopeKey: "project:acme/docs", confidenceBps: 8600 }),
  // Agent replies an old "Remember this" saved whole, which the clean-up finds.
  ...MOCK_AGENT_REPLIES.map((body, index) => memRecord(`mem_j${index}`, body, "preference", "active", "user_explicit", { createdAt: `2026-08-0${index + 1}T09:00:00Z` })),
  memRecord("mem_d1c9", "Sprint-scoped: land the onboarding picker before Friday.", "constraint", "deleted", "model_proposal", { confidenceBps: 3000, createdAt: "2026-08-05T09:00:00Z", validTo: "2026-08-18T09:00:00Z" }),
  memRecord("mem_r1e4", "Keeps the staging database on Postgres 15 until the upgrade lands.", "fact", "expired", "model_proposal", { confidenceBps: 7800, rationale: "retired after 90 days unused", createdAt: "2026-05-02T09:00:00Z", validTo: "2026-08-20T09:00:00Z" }),
  memRecord("mem_r2b8", "Reviews land on Tuesdays and Thursdays.", "decision", "expired", "model_proposal", { confidenceBps: 8100, createdAt: "2026-04-14T09:00:00Z", validTo: "2026-08-12T09:00:00Z" }),
  // A long review queue, so mock mode shows the paged Review tab the way a
  // real account with months of extraction does.
  ...Array.from({ length: 135 }, (_, index) => memRecord(
    `mem_q${String(index).padStart(3, "0")}`,
    MOCK_QUEUE_BODIES[index % MOCK_QUEUE_BODIES.length],
    MEMORY_KIND_ORDER[index % MEMORY_KIND_ORDER.length],
    "proposed",
    "model_proposal",
    { confidenceBps: 6000 + (index % 7) * 500, rationale: `run ${7000 + index}`, createdAt: new Date(Date.UTC(2026, 7, 23, 12) - index * 3_600_000).toISOString() },
  )),
];

// Deterministic packet-injection audit over the recall-eligible ids — the mock
// stand-in for `memory_retrieval_audits`. Feeds the recall stats.
const RECALL_ELIGIBLE = ["mem_a1c4", "mem_a2f7", "mem_a3b0", "mem_a4d9", "mem_a5aa", "mem_c1f3"];
function buildMockAudit(ids: string[]): PacketInjection[] {
  const audit: PacketInjection[] = [];
  for (let day = 0; day < 14; day++) {
    for (let rep = 0; rep <= day % 3; rep++) {
      const picked = ids.filter((_, i) => ((day + 1) * (i + 2) + rep) % 4 !== 0);
      if (picked.length) audit.push({ day, ids: picked });
    }
  }
  return audit;
}
const mockPacketAudit = buildMockAudit(RECALL_ELIGIBLE);
for (const record of mockMemoryRecords) {
  const story = MOCK_STORIES[record.id];
  if (story) Object.assign(record, { sourceSessionId: story.source, createdAt: MOCK_MEMORY_CHATS[story.source][1] });
}
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const mockActivityLog: MemoryActivityEntry[] = [
  { source: "extraction", status: "completed", applied: 2, refused: 0, known: 3, at: daysAgo(0.1) },
  { source: "extraction", status: "cancelled", applied: 0, refused: 0, detail: "nothing_new", at: daysAgo(0.5) },
  { source: "consolidation", status: "completed", applied: 4, refused: 1, detail: "applied 4 refused 1 invalid 0 kept 9 deferred 0", at: daysAgo(0.3), runId: "dream-mock", spendMicrousd: 41_000, dream: { merged: 1, corrected: 0, expired: 1, grouped: 0, retired: 0, approved: 1, rejected: 1, kept: 9, undone: 0, sorted: 12, topics: 5 } },
  { source: "extraction", status: "failed", applied: 0, refused: 0, detail: "the harness ended before answering", at: daysAgo(3) },
  { source: "extraction", status: "completed", applied: 1, refused: 0, at: daysAgo(6) },
];
let mockMemoryInsights: MemoryInsightsResult = { status: "empty" };
/** A night's report for mock mode: a merge, an expiry, an approval and a rejection. */
const mockDreamRecord = (id: string, body: string, status: string, extra: { kind?: string; pin?: boolean; expiresAt?: string } = {}) =>
  ({ id, body, status, kind: extra.kind ?? "preference", pin: extra.pin ?? false, ...(extra.expiresAt ? { expiresAt: extra.expiresAt } : {}) });
const mockDreams: Record<string, MemoryDreamReport> = {
  "dream-mock": {
    runId: "dream-mock",
    trigger: "nightly",
    status: "completed",
    at: daysAgo(0.3),
    spendMicrousd: 41_000,
    kept: 9,
    refused: 1,
    deferred: 0,
    operations: [
      { index: 0, operation: "merge", before: [mockDreamRecord("d1", "Works as an independent researcher", "active", { kind: "fact" }), mockDreamRecord("d2", "Is an independent researcher who sets their own hours", "active", { kind: "fact" })], after: [mockDreamRecord("d1", "Works as an independent researcher", "superseded", { kind: "fact" }), mockDreamRecord("d2", "Is an independent researcher who sets their own hours", "superseded", { kind: "fact" }), mockDreamRecord("d3", "Works as an independent researcher who sets their own hours", "active", { kind: "fact" })] },
      { index: 1, operation: "expire", before: [mockDreamRecord("d4", "Demo for the Acme team on Friday", "active", { kind: "fact" })], after: [mockDreamRecord("d4", "Demo for the Acme team on Friday", "active", { kind: "fact", expiresAt: daysAgo(-1) })] },
      { index: 2, operation: "approve", before: [mockDreamRecord("d5", "Writes commit messages in English", "proposed")], after: [mockDreamRecord("d5", "Writes commit messages in English", "active")] },
      { index: 3, operation: "reject", reason: "A status update, not a lasting fact", before: [mockDreamRecord("d6", "Is rebasing branches all afternoon", "proposed", { kind: "fact" })], after: [mockDreamRecord("d6", "Is rebasing branches all afternoon", "rejected", { kind: "fact" })] },
    ],
  },
};
let mockConsolidationMode = "propose";
let mockDreamHour = 3;
/** Mark changes undone in mock mode and keep the Activity tally in step. */
function mockUndo(runId: string, indexes: number[]): MemoryDreamUndoResult {
  const report = mockDreams[runId];
  if (!report) throw new Error(`No dream has the id '${runId}'.`);
  const at = new Date().toISOString();
  for (const index of indexes) {
    const operation = report.operations[index];
    if (!operation) throw new Error(`This dream has no change ${index}.`);
    if (operation.undoneAt) throw new Error("This change is already undone.");
    operation.undoneAt = at;
  }
  const entry = mockActivityLog.find(item => item.runId === runId);
  if (entry?.dream) entry.dream = { ...entry.dream, undone: report.operations.filter(operation => operation.undoneAt).length };
  emitMemoryChanged("account:local");
  return { report: structuredClone(report), skipped: [] };
}
let mockExtractionSettings: MemoryExtractionSettings = {
  scopeKey: "account:local",
  mode: "propose",
  lastRun: { status: "completed", proposalCount: 2, knownCount: 3, observedTokens: 4180, spendMicrousd: 2100, updatedAt: daysAgo(0.1) },
};
/** Like the ledger: approving an update supersedes the memory it replaces. */
function mockSupersedeTarget(record: MemoryRecord) {
  const target = record.supersedes ? mockMemoryRecords.find(item => item.id === record.supersedes && item.status === "active") : undefined;
  if (target) target.status = "superseded";
}
let mockMemoryModelPin: MemoryModelChoice | undefined;
/** Like the host: the pin, then the new-chat default, then the standard
 * choice, skipping any harness that cannot run a tool-free turn. */
function mockMemoryModel(): MemoryModelSettings {
  const skipped: SkippedMemoryModel[] = [];
  const consider = (harness: string, model: string | null | undefined, source: MemoryModelSource) => {
    if (harness === "claude") return { harness, ...(model ? { model } : {}), source };
    skipped.push({ harness, ...(model ? { model } : {}), source, reason: `\`${harness}\` cannot enforce a tool-free turn` });
    return undefined;
  };
  const chat = mockDefaultsView(mockState).application.defaults.model;
  const resolved = (mockMemoryModelPin && consider(mockMemoryModelPin.harness, mockMemoryModelPin.model, "user"))
    ?? (chat ? consider(chat.harness, chat.model, "chat_default") : undefined)
    ?? consider("claude", "sonnet", "standard");
  return { ...(mockMemoryModelPin ? { pinned: { ...mockMemoryModelPin } } : {}), ...(resolved ? { resolved } : {}), skipped };
}
const mockMemoryMaxRecords = 200;
let mockRetention: { proposalTtlDays: number; retireUnusedAfterDays: number | null } = { proposalTtlDays: 7, retireUnusedAfterDays: 90 };
function mockRetentionSettings(): MemoryRetentionSettings {
  return {
    scopeKey: "account:local",
    proposalTtlDays: mockRetention.proposalTtlDays,
    ...(mockRetention.retireUnusedAfterDays ? { retireUnusedAfterDays: mockRetention.retireUnusedAfterDays } : {}),
    maxProposals: 200,
    maxActive: mockMemoryMaxRecords,
    heldActive: mockMemoryRecords.filter(item => item.scopeKey === "account:local" && item.status === "active").length,
    heldProposals: mockMemoryRecords.filter(item => item.scopeKey === "account:local" && item.status === "proposed").length,
  };
}
let mockMemoryInjection = true;
const mockForests: Record<string, SessionForestSnapshot> = {
  "session-2": mockDeckForest(now),
  "session-1": {
    sessionId: "session-1", entries: demoEntries, head: { sessionId: "session-1", activeEntryId: "entry-app-open", nativeProviderSessionId: "mock-thread-1", restorationMode: "hot", resumeEligibility: "native", latestCheckpointEntryId: "entry-2", updatedAt: now }, leaves: [demoEntries[4], demoEntries[demoEntries.length - 1]],
    workerLeases: [
      { sessionId: "session-1w", workspaceId: "demo-1", role: "implementation", capabilityTier: "strong", taskFamily: "implementation", ownedPaths: ["src/auth/**"], writeMode: "isolated", leaseStatus: "active", expiresAt: null, createdAt: now, updatedAt: now },
      { sessionId: "session-1w2", workspaceId: "demo-1", role: "verification", capabilityTier: "strong", taskFamily: "verification", ownedPaths: ["src/auth/**"], writeMode: "readOnly", leaseStatus: "released", expiresAt: null, createdAt: now, updatedAt: now }
    ],
    workerRuntimes: [
      { sessionId: "session-1w", parentSessionId: "session-1", lifecycleState: "working", taskFamily: "implementation", compatibilityKey: "demo", resultStatus: "pending", retryCount: 0, warmUntil: null, worktreePath: "/tmp/bridge/worker-1w", worktreeBranch: "bridge/worker-1w", lastResult: null, lastActivityAt: now, progressSummary: "editing src/auth/store.rs", updatedAt: now },
      { sessionId: "session-1w2", parentSessionId: "session-1", lifecycleState: "completed", taskFamily: "verification", compatibilityKey: "demo", resultStatus: "reported", retryCount: 0, warmUntil: null, worktreePath: null, worktreeBranch: null, lastResult: { status: "completed", summary: "All 42 auth tests pass and the token store migration is verified. The old serializer is gone from every call site, the migration is idempotent on a second run, and the two fixtures that pinned the previous column order have been rewritten against the new one.", filesChanged: ["src/auth/store.rs", "src/auth/mod.rs", "testing/fixtures/tokens.json"], tests: [{ command: "cargo test auth", status: "passed" }, { command: "bun run test", status: "passed" }], decisions: ["Kept the old column order readable for one release so a rollback does not lose tokens."], risks: ["The migration rewrites every token row; a crash mid-run leaves the table half converted until it is run again."], remainingWork: ["Remove the legacy serializer shim after the next release."], suggestedNextAction: "follow_up", suggestedRole: "documentation", suggestedTask: "Document the token store migration for operators." }, lastActivityAt: now, updatedAt: now }
    ],
    workerQueue: [{ id: "queue-1", parentSessionId: "session-1", workspaceId: "demo-1", turnId: "mock-turn-1", request: { role: "implementation", objective: "Update the auth serializer", ownedPaths: ["src/auth/**"], writeMode: "isolated", reason: "owned_path_conflict" }, actualModel: "gpt-5.6-terra", queueStatus: "queued", sequence: 1, attemptCount: 0, dispatchedSessionId: null, expiresAt: now, createdAt: now, updatedAt: now }],
    usage: [
      { id: 1, workspaceId: "demo-1", sessionId: "session-1", turnId: "mock-turn-1", inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, uncachedInputTokens: null, contextPercent: 38, capabilityUnits: 0, runtimeMs: null, costMicrousd: 12_500, costSource: "provider_reported", stablePrefixId: null, stablePrefixHash: null, promptSchemaVersion: null, prefixTokenEstimate: null, harness: "codex", model: null, role: null, taskFamily: null, restorationMode: null, crossHarnessReuse: null, source: "provider.codex", createdAt: now },
      { id: 2, workspaceId: "demo-1", sessionId: "session-1w", turnId: "mock-turn-1", inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, uncachedInputTokens: null, contextPercent: null, capabilityUnits: 8, runtimeMs: null, costMicrousd: null, costSource: null, stablePrefixId: null, stablePrefixHash: null, promptSchemaVersion: null, prefixTokenEstimate: null, harness: null, model: null, role: null, taskFamily: null, restorationMode: null, crossHarnessReuse: null, source: "policy.spawn.strong", createdAt: now }
    ],
    reasons: [
      { id: 106, source: "adapter", kind: "session.shutdown", entityId: "session-old", body: "user_stopped", createdAt: now },
      { id: 105, source: "compaction", kind: "checkpoint.turn_started", entityId: "session-1", body: "phase_boundary", createdAt: now },
      { id: 104, source: "worker-pool", kind: "worker.queued", entityId: "queue-1", body: "owned_path_conflict: src/auth/**", createdAt: now },
      { id: 103, source: "policy", kind: "policy.rejected", entityId: "session-1", body: "turn_budget_exhausted", createdAt: now },
      { id: 102, source: "restoration", kind: "session.restored", entityId: "session-1w2", body: "checkpoint_restored", createdAt: now },
      { id: 101, source: "policy", kind: "worker.spawned", entityId: "session-1w", body: "implementation strong isolated", createdAt: now }
    ],
    policyLimits: { maxWorkersPerTurn: 3, maxStrongWorkersPerTurn: 1, maxCapabilityUnitsPerTurn: 24 },
    repositoryDivergence: { status: "aligned", selectedState: { status: "clean", head: "demo", dirtyHash: "0" }, currentState: { status: "clean", head: "demo", dirtyHash: "0" } },
    completion: {
      attemptId: "proof-demo", contractId: "contract-demo", verdict: "verifying",
      repository: { head: "307729bf075c", dirtyDigest: "clean" }, passedRequired: 2, totalRequired: 4,
      markdownCommitted: false, waiverReason: null,
      checks: [
        { checkId: "rust-tests", kind: "deterministic", required: true, status: "passed", executor: "bridge.shell", command: "cargo test", verifierFamily: null, detail: "216 tests passed", outputDigest: "demo", artifactRefs: [] },
        { checkId: "build", kind: "deterministic", required: true, status: "passed", executor: "bridge.shell", command: "bun run build", verifierFamily: null, detail: null, outputDigest: "demo", artifactRefs: [] },
        { checkId: "scrutiny", kind: "scrutiny", required: true, status: "running", executor: "bridge.worker", command: null, verifierFamily: "claude", detail: null, outputDigest: null, artifactRefs: [] },
        { checkId: "user-journey", kind: "user_testing", required: true, status: "pending", executor: "bridge.worker", command: null, verifierFamily: "codex", detail: null, outputDigest: null, artifactRefs: [] }
      ]
    },
    entryWindow: { returned: demoEntries.length, total: demoEntries.length, trimmedPayloads: 0 }
  }
};
const mockPendingAdoption: WorkerRepositoryBinding = {
  sessionId: "session-1w", parentSessionId: "session-1", workspaceId: "demo-1",
  worktreePath: "/tmp/bridge/worker-1w", worktreeBranch: "bridge/worker-1w",
  taskWorktreePath: "/tmp/bridge/session-supervisor", state: "pending_adoption",
  head: "2b43aaad9b36", baseCommit: "307729bf075c", baseBranch: "bridge/session-supervisor",
  baselineDirtyPaths: [], changedPaths: ["src/components/Markdown.tsx", "src/index.css"],
  diffstat: "2 file(s) changed, 284 insertion(s), 31 deletion(s)", dirty: false,
  detail: null, createdAt: now, updatedAt: now,
};

// Three shapes worth seeing without the desktop app: one collectable, one that
// nothing may touch because its work is unadopted, and one a developer made by
// hand that Bridge reports but never reclaims.
let mockWorktrees: WorktreeInventoryEntry[] = [
  {
    id: "wt-1", kind: "worker", repoRoot: "/tmp/bridge/session-supervisor",
    path: "/tmp/bridge/worker-1w", branch: "bridge/worker-1w",
    ownerSessionId: "session-1w", ownerWorkspaceId: "demo-1", state: "idle",
    disposition: "retained", retainedReason: "a worker's output here has not been adopted or discarded yet",
    assessedAt: now, sizeBytes: 41_943_040, sizeMeasuredAt: now,
    createdAt: now, lastUsedAt: now, idleSeconds: 3_600,
  },
  {
    id: "wt-2", kind: "orchestrator", repoRoot: "/tmp/bridge/demo",
    path: "/tmp/bridge/orchestrators/demo/session-2", branch: "bridge/demo-session2",
    ownerSessionId: "session-2", ownerWorkspaceId: "demo-1", state: "idle",
    disposition: "reclaimable", retainedReason: null, assessedAt: now,
    sizeBytes: 2_684_354_560, sizeMeasuredAt: now,
    createdAt: now, lastUsedAt: now, idleSeconds: 9 * 24 * 3_600,
  },
  {
    id: "wt-3", kind: "orchestrator", repoRoot: "/tmp/bridge/demo",
    path: "/tmp/bridge/demo/.worktrees/hand-made", branch: "chore/hand-made",
    ownerSessionId: null, ownerWorkspaceId: null, state: "external",
    disposition: "retained", retainedReason: "outside Bridge's worktree namespace",
    assessedAt: now, sizeBytes: 33_554_432, sizeMeasuredAt: now,
    createdAt: now, lastUsedAt: now, idleSeconds: 5 * 24 * 3_600,
  },
  {
    id: "wt-4", kind: "worker", repoRoot: "/tmp/bridge/scratch",
    path: "/tmp/bridge/worker-scratch", branch: "bridge/worker-scratch",
    ownerSessionId: "session-scratch", ownerWorkspaceId: "demo-1", state: "idle",
    disposition: "at_risk", retainedReason: "uncommitted changes",
    assessedAt: now, sizeBytes: 20_971_520, sizeMeasuredAt: now,
    createdAt: now, lastUsedAt: now, idleSeconds: 2 * 3_600,
  },
];
// Usage roll-up for the browser host: three harnesses over the last week, with
// one unpriced Codex model so the screen's provenance notes have something to
// say, and one imported source that is only partially covered.
const mockUsagePricing: UsagePricingStatus = { status: "bundled", source: "litellm", snapshotDate: "2026-08-30", fetchedAt: null, knownModels: 259, overrides: 0 };
let mockPriceOverrides: UsagePriceOverride[] = [];
function mockUsageBucket(day: string, harness: string, model: string, scale: number, costSource: UsageBucket["costSource"] = "model_priced"): UsageBucket {
  const uncached = Math.round(18_000 * scale);
  const cacheRead = Math.round(140_000 * scale);
  const cacheWrite = Math.round(9_000 * scale);
  const output = Math.round(6_500 * scale);
  const cost = costSource === "unpriced" ? 0 : Math.round((uncached * 3 + cacheRead * 0.3 + cacheWrite * 3.75 + output * 15) * (harness === "claude" ? 1 : 0.6));
  return { day, hourStart: null, harness, model, records: Math.max(1, Math.round(14 * scale)), sessions: Math.max(1, Math.round(3 * scale)), costSource, costMicrousd: cost, cacheSavingsMicrousd: costSource === "unpriced" ? 0 : Math.round(cacheRead * 2.7 * (harness === "claude" ? 1 : 0.6)), unpricedRecords: costSource === "unpriced" ? Math.max(1, Math.round(14 * scale)) : 0, totals: { uncachedInputTokens: uncached, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, reasoningTokens: Math.round(output * 0.4) } };
}
function mockUsageSummary(params: SummaryParams): UsageSummaryResult {
  const buckets: UsageBucket[] = [];
  const since = Date.parse(`${params.sinceDay}T00:00:00Z`);
  const until = Date.parse(`${params.untilDay}T00:00:00Z`);
  let index = 0;
  for (let at = since; at <= until; at += 86_400_000, index += 1) {
    const day = new Date(at).toISOString().slice(0, 10);
    const wave = 0.6 + 0.5 * Math.abs(Math.sin(index * 1.3));
    if (index % 3 !== 2) buckets.push(mockUsageBucket(day, "claude", "claude-fable-5-1", wave));
    buckets.push(mockUsageBucket(day, "codex", "gpt-5.6-luna", wave * 0.7));
    if (index % 4 === 1) buckets.push(mockUsageBucket(day, "codex", "gpt-5.6-experimental", 0.2, "unpriced"));
    if (index % 2 === 0 && params.includeImported) buckets.push(mockUsageBucket(day, "opencode", "kimi-k2.5", wave * 0.3, "provider_reported"));
  }
  const hourly = params.resolution === "hour" && params.sinceTime && params.untilTime;
  if (hourly) {
    const start = Date.parse(params.sinceTime!);
    const end = Date.parse(params.untilTime!);
    buckets.length = 0;
    for (let at = start, hour = 0; at < end; at += 3_600_000, hour += 1) {
      if (hour % 5 === 4) continue;
      const stamp = new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
      const day = stamp.slice(0, 10);
      buckets.push({ ...mockUsageBucket(day, "claude", "claude-fable-5-1", 0.08 + 0.05 * Math.abs(Math.sin(hour))), hourStart: stamp });
      if (hour % 2 === 0) buckets.push({ ...mockUsageBucket(day, "codex", "gpt-5.6-luna", 0.05), hourStart: stamp });
    }
  }
  return {
    buckets,
    resolution: params.resolution,
    sinceDay: params.sinceDay,
    untilDay: params.untilDay,
    timeZone: params.timeZone ?? "UTC",
    liveRecords: buckets.filter(bucket => bucket.harness !== "opencode").reduce((sum, bucket) => sum + bucket.records, 0),
    importedRecords: buckets.filter(bucket => bucket.harness === "opencode").reduce((sum, bucket) => sum + bucket.records, 0),
    duplicatesDropped: params.includeImported ? 6 : 0,
    scanDurationMs: 12,
    pricing: { ...mockUsagePricing, overrides: mockPriceOverrides.length },
    sources: params.includeImported ? [
      { id: "claude:~/.claude/projects", agent: "claude", provider: "anthropic", coverageState: "complete", coverageReason: null, lastSuccessfulScanAt: now, recordsImported: 44_740, recordsSkipped: 12 },
      { id: "opencode:opencode.db", agent: "opencode", provider: "opencode", coverageState: "partial", coverageReason: "scan stopped at the record cap; run again to continue", lastSuccessfulScanAt: now, recordsImported: 10_019, recordsSkipped: 0 },
    ] : [],
  };
}
const mockHistorySources: UsageHistorySource[] = [
  { id: "claude:~/.claude/projects", agent: "claude", provider: "anthropic", capability: "supported", location: "~/.claude/projects", detectedVersion: "2.1.261", coverageState: "complete", coverageReason: null, coverageStartAt: "2026-03-02T09:10:00Z", coverageEndAt: now, lastSuccessfulScanAt: now, lastError: null, recordsImported: 44_740, recordsSkipped: 12 },
  { id: "codex:~/.codex/sessions", agent: "codex", provider: "openai", capability: "supported", location: "~/.codex/sessions", detectedVersion: null, coverageState: "stale", coverageReason: "files changed since the last scan", coverageStartAt: "2026-04-11T08:00:00Z", coverageEndAt: "2026-09-01T17:42:00Z", lastSuccessfulScanAt: "2026-09-01T17:42:00Z", lastError: null, recordsImported: 38_350, recordsSkipped: 214 },
  { id: "opencode:opencode.db", agent: "opencode", provider: "opencode", capability: "supported", location: "~/.local/share/opencode/opencode.db", detectedVersion: null, coverageState: "partial", coverageReason: "scan stopped at the record cap; run again to continue", coverageStartAt: "2026-05-20T12:00:00Z", coverageEndAt: now, lastSuccessfulScanAt: now, lastError: null, recordsImported: 10_019, recordsSkipped: 0 },
  { id: "cursor:~/.cursor/chats", agent: "cursor", provider: "cursor", capability: "unsupported", location: "~/.cursor/chats", detectedVersion: null, coverageState: "unsupported", coverageReason: "Cursor's local stores hold no token counts", coverageStartAt: null, coverageEndAt: null, lastSuccessfulScanAt: null, lastError: null, recordsImported: 0, recordsSkipped: 0 },
];
const mockMeterRegistry: MeterRegistry = {
  providers: [
    { id: "codex", label: "Codex", supported: true, plannedSource: null },
    { id: "claude", label: "Claude", supported: true, plannedSource: null },
    { id: "openrouter", label: "OpenRouter", supported: false, plannedSource: "API token credit tracking" },
  ],
  adaptiveDefaultSeconds: 300,
  nominalIntervalSeconds: 300,
  attribution: "Meter math ported from steipete/CodexBar (MIT)",
};
// Browser-mode stand-in for the Time tab: deterministic days (lighter at
// weekends, agents two to four times your time), plus whatever this tab's
// own tracker reported today. Never shown inside Tauri.
const mockPresenceMinutes = new Set<number>();
function mockScreenTime(params: ScreenTimeParams): UsageScreenTimeResult {
  const shift = (day: string, delta: number) => {
    const [year, month, date] = day.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, date + delta)).toISOString().slice(0, 10);
  };
  const seed = (day: string) => { const n = [...day].reduce((hash, char) => hash * 31 + char.charCodeAt(0), 7) % 100_003; return Math.abs(Math.sin(n * 12.9898) * 43_758.5453) % 1; };
  const days: UsageScreenTimeResult["days"] = [];
  for (let day = params.sinceDay; day <= params.untilDay; day = shift(day, 1)) {
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    const humanMinutes = Math.round((weekend ? 40 : 150) + seed(day) * (weekend ? 60 : 180));
    const agentMinutes = Math.round(humanMinutes * (2 + seed(`${day}a`) * 2));
    days.push({ day, humanSeconds: humanMinutes * 60, agentSeconds: agentMinutes * 60 });
  }
  const today = days[days.length - 1];
  if (today) today.humanSeconds += mockPresenceMinutes.size * 60;
  const humanSeconds = days.reduce((sum, day) => sum + day.humanSeconds, 0);
  const agentSeconds = days.reduce((sum, day) => sum + day.agentSeconds, 0);
  // Split the range across projects and harnesses by fixed shares, rounded
  // to whole minutes, the remainder on the first.
  const split = (total: number, shares: number[]) => {
    const parts = shares.map(share => Math.floor((total / 60) * share) * 60);
    parts[0] += total - parts.reduce((sum, part) => sum + part, 0);
    return parts;
  };
  const scale = days.length / 7;
  const projectNames: [string | null, string][] = [["demo-project", "Bridge"], ["mock-atlas", "atlas-api"], ["mock-site", "marketing-site"], ["mock-cli", "deploy-cli"], ["mock-notes", "field-notes"], ["mock-infra", "infra"], ["mock-docs", "docs"], [null, "No project"]];
  const yours = split(Math.round(humanSeconds * 0.86), [0.52, 0.2, 0.1, 0.07, 0.05, 0.03, 0.02, 0.01]);
  const theirs = split(agentSeconds, [0.48, 0.24, 0.1, 0.07, 0.04, 0.03, 0.02, 0.02]);
  const pullCounts = [9, 5, 3, 2, 1, 0, 1, 0].map(count => Math.round(count * scale));
  const projects = projectNames.map(([projectId, name], index) => ({
    projectId, name, humanSeconds: yours[index], agentSeconds: theirs[index],
    chats: Math.max(1, Math.round([14, 8, 5, 4, 3, 2, 2, 3][index] * scale)), pullRequests: pullCounts[index],
  }));
  const harnessSeconds = split(agentSeconds, [0.58, 0.3, 0.1, 0.02]);
  const harnesses = ["claude", "codex", "opencode", "cursor"].map((harness, index) => ({ harness, agentSeconds: harnessSeconds[index], chats: Math.max(1, Math.round([22, 12, 5, 1][index] * scale)) }));
  const hourWeights = Array.from({ length: 24 }, (_, hour) => hour < 8 ? 0.02 : Math.exp(-((hour - 14.5) ** 2) / 14));
  const weightTotal = hourWeights.reduce((sum, weight) => sum + weight, 0);
  const agentWeights = hourWeights.map((weight, hour) => weight + (hour < 8 ? 0.15 : 0.1));
  const agentWeightTotal = agentWeights.reduce((sum, weight) => sum + weight, 0);
  const hours = hourWeights.map((weight, hour) => ({
    hour,
    humanSeconds: Math.round((humanSeconds * weight) / weightTotal / 60) * 60,
    agentSeconds: Math.round((agentSeconds * agentWeights[hour]) / agentWeightTotal / 60) * 60,
  }));
  const repos = [["you/bridge", 0], ["you/atlas-api", 1], ["you/marketing-site", 2], ["you/deploy-cli", 3], ["you/field-notes", 4], ["you/docs", 6]] as const;
  const opened = pullCounts.reduce((sum, count) => sum + count, 0);
  const merged = Math.round(opened * 0.75);
  const open = Math.max(0, opened - merged - 1);
  const titles = ["fix(usage): count chats once per range", "feat(api): page the audit log", "docs: explain local-only Screen Time", "fix(cli): keep the deploy lock on retry", "feat(site): pricing table for teams", "chore: bump the pinned toolchain"];
  const states = ["open", "merged", "merged", "closed", "merged", "merged"] as const;
  return {
    sinceDay: params.sinceDay,
    untilDay: params.untilDay,
    timeZone: params.timeZone ?? "UTC",
    days,
    allTime: { humanSeconds: humanSeconds + 212 * 3_600, agentSeconds: agentSeconds + 731 * 3_600, humanSinceDay: shift(params.untilDay, -79), agentSinceDay: shift(params.untilDay, -140) },
    agentHistory: "complete",
    projects,
    pullRequests: {
      opened, merged, open, closed: opened - merged - open,
      repos: repos.map(([repo, index]) => ({ repo, opened: pullCounts[index], merged: Math.round(pullCounts[index] * 0.75) })).filter(repo => repo.opened > 0),
      recent: titles.map((title, index) => {
        const repo = repos[Math.min(index, repos.length - 1)][0];
        const number = 1_204 - index * 7;
        return { repo, number, title, url: `https://github.com/${repo}/pull/${number}`, state: states[index], openedDay: shift(params.untilDay, -Math.floor(index / 2)) };
      }),
    },
    hours,
    harnesses,
  };
}

// Browser-mode stand-in for the Insights tab: the shape a real run returns,
// with figures that exercise every chart. Never shown inside Tauri.
let mockInsights: UsageInsightsResult | null = null;
function mockUsageInsights(params: InsightsParams): UsageInsightsResult {
  // Like the daemon: without `refresh` this only reads, and a fresh install
  // has nothing to read.
  if (!params.refresh) return mockInsights ? structuredClone(mockInsights) : { status: "empty", windowDays: params.windowDays };
  const days = Array.from({ length: Math.min(params.windowDays, 30) }, (_, index) => {
    const at = new Date(Date.now() - (Math.min(params.windowDays, 30) - 1 - index) * 86_400_000);
    const wave = 0.5 + 0.5 * Math.abs(Math.sin(index * 1.3));
    return { day: at.toISOString().slice(0, 10), processedTokens: Math.round(2_400_000 * wave), prompts: Math.round(14 * wave) };
  });
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, prompts: hour < 8 ? 0 : Math.round(12 * Math.exp(-((hour - 15) ** 2) / 18)) }));
  mockInsights = {
    status: "ready",
    windowDays: params.windowDays,
    generatedAt: new Date().toISOString(),
    harness: "claude",
    model: "sonnet",
    report: {
      headline: "Afternoons on Claude, mornings on Codex",
      summary: "Most of your prompting lands between two and six in the afternoon, and Claude carries two thirds of the tokens. Codex handles the shorter morning asks. Cached input covers most of what Claude reads, which is keeping the estimated cost flat while the token count climbs.",
      highlights: [
        { title: "Cache is doing the work", detail: "Roughly two thirds of Claude's input tokens were read from cache, so longer sessions cost little more than short ones.", tone: "good" },
        { title: "Two PRs waiting on checks", detail: "Two open pull requests have failing checks and neither has moved in the window.", tone: "watch" },
        { title: "Refactors dominate", detail: "Four in ten prompts ask for a refactor or a cleanup rather than a new feature.", tone: "neutral" },
      ],
      themes: [
        { label: "Refactors and cleanup", share: 0.4, example: "Tidy the meter code and remove the footer text" },
        { label: "UI polish", share: 0.25, example: "Make the usage chart read better in dark mode" },
        { label: "Bug fixes", share: 0.2, example: "The tray shows the wrong percentage" },
        { label: "Reviews", share: 0.15, example: "Review these seven pull requests for readiness" },
      ],
      recommendations: [
        "Route review-only asks to Codex: they are short and your Codex weekly window is barely used.",
        "Start long Claude sessions from the same project so cached context keeps carrying over.",
        "Clear the two failing PRs before opening new ones; they are the oldest open work you have.",
      ],
      harnesses: [
        { harness: "claude", processedTokens: 41_200_000, costMicrousd: 38_400_000, records: 412, sessions: 38, prompts: 214 },
        { harness: "codex", processedTokens: 18_900_000, costMicrousd: 12_100_000, records: 260, sessions: 27, prompts: 122 },
        { harness: "opencode", processedTokens: 3_100_000, costMicrousd: 1_400_000, records: 40, sessions: 6, prompts: 18 },
      ],
      hours,
      days,
      github: { repositories: 3, openPrs: 7, draftPrs: 2, failingChecks: 2, awaitingReview: 3 },
      promptsAnalysed: 60,
    },
  };
  return structuredClone(mockInsights);
}

// Storage mocks: a believable home folder, so `bun run dev` and the page's
// tests exercise drilling in, protected rows, and deletion.
const MOCK_HOME = "/Users/demo";
const GB = 1_000_000_000;
const mockDiskEntry = (parent: string, name: string, sizeBytes: number, kind = "directory", protectedReason: string | null = null): DiskEntry => ({
  name, path: `${parent}/${name}`, kind, sizeBytes, itemCount: kind === "file" ? 1 : Math.round(sizeBytes / 40_000),
  measuring: false, partial: false, modifiedAt: "2026-09-12T10:00:00Z", protectedReason,
});
const STANDARD = "A standard macOS folder. Delete what is inside it instead.";
let mockDiskTree: Record<string, DiskEntry[]> = {
  "/": [
    mockDiskEntry("", "Users", 221 * GB, "directory", STANDARD),
    mockDiskEntry("", "Applications", 96 * GB, "directory", STANDARD),
    mockDiskEntry("", "System", 55 * GB, "directory", STANDARD),
    mockDiskEntry("", "Library", 32 * GB, "directory", STANDARD),
    mockDiskEntry("", "private", 19 * GB, "directory", STANDARD),
  ],
  "/Users": [
    mockDiskEntry("/Users", "demo", 164.2 * GB, "directory", STANDARD),
    mockDiskEntry("/Users", "Shared", 56.8 * GB, "directory", STANDARD),
  ],
  "/Applications": [
    mockDiskEntry("/Applications", "Xcode.app", 38 * GB, "package"),
    mockDiskEntry("/Applications", "Final Cut Pro.app", 25 * GB, "package"),
    mockDiskEntry("/Applications", "Logic Pro.app", 21 * GB, "package"),
    mockDiskEntry("/Applications", "GarageBand.app", 12 * GB, "package"),
  ],
  [`${MOCK_HOME}/Library`]: [
    mockDiskEntry(`${MOCK_HOME}/Library`, "Developer", 37.7 * GB),
    mockDiskEntry(`${MOCK_HOME}/Library`, "Containers", 31 * GB, "directory", STANDARD),
    mockDiskEntry(`${MOCK_HOME}/Library`, "Caches", 12.8 * GB, "directory", STANDARD),
    mockDiskEntry(`${MOCK_HOME}/Library`, "Application Support", 2.5 * GB, "directory", STANDARD),
  ],
  [MOCK_HOME]: [
    mockDiskEntry(MOCK_HOME, "Library", 84 * GB, "directory", STANDARD),
    mockDiskEntry(MOCK_HOME, "code", 41 * GB),
    mockDiskEntry(MOCK_HOME, "Downloads", 18.4 * GB, "directory", STANDARD),
    mockDiskEntry(MOCK_HOME, ".cache", 9.2 * GB),
    mockDiskEntry(MOCK_HOME, "Movies", 6.1 * GB, "directory", STANDARD),
    mockDiskEntry(MOCK_HOME, ".npm", 3.3 * GB),
    mockDiskEntry(MOCK_HOME, "Documents", 2.2 * GB, "directory", STANDARD),
    mockDiskEntry(MOCK_HOME, ".ssh", 24_000, "directory", "Holds your keys."),
  ],
  [`${MOCK_HOME}/Downloads`]: [
    mockDiskEntry(`${MOCK_HOME}/Downloads`, "Xcode_16.4.xip", 11.9 * GB, "file"),
    mockDiskEntry(`${MOCK_HOME}/Downloads`, "Docker.dmg", 2.1 * GB, "file"),
    mockDiskEntry(`${MOCK_HOME}/Downloads`, "screen-recording.mov", 1.6 * GB, "file"),
    mockDiskEntry(`${MOCK_HOME}/Downloads`, "invoice.pdf", 220_000, "file"),
  ],
  [`${MOCK_HOME}/code`]: [
    mockDiskEntry(`${MOCK_HOME}/code`, "harness", 22 * GB),
    mockDiskEntry(`${MOCK_HOME}/code`, "website", 12 * GB),
    mockDiskEntry(`${MOCK_HOME}/code`, "experiments", 7 * GB),
  ],
};
let mockTrashEmpty = false;
const mockSuggestionSizes: Array<[string, string, string, string, string, string]> = [
  ["xcode-derived-data", "Xcode build data", "developer", "Library/Developer/Xcode/DerivedData", "safe", "Intermediate build products. Xcode rebuilds them on the next build."],
  ["simulators", "Simulator devices", "developer", "Library/Developer/CoreSimulator/Devices", "review", "Every simulator and the apps on it."],
  ["docker", "Docker disk image", "developer", "Library/Containers/com.docker.docker/Data/vms", "review", "All images, containers, and volumes. `docker system prune` is gentler than deleting it."],
  ["npm", "npm cache", "caches", ".npm", "safe", "Package tarballs npm can download again."],
  ["xdg-cache", "Tool caches", "caches", ".cache", "safe", "Caches from command-line tools, including model downloads."],
  ["app-caches", "App caches", "caches", "Library/Caches", "review", "Every app's cache. Apps rebuild them, though a few sign you out."],
  ["downloads", "Downloads", "files", "Downloads", "review", "Installers and files you downloaded."],
];
/** Folders the guard lets go only one item at a time. */
const MOCK_WHOLE_FOLDER_ONLY: Record<string, string> = { downloads: STANDARD, "app-caches": "macOS and apps expect this folder to exist. Delete what is inside it instead." };
const mockTrashedSuggestions = new Set<string>();
const MOCK_SUGGESTION_BYTES: Record<string, number> = { "xcode-derived-data": 23.5 * GB, simulators: 14.2 * GB, docker: 31 * GB, npm: 3.3 * GB, "xdg-cache": 9.2 * GB, "app-caches": 12.8 * GB, downloads: 18.4 * GB };
function mockDiskOverview(): DiskOverview {
  return {
    volume: { mountPoint: "/", totalBytes: 494 * GB, freeBytes: 19.4 * GB, usedBytes: 474.6 * GB },
    home: MOCK_HOME,
    measuring: false,
    suggestions: mockSuggestionSizes
      .filter(([id]) => !mockTrashedSuggestions.has(id))
      .map(([id, label, group, relative, safety, description]) => ({ id, label, group, path: `${MOCK_HOME}/${relative}`, safety, description, sizeBytes: MOCK_SUGGESTION_BYTES[id] ?? 0, measuring: false, protectedReason: MOCK_WHOLE_FOLDER_ONLY[id] ?? null })),
  };
}
const mockWorktreeUsage: WorktreeUsage = {
  totalCount: 4, totalBytes: 2_780_823_552,
  reclaimableCount: 1, reclaimableBytes: 2_684_354_560, retainedCount: 1,
  maxTotalBytes: 10 * 1024 * 1024 * 1024, maxPerRepo: 12,
  workerIdleTtlSeconds: 86_400, orchestratorIdleTtlSeconds: 604_800, githubIdleTtlSeconds: 604_800,
  repositories: [
    { repoRoot: "/tmp/bridge/demo", count: 1, sizeBytes: 2_684_354_560, reclaimableBytes: 2_684_354_560, overBudget: false },
    { repoRoot: "/tmp/bridge/session-supervisor", count: 1, sizeBytes: 41_943_040, reclaimableBytes: 0, overBudget: false },
    { repoRoot: "/tmp/bridge/scratch", count: 1, sizeBytes: 20_971_520, reclaimableBytes: 0, overBudget: false },
  ],
};

/** A demo chat's live workers need runtime rows, or its Agents pane is empty. */
function mockChildRuntimes(sessionId: string): SessionForestSnapshot["workerRuntimes"] {
  return mockState.sessions
    .filter(item => item.parentSessionId === sessionId && item.kind === "worker")
    .map(item => ({ sessionId: item.id, parentSessionId: sessionId, lifecycleState: item.status === "working" ? "working" : "completed", taskFamily: "documentation", compatibilityKey: "demo", resultStatus: "pending", retryCount: 0, warmUntil: null, worktreePath: `/tmp/bridge/${item.id}`, worktreeBranch: `bridge/${item.id}`, lastResult: null, lastActivityAt: now, progressSummary: "editing docs/deck/shell.md", updatedAt: now }));
}
/** An opened worker's own runtime row, as its parent's forest carries it, so the worker's pane can show the result it reported. */
function mockOwnRuntime(session: BridgeState["sessions"][number] | undefined): SessionForestSnapshot["workerRuntimes"] {
  const parent = session?.parentSessionId ? mockForests[session.parentSessionId] : undefined;
  return parent?.workerRuntimes.filter(runtime => runtime.sessionId === session?.id) ?? [];
}
/** The mock backend's `limit`: the newest entries, with the window it
 * reports, exactly as the daemon pages them. */
function mockForestPage(forest: SessionForestSnapshot, limit?: number): SessionForestSnapshot {
  if (limit === undefined || forest.entries.length <= limit) return forest;
  const entries = forest.entries.slice(-Math.max(1, limit));
  return { ...forest, entries, entryWindow: { ...forest.entryWindow, returned: entries.length } };
}

/** The mock backend's earlier page: the entries just before one, on its own
 * branch, oldest first, exactly as the daemon walks them. */
export function mockEarlierEntries(entries: readonly SessionEntry[], beforeEntryId: string, limit = 400): EarlierEntries {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const page: SessionEntry[] = [];
  let current = byId.get(byId.get(beforeEntryId)?.parentEntryId ?? "");
  while (current && page.length < Math.max(1, limit)) {
    page.push(current);
    current = current.parentEntryId ? byId.get(current.parentEntryId) : undefined;
  }
  page.reverse();
  return { entries: structuredClone(page), hasMore: !!page[0]?.parentEntryId, trimmedPayloads: 0 };
}
/** Does the entry at `index` open a turn? The daemon's rule: a turn starts at
 * `turn.started`, or at a user message no `turn.started` precedes. */
function mockOpensTurn(entries: readonly SessionEntry[], index: number): boolean {
  const kind = entries[index]?.kind;
  if (kind === "turn.started") return true;
  return kind === "user.message" && (index === 0 || entries[index - 1]?.kind !== "turn.started");
}

/** The mock backend's history page, walked exactly as the daemon walks it:
 * the active branch newest first, cut at the entry or byte budget, then
 * trimmed back to a turn boundary so a page never opens mid-turn. Cursors
 * are opaque to the client; this one just names the oldest entry held. */
export function mockSessionHistory(forest: SessionForestSnapshot, options: { cursor?: string; maxEntries?: number; maxBytes?: number } = {}): SessionHistoryPage {
  const maxEntries = Math.min(1_500, Math.max(1, options.maxEntries ?? 300));
  const maxBytes = Math.min(24 * 1024 * 1024, Math.max(64 * 1024, options.maxBytes ?? 2 * 1024 * 1024));
  const byId = new Map(forest.entries.map(entry => [entry.id, entry]));
  const revision = `mock:${forest.entries.length}:${forest.head?.activeEntryId ?? ""}:${forest.head?.updatedAt ?? ""}`;
  let start: SessionEntry | undefined;
  if (options.cursor !== undefined) {
    const before = options.cursor.startsWith("mock.") ? byId.get(options.cursor.slice(5)) : undefined;
    if (!before) throw new Error("history cursor is not one this daemon issued");
    start = before.parentEntryId ? byId.get(before.parentEntryId) : undefined;
  } else {
    start = byId.get(forest.head?.activeEntryId ?? "") ?? forest.entries.at(-1);
  }
  const newestFirst: SessionEntry[] = [];
  let bytes = 0;
  let cut = false;
  for (let current = start; current; current = current.parentEntryId ? byId.get(current.parentEntryId) : undefined) {
    if (newestFirst.length >= maxEntries) { cut = true; break; }
    const size = JSON.stringify(current.payload).length;
    if (newestFirst.length > 0 && bytes + size > maxBytes) { cut = true; break; }
    bytes += size;
    newestFirst.push(current);
  }
  let entries = newestFirst.reverse();
  if (cut && entries[0]?.parentEntryId && !mockOpensTurn(entries, 0)) {
    const boundary = entries.findIndex((_, index) => index > 0 && mockOpensTurn(entries, index));
    if (boundary > 0) entries = entries.slice(boundary);
  }
  const oldest = entries[0];
  return {
    sessionId: forest.sessionId,
    head: forest.head ?? null,
    revision,
    entries: structuredClone(entries),
    olderCursor: oldest?.parentEntryId ? `mock.${oldest.id}` : null,
    trimmedPayloads: 0,
  };
}
function mockForest(sessionId: string): SessionForestSnapshot {
  const existing = mockForests[sessionId];
  if (existing) return structuredClone(existing);
  const session = mockState.sessions.find(item => item.id === sessionId);
  const entry = forestEntry(`${sessionId}-root`, sessionId, 1, "branch.summary", { summary: "Session started" }, null);
  const created: SessionForestSnapshot = { sessionId, entries: [entry], head: { sessionId, activeEntryId: entry.id, nativeProviderSessionId: session?.providerSessionId ?? null, restorationMode: session?.restorationMode ?? "fresh", resumeEligibility: session?.providerSessionId ? "native" : "fresh", latestCheckpointEntryId: null, updatedAt: now }, leaves: [entry], workerLeases: [], workerRuntimes: [...mockChildRuntimes(sessionId), ...mockOwnRuntime(session)], workerQueue: [], usage: [], reasons: [], policyLimits: { maxWorkersPerTurn: 3, maxStrongWorkersPerTurn: 1,maxCapabilityUnitsPerTurn: 24 }, repositoryDivergence: { status:"unknown", selectedState:null, currentState:{status:"unavailable"} }, completion: null, entryWindow: { returned: 1, total: 1, trimmedPayloads: 0 } };
  mockForests[sessionId] = created;
  return structuredClone(created);
}
/**
 * `?mockLoad` starts the browser mock the way a heavy day looks: a sidebar of
 * chats, several of them streaming at once, and a long transcript in the
 * first one ("Load chat 1"). `scripts/bench-composer-typing.mjs` types into it
 * to time keystrokes. `?mockLoad=chats:60,running:8,turns:400` overrides the
 * defaults. `running` counts the other chats that stream; `live:1` makes the
 * long chat stream too, as when a follow-up is typed during its reply.
 * `drafts:100` has it propose that many themes, one after the other, once the
 * page sends `bridge.mockDrafts` (`scripts/bench/themes.mjs --drafts`).
 */
export type MockLoad = { chats: number; running: number; turns: number; live: number; drafts?: number };
export function parseMockLoad(search: string): MockLoad | null {
  const params = new URLSearchParams(search);
  if (!params.has("mockLoad")) return null;
  const load: MockLoad = { chats: 40, running: 6, turns: 300, live: 0 };
  for (const part of (params.get("mockLoad") ?? "").split(",")) {
    const [key, raw] = part.split(":");
    const value = Number(raw);
    if ((key === "chats" || key === "running" || key === "turns" || key === "live" || key === "drafts") && Number.isInteger(value) && value >= 0) load[key] = value;
  }
  load.chats = Math.max(1, Math.min(load.chats, 500));
  load.running = Math.min(load.running, load.chats - 1);
  load.turns = Math.min(load.turns, 5_000);
  load.live = load.live ? 1 : 0;
  return load;
}

/** Three calls a second, each answered at once. The mark is when the answer arrives. */
function mockProposeThemes(sessionId: string, count: number) {
  let made = 0;
  const timer = setInterval(() => {
    made += 1;
    const frame = { itemId: `load-draft-${made}`, title: "mcp__bridge__themes_draft", data: { type: "tool_use", name: "mcp__bridge__themes_draft" } };
    appendAgent(sessionId, "tool.started", { ...frame, status: "inProgress" });
    const answer = mockThemeDrafts.add(made);
    performance.mark(answer.name);
    appendAgent(sessionId, "tool.completed", { ...frame, status: "completed", data: { ...frame.data, aggregatedOutput: JSON.stringify(answer) } });
    if (made >= count) clearInterval(timer);
  }, 330);
}

const MOCK_LOAD_REPLY = [
  "Read the store and its callers. The refresh path is the one that matters here:",
  "",
  "```ts",
  "export async function rotate(store: TokenStore, family: string) {",
  "  const current = await store.latest(family);",
  "  await store.revoke(current.id);",
  "  return store.issue(family, { scope: current.scope });",
  "}",
  "```",
  "",
  "- `rotate` revokes before it issues, so a crash in between leaves the family empty.",
  "- `verify` reads the revocation list on every call; the list is not indexed.",
  "",
  "I will swap the order and add the index, then run `bun test src/auth`.",
].join("\n");

function applyMockLoad(load: MockLoad) {
  const project = { id: "load-project", name: "Load", path: "/Users/you/Developer/load", createdAt: now };
  const workspaces: Workspace[] = Array.from({ length: Math.min(5, load.chats) }, (_, index) => ({
    id: `load-ws-${index + 1}`, projectId: project.id, city: `Load ${index + 1}`, title: `Load workspace ${index + 1}`,
    branch: `bridge/load-${index + 1}`, path: `/Users/you/Developer/load/${index + 1}`, status: "ready" as const, dirtyFiles: index,
    additions: 10 * index, deletions: index, createdAt: now,
  }));
  // Newest first, so "Load chat 1" heads the sidebar.
  const startedAt = (index: number) => new Date(Date.now() + 60_000 - index * 60_000).toISOString();
  const streams = (index: number) => index === 0 ? load.live === 1 : index <= load.running;
  const sessions: BridgeState["sessions"] = Array.from({ length: load.chats }, (_, index) => {
    const running = streams(index);
    return {
      id: `load-${index + 1}`, workspaceId: workspaces[index % workspaces.length].id, harness: index % 2 ? "claude" : "codex",
      label: "Orchestrator", title: `Load chat ${index + 1}`, status: running ? "working" : "ready", startedAt: startedAt(index), endedAt: null,
      contextPercent: 30, usagePercent: 12, metricSource: "reported", providerSessionId: `load-thread-${index + 1}`,
      activeTurnId: running ? `load-turn-${index + 1}` : null, model: index % 2 ? "sonnet" : "gpt-5.6-luna", requestedTier: "standard",
      effort: null, parentSessionId: null, depth: 0, restorationMode: "native", continuationFidelity: "native", kind: "orchestrator",
    } as BridgeState["sessions"][number];
  });
  mockState.projects.push(project);
  mockState.workspaces.push(...workspaces);
  mockState.sessions.push(...sessions);
  // The long chat's history, as the forest the daemon would return.
  const sessionId = "load-1";
  const entries: SessionEntry[] = [];
  for (let turn = 0; turn < load.turns; turn += 1) {
    const parent = entries.at(-1)?.id ?? null;
    entries.push(forestEntry(`${sessionId}-u${turn}`, sessionId, entries.length + 1, "user.message", { itemId: `load-u${turn}`, role: "user", status: "completed", text: `Step ${turn + 1}: check the token store and tell me what breaks.` }, parent));
    entries.push(forestEntry(`${sessionId}-a${turn}`, sessionId, entries.length + 1, "assistant.message", { itemId: `load-a${turn}`, role: "assistant", status: "completed", text: MOCK_LOAD_REPLY }, entries.at(-1)!.id));
  }
  const forest = mockForest(sessionId);
  mockForests[sessionId] = { ...forest, entries, leaves: entries.slice(-1), head: { ...forest.head!, activeEntryId: entries.at(-1)?.id ?? forest.head!.activeEntryId }, entryWindow: { returned: entries.length, total: entries.length, trimmedPayloads: 0 } };
  if (load.drafts && typeof window !== "undefined") window.addEventListener("bridge.mockDrafts", () => mockProposeThemes(sessionId, Math.min(load.drafts!, 500)), { once: true });
  // Each running chat streams a reply at about twenty frames a second, with a
  // tool call every couple of seconds: what a live turn sends.
  const streaming = sessions.filter((_, index) => streams(index));
  if (typeof window === "undefined" || streaming.length === 0) return;
  let tick = 0;
  window.setInterval(() => {
    tick += 1;
    for (const session of streaming) {
      const item = `${session.id}-reply-${Math.floor(tick / 100)}`;
      const frame = (kind: string, fields: Partial<AgentEvent>): AgentEvent => ({ ...agentEvent(0, session.id, kind, fields), sequence: 0 });
      agentListeners.forEach(listener => listener(frame("message.delta", { itemId: item, role: "assistant", status: "streaming", text: "word " })));
      if (tick % 40 === 0) {
        const tool = `${session.id}-tool-${tick}`;
        agentListeners.forEach(listener => listener(frame("tool.started", { itemId: tool, status: "inProgress", title: "bun test src/auth", data: { type: "commandExecution", command: "bun test src/auth" } })));
        agentListeners.forEach(listener => listener(frame("tool.completed", { itemId: tool, status: "completed", title: "bun test src/auth", data: { type: "commandExecution", command: "bun test src/auth", exitCode: 0, durationMs: 900 } })));
      }
    }
  }, 50);
}
const mockLoad = typeof window !== "undefined" && !isTauri() && !webDaemon() ? parseMockLoad(window.location.search) : null;
if (mockLoad) applyMockLoad(mockLoad);

let mockChatSearchSettings: ChatSearchSettings = { deepSearch: true, model: null };

/**
 * The mock funnel: every word must appear in a top-level demo chat's title,
 * workspace, or messages. Good enough for `bun run dev` to exercise both the
 * index-only card list and the "searching deeper" state.
 */
async function mockSearchChats(query: string, options: { limit?: number; deep?: boolean }): Promise<SearchChatsResult> {
  const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter(term => term.length > 1);
  const limit = options.limit ?? 4;
  const base = { query: query.trim(), terms, elapsedMs: 3, modelTokens: 0, toolCalls: 0 };
  if (!terms.length) return { ...base, hits: [], stage: "index", confident: false, deepAvailable: false, detail: "Type what you remember about the chat." };
  const scored: ChatSearchHit[] = [];
  for (const session of mockState.sessions.filter(item => !item.parentSessionId)) {
    const workspace = mockState.workspaces.find(item => item.id === session.workspaceId);
    const topic = `${session.title ?? ""} ${session.label} ${workspace?.title ?? ""}`.toLowerCase();
    const messages = mockState.agentEvents
      .filter(event => event.sessionId === session.id && typeof event.text === "string")
      .map(event => String(event.text));
    const matching = messages.filter(text => terms.some(term => text.toLowerCase().includes(term)));
    const corpus = `${topic} ${messages.join(" ")}`.toLowerCase();
    if (!terms.every(term => corpus.includes(term))) continue;
    const topicMatch = terms.some(term => topic.includes(term));
    scored.push({
      sessionId: session.id,
      title: session.title ?? workspace?.title ?? session.label,
      harness: session.harness,
      workspaceId: session.workspaceId ?? undefined,
      workspaceTitle: workspace?.title,
      lastActiveAt: session.startedAt ?? now,
      matchCount: matching.length + (topicMatch ? 1 : 0),
      snippet: (matching[0] ?? topic).slice(0, 160),
      score: matching.length + (topicMatch ? 2 : 0),
      why: topicMatch ? "topic matches" : `${matching.length} messages match`,
      archived: false,
      ended: session.endedAt != null,
    });
  }
  scored.sort((left, right) => right.score - left.score);
  const [first, second] = scored;
  const confident = scored.length === 1 || (!!first && !!second && first.score / second.score >= 1.5 && first.matchCount >= 2);
  const deepAvailable = !confident && mockChatSearchSettings.deepSearch !== false;
  const hits = scored.slice(0, limit);
  if (!options.deep || !deepAvailable) {
    return { ...base, hits, stage: "index", confident, deepAvailable, detail: !confident && mockChatSearchSettings.deepSearch === false ? "Deeper search is off in Settings → Composer." : undefined };
  }
  await new Promise(resolve => setTimeout(resolve, 600));
  return {
    ...base,
    hits: hits.map(hit => ({ ...hit, why: `closest match for “${query.trim()}”` })),
    stage: "model",
    confident,
    deepAvailable,
    modelTokens: 1_200,
    toolCalls: 1,
  };
}
/** Mock windows derived from the mock agent tree, so the Context pane and
 *  ring have something honest to draw outside Tauri. */
function mockContextWindows(sessionId: string): ContextWindowsResult {
  const tree: BridgeState["sessions"] = [];
  const visit = (id: string, depth: number) => {
    const session = mockState.sessions.find(candidate => candidate.id === id);
    if (!session || depth > 8) return;
    tree.push(session);
    for (const child of mockState.sessions.filter(candidate => candidate.parentSessionId === id)) visit(child.id, depth + 1);
  };
  visit(sessionId, 0);
  const now = new Date().toISOString();
  const windows: ContextWindow[] = tree.map(session => {
    const harness = String(session.harness);
    const windowTokens = harness === "claude" ? 200_000 : harness === "codex" ? 400_000 : 262_144;
    const percent = session.contextPercent ?? null;
    const usedTokens = percent == null ? 0 : Math.round(windowTokens * percent / 100);
    const claude = harness === "claude";
    return {
      sessionId: session.id,
      label: session.label,
      kind: session.kind ?? "direct",
      role: (session.depth ?? 0) > 0 ? "worker" : session.kind === "orchestrator" ? "orchestrator" : "chat",
      harness,
      model: session.model ?? null,
      status: String(session.status),
      depth: session.depth ?? 0,
      unavailableReason: percent == null ? "Starts reporting after its first reply." : null,
      current: percent == null ? null : {
        usedTokens,
        windowTokens,
        percent,
        state: claude ? "measured" : harness === "opencode" ? "estimated" : "reported",
        source: claude ? "claude.context_usage" : harness === "codex" ? "codex.token_usage" : "opencode.step_tokens",
        observedAt: now,
        turnId: session.activeTurnId ?? null,
        autoCompactTokens: claude ? Math.round(windowTokens * 0.93) : null,
        compactionOwner: "harness",
        segments: claude ? [
          { name: "Free space", tokens: windowTokens - usedTokens, kind: "free" },
          { name: "Messages", tokens: Math.round(usedTokens * 0.42), kind: "used" },
          { name: "Tool results", tokens: Math.round(usedTokens * 0.26), kind: "used" },
          { name: "System tools", tokens: Math.round(usedTokens * 0.12), kind: "used" },
          { name: "MCP tools", tokens: Math.round(usedTokens * 0.08), kind: "used" },
          { name: "Autocompact buffer", tokens: Math.round(windowTokens * 0.07), kind: "buffer" },
          { name: "Memory files", tokens: Math.round(usedTokens * 0.04), kind: "used" },
        ] : [],
        consumers: claude ? [
          { label: "Bash calls and results", tokens: Math.round(usedTokens * 0.15), detail: null },
          { label: "Read calls and results", tokens: Math.round(usedTokens * 0.1), detail: null },
          { label: "MCP · railway", tokens: Math.round(usedTokens * 0.06), detail: "3 of 47 tools loaded · rest on demand" },
        ] : [],
        forecast: percent > 10 ? { growthPerTurn: Math.round(windowTokens * 0.03), turnsRemaining: Math.max(1, Math.round((93 - percent) / 3)), samples: 6 } : null,
      },
    };
  });
  return {
    sessionId,
    windows,
    earlier: tree.length ? [{ harness: "claude", model: "claude-sonnet-5-5", usedTokens: 52_000, windowTokens: 200_000, percent: 26, state: "measured", observedAt: now }] : [],
    bridge: { stableTokens: 3_200, variableTokens: 1_800, method: "chars/4" },
  };
}
function mockContextBreakdown(sessionId: string): ContextBreakdownResult {
  const reason = "no prompt compilation recorded";
  const inventoryReason = "adapter runtime has not reported context inventory";
  return {
    sessionId,
    segments: [
      { origin: "conversation", segmentClass: "conversation", names: [], state: "estimated", method: "bridge-context-projector", itemCount: 2, tokens: 900, capped: false },
      { origin: "promptCompilation", segmentClass: "prompt-stable", names: [], state: "unavailable", reason, capped: false },
      { origin: "promptCompilation", segmentClass: "prompt-variable", names: [], state: "unavailable", reason, capped: false },
      { origin: "adapterInventory", segmentClass: "agentDefinitions", names: [], state: "unavailable", reason: inventoryReason, capped: false },
      { origin: "adapterInventory", segmentClass: "mcpDynamicTools", names: [], state: "unavailable", reason: inventoryReason, capped: false },
      { origin: "adapterInventory", segmentClass: "providerBaseInstructions", names: [], state: "unavailable", reason: inventoryReason, capped: false },
      { origin: "adapterInventory", segmentClass: "skillsPlugins", names: [], state: "unavailable", reason: inventoryReason, capped: false },
      { origin: "adapterInventory", segmentClass: "toolSchemas", names: [], state: "unavailable", reason: inventoryReason, capped: false },
    ],
    totals: { tokens: 900, unavailableSources: 7 },
    conversation: { entryCount: 2, renderedEntryCount: 2, tokenEstimate: 900, contextPressure: 1, contextWindowTokens: 128000 },
    digest: `mock-breakdown-${sessionId}`,
  };
}
function snapshot() { return structuredClone(mockState); }

/** Mock project archive: each archived project with the chats (and their
 *  workers) its archive put away, kept so Restore can bring them back. */
let mockArchivedProjects: { workspace: BridgeState["workspaces"][number]; archivedAt: string; chats: number; sessions: BridgeState["sessions"] }[] = [];
function emitState() { stateListeners.forEach(listener => listener()); }
function emitMemoryChanged(scopeKey: string) { memoryListeners.forEach(listener => listener({ scopeKey })); }
const mockAutoPlans = new Map<string, AutoPlanProposal>();

function appendAgent(sessionId: string, kind: string, fields: Partial<AgentEvent> = {}) {
  const event = agentEvent(nextEventId++, sessionId, kind, fields);
  // After the stored history too, as the core's log is: a demo chat's forest
  // runs past its seeded frames, and a message sent into it belongs at the end.
  const stored = mockForests[sessionId]?.entries.map(entry => entry.sequence) ?? [];
  event.sequence = Math.max(0, ...mockState.agentEvents.filter(item => item.sessionId === sessionId).map(item => item.sequence), ...stored) + 1;
  mockState.agentEvents.push(event);
  // Cloned per listener so no subscriber can mutate the stored row or another
  // subscriber's copy — the same isolation a wire round-trip gives.
  agentListeners.forEach(listener => listener(structuredClone(event)));
}

/** Mock sandbox runs, by chat, so a cancel can end one. */
const mockSandboxRuns = new Map<string, ReturnType<typeof setTimeout>>();

function mockSandboxRun(session: BridgeState["sessions"][number], planId: string) {
  const runId = `mock-sandbox-${nextEventId}`;
  const stages = ["waitingForMemory", "creating", "installing", "closing", "working", "saving"];
  const step = (index: number) => {
    if (index < stages.length) {
      appendAgent(session.id, "auto.run_stage", { itemId: `auto-run:${runId}`, role: "system", status: "running", data: { runId, planId, stage: stages[index] } });
      mockSandboxRuns.set(session.id, setTimeout(() => step(index + 1), 700));
      return;
    }
    mockSandboxRuns.delete(session.id);
    session.autoRunState = "completed";
    appendAgent(session.id, "message.completed", { itemId: `auto-run-message:${runId}`, role: "assistant", status: "completed", text: "The work is committed and the tests pass." });
    appendAgent(session.id, "auto.run_completed", {
      itemId: `auto-run:${runId}`,
      role: "system",
      title: "Auto run completed",
      status: "completed",
      text: "The run finished.",
      data: { runId, planId, status: "completed", branch: "bridge/auto-1a2b3c4d5e6f", commitsAhead: 2, prNumber: 128, prUrl: "https://github.com/example/demo/pull/128", closedNetwork: { failedInstalls: [], blocked: [{ host: "fonts.googleapis.com", code: "not_allowed", times: 2 }], refused: 2 } },
    });
    emitState();
  };
  step(0);
}

/** Mock `!` runs: one at a time per chat, settled after a short beat. */
const mockShellRuns = new Map<string, { itemId: string; command: string; timer: ReturnType<typeof setTimeout> }>();

function mockRunShellCommand(sessionId: string, typed: string): RunShellCommandResult {
  const command = typed.trim();
  if (!command) throw new Error("Type a command after !");
  if (!mockState.sessions.some(item => item.id === sessionId)) throw new Error("Session not found");
  if (mockShellRuns.has(sessionId)) throw new Error("A ! command is still running in this chat. Stop it first, or wait for it to finish.");
  const itemId = `shell-${crypto.randomUUID()}`;
  const base = { type: "commandExecution", command, cwd: "~/projects/demo", origin: "person" };
  appendAgent(sessionId, "command.started", { itemId, status: "inProgress", title: command, data: { ...base, phase: "running" } });
  const output = `(demo) ${command}\nOn branch main\nnothing to commit, working tree clean\n`;
  const timer = setTimeout(() => {
    mockShellRuns.delete(sessionId);
    appendAgent(sessionId, "command.completed", {
      itemId, status: "completed", title: command,
      data: { ...base, phase: "completed", exitCode: 0, durationMs: 420, aggregatedOutput: output, truncated: false },
    });
  }, /\bsleep\b/.test(command) ? 30_000 : 400);
  mockShellRuns.set(sessionId, { itemId, command, timer });
  return { itemId };
}

function mockStopShellCommand(sessionId: string, itemId: string): boolean {
  const run = mockShellRuns.get(sessionId);
  if (!run || run.itemId !== itemId) return false;
  clearTimeout(run.timer);
  mockShellRuns.delete(sessionId);
  appendAgent(sessionId, "command.completed", {
    itemId, status: "failed", title: run.command,
    data: { type: "commandExecution", command: run.command, cwd: "~/projects/demo", origin: "person", phase: "completed", exitCode: null, durationMs: 1200, aggregatedOutput: "", truncated: false, stopped: true },
  });
  return true;
}

/** Mock process Stop: the open task's latest snapshot ends as `stopped` a
 *  beat later, the way a provider reports the exit after accepting the call. */
const mockStoppingTasks = new Set<string>();

function mockStopBackgroundTask(sessionId: string, itemId: string): boolean {
  const latest = mockState.agentEvents.filter(event => event.sessionId === sessionId && event.itemId === itemId && event.data?.backgroundTask === true).at(-1);
  const key = `${sessionId}\u0000${itemId}`;
  if (!latest || latest.status !== "inProgress" || mockStoppingTasks.has(key)) return false;
  mockStoppingTasks.add(key);
  setTimeout(() => {
    mockStoppingTasks.delete(key);
    appendAgent(sessionId, String(latest.kind).replace(/\.started$/, ".completed"), {
      itemId, status: "stopped", title: latest.title,
      data: { ...latest.data, background: false, stopped: true, exitCode: 143 },
    });
  }, 900);
  return true;
}

const mockHealth: Health = {
  ok: true, version: "0.1.0-demo", harnesses: { claude: true, codex: true, cursor: true, opencode: true, shell: true }, database: "demo", snapshot_directory: "demo-snapshots", snapshot_count: 3, snapshot_total_bytes: 12_288, telemetry_database: "demo-telemetry", warnings: [],
  adapters: [
    { id: "codex", label: "Codex", available: true, authState: "signed_in", version: "mock", capabilities: ["messages", "streaming", "reasoning", "plans", "steering", "tools", "commands", "file_changes", "approvals", "usage", "history", "interrupt", "reviews"], unavailableReason: null, models: [{ id: "gpt-5.6-luna", label: "GPT Luna", tier: "fast", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] }, { id: "gpt-5.6-terra", label: "GPT Terra", tier: "standard", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] }, { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", tier: "strong", defaultForTier: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] }, { id: "gpt-5.6-sol", label: "GPT Sol", tier: "strong", defaultForTier: false, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] }, { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", tier: "standard", defaultForTier: false, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"] }], defaultModel: "gpt-5.6-luna" },
    { id: "claude", label: "Claude Code", available: true, authState: "signed_in", version: "mock", capabilities: ["messages", "streaming", "reasoning", "tools", "commands", "file_changes", "approvals", "usage", "interrupt", "steering", "reviews"], unavailableReason: null, models: [{ id: "sonnet", label: "Claude Sonnet", tier: "standard", defaultForTier: true }, { id: "opus", label: "Claude Opus", tier: "strong", defaultForTier: false, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }, { id: "haiku", label: "Claude Haiku", tier: "fast", defaultForTier: true }, { id: "fable", label: "Claude Fable", tier: "strong", defaultForTier: true }], defaultModel: "sonnet" },
    { id: "cursor", label: "Cursor", available: true, authState: "signed_in", version: "mock", capabilities: ["messages", "streaming", "reasoning", "plans", "tools", "commands", "file_changes", "approvals", "usage", "history", "interrupt", "reviews"], unavailableReason: null, models: [{ id: "auto", label: "Auto", tier: "standard", defaultForTier: true }, { id: "composer-2.5", label: "Composer 2.5", tier: "fast", defaultForTier: true }, { id: "gpt-5.3-codex", label: "Codex 5.3", tier: "standard", defaultForTier: false }, { id: "claude-opus-5-thinking-high", label: "Claude Opus 5 1M Thinking", tier: "strong", defaultForTier: true }], defaultModel: "auto" },
    { id: "opencode", label: "OpenCode", available: true, authState: "signed_in", version: "mock", capabilities: ["messages", "streaming", "reasoning", "plans", "tools", "commands", "file_changes", "approvals", "usage", "history", "interrupt", "reviews"], unavailableReason: null, models: [{ id: "opencode/deepseek-v4-flash-free", label: "DeepSeek V4 Flash", tier: "fast", defaultForTier: true }, { id: "opencode/north-mini-code-free", label: "North Mini Code", tier: "standard", defaultForTier: true }, { id: "opencode/big-pickle", label: "Big Pickle", tier: "strong", defaultForTier: true }], defaultModel: "opencode/north-mini-code-free" }
  ]
};

const mockMarketplace: MarketplaceCatalog = { providers: [
  { provider: "codex", available: true, error: null, variants: [{ provider: "codex", pluginId: "vercel@official", name: "Vercel", description: "Deploy and inspect Vercel projects", marketplace: "official", version: "1.0.0", source: "https://github.com/vercel/mcp", repository: "https://github.com/vercel/mcp", iconDataUrl: null, publisher: "Vercel", capabilities: ["deployments"], mcpEndpoint: null, connectorType: "app", appConnectorIds: ["connector_vercel"], installed: true, enabled: true, authenticationState: "required", sharedAuthMechanism: null, portableMcp: false, compatibilityNotes: [], supportedActions: ["install", "update", "uninstall", "authenticate"], providerMetadata: {} }] },
  { provider: "claude", available: true, error: null, variants: [{ provider: "claude", pluginId: "vercel@official", name: "Vercel", description: "Deploy and inspect Vercel projects", marketplace: "official", version: "1.0.0", source: "https://github.com/vercel/mcp", repository: "https://github.com/vercel/mcp", iconDataUrl: null, publisher: "Vercel", capabilities: ["deployments"], mcpEndpoint: "https://mcp.vercel.com", connectorType: "connector", appConnectorIds: ["plugin:vercel:vercel"], installed: false, enabled: false, authenticationState: "required", sharedAuthMechanism: null, portableMcp: false, compatibilityNotes: [], supportedActions: ["install", "enable", "disable", "update", "uninstall", "authenticate"], providerMetadata: {} }] },
] };

const mockSkills: SkillCatalog = {
  installer: "skills@1.5.19",
  community: [{
    id: "vercel-labs/agent-skills:react-best-practices", slug: "react-best-practices", name: "React Best Practices",
    description: "Review React code for performance and maintainability.", source: "vercel-labs/agent-skills", sourceUrl: "https://github.com/vercel-labs/agent-skills",
    pinnedRef: "8b8c76004956f0e01e4f6c88ff6fb342258461f5", installs: 124000, official: true, compatibility: ["codex", "claude", "opencode"], fileCount: 3,
    permissions: ["Read project files"], risk: "low", riskSummary: "Read-only project guidance.", categories: ["code-review", "react"],
    providerStates: [{ provider: "codex", installed: false, managed: false, installedRef: null, updateAvailable: false, rollbackAvailable: false, receiptError: null }, { provider: "claude", installed: false, managed: false, installedRef: null, updateAvailable: false, rollbackAvailable: false, receiptError: null }, { provider: "opencode", installed: false, managed: false, installedRef: null, updateAvailable: false, rollbackAvailable: false, receiptError: null }],
  }],
  personal: [{ id: "personal:my-workflow", name: "my-workflow", description: "A skill you maintain locally.", providers: ["codex"], source: "Personal skill" }],
};
const mockSkillConsents = new Map<string, { skillId: string; action: SkillAction; targets: SkillProvider[] }>();

const mockAutomations: AutomationCatalog = {
  automations: [
    {
      id: "task-1", provider: "claude", name: "Summarize overnight CI failures", prompt: "Summarize overnight CI failures and file issues for new ones.",
      schedule: { kind: "cron", expression: "7 9 * * 1-5", human: "Weekdays at 09:07" }, status: "active", recurring: true,
      createdAt: Date.now() - 86_400_000, nextRunAt: null, lastRunAt: Date.now() - 3_600_000, cwds: [], model: null, effort: null, runs: [],
    },
    {
      id: "auto-1", provider: "codex", name: "Nightly dependency audit", prompt: "Audit dependencies for CVEs and report anything actionable.",
      schedule: { kind: "rrule", expression: "FREQ=DAILY;BYHOUR=3;BYMINUTE=15", human: "Daily at 03:15" }, status: "paused", recurring: true,
      createdAt: Date.now() - 172_800_000, nextRunAt: Date.now() + 43_200_000, lastRunAt: null, cwds: ["/Users/you/project"], model: "gpt-5.3-codex", effort: "high",
      runs: [{ id: "thread-1", automationId: "auto-1", status: "COMPLETED", title: "Deps clean", summary: "No CVEs found", createdAt: Date.now() - 90_000_000 }],
    },
  ],
  providers: [
    { provider: "claude", available: true, detail: "~/.claude/scheduled_tasks.json", count: 1, capabilities: ["create", "edit", "delete"] },
    { provider: "codex", available: true, detail: "~/.codex/sqlite/codex.db", count: 1, capabilities: ["pause", "resume", "delete"] },
    { provider: "cursor", available: false, detail: "Cursor has no native automations feature", count: 0, capabilities: [] },
    { provider: "opencode", available: false, detail: "OpenCode has no native automations feature", count: 0, capabilities: [] },
  ],
};

function saveMockProfiles(profiles: ModelProfileDraft[]): ModelSetupState {
  const version = (mockModelSetup.activeVersion ?? 0) + 1;
  mockModelSetup = {
    complete: true,
    activeVersion: version,
    profiles: profiles.map(profile => ({
      ...structuredClone(profile),
      schemaVersion: 1,
      version,
      profileId: profile.purpose,
      canonicalRole: profile.purpose === "implementer" ? "implementation"
        : ["verifier", "reviewer", "evaluator"].includes(profile.purpose) ? "verification"
          : profile.purpose === "research" ? "research"
            : profile.purpose === "documentation" ? "documentation" : "planning",
      createdAt: new Date().toISOString(),
    })),
  };
  return structuredClone(mockModelSetup);
}

// Legacy task-action fixtures are separate from the empty browser activity feed.
const workBoardObserved = (secondsAgo: number): string =>
  new Date(Date.now() - secondsAgo * 1000).toISOString();

/// Suggested-work rows the browser fallback can act on, so the task half of the board is
/// developable without the desktop app. Mutable on purpose: an action has to visibly do
/// something or the affordance cannot be exercised.
const mockWorkTasks: WorkTask[] = [
  {
    id: "task-v1:slack-work-1",
    fingerprint: "v1:slack-work-1",
    connectorInstanceId: "slack-work",
    canonicalResourceId: "slack:slack-work:1723459200.123",
    sourceKind: "slack.message",
    title: "Priya is blocked on the migration flag you own",
    why: "Asked twice in two hours in #eng-releases and nobody has replied.",
    rank: 1,
    confidenceBps: 8_600,
    state: "active",
    pinned: false,
    snoozedUntil: null,
    evidenceDigest: "a".repeat(64),
    evidenceTarget: { kind: "externalLink", url: "https://app.slack.com/archives/C1/p1723459200123", host: "app.slack.com" },
    evidenceObservedAt: workBoardObserved(240),
    missCount: 0,
    workspaceId: null,
    createdAt: workBoardObserved(7_200),
    updatedAt: workBoardObserved(240),
  },
  {
    id: "task-v1:github-1",
    fingerprint: "v1:github-1",
    connectorInstanceId: "github-1",
    canonicalResourceId: "github:github-1:PR_418",
    sourceKind: "github.item",
    title: "3 review requests older than two days",
    why: "One is on the release branch, so it is probably holding a deploy.",
    rank: 2,
    confidenceBps: 5_200,
    state: "active",
    pinned: false,
    snoozedUntil: null,
    evidenceDigest: "b".repeat(64),
    evidenceTarget: { kind: "externalLink", url: "https://github.com/o/r/pulls", host: "github.com" },
    evidenceObservedAt: workBoardObserved(240),
    missCount: 0,
    workspaceId: null,
    createdAt: workBoardObserved(10_800),
    updatedAt: workBoardObserved(240),
  },
];

// Work settings for the browser fallback. Starts unconfigured, the fresh-install
// state, and flips to configured when the mock write runs — so the Settings
// surface's whole round-trip is exercisable without the desktop app.
let mockWorkSettings: WorkSettingsSnapshot = {
  configured: false,
  settings: {
    briefing: null,
    enabledConnectorInstances: [],
    refreshOnFocus: false,
    refreshIntervalMinutes: null,
    cooldownMinutes: 15,
    limits: { maxWallSeconds: 600, maxTurns: 12, maxToolCalls: 24, maxOutputTokens: null, costCeilingMicrousd: null },
  },
};

// Suggestion (inline typeahead) settings for the browser fallback. Off by
// default, same as a fresh install's stored default.
let mockSuggestionSettings: SuggestionSettingsSnapshot = {
  configured: false,
  settings: { enabled: false, provider: "claude", model: "haiku" },
};

const mockBriefingOptions: WorkBriefingOptions = {
  harnesses: [
    {
      id: "claude", label: "Claude Code", available: true, supported: true, reason: null,
      defaultModel: "haiku",
      models: [
        { id: "haiku", label: "Claude Haiku", tier: "fast", defaultForBriefing: true },
        { id: "sonnet", label: "Claude Sonnet", tier: "standard", defaultForBriefing: false },
      ],
      connectors: [
        { id: "claude.ai Slack", family: "slack", connected: true },
        { id: "claude.ai GitHub", family: "github", connected: true },
        { id: "claude.ai Gmail", family: "gmail", connected: false },
      ],
    },
    {
      id: "codex", label: "Codex", available: true, supported: false,
      reason: "the app-server protocol has no per-tool authority, so an exact connector read cannot be isolated from a mutation",
      defaultModel: null, models: [], connectors: [],
    },
  ],
};

function browserWorkBoard(): WorkBoard {
  return {
    facts: [],
    tasks: [],
    latestRun: null,
    generatedAt: new Date().toISOString(),
    sources: [],
    settings: structuredClone(mockWorkSettings.settings),
    suggestions: mockWorkSettings.settings.briefing
      ? { state: "ready", detail: null }
      : { state: "not_configured", detail: null },
  };
}

// ── Connector surface mocks ─────────────────────────────────────────────────
// What `bun run dev` and the component tests see. Synthetic on purpose: the
// real surface reads a live account, and a fixture that quoted one would put a
// stranger's message in this repository. Shapes match the wire contract exactly.

function mockConnectorList(): ConnectorListResult {
  return {
    connectors: [
      { family: "slack", displayName: "Slack", server: "claude.ai Slack", harness: "claude", hasInbox: true, available: true, reason: null, explanation: null },
      {
        family: "gmail", displayName: "Gmail", server: "claude.ai Gmail", harness: "claude", hasInbox: false,
        available: false, reason: "noResolver",
        explanation: "Gmail has no in-app inbox yet — its ingress query and card template are not written.",
      },
      {
        family: "linear", displayName: "Linear", server: null, harness: null, hasInbox: false,
        available: false, reason: "notConfigured",
        explanation: "No Linear MCP server is configured in this harness.",
      },
    ],
  };
}

function mockInboxItem(
  key: string,
  overrides: Partial<ConnectorInboxItem> & Pick<ConnectorInboxItem, "channelLabel" | "author" | "text" | "receivedAt">,
): ConnectorInboxItem {
  return {
    itemKey: key,
    family: "slack",
    channelId: key.split(":")[1] ?? "C000",
    kind: "directMessage",
    permalink: null,
    state: "rendered",
    card: null,
    renderRejection: null,
    resolution: null,
    ...overrides,
  } as ConnectorInboxItem;
}

const mockConnectorItems: ConnectorInboxItem[] = [
  mockInboxItem("slack:D09KQ2M4A1X:1757756400.000100", {
    channelLabel: "Nina Alvarez",
    author: "Nina Alvarez",
    kind: "directMessage",
    text: "can you take a look at the release checklist before standup? the updater step is the one I'm unsure about",
    receivedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    state: "rendered",
    card: {
      itemKey: "slack:D09KQ2M4A1X:1757756400.000100",
      headline: "Nina wants the release checklist reviewed before standup",
      blocks: [
        {
          kind: "message",
          author: "Nina Alvarez",
          text: "can you take a look at the release checklist before standup? the updater step is the one I'm unsure about",
          timestamp: new Date(Date.now() - 4 * 60_000).toISOString(),
        },
        { kind: "summary", text: "She is blocked on the updater step and standup is in 20 minutes." },
        { kind: "fact", label: "Asked", value: "4 minutes ago" },
      ],
      suggestedReplies: [
        "On it — reading the updater step now.",
        "Looking before standup. The updater step changed on Tuesday, I'll flag anything stale.",
      ],
      harnessRendered: true,
    },
  }),
  mockInboxItem("slack:C07R4TQ8ZKD:1757756100.000300", {
    channelLabel: "#eng-alerts",
    author: "Devesh Kumar",
    kind: "mention",
    text: "@atharva the nightly bundle job failed on the notarisation step again — same signature as last week?",
    receivedAt: new Date(Date.now() - 11 * 60_000).toISOString(),
    state: "rendered",
    card: {
      itemKey: "slack:C07R4TQ8ZKD:1757756100.000300",
      headline: "Devesh is asking whether the notarisation failure repeats last week's",
      blocks: [
        {
          kind: "message",
          author: "Devesh Kumar",
          text: "@atharva the nightly bundle job failed on the notarisation step again — same signature as last week?",
          timestamp: new Date(Date.now() - 11 * 60_000).toISOString(),
        },
        { kind: "context", text: "3 earlier messages in #eng-alerts about the nightly bundle." },
        { kind: "fact", label: "Channel", value: "#eng-alerts" },
      ],
      suggestedReplies: ["Checking the signature now.", "Same one — it's the expired notarisation profile."],
      harnessRendered: true,
    },
  }),
  mockInboxItem("slack:C0A469VRHMH:1757755500.000900", {
    channelLabel: "Design sync",
    author: "Rinako Yoshizawa",
    kind: "threadReply",
    text: "the dock pane spacing looks right to me now, shipping it",
    receivedAt: new Date(Date.now() - 21 * 60_000).toISOString(),
    // Deliberately un-carded: this is what a notification looks like while its
    // render run is still in flight, and what it stays as if that run fails.
    state: "pending",
  }),
];

const connectorArrivalListeners = new Set<(payload: ConnectorItemArrivedPayload) => void>();
const connectorCardListeners = new Set<(payload: ConnectorCardReadyPayload) => void>();
const connectorResolvedListeners = new Set<(payload: ConnectorItemResolvedPayload) => void>();
const connectorInboxListeners = new Set<(payload: { family: string }) => void>();

/**
 * Replay one arrival in mock mode so `bun run dev` shows the actual sequence —
 * a toast in Bridge's own wording, then the harness-rendered headline replacing
 * it in place a beat later. Without this, mock mode could only ever show the
 * resting state, and the part of the feature most worth reviewing is the part
 * that happens when nobody asked for it.
 */
let mockArrivalScheduled = false;
function scheduleMockConnectorArrival(): void {
  if (mockArrivalScheduled || typeof window === "undefined") return;
  mockArrivalScheduled = true;
  const item = mockConnectorItems[0];
  window.setTimeout(() => {
    for (const listener of connectorArrivalListeners) {
      listener({
        family: "slack",
        itemKey: item.itemKey,
        headline: `${item.author} sent you a direct message`,
        channelLabel: item.channelLabel,
        author: item.author,
      });
    }
    window.setTimeout(() => {
      for (const listener of connectorCardListeners) {
        listener({
          family: "slack",
          itemKey: item.itemKey,
          headline: item.card?.headline ?? `${item.author} sent you a direct message`,
          harnessRendered: true,
        });
      }
      for (const listener of connectorInboxListeners) listener({ family: "slack" });
    }, 1_400);
  }, 900);
}

let mockIncludeReadMentions = false;

function mockConnectorInbox(): ConnectorInboxResult {
  const items = mockConnectorItems.filter(item => item.state !== "resolved");
  return {
    items,
    unreadCount: items.length,
    includeReadMentions: mockIncludeReadMentions,
    poll: [
      {
        family: "slack",
        lastAttemptAt: new Date(Date.now() - 20_000).toISOString(),
        lastSuccessAt: new Date(Date.now() - 20_000).toISOString(),
        degraded: null,
      },
    ],
  };
}

function mockConnectorAct(itemKey: string, action: ConnectorActionRequest, approved?: boolean): ConnectorActResult {
  const item = mockConnectorItems.find(candidate => candidate.itemKey === itemKey);
  if (!item) return { status: "refused", reason: "that message is no longer in the inbox" };
  if (item.state === "resolved") return { status: "refused", reason: "this message has already been dealt with" };
  // The same two-call shape as the host: an undecided call is refused and hands
  // back the effect, so the mock exercises the real approval flow rather than
  // letting the UI shortcut it.
  if (approved === undefined) {
    const destination = item.kind === "directMessage" || item.channelLabel === item.author
      ? item.author
      : `${item.author} in ${item.channelLabel}`;
    const effect = action.kind === "reply"
      ? `Send to ${destination}:\n${action.text}`
      : `React :${action.emoji}: to ${destination}'s message`;
    return { status: "approvalRequired", effect };
  }
  if (!approved) return { status: "refused", reason: "the action was denied" };
  item.state = "resolved";
  item.resolution = action.kind === "reply" ? "replied" : "reacted";
  return { status: "sent", itemKey };
}

function mockConnectorDismiss(itemKey: string): ConnectorDismissResult {
  const item = mockConnectorItems.find(candidate => candidate.itemKey === itemKey);
  if (!item || item.state === "resolved") return { dismissed: false };
  item.state = "resolved";
  item.resolution = "dismissed";
  return { dismissed: true };
}

/// The default reviewer instructions the mock reports; the real text lives in
/// `bridge_core::reviewer_settings` and reaches the UI through the result.
let mockLimitRecovery: LimitRecoverySettings = { mode: "off", backup: null };
const MOCK_REVIEWER_PROMPT = "Review pull request #{number} in this repository and post a concise, constructive review as a comment. Do not approve, merge, request changes, or close the PR.";

let mockNotifyGlobal: DelegationNotifyLevel = "all";
const mockNotifyOverrides = new Map<string, DelegationNotifyLevel>();
function mockNotifyView(sessionId?: string): DelegationNotifySettingsView {
  const sessionOverride = sessionId ? mockNotifyOverrides.get(sessionId) ?? null : null;
  return { level: sessionOverride ?? mockNotifyGlobal, globalLevel: mockNotifyGlobal, sessionOverride };
}

/** The Rust default: no stored row means on. */
const MOCK_EARLY_COMPACTION_DEFAULT = true;
let mockEarlyCompactionGlobal = MOCK_EARLY_COMPACTION_DEFAULT;
const mockEarlyCompactionOptOuts = new Set<string>();
/** The Rust rule covers a top-level direct chat of each harness. The host decides the scope. */
function mockEarlyCompactionEligible(sessionId: string): boolean {
  const chat = mockState.sessions.find(item => item.id === sessionId);
  return chat !== undefined && chat.kind === "direct" && !chat.parentSessionId && !chat.depth;
}
function mockEarlyCompactionView(sessionId?: string): EarlyCompactionSettings {
  const sessionOptedOut = sessionId ? mockEarlyCompactionOptOuts.has(sessionId) : false;
  const sessionEligible = sessionId ? mockEarlyCompactionEligible(sessionId) : false;
  return { enabled: mockEarlyCompactionGlobal && !sessionOptedOut, globalEnabled: mockEarlyCompactionGlobal, sessionOptedOut, sessionEligible };
}

// Workflows in mock mode: an in-memory store that follows the Rust rules the
// screens depend on (a revision per save, approval cleared by any widening,
// a stale revision refused). Validation proper is Rust's.
const mockWorkflowOptions: WorkflowOptions = {
  harnesses: [
    { id: "claude", label: "Claude Code", available: true, connectorsAllowed: true, connectorsReason: null, worktreeAllowed: true, defaultModel: "haiku",
      models: [{ id: "haiku", label: "Claude Haiku", tier: "fast", defaultForBriefing: true }, { id: "sonnet", label: "Claude Sonnet", tier: "standard", defaultForBriefing: false }] },
    { id: "codex", label: "Codex", available: true, connectorsAllowed: false, worktreeAllowed: true, defaultModel: "gpt-5.5",
      connectorsReason: "the app-server protocol has no per-tool authority, so an exact connector read cannot be isolated from a mutation",
      models: [{ id: "gpt-5.5", label: "GPT-5.5", tier: "standard", defaultForBriefing: false }] },
    { id: "opencode", label: "OpenCode", available: true, connectorsAllowed: false, worktreeAllowed: false, defaultModel: null,
      connectorsReason: "its permission rules are coarse families, so one reviewed connector tool cannot be admitted without admitting its neighbours", models: [] },
  ],
  servers: [
    { id: "claude.ai Slack", family: "slack", connected: true },
    { id: "claude.ai Linear", family: "linear", connected: true },
    { id: "claude.ai Gmail", family: "gmail", connected: false },
  ],
};

const mockWorkflowDefinition: WorkflowDefinition = {
  name: "Morning brief",
  projectId: null,
  steps: [{ harness: "claude", model: "haiku", instructions: "Read my unread Slack mentions and the Linear issues assigned to me. Summarise what needs a reply or a decision today in at most five lines." }],
  trigger: { kind: "schedule", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" },
  grants: [{ server: "claude.ai Slack", read: true, write: "never" }, { server: "claude.ai Linear", read: true, write: "never" }],
  alwaysAllow: [],
  files: "none",
  budget: { maxWallSeconds: 600, maxTurns: 24, maxToolCalls: 64, maxOutputTokens: null, costCeilingMicrousd: 500000 },
  expectedResult: "Five lines or fewer, each naming the person or issue.",
  notify: { onSuccess: false },
};

/** The largest export the import reads, as Rust's `MAX_IMPORT_BYTES`. */
export const MAX_WORKFLOW_IMPORT_BYTES = 2 * 1024 * 1024;
export const WORKFLOW_IMPORT_TOO_LARGE = "This file is larger than 2 MiB. Export fewer workflows at a time and import each file.";
const NOT_AN_EXPORT = "This isn't an n8n or Zapier export. Export the workflow as JSON from n8n, or your Zaps from Zapier's settings, and try again.";

/** Mock mode cannot translate: one draft per workflow, named, with a note. */
function mockWorkflowImport(content: string, projectId: string | null): WorkflowImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("This isn't valid JSON.");
  }
  const isN8n = (value: unknown) => typeof value === "object" && value !== null && Array.isArray((value as { nodes?: unknown }).nodes) && typeof (value as { connections?: unknown }).connections === "object";
  const zaps = typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { zaps?: unknown }).zaps) ? (parsed as { zaps: Array<{ title?: unknown }> }).zaps : null;
  const workflows = zaps ?? (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isN8n) ? parsed as Array<{ name?: unknown }> : isN8n(parsed) ? [parsed as { name?: unknown }] : null);
  if (!workflows) throw new Error(NOT_AN_EXPORT);
  if (workflows.length === 0) throw new Error("This Zapier export has no Zaps in it.");
  const source = zaps ? "Zapier" : "n8n";
  return {
    format: zaps ? "zapier" : "n8n",
    drafts: workflows.map(workflow => {
      const raw = zaps ? (workflow as { title?: unknown }).title : (workflow as { name?: unknown }).name;
      const sourceName = typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 120) : zaps ? "Untitled Zap" : "Untitled n8n workflow";
      const definition = structuredClone(mockWorkflowDefinition);
      definition.name = sourceName.slice(0, 80);
      definition.projectId = projectId;
      definition.trigger = { kind: "manual" };
      definition.grants = [];
      definition.expectedResult = "";
      definition.steps[0].instructions = `Do what the ${source} workflow "${sourceName}" did.`;
      return { sourceName, draft: { definition, notes: [`Imported from ${source} "${sourceName}". Translating the steps needs the desktop app, so fill them in below.`] } };
    }),
  };
}

let mockWorkflows: Workflow[] = [{
  id: "wf-morning-brief", enabled: true, disabledReason: null, revisionId: "wf-morning-brief-r1", revision: 1,
  approved: true, approvedAt: "2026-10-27T09:00:00Z", definition: mockWorkflowDefinition,
  createdAt: "2026-10-27T09:00:00Z", updatedAt: "2026-10-27T09:00:00Z",
}];

// Mock mode's `workflows/run_changed`, so the sidebar count follows mark-read
// the way it does against the daemon.
const mockWorkflowRunListeners = new Set<(payload: { run: WorkflowRun }) => void>();
let mockWorkflowRuns: WorkflowRun[] = [{
  id: "run-morning-1", workflowId: "wf-morning-brief", revisionId: "wf-morning-brief-r1", triggerKind: "schedule", missedSlots: 0,
  dryRun: false, status: "succeeded", failureCode: null, summary: "3 Slack mentions need replies; 2 Linear issues moved to In review.",
  sessionId: null, quotaUnknown: false, costMicrousd: 40000, tokens: 18200, unread: true,
  scheduledFor: "2026-10-28T03:30:00.000Z", startedAt: "2026-10-28T03:30:02.000Z", finishedAt: "2026-10-28T03:31:14.000Z", createdAt: "2026-10-28T03:30:01.000Z",
}];
// A run waiting on a write, so the run view shows its transcript and a card.
mockWorkflowRuns.unshift({
  id: "run-morning-2", workflowId: "wf-morning-brief", revisionId: "wf-morning-brief-r1", triggerKind: "manual", missedSlots: 0,
  dryRun: false, status: "waiting_approval", failureCode: null, summary: null, sessionId: "wf-run-session", quotaUnknown: false,
  costMicrousd: null, tokens: 4100, unread: true, scheduledFor: null, startedAt: "2026-10-28T23:30:02.000Z", finishedAt: null,
  createdAt: "2026-10-28T23:30:01.000Z",
});
mockState.agentEvents.push(
  agentEvent(9001, "wf-run-session", "user.message", { role: "user", text: "Someone pressed Run now. Do the job now." }),
  agentEvent(9002, "wf-run-session", "tool.started", { data: { toolName: "mcp__claude_ai_Slack__slack_search_messages" } }),
  agentEvent(9003, "wf-run-session", "tool.started", { data: { toolName: "mcp__claude_ai_Linear__list_issues" } }),
  agentEvent(9004, "wf-run-session", "assistant.message", { role: "assistant", text: "Three mentions need replies. I drafted a note to #team to say I'm on it." }),
  agentEvent(9005, "wf-run-session", "permission.requested", { status: "pending", title: "Use claude_ai_Slack · slack_send_message?", data: { tool_name: "mcp__claude_ai_Slack__slack_send_message", tool_input: { channel: "#team", text: "On it: replying to the three threads this morning." } } }),
);
// A multi-step workflow: Claude reads Slack, Codex fixes the code in a
// worktree, Claude files what changed in Linear. Its run is on step 2.
mockWorkflows.push({
  id: "wf-slack-fixes", enabled: true, disabledReason: null, revisionId: "wf-slack-fixes-r1", revision: 1,
  approved: true, approvedAt: "2026-10-29T09:00:00Z", createdAt: "2026-10-29T09:00:00Z", updatedAt: "2026-10-29T09:00:00Z",
  definition: {
    name: "Fix what #bugs reports", projectId: "demo-project",
    steps: [
      { harness: "claude", model: "haiku", instructions: "Read today's reports in #bugs and pick the ones with steps to reproduce.", servers: ["claude.ai Slack"], files: "none" },
      { harness: "codex", model: "gpt-5.5", instructions: "Fix the bugs the earlier step picked, with a test for each.", servers: [], files: "worktree" },
      { harness: "claude", model: "sonnet", instructions: "File a Linear issue for each fix, linking the reports.", servers: ["claude.ai Linear"], files: "none" },
    ],
    trigger: { kind: "schedule", cron: "0 10 * * 1-5", timezone: "Asia/Kolkata" },
    grants: [{ server: "claude.ai Slack", read: true, write: "never" }, { server: "claude.ai Linear", read: true, write: "ask" }],
    alwaysAllow: [], files: "worktree",
    budget: { maxWallSeconds: 1800, maxTurns: 60, maxToolCalls: 128, maxOutputTokens: null, costCeilingMicrousd: null },
    expectedResult: "Each fix has a Linear issue.", notify: { onSuccess: true },
  },
});
mockWorkflowRuns.unshift({
  id: "run-slack-fixes-1", workflowId: "wf-slack-fixes", revisionId: "wf-slack-fixes-r1", triggerKind: "schedule", missedSlots: 0,
  dryRun: false, status: "running", failureCode: null, summary: null, sessionId: "wf-steps-codex", quotaUnknown: false,
  costMicrousd: null, tokens: 52300, unread: false, scheduledFor: "2026-10-29T04:30:00.000Z", startedAt: "2026-10-29T04:30:02.000Z", finishedAt: null,
  createdAt: "2026-10-29T04:30:01.000Z",
  steps: [
    { index: 0, harness: "claude", model: "haiku", status: "succeeded", sessionId: "wf-steps-claude", failureCode: null, summary: "Two reports have steps to reproduce: export drops the last row, and login loops on an expired token.", tokens: 9100, costMicrousd: 12000, startedAt: "2026-10-29T04:30:02.000Z", finishedAt: "2026-10-29T04:30:40.000Z" },
    { index: 1, harness: "codex", model: "gpt-5.5", status: "running", sessionId: "wf-steps-codex", failureCode: null, summary: null, tokens: null, costMicrousd: null, startedAt: "2026-10-29T04:30:41.000Z", finishedAt: null },
  ],
});
mockState.agentEvents.push(
  agentEvent(9101, "wf-steps-claude", "tool.started", { itemId: "slack-read", data: { toolName: "mcp__claude_ai_Slack__slack_read_channel" } }),
  agentEvent(9105, "wf-steps-claude", "tool.completed", { itemId: "slack-read", status: "completed" }),
  agentEvent(9102, "wf-steps-claude", "assistant.message", { role: "assistant", text: "Two reports have steps to reproduce: export drops the last row, and login loops on an expired token." }),
  agentEvent(9103, "wf-steps-codex", "command.started", { data: { toolName: "rg -n 'lastRow' src/export" } }),
  agentEvent(9104, "wf-steps-codex", "assistant.message", { role: "assistant", text: "Found it: the export loop stops one row early. Fixing it and adding a test." }),
);
// A workflow the Engineering team shares: read-only for this member, off and
// unapproved until they approve it for themselves. Its last run could not
// confirm the membership, so `bun run dev` shows that failure too.
mockWorkflows.push({
  id: "wf-team-standup", enabled: false, disabledReason: "synced", revisionId: "wf-team-standup-r1", revision: 1,
  approved: false, approvedAt: null, approvedByMe: false, myAlwaysAllow: [],
  owner: { id: "own_team_eng", kind: "team", name: "Engineering" }, readOnly: true,
  createdAt: "2026-10-30T09:00:00Z", updatedAt: "2026-10-30T09:00:00Z",
  definition: {
    ...structuredClone(mockWorkflowDefinition), name: "Team standup notes",
    steps: [{ harness: "claude", model: "haiku", instructions: "List the Linear issues I moved since yesterday and write three lines for standup." }],
    grants: [{ server: "claude.ai Linear", read: true, write: "never" }],
  },
});
mockWorkflowRuns.unshift({
  id: "run-team-standup-1", workflowId: "wf-team-standup", revisionId: "wf-team-standup-r1", triggerKind: "manual", missedSlots: 0,
  dryRun: true, status: "failed", failureCode: "membership_unconfirmed", summary: "Bridge could not reach Bridge Cloud to confirm you are still in Engineering.",
  sessionId: null, quotaUnknown: false, costMicrousd: null, tokens: null, unread: false, scheduledFor: null,
  startedAt: null, finishedAt: "2026-10-30T09:05:00.000Z", createdAt: "2026-10-30T09:05:00.000Z",
});

/** Which team copy each of the person's own workflows became, by team, as `shared_from` does. */
const mockSharedFrom = new Map<string, string>();

/** Mock mode's `workflows/share_workflow`: only into a team the person can
 *  write, and sharing again updates that team's copy instead of adding one. */
function mockShareWorkflow(workflowId: string, teamOwnerId: string): ShareWorkflowResult {
  const source = mockRequireWorkflow(workflowId);
  if (source.owner) throw new Error("Only your own workflows can be shared with a team.");
  if (!mockSyncStatus().collections.some(entry => entry.collection === "workflow" && entry.enabled)) throw new Error("Turn on Workflows sync before sharing with a team.");
  if (source.definition.projectId) throw new Error(`Workflow "${source.definition.name}" cannot be shared: it is tied to a local project.`);
  const team = mockListCloudOwners().owners.find(owner => owner.id === teamOwnerId && owner.kind === "team");
  if (!team) throw new Error("Choose a team you belong to before sharing.");
  const owners = mockListCloudOwners().owners;
  const orgWriter = owners.some(owner => owner.kind === "org" && owner.orgId && owner.orgId === team.orgId && (owner.role === "org_owner" || owner.role === "org_admin"));
  if (team.role === "member" && !orgWriter) throw new Error("Only people who can edit this team's workflows can share with it.");
  const stamp = new Date().toISOString();
  const earlier = mockSharedFrom.get(`${team.id}/${workflowId}`);
  if (earlier && mockWorkflows.some(workflow => workflow.id === earlier)) {
    mockWorkflows = mockWorkflows.map(workflow => workflow.id === earlier
      ? { ...workflow, definition: { ...structuredClone(source.definition), alwaysAllow: [] }, updatedAt: stamp }
      : workflow);
    return { workflowId: earlier, teamOwnerId: team.id, teamName: team.name };
  }
  const id = `wf-shared-${Math.random().toString(36).slice(2, 10)}`;
  mockSharedFrom.set(`${team.id}/${workflowId}`, id);
  mockWorkflows = [...mockWorkflows, {
    id, enabled: false, disabledReason: "synced", revisionId: `${id}-r1`, revision: 1, approved: false, approvedAt: null,
    approvedByMe: false, myAlwaysAllow: [], owner: { id: team.id, kind: team.kind, name: team.name }, readOnly: false,
    definition: { ...structuredClone(source.definition), alwaysAllow: [] }, createdAt: stamp, updatedAt: stamp,
  }];
  return { workflowId: id, teamOwnerId: team.id, teamName: team.name };
}

/** What the mock apps' badges count, from the other mocks, with core's rules. */
function mockBadgeCounts(): MockBadgeCounts {
  return {
    workflows: mockWorkflowRuns.filter(run => run.status === "waiting_approval" || (run.unread && run.status !== "running" && run.status !== "queued")).length,
    memory: mockMemoryRecords.filter(record => record.status === "proposed").length,
    trails: mockListTrails(false).trails.filter(trail => trail.state === "needsYou").length,
  };
}

let mockWorkflowSettings: WorkflowSettingsSnapshot = { configured: false, settings: { paused: false, quotaReservePercent: 25, maxConcurrentRuns: 2 } };

/** The mock's mirror of `workflows::widens`. */
function mockWorkflowWidens(previous: WorkflowDefinition, next: WorkflowDefinition): boolean {
  if (previous.projectId !== next.projectId) return true;
  if (previous.steps.map(step => step.harness).join("\n") !== next.steps.map(step => step.harness).join("\n")) return true;
  if (previous.files === "none" && next.files === "worktree") return true;
  const servers = (definition: WorkflowDefinition, index: number) => definition.steps[index]?.servers ?? (definition.grants ?? []).map(grant => grant.server);
  const files = (definition: WorkflowDefinition, index: number) => definition.steps[index]?.files ?? definition.files;
  const stepWidens = next.steps.some((_, index) => servers(next, index).some(server => !servers(previous, index).includes(server))
    || (files(previous, index) === "none" && files(next, index) === "worktree"));
  if (stepWidens) return true;
  const grantWidens = (next.grants ?? []).some(grant => {
    const old = (previous.grants ?? []).find(candidate => candidate.server === grant.server);
    return !old || (grant.read && !old.read) || (grant.write === "ask" && old.write === "never");
  });
  // "Always allow" is a person's grant, never part of the definition: it does not widen.
  return grantWidens;
}

function mockWorkflowSummary(workflow: Workflow): WorkflowSummary {
  const step = workflow.definition.steps[0];
  return {
    id: workflow.id, name: workflow.definition.name, projectId: workflow.definition.projectId ?? null,
    enabled: workflow.enabled, disabledReason: workflow.disabledReason, approved: workflow.approved,
    trigger: workflow.definition.trigger, harness: step.harness, model: step.model,
    files: workflow.definition.files, updatedAt: workflow.updatedAt,
    owner: workflow.owner ?? null, readOnly: workflow.readOnly ?? false,
    nextRunAt: null,
    lastRun: mockWorkflowRuns.find(run => run.workflowId === workflow.id) ?? null,
    connectors: (workflow.definition.grants ?? []).map(grant => {
      const server = mockWorkflowOptions.servers.find(candidate => candidate.id === grant.server);
      return { server: grant.server, state: !server ? "missing" as const : server.connected === false ? "needs_sign_in" as const : "connected" as const };
    }),
    averageRunCostMicrousd: workflow.id === "wf-morning-brief" ? 40000 : null,
    monthlyCostEstimateMicrousd: workflow.id === "wf-morning-brief" ? 880000 : null,
  };
}

/** Mock mode's previews: a week of plausible events, so the editor can show them. */
function mockTriggerPreview(trigger: WorkflowTrigger): WorkflowTriggerPreview {
  if (trigger.kind !== "event") return { supported: false, reason: "Only an event trigger has a preview", windowDays: 7, matches: 0, samples: [], note: null };
  const github = trigger.event.startsWith("github_");
  if (github && trigger.event !== "github_review_requested" && !trigger.repo) return { supported: false, reason: "Choose the repository to watch, as owner/name", windowDays: 7, matches: 0, samples: [], note: null };
  const app = trigger.event.startsWith("gmail_") ? "Gmail" : trigger.event.startsWith("linear_") ? "Linear" : trigger.event.startsWith("notion_") ? "Notion" : null;
  if (app) return { supported: true, reason: null, windowDays: 7, matches: 0, samples: [], note: `Bridge has not read ${app} yet. Once a workflow listens for it, Bridge reads ${app} every five minutes and counts what it finds here.` };
  const now = Date.now();
  const sample = (index: number): WorkflowEventSample => github
    ? { key: `github:pr:${trigger.repo ?? "acme/app"}#${40 + index}`, kind: trigger.event, title: `${trigger.repo ?? "acme/app"}#${40 + index} · Tidy the retry logic`, url: `https://github.com/${trigger.repo ?? "acme/app"}/pull/${40 + index}`, occurredAt: new Date(now - index * 86_400_000).toISOString(), payload: { number: 40 + index } }
    : { key: `slack:C1:${index}.0`, kind: trigger.event, title: `#eng · Priya: can you look at the deploy before 5?`, url: null, occurredAt: new Date(now - index * 43_200_000).toISOString(), payload: { channelLabel: "#eng", author: "Priya", text: "can you look at the deploy before 5?" } };
  const matches = github ? 2 : 4;
  return { supported: true, reason: null, windowDays: 7, matches, samples: Array.from({ length: Math.min(matches, 3) }, (_, index) => sample(index)), note: null };
}

/** Mock mode's templates, from the mock connectors. */
function mockTemplates(): WorkflowTemplate[] {
  const connected = (word: string) => mockWorkflowOptions.servers.find(server => server.id.toLowerCase().includes(word));
  const make = (id: string, name: string, description: string, app: string | null, trigger: WorkflowTrigger, instructions: string, needsProject = false): WorkflowTemplate => {
    const server = app ? connected(app) : undefined;
    const missing = app && server?.connected !== true ? [app] : [];
    return {
      id, name, description, needs: app ? [app] : [], missing, needsProject, ready: missing.length === 0 && !needsProject,
      definition: { ...structuredClone(mockWorkflowDefinition), name, trigger, grants: server ? [{ server: server.id, read: true, write: "never" }] : [],
        files: needsProject ? "worktree" : "none", notify: { onSuccess: true }, steps: [{ harness: "claude", model: "haiku", instructions }] },
    };
  };
  // Offered to org owners and admins only; the mock person is one.
  const orgDigest: WorkflowTemplate = {
    id: "weekly-org-digest", name: "Weekly org digest", description: "Every Monday at 9:00, a written insight on Acme's agent usage, sent to its digest channels.",
    needs: [], missing: [], needsProject: false, ready: true,
    definition: { ...structuredClone(mockWorkflowDefinition), name: "Weekly org digest", trigger: { kind: "schedule", cron: "0 9 * * 1", timezone: "Asia/Kolkata" }, grants: [], files: "none",
      notify: { onSuccess: true }, budget: { maxWallSeconds: 600, maxTurns: 2, maxToolCalls: 1, maxOutputTokens: null, costCeilingMicrousd: null },
      expectedResult: "This week's insight on the organization's agent usage, saved in Bridge Cloud and sent to its digest channels.",
      steps: [{ harness: "claude", model: "claude-haiku-5-5", instructions: "", action: { kind: "orgInsight", orgId: "org_acme", scope: { kind: "org" } } }] },
  };
  return [
    make("slack-morning-digest", "Morning Slack catch-up", "Every weekday at 9:00, what needs you in Slack, most urgent first.", "slack", { kind: "schedule", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" }, "Find the Slack messages from the last 24 hours that need me."),
    make("slack-mention-triage", "Triage each Slack mention", "When someone mentions you in Slack, what they need and how urgent it is.", "slack", { kind: "event", event: "slack_mention" }, "Tell me what the mention needs."),
    make("linear-standup", "My Linear standup", "Every weekday at 9:00, your Linear issues that moved, and three lines for standup.", "linear", { kind: "schedule", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" }, "List my Linear issues that changed."),
    make("gmail-needs-reply", "Email that needs a reply", "Every weekday at 8:30, the unread email that needs an answer from you.", "gmail", { kind: "schedule", cron: "30 8 * * 1-5", timezone: "Asia/Kolkata" }, "List the emails that need a reply."),
    make("nightly-tests", "Nightly test run", "Every night at 2:00, run the project's tests in a fresh copy and report what failed.", null, { kind: "schedule", cron: "0 2 * * *", timezone: "Asia/Kolkata" }, "Run the tests.", true),
    orgDigest,
  ].sort((a, b) => Number(b.ready) - Number(a.ready));
}

function mockRequireWorkflow(workflowId: string): Workflow {
  const workflow = mockWorkflows.find(candidate => candidate.id === workflowId);
  if (!workflow) throw new Error(`workflow ${workflowId} does not exist`);
  return workflow;
}

export const mockWorkflowApi = {
  list(): WorkflowList {
    return { workflows: [...mockWorkflows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(mockWorkflowSummary) };
  },
  save(workflowId: string | null, definition: WorkflowDefinition): SaveWorkflowResult {
    const stamp = new Date().toISOString();
    if (!workflowId) {
      const id = `wf-${Math.random().toString(36).slice(2, 10)}`;
      const workflow: Workflow = { id, enabled: true, disabledReason: null, revisionId: `${id}-r1`, revision: 1, approved: false,
        approvedAt: null, definition: structuredClone(definition), createdAt: stamp, updatedAt: stamp };
      mockWorkflows = [...mockWorkflows, workflow];
      return { workflow: structuredClone(workflow), needsApproval: true };
    }
    const current = mockRequireWorkflow(workflowId);
    if (current.readOnly) throw new Error("This workflow is shared by a team and is read-only here. Copy it to personal to change it.");
    const approved = current.approved && !mockWorkflowWidens(current.definition, definition);
    const revision = current.revision + 1;
    const next: Workflow = { ...current, revision, revisionId: `${current.id}-r${revision}`, approved,
      approvedAt: approved ? current.approvedAt : null, definition: structuredClone(definition), updatedAt: stamp };
    mockWorkflows = mockWorkflows.map(workflow => workflow.id === workflowId ? next : workflow);
    return { workflow: structuredClone(next), needsApproval: !approved };
  },
  approve(workflowId: string, revisionId: string): WorkflowSnapshot {
    const current = mockRequireWorkflow(workflowId);
    if (current.revisionId !== revisionId) throw new Error(`workflow ${workflowId} changed since revision ${revisionId}; review revision ${current.revision} instead`);
    const next = { ...current, approved: true, approvedByMe: true, approvedAt: current.approvedAt ?? new Date().toISOString() };
    mockWorkflows = mockWorkflows.map(workflow => workflow.id === workflowId ? next : workflow);
    return { workflow: structuredClone(next) };
  },
  // Take back one of the person's "always allow" grants: no revision, approval kept.
  revokeAlwaysAllow(workflowId: string, toolIdentity: string): WorkflowSnapshot {
    const current = mockRequireWorkflow(workflowId);
    const next = { ...current, myAlwaysAllow: (current.myAlwaysAllow ?? []).filter(identity => identity !== toolIdentity) };
    mockWorkflows = mockWorkflows.map(workflow => workflow.id === workflowId ? next : workflow);
    return { workflow: structuredClone(next) };
  },
  setEnabled(workflowId: string, enabled: boolean): WorkflowSnapshot {
    const next = { ...mockRequireWorkflow(workflowId), enabled, disabledReason: null, updatedAt: new Date().toISOString() };
    mockWorkflows = mockWorkflows.map(workflow => workflow.id === workflowId ? next : workflow);
    return { workflow: structuredClone(next) };
  },
  remove(workflowId: string): void {
    // A team's workflow is deleted for the team, by a person who may write it.
    const workflow = mockRequireWorkflow(workflowId);
    if (workflow.owner && workflow.readOnly !== false) throw new Error("This workflow is shared by a team, so it cannot be deleted here. Turn it off, or leave the team.");
    mockWorkflows = mockWorkflows.filter(workflow => workflow.id !== workflowId);
    mockWorkflowRuns = mockWorkflowRuns.filter(run => run.workflowId !== workflowId);
  },
  // Mock mode has no runner, so a run settles the way the desktop app's does
  // without one: failed, with the reason.
  run(workflowId: string, requestId: string, dryRun: boolean): RunWorkflowResult {
    const workflow = mockRequireWorkflow(workflowId);
    if (!workflow.enabled) throw new Error(`${workflow.definition.name} cannot run: it is turned off`);
    if (!workflow.approved && !dryRun) throw new Error(`${workflow.definition.name} waits for approval`);
    if (mockWorkflowSettings.settings.paused) throw new Error("Workflows are paused");
    const existing = mockWorkflowRuns.find(run => run.id === `run-${workflowId}-${requestId}`);
    if (existing) return { run: structuredClone(existing), created: false };
    const stamp = new Date().toISOString();
    const run: WorkflowRun = {
      id: `run-${workflowId}-${requestId}`, workflowId, revisionId: workflow.revisionId, triggerKind: "manual", missedSlots: 0, dryRun,
      status: "failed", failureCode: "desktop_required", summary: "Running workflows requires the desktop app.", sessionId: null,
      quotaUnknown: false, costMicrousd: null, tokens: null, unread: true, scheduledFor: null, startedAt: null, finishedAt: stamp, createdAt: stamp,
    };
    mockWorkflowRuns = [run, ...mockWorkflowRuns];
    return { run: structuredClone(run), created: true };
  },
  runs(workflowId: string | null, unreadOnly: boolean, limit: number): WorkflowRunList {
    return { runs: mockWorkflowRuns.filter(run => (!workflowId || run.workflowId === workflowId) && (!unreadOnly || run.unread)).slice(0, limit).map(run => structuredClone(run)) };
  },
};

let mockImportJob: ImportJob | null = null;
const mockImportListeners = new Set<(job: ImportJob) => void>();

/** Mock mode: a 24-file import that finishes in a few seconds. */
function startMockImport(tool: string): ImportJob {
  if (mockImportJob?.status === "running") return mockImportJob;
  const now = new Date().toISOString();
  const job: ImportJob = { jobId: crypto.randomUUID(), tool, status: "running", total: 24, processed: 0, imported: 0, alreadyInBridge: 0, changed: 0, failed: 0, leftOut: 3, notCarried: [], errors: [], startedAt: now, updatedAt: now };
  mockImportJob = job;
  const tick = () => {
    const current = mockImportJob!;
    const processed = Math.min(current.total, current.processed + 6);
    const done = processed === current.total;
    mockImportJob = { ...current, processed, imported: processed - 2, alreadyInBridge: Math.min(2, processed), currentProject: done ? undefined : "/Users/you/Code/app", status: done ? "done" : "running", updatedAt: new Date().toISOString(), finishedAt: done ? new Date().toISOString() : undefined };
    mockImportListeners.forEach(listener => listener(mockImportJob!));
    if (!done) setTimeout(tick, 600);
  };
  setTimeout(tick, 600);
  return job;
}

/** Mock-mode tools: Claude Code, Codex and OpenCode found with history, and every ADE Bridge imports from found too. */
function mockImportSources(): ImportSourcesDetection {
  return {
    detectedAt: new Date().toISOString(),
    sources: [
      { tool: "claude_code", label: "Claude Code", installed: true, supported: true, roots: ["/mock/.claude"], counts: { chats: 3, projects: 1, workspaces: 0, memories: 1, setup: 1, background: 0 }, note: "Chats with their tool calls, thinking, images and subagents, plus setup. Claude Code keeps using its own memory." },
      { tool: "codex", label: "Codex", installed: true, supported: true, roots: ["/mock/.codex"], counts: { chats: 12, projects: 2, workspaces: 0, memories: 0, setup: 0, background: 4 }, note: "Chats with their commands, edits and MCP calls. Codex keeps using its own memory." },
      { tool: "opencode", label: "OpenCode", installed: true, supported: true, roots: ["/mock/.local/share/opencode"], counts: { chats: 9, projects: 3, workspaces: 0, memories: 0, setup: 0, background: 6 }, note: "Chats with their commands, edits and subagents. OpenCode keeps its own memory and setup." },
      { tool: "conductor", label: "Conductor", installed: true, supported: true, roots: ["/mock/conductor"], counts: { chats: 0, projects: 2, workspaces: 5, memories: 0, setup: 0, background: 0 }, note: "Workspaces come over as Bridge workspaces, left where they are, so Conductor keeps working with them. Their chats come over with the Claude Code and Codex imports." },
      { tool: "t3code", label: "T3 Code", installed: true, supported: true, roots: ["/mock/.t3"], counts: { chats: 6, projects: 2, workspaces: 2, memories: 0, setup: 0, background: 0 }, note: "Threads come over as chats, with their full Claude Code, Codex or OpenCode history, or T3 Code's own copy when that is gone. Worktrees come over as Bridge workspaces, left where they are, so T3 Code keeps working with them." },
      { tool: "orca", label: "Orca", installed: true, supported: true, roots: ["/mock/Library/Application Support/orca"], counts: { chats: 4, projects: 1, workspaces: 2, memories: 0, setup: 0, background: 0 }, note: "Chats come over with their full Claude Code, Codex or OpenCode history, or Orca's own copy when that is gone. Multi-agent runs keep their workers under the chat that led them. Orca's groups, repositories, folders and worktrees come over in Orca's order as Bridge projects and workspaces, left where they are, so Orca keeps working with them. Claude Code and Codex sessions run in a terminal there come too." },
      { tool: "superset", label: "Superset", installed: true, supported: true, roots: ["/mock/.paradev"], counts: { chats: 5, projects: 1, workspaces: 2, memories: 0, setup: 0, background: 0 }, note: "Chats and terminal agent sessions come over with their full Claude Code, Codex or OpenCode history, or Superset's own copy when that is gone. Workspaces come over as Bridge workspaces, left where they are, so Superset keeps working with them. Agent configurations you made arrive switched off, without their secret values." },
    ],
  };
}

export const bridgeApi = {
  /** Who is signed in to Bridge itself. No method here carries a token: the
   *  host keeps the session, and the webview only learns who it belongs to. */
  accountStatus: async (): Promise<AccountStatus> => hasBackend() ? call("account/account_status") : mockAccountStatus(),
  /** Starts a sign-in and answers the page to open in the system browser. */
  beginAccountSignIn: async (): Promise<BeginAccountSignIn> => hasBackend() ? call("account/begin_account_sign_in") : mockBeginAccountSignIn(),
  cancelAccountSignIn: async (): Promise<AccountStatus> => hasBackend() ? call("account/cancel_account_sign_in") : mockCancelAccountSignIn(),
  signOutAccount: async (): Promise<AccountStatus> => hasBackend() ? call("account/sign_out_account") : mockSignOutAccount(),
  /** What this Mac sends of the person's agent work to the organization that
   *  manages them, and how the uploads are going. */
  telemetryStatus: async (): Promise<TeamTelemetryStatus> => hasBackend() ? call("account/telemetry_status") : mockTelemetryStatus(),
  /** Refetch hint: read `accountStatus` again. Carries nothing. */
  onAccountChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("account/changed", () => handler());
    return onMockAccountChanged(handler);
  },
  /** What Bridge Cloud sync is doing, per collection. */
  syncStatus: async (): Promise<SyncStatus> => hasBackend() ? call("sync/sync_status") : mockSyncStatus(),
  setSyncCollection: async (collection: string, enabled: boolean): Promise<SyncStatus> => hasBackend() ? call("sync/set_sync_collection", { collection, enabled }) : mockSetSyncCollection(collection, enabled),
  /** The person read that their company manages their cloud copy; sync resumes. */
  acknowledgeManagedNotice: async (): Promise<SyncStatus> => hasBackend() ? call("sync/acknowledge_managed_notice") : mockAcknowledgeManagedNotice(),
  /** The person read what their company now records of their agent work. */
  acknowledgeTelemetryNotice: async (): Promise<SyncStatus> => hasBackend() ? call("sync/acknowledge_telemetry_notice") : mockAcknowledgeTelemetryNotice(),
  listSyncDevices: async (): Promise<SyncDevices> => hasBackend() ? call("sync/list_sync_devices") : mockListSyncDevices(),
  revokeSyncDevice: async (deviceId: string): Promise<SyncDevices> => hasBackend() ? call("sync/revoke_sync_device", { deviceId }) : mockRevokeSyncDevice(deviceId),
  /** Deletes what Bridge Cloud holds. Nothing on this Mac changes. */
  deleteCloudData: async (): Promise<SyncStatus> => hasBackend() ? call("sync/delete_cloud_data") : mockDeleteCloudData(),
  /** Organizations and teams the signed-in person belongs to. */
  listCloudOwners: async (): Promise<CloudOwners> => hasBackend() ? call("sync/list_cloud_owners") : mockListCloudOwners(),
  leaveCloudOwner: async (ownerId: string): Promise<CloudOwners> => hasBackend() ? call("sync/leave_cloud_owner", { ownerId }) : mockLeaveCloudOwner(ownerId),
  shareTasteRule: async (recordId: string, teamOwnerId: string): Promise<ShareTasteRuleResult> => hasBackend() ? call("sync/share_taste_rule", { recordId, teamOwnerId }) : mockShareTasteRule(recordId, teamOwnerId),
  /** Propose a rule to a team or the organization for an admin to decide (#1440). */
  proposePlaybook: async (params: ProposePlaybookParams): Promise<Playbook> => hasBackend() ? call("sync/propose_playbook", params) : mockProposePlaybook(params),
  listMyPlaybooks: async (orgId: string): Promise<MyPlaybooks> => hasBackend() ? call("sync/list_my_playbooks", { orgId }) : mockListMyPlaybooks(),
  /** Proposals chats drafted on this Mac, waiting for the person to send or discard. */
  listPlaybookDrafts: async (): Promise<PlaybookDrafts> => hasBackend() ? call("sync/list_playbook_drafts") : mockListPlaybookDrafts(),
  resolvePlaybookDraft: async (params: ResolvePlaybookDraftParams): Promise<ResolvePlaybookDraftResult> => hasBackend() ? call("sync/resolve_playbook_draft", params) : mockResolvePlaybookDraft(params),
  /** An admin's agent drafts one rule for a team from its last 28 days (#1440): minutes, one or two hidden turns. */
  draftOrgPlaybook: async (params: DraftOrgPlaybookParams): Promise<UsageDraftOrgPlaybookResult> => hasBackend() ? call("usage/draft_org_playbook", params) : mockDraftOrgPlaybook(params),
  /** The Slack bot's connection on this Mac. No answer carries a token. */
  slackStatus: async (): Promise<SlackStatus> => hasBackend() ? call("slack/slack_status") : mockSlackStatus(),
  connectSlack: async (params: ConnectSlackParams): Promise<SlackStatus> => hasBackend() ? call("slack/connect_slack", params) : mockConnectSlack(params, () => stateListeners.forEach(changed => changed())),
  disconnectSlack: async (): Promise<SlackStatus> => hasBackend() ? call("slack/disconnect_slack") : mockDisconnectSlack(),
  /** The channels and people to pick from. Asks Slack, so it can fail offline. */
  slackDirectory: async (): Promise<SlackDirectory> => hasBackend() ? call("slack/slack_directory") : mockSlackDirectory(),
  setSlackChannel: async (params: SetSlackChannelParams): Promise<SlackStatus> => hasBackend() ? call("slack/set_slack_channel", params) : mockSetSlackChannel(params),
  setSlackPerson: async (params: SetSlackPersonParams): Promise<SlackStatus> => hasBackend() ? call("slack/set_slack_person", params) : mockSetSlackPerson(params),
  setSlackTeamKey: async (params: SetSlackTeamKeyParams): Promise<SlackStatus> => hasBackend() ? call("slack/set_slack_team_key", params) : mockSetSlackTeamKey(params),
  /** The person's paired iPhones and this Mac's forwarding switches. Asks Bridge Cloud; signed out it answers at once. */
  listCompanions: async (): Promise<CompanionList> => hasBackend() ? call("companion/list_companions") : mockListCompanions(),
  /** A single-use pairing link (valid ten minutes) and its QR code. */
  beginCompanionPairing: async (): Promise<CompanionPairing> => hasBackend() ? call("companion/begin_companion_pairing") : mockBeginCompanionPairing(),
  removeCompanion: async (companionId: string): Promise<CompanionList> => hasBackend() ? call("companion/remove_companion", { companionId }) : mockRemoveCompanion(companionId),
  /** Local only: what this Mac forwards. */
  saveCompanionSettings: async (settings: CompanionSettings): Promise<CompanionSettings> => hasBackend() ? call("companion/save_companion_settings", { settings }) : mockSaveCompanionSettings(settings),
  sendCompanionTest: async (): Promise<CompanionTestResult> => hasBackend() ? call("companion/send_companion_test") : mockSendCompanionTest(),
  /** The phone listener on this Mac's network, its addresses and the paired phones. */
  phoneLinkStatus: async (): Promise<PhoneLinkStatus> => hasBackend() ? call("phone/phone_link_status") : mockPhoneLinkStatus(),
  savePhoneLinkSettings: async (settings: PhoneLinkSettings): Promise<PhoneLinkStatus> => hasBackend() ? call("phone/save_phone_link_settings", { settings }) : mockSavePhoneLinkSettings(settings),
  /** A single-use pairing link (valid ten minutes) and its QR code. Replaces the previous one. */
  createPhoneOffer: async (): Promise<PhoneOffer> => hasBackend() ? call("phone/create_phone_offer") : mockCreatePhoneOffer(),
  /** Withdraw a code nobody has used yet, so it stops working now. */
  cancelPhoneOffer: async (deviceId: string): Promise<PhoneLinkStatus> => hasBackend() ? call("phone/cancel_phone_offer", { deviceId }) : mockCancelPhoneOffer(deviceId),
  renamePhoneDevice: async (deviceId: string, name: string): Promise<PhoneLinkStatus> => hasBackend() ? call("phone/rename_phone_device", { deviceId, name }) : mockRenamePhoneDevice(deviceId, name),
  revokePhoneDevice: async (deviceId: string): Promise<PhoneLinkStatus> => hasBackend() ? call("phone/revoke_phone_device", { deviceId }) : mockRevokePhoneDevice(deviceId),
  /** A new key for this Mac: every phone must pair again. */
  resetPhoneLink: async (): Promise<PhoneLinkStatus> => hasBackend() ? call("phone/reset_phone_link") : mockResetPhoneLink(),
  /** Refetch hint: read `syncStatus` and `listSyncDevices` again. Carries nothing. */
  onSyncChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("sync/changed", () => handler());
    return onMockSyncChanged(handler);
  },
  /** What a new Claude chat in a project has to ask before it starts. */
  getFolderTrust: async (workspaceId: string, account?: string | null): Promise<FolderTrust> =>
    hasBackend() ? call("config/get_folder_trust", { workspaceId, ...(account ? { account } : {}) }) : { files: [] },
  /** The app preferences record (theme, skin, transcript display). The core
   *  keeps it so a chat or another window can change it; see `appPreferences.ts`. */
  getAppPreferences: async (): Promise<AppPreferences> => hasBackend() ? call("config/get_app_preferences") : { ...mockAppPreferences, values: { ...mockAppPreferences.values } },
  saveAppPreferences: async (values: AppPreferenceValues): Promise<AppPreferences> => {
    if (hasBackend()) return call("config/save_app_preferences", { values });
    // Warm-start choices merge by agent and folder answers by folder, as the core merges them.
    const merged = {
      ...mockAppPreferences.values, ...values,
      ...(values.warmStart ? { warmStart: { ...mockAppPreferences.values.warmStart, ...values.warmStart } } : {}),
      ...(values.folderTrust ? { folderTrust: { ...mockAppPreferences.values.folderTrust, ...values.folderTrust } } : {}),
    };
    if (JSON.stringify(merged) !== JSON.stringify(mockAppPreferences.values)) {
      mockAppPreferences = { revision: mockAppPreferences.revision + 1, values: merged };
      appPreferenceListeners.forEach(listener => listener());
    }
    return mockAppPreferences;
  },
  /** Refetch hint: the record moved, whoever moved it. Carries no values. */
  onAppPreferencesChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("config/app_preferences_changed", () => handler());
    appPreferenceListeners.add(handler);
    return () => { appPreferenceListeners.delete(handler); };
  },
  /** Saved color themes and the chosen ones. Each write names the revision it
   *  was based on; on `stale`, read again and retry. */
  listThemes: async (): Promise<ThemeLibrary> => hasBackend() ? call("config/list_themes") : mockThemes.list(),
  saveTheme: async (params: SaveThemeParams): Promise<ThemeWriteResult> => hasBackend() ? call("config/save_theme", params) : mockThemes.save(params),
  removeTheme: async (params: RemoveThemeParams): Promise<ThemeWriteResult> => hasBackend() ? call("config/remove_theme", params) : mockThemes.remove(params),
  selectThemes: async (params: SelectThemesParams): Promise<ThemeWriteResult> => hasBackend() ? call("config/select_themes", params) : mockThemes.select(params),
  /** Make `themes` all there is of one collection, in one step. */
  saveThemePack: async (params: SaveThemePackParams): Promise<ThemeWriteResult> => hasBackend() ? call("config/save_theme_pack", params) : mockThemes.savePack(params),
  /** Color themes on open-vsx.org. The core asks; nothing about the person is sent. */
  searchOpenVsx: async (params: SearchOpenVsxParams): Promise<OpenVsxSearchResult> => hasBackend() ? call("config/search_open_vsx", params) : mockOpenVsx.search(params),
  /** The colors of one extension. Saves nothing. */
  downloadOpenVsxPack: async (extensionId: string): Promise<OpenVsxPack> => hasBackend() ? call("config/download_open_vsx_pack", { extensionId }) : mockOpenVsx.download(extensionId),
  /** The theme behind a `themes_draft` card. It is not saved. */
  getThemeDraft: async (params: GetThemeDraftParams): Promise<ThemeDraft> => hasBackend() ? call("config/get_theme_draft", params) : mockThemeDrafts.get(params),
  /** Put a saved theme on its page and publish that. Nobody new can open it by this, and a page that is there already changes only with `update`. */
  shareTheme: async (params: ShareThemeParams): Promise<SharedThemePage> => {
    if (hasBackend()) return call("config/share_theme", params);
    const theme = mockThemes.list().themes.find(({ id }) => id === params.themeId);
    if (!theme) throw new Error("That theme is not saved.");
    return mockShareTheme(theme, params.update);
  },
  /** One page of a list of themes. The public one, without `listId`, needs no account. */
  browseThemeList: async (params: Partial<BrowseThemeListParams>): Promise<ThemeListPage> => hasBackend() ? call("config/browse_theme_list", { sort: "new", ...params }) : mockThemeLists.browse(params),
  /** The listed version with this hash, checked, to add it. */
  takeListedTheme: async (params: TakeListedThemeParams): Promise<ThemeFile> => hasBackend() ? call("config/take_listed_theme", params) : mockThemeLists.take(params),
  /** The theme that **Add to Bridge** on a shared page names, checked, to add it. The browser mock knows no pages and answers one of Bridge's scenes. */
  takeLinkedTheme: async (params: TakeLinkedThemeParams): Promise<ThemeFile> => hasBackend() ? call("config/take_linked_theme", params) : { ...SCENE_THEMES[0], id: "shared", name: "Shared theme" },
  /** The picture of a theme on a team's or organization's list, to look at before it is added. */
  readListedPicture: async (params: ReadListedPictureParams): Promise<ArtifactImage> => hasBackend() ? call("config/read_listed_picture", params) : mockThemeLists.picture(params),
  /** Put a saved theme on a list. */
  publishTheme: async (params: PublishThemeParams): Promise<ThemeListing> => {
    if (hasBackend()) return call("config/publish_theme", params);
    const theme = mockThemes.list().themes.find(({ id }) => id === params.themeId);
    if (!theme) throw new Error("That theme is not saved.");
    return mockThemeLists.publish(theme, params);
  },
  listMyListedThemes: async (): Promise<ThemeListings> => hasBackend() ? call("config/list_my_listed_themes") : mockThemeLists.mine(),
  /** What an admin of the list has to decide about. */
  listWaitingThemes: async (listId: string): Promise<WaitingThemes> => hasBackend() ? call("config/list_waiting_themes", { listId }) : mockThemeLists.waiting(listId),
  actOnListedTheme: async (params: ActOnListedThemeParams): Promise<void> => { if (hasBackend()) await call("config/act_on_listed_theme", params); else mockThemeLists.act(params); },
  /** Refetch hint: a theme was saved, removed or chosen. Carries nothing. */
  onThemesChanged: async (handler: () => void): Promise<UnlistenFn> => hasBackend() ? subscribe("config/themes_changed", () => handler()) : mockThemes.onChanged(handler),
  getChatDefaults: async (projectId?: string | null): Promise<ChatDefaultsView> => hasBackend() ? call("config/get_chat_defaults", { projectId: projectId ?? null }) : Promise.resolve(mockDefaultsView(mockState, projectId)),
  saveChatDefaults: async (params: SaveChatDefaultsParams): Promise<ChatDefaultsView> => {
    if (hasBackend()) return call("config/save_chat_defaults", params);
    // Like the host: an unpinned memory model follows the new-chat model.
    const result = mockSaveDefaults(mockState,params); emitState(); emitMemoryChanged("account:local"); return result;
  },
  resolveChatSettings: async (params: ResolveChatSettingsParams): Promise<ResolvedChatSettings> => hasBackend() ? call("sessions/resolve_chat_settings", params) : Promise.resolve(mockResolveSettings(mockState,mockHealth.adapters,mockConfigState.agents,params)),
  createConfiguredChat: async (params: CreateConfiguredChatParams): Promise<ConfiguredChatResult> => {
    if (hasBackend()) return call("sessions/create_configured_chat", params);
    const settings = mockResolveSettings(mockState,mockHealth.adapters,mockConfigState.agents,params);
    // The host's own refusal, so the mock never starts what the app cannot.
    if (params.incognito && (params.workspaceId || params.autoMode || settings.target.kind !== "direct" || settings.createWorktree)) throw new Error("Incognito chats are direct chats outside a project, with no agent, Auto mode or worktree");
    if (params.cloud && (!params.workspaceId || params.autoMode || params.incognito || settings.target.kind !== "direct" || !isAgent(settings.model.harness) || settings.createWorktree)) throw new Error("Cloud chats are direct chats with Claude, Codex or OpenCode in a project, with no Auto mode, incognito or worktree");
    const id=crypto.randomUUID();
    if (params.toolSelection) mockSaveFirstToolChoice(id,settings.model,params.toolSelection);
    mockState.sessions.push({ id, workspaceId: params.workspaceId ?? null, harness: settings.model.harness, label: settings.target.kind === "direct" ? "Chat" : "Orchestrator", status: "idle", startedAt:null, endedAt:null, contextPercent:null,usagePercent:null,metricSource:"estimated",providerSessionId:null,activeTurnId:null,model:settings.model.model ?? null,account:normalizeAccount(settings.model.harness,settings.model.account),effort:settings.effort,requestedTier:"standard",restorationMode:"fresh",continuationFidelity:"native",title:params.title ?? null,kind:settings.target.kind === "direct" ? "direct" : "orchestrator",cwd:settings.createWorktree ? `/tmp/bridge/worktrees/${id}` : mockState.workspaces.find(w=>w.id===params.workspaceId)?.path ?? null, ...(params.autoMode ? { autoMode: true, autoRunState: "planning" as const } : {}), ...(params.incognito ? { incognito: true } : {}), ...(params.cloud ? { cloud: true } : {}) });
    const configuration={revision:1,settings};mockSessionSettings.set(id,configuration);emitState();return {sessionId:id,state:snapshot(),configuration};
  },
  createConfiguredChatSession: async (params: CreateConfiguredChatSessionParams): Promise<ConfiguredChatSessionResult> => {
    if (hasBackend()) return call("sessions/create_configured_chat_session", params);
    // Mock mode issues no reservations, so a reserved id never reaches it.
    const { reservedId: _reservedId, ...legacyParams } = params;
    const legacy = await bridgeApi.createConfiguredChat(legacyParams);
    const session = legacy.state.sessions.find(item => item.id === legacy.sessionId);
    if (!session) throw new Error("The host did not return the created chat");
    return { session, configuration: legacy.configuration };
  },
  chatSettings: async (sessionId: string): Promise<ChatSessionSettings> => {
    if (hasBackend()) return call("sessions/get_chat_settings",{sessionId});
    const session=mockState.sessions.find(s=>s.id===sessionId);if(!session) throw new Error("Chat no longer exists");
    const stored=mockSessionSettings.get(sessionId);
    const settings=stored?.settings ?? { workspaceId:session.workspaceId,projectId:mockState.workspaces.find(w=>w.id===session.workspaceId)?.projectId,revision:{application:0,project:0},target:{kind:session.kind === "direct" ? "direct" as const : "orchestrator" as const},model:{harness:session.harness,model:session.model},effort:session.effort,access:mockConfigState.permissionPolicy.autoApproveProviderPermissions ? "full" as const : "ask" as const,createWorktree:false,activeTurnInput:"steer" as const,sources:{} };
    return structuredClone({revision:stored?.revision ?? 0,settings:{...settings,model:{harness:session.harness,model:session.model,account:session.account ?? null},effort:session.effort}});
  },
  updateChatOptions: async (params: UpdateChatOptionsParams): Promise<ChatSessionSettings> => {
    if(hasBackend()) return call("sessions/update_chat_options",params);
    const current=await bridgeApi.chatSettings(params.sessionId);if(current.revision!==params.expectedRevision) throw new Error("Chat settings changed. Reload before saving");
    const next={revision:current.revision+1,settings:{...current.settings,access:params.access,activeTurnInput:params.activeTurnInput}};
    mockSessionSettings.set(params.sessionId,next);emitState();return structuredClone(next);
  },
  /**
   * Start the Claude harness for a new chat draft while the person types. A
   * missed prewarm is a cold launch, never an error: mock mode, a failure, and
   * a host without the method all resolve `skipped`. `unsupported` marks the
   * last, so a caller can stop asking for the life of the connection.
   */
  prewarmChat: async (params: PrewarmChatParams): Promise<PrewarmChatAnswer> => {
    if (!hasBackend()) return { outcome: "skipped", reason: "unavailable" };
    try {
      return await call("sessions/prewarm_chat", params);
    } catch (error) {
      return { outcome: "skipped", reason: "unavailable", ...(isMissingMethod(error) ? { unsupported: true } : {}) };
    }
  },
  /** The draft closed: stop its warm process. Never throws; a cancel that did nothing says so. */
  cancelChatPrewarm: async (reservedId: string): Promise<CancelChatPrewarmResult> => {
    if (!hasBackend()) return { cancelled: false };
    try {
      return await call("sessions/cancel_chat_prewarm", { reservedId });
    } catch {
      return { cancelled: false };
    }
  },
  /**
   * The person is typing in this chat: start its stopped agent now, so the
   * send does not wait for it. Resolves false when the host has no such
   * method, and never throws: a chat that was not warmed starts on send.
   */
  warmChat: async (sessionId: string): Promise<boolean> => {
    if (!hasBackend()) return true;
    try {
      await call("sessions/warm_chat", { sessionId });
      return true;
    } catch (error) {
      return !isMissingMethod(error);
    }
  },
  /** The tools of a chat, or of a draft with no chat yet. The read starts no process. */
  chatTools: async (params: GetChatToolsParams): Promise<GetChatToolsResult> => hasBackend() ? call("sessions/get_chat_tools", params) : Promise.resolve(mockChatTools(mockState, params)),
  /** A refusal is a result, not an error: the old choice stays. A stale revision throws. */
  updateChatTools: async (params: UpdateChatToolsParams): Promise<UpdateChatToolsResult> => hasBackend() ? call("sessions/update_chat_tools", params) : Promise.resolve(mockUpdateChatTools(mockState, params)),
  installCodexUpdate: (): Promise<void> => hasBackend()
    ? unit(call("health/install_codex_update"))
    : Promise.reject(new Error("Codex updates require the Bridge desktop app")),
  discoverExternalImport: (params: DiscoverExternalImportParams): Promise<ExternalImportDiscovery> => {
    if (hasBackend()) return call("imports/discover_external_import", params);
    const discoveredAt = new Date().toISOString();
    const root = params.selectedExport ?? params.approvedRoots[0] ?? "/mock/.claude";
    return Promise.resolve({
      discoveryId: "mock-claude-discovery",
      provider: params.provider,
      approvedRoots: params.approvedRoots,
      sourceVersion: params.sourceVersion ?? null,
      formatVersions: params.formatVersions,
      discoveredAt,
      diagnostics: [],
      artifacts: [
        { artifactId: "mock-instructions", canonicalSourceRef: `${root}/CLAUDE.md`, sourceLabel: "CLAUDE.md", kind: "instruction", classification: "documented", stability: "stable", estimatedBytes: 820, modifiedAt: discoveredAt, requiredSchemaGate: null },
        { artifactId: "mock-memory", canonicalSourceRef: `${root}/projects/demo/memory/MEMORY.md`, sourceLabel: "projects/demo/memory/MEMORY.md", kind: "memory", classification: "version_gated_private", stability: "version_gated", estimatedBytes: 430, modifiedAt: discoveredAt, requiredSchemaGate: "claude-auto-memory-v1" },
        { artifactId: "mock-history", canonicalSourceRef: `${root}/projects/demo/session.jsonl`, sourceLabel: "projects/demo/session.jsonl", kind: "conversation", classification: "version_gated_private", stability: "version_gated", estimatedBytes: 2_400, modifiedAt: discoveredAt, requiredSchemaGate: "claude-jsonl-v2", title: "Fix the failing invoice test", projectPath: "/Users/you/invoice-app", startedAt: discoveredAt },
        { artifactId: "mock-history-2", canonicalSourceRef: `${root}/projects/demo/session-2.jsonl`, sourceLabel: "projects/demo/session-2.jsonl", kind: "conversation", classification: "version_gated_private", stability: "version_gated", estimatedBytes: 9_100, modifiedAt: discoveredAt, requiredSchemaGate: "claude-jsonl-v2", title: "Add a README for the discount fix", projectPath: "/Users/you/invoice-app", startedAt: discoveredAt },
      ],
    });
  },
  previewExternalImport: (discovery: ExternalImportDiscovery, artifactIds: string[]): Promise<ExternalImportPreview> => {
    if (hasBackend()) return call("imports/preview_external_import", { discoveryId: discovery.discoveryId, artifactIds } satisfies PreviewExternalImportParams);
    const selected = new Set(artifactIds);
    const source = (artifactId: string) => {
      const artifact = discovery.artifacts.find(item => item.artifactId === artifactId)!;
      return {
        provider: "claude_code",
        adapterVersion: "1",
        sourceVersion: discovery.sourceVersion ?? null,
        schemaVersion: artifact.requiredSchemaGate,
        canonicalSourceRef: artifact.canonicalSourceRef,
        sourcePathFingerprint: `mock-${artifactId}`,
        discoveredAt: discovery.discoveredAt,
        sourceMetadata: { classification: artifact.classification },
      };
    };
    const candidate = (artifactId: string, candidate: Partial<ExternalImportCandidate>): ExternalImportCandidate => ({
      candidateId: `candidate-${artifactId}`,
      source: source(artifactId),
      sourceNativeId: null,
      kind: discovery.artifacts.find(item => item.artifactId === artifactId)!.kind,
      title: discovery.artifacts.find(item => item.artifactId === artifactId)!.sourceLabel,
      createdAt: null,
      updatedAt: null,
      projectHint: null,
      contentHash: `sha256:mock-${artifactId}`,
      stability: discovery.artifacts.find(item => item.artifactId === artifactId)!.stability,
      confidenceBps: 9_000,
      selectedByDefault: false,
      redactionSummary: { structuredFieldsExcluded: 0, textValuesRedacted: 0, categories: [], safelyRepresentable: true },
      diagnostics: [],
      normalizedPayload: { text: "Local browser preview" },
      ...candidate,
    });
    const candidates: ExternalImportCandidate[] = [];
    if (selected.has("mock-instructions")) candidates.push(candidate("mock-instructions", { kind: "instruction" }));
    if (selected.has("mock-memory")) candidates.push(candidate("mock-memory", { kind: "memory", title: "Claude auto memory" }));
    if (selected.has("mock-history")) candidates.push(candidate("mock-history", { kind: "conversation", title: "Historical Claude session", normalizedPayload: { messageCount: 14 } }));
    if (selected.has("mock-history-2")) candidates.push(candidate("mock-history-2", { kind: "conversation", title: "Add a README for the discount fix", normalizedPayload: { messageCount: 6 }, diagnostics: [{ code: "excluded_attachment", severity: "warning", classification: "documented", message: "1 attachment: image too large or not an image; the message text was kept", recovery: null, sourceLabel: "projects/demo/session-2.jsonl" }] }));
    return Promise.resolve({ candidates });
  },
  /** How an imported chat would continue, before the first send. */
  importContinuation: (sessionId: string): Promise<ImportContinuation> => {
    if (hasBackend()) return call("imports/import_continuation", { sessionId });
    return Promise.resolve({ mode: "history", reason: "Mock mode has no Claude Code sessions to resume." });
  },
  /** Continue an imported chat in a new chat that branches from it. */
  continueImportedChat: async (sessionId: string): Promise<ContinuedImportedChat> => {
    if (hasBackend()) return call("imports/continue_imported_chat", { sessionId });
    const source = mockState.sessions.find(session => session.id === sessionId);
    if (!source) throw new Error("That chat does not exist");
    const id = crypto.randomUUID();
    mockState.sessions.unshift({ ...source, id, kind: "direct", status: "idle", forkParentSessionId: sessionId });
    return { sessionId: id, mode: "history", reason: "Mock mode has no Claude Code sessions to resume." };
  },
  detectImportSources: (): Promise<ImportSourcesDetection> => {
    if (hasBackend()) return call("imports/detect_import_sources");
    return Promise.resolve(mockImportSources());
  },
  /** Import everything from one tool in the background; returns at once. */
  startImport: (tool: string): Promise<ImportJob> => {
    if (hasBackend()) return call("imports/start_import", { tool });
    return Promise.resolve(startMockImport(tool));
  },
  importStatus: (): Promise<ImportJobStatus> => {
    if (hasBackend()) return call("imports/import_status");
    return Promise.resolve({ job: mockImportJob ?? undefined });
  },
  /** A background import's progress after every batch, and its end. */
  onImportProgress: async (handler: (job: ImportJob) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<ImportJob>("imports/progress", handler);
    mockImportListeners.add(handler);
    return () => { mockImportListeners.delete(handler); };
  },
  commitExternalImport: (discoveryId: string, candidates: ExternalImportCandidate[], plan: ExternalImportPlan, artifactIds?: string[]): Promise<ExternalImportCommit> => {
    if (hasBackend()) return call("imports/commit_external_import", { discoveryId, plan, ...(artifactIds ? { artifactIds } : {}) } satisfies CommitExternalImportParams);
    const selected = candidates.filter(candidate => plan.selectedCandidateIds.includes(candidate.candidateId));
    return Promise.resolve({
      importId: crypto.randomUUID(),
      candidateResults: selected.map(candidate => ({ candidateId: candidate.candidateId, status: plan.dryRun ? "dry_run" : "imported", createdBridgeIds: plan.dryRun ? [] : [crypto.randomUUID()], revisionOf: null, diagnostics: [] })),
      createdBridgeIds: [],
      imported: plan.dryRun ? 0 : selected.length,
      skipped: 0,
      changed: 0,
      conflicted: 0,
      rejected: 0,
      unsupported: 0,
      rollbackState: plan.dryRun ? "dry_run" : "committed",
      diagnostics: [],
      createdAt: new Date().toISOString(),
    });
  },
  connectorList: (refresh = false): Promise<ConnectorListResult> =>
    hasBackend() ? call("connectors/connector_list", { refresh }) : Promise.resolve(mockConnectorList()),
  /** `viewing` only from the open Inbox: it keeps ingress polling (paid). */
  connectorInbox: (limit?: number, viewing = false): Promise<ConnectorInboxResult> =>
    hasBackend() ? call("connectors/connector_inbox", { limit: limit ?? null, viewing }) : Promise.resolve(mockConnectorInbox()),
  connectorAct: (itemKey: string, action: ConnectorActionRequest, approved?: boolean): Promise<ConnectorActResult> =>
    hasBackend()
      ? call("connectors/connector_act", { itemKey, action, approved: approved ?? null })
      : Promise.resolve(mockConnectorAct(itemKey, action, approved)),
  connectorDismiss: (itemKey: string): Promise<ConnectorDismissResult> =>
    hasBackend() ? call("connectors/connector_dismiss", { itemKey }) : Promise.resolve(mockConnectorDismiss(itemKey)),
  connectorRefresh: (family: string): Promise<ConnectorRefreshResult> =>
    hasBackend() ? call("connectors/connector_refresh", { family }) : Promise.resolve({ announced: 0 }),
  connectorSetSettings: (includeReadMentions: boolean): Promise<ConnectorSetSettingsResult> =>
    hasBackend()
      ? call("connectors/connector_set_settings", { includeReadMentions })
      : Promise.resolve(((mockIncludeReadMentions = includeReadMentions), { includeReadMentions })),
  githubStatus: (workspaceId: string, refresh = false): Promise<GithubStatusResult> =>
    hasBackend() ? call("github/github_status", { workspaceId, refresh }) : Promise.resolve(mockGithubStatus(workspaceId)),
  githubPullRequests: (workspaceId: string): Promise<GithubPullRequestsResult> =>
    hasBackend() ? call("github/github_prs", { workspaceId }) : Promise.resolve(mockGithubPullRequests(workspaceId)),
  githubPullRequest: (workspaceId: string, number: number): Promise<GithubPullRequestResult> =>
    hasBackend() ? call("github/github_pr", { workspaceId, number }) : Promise.resolve(mockGithubPullRequest(workspaceId, number)),
  githubChecks: (workspaceId: string, number: number): Promise<GithubChecksResult> =>
    hasBackend() ? call("github/github_checks", { workspaceId, number }) : Promise.resolve(mockGithubChecks(workspaceId, number)),
  githubIssues: (workspaceId: string): Promise<GithubIssuesResult> =>
    hasBackend() ? call("github/github_issues", { workspaceId }) : Promise.resolve(mockGithubIssues()),
  githubIssue: (workspaceId: string, number: number): Promise<GithubIssueResult> =>
    hasBackend() ? call("github/github_issue", { workspaceId, number }) : Promise.resolve(mockGithubIssue(number)),
  githubRepository: (workspaceId: string): Promise<GithubRepositoryResult> =>
    hasBackend() ? call("github/github_repository", { workspaceId }) : Promise.resolve(mockGithubRepository()),
  githubMergeConfig: (workspaceId: string): Promise<GithubMergeConfigResult> =>
    hasBackend() ? call("github/github_merge_config", { workspaceId }) : Promise.resolve(mockGithubMergeConfig()),
  /** One image or video from a GitHub body, fetched with the signed-in
   *  account. Only for media the webview could not load on its own. */
  githubMedia: (workspaceId: string, url: string): Promise<GithubMediaResult> =>
    hasBackend() ? call("github/github_media", { workspaceId, url }) : mockGithubMedia(url),
  /** Records the action server-side and issues a single-use approval. */
  prepareGithubAct: (workspaceId: string, action: GithubAction): Promise<GithubPrepareActResult> =>
    hasBackend() ? call("github/github_prepare_act", { workspaceId, action }) : Promise.resolve(mockPrepareGithubAct(workspaceId, action)),
  /** Runs the stored action once; a missing, used or expired approval is declined. */
  executeGithubAct: (workspaceId: string, approvalId: string): Promise<GithubActResult> =>
    hasBackend() ? call("github/github_act", { workspaceId, approvalId }) : Promise.resolve(mockExecuteGithubAct(workspaceId, approvalId)),
  /** Prepare then execute, so a component needs one call. */
  githubAct: async (workspaceId: string, action: GithubAction): Promise<GithubActResult> => {
    const { approvalId } = await bridgeApi.prepareGithubAct(workspaceId, action);
    return bridgeApi.executeGithubAct(workspaceId, approvalId);
  },
  githubReview: (workspaceId: string, number: number, harness: string, sessionId?: string): Promise<GithubReviewResult> =>
    hasBackend() ? call("github/github_review", { workspaceId, number, harness, sessionId }) : Promise.resolve(mockGithubReview(number, harness)),
  // Bench: the person's own finished chats replayed against a model. The
  // preview replays nothing; `benchMock` walks a made-up run through its phases.
  benchCandidates: async (params: BenchCandidatesParams = {}): Promise<BenchCandidates> =>
    hasBackend() ? call("bench/bench_candidates", params) : mockBenchCandidates(params),
  benchEstimate: async (params: BenchEstimateParams): Promise<BenchEstimate> =>
    hasBackend() ? call("bench/bench_estimate", params) : mockBenchEstimate(params),
  startBench: async (params: StartBenchParams): Promise<BenchRun> =>
    (hasBackend() ? await call("bench/start_bench", params) : mockStartBench(params, mockAppPreferences.values.benchProof === true)).run,
  cancelBench: async (runId: string): Promise<BenchRun> =>
    (hasBackend() ? await call("bench/cancel_bench", { runId }) : mockCancelBench(runId)).run,
  benchRun: async (runId: string): Promise<BenchRunDetail> =>
    hasBackend() ? call("bench/bench_run", { runId }) : mockBenchRun(runId),
  benchResult: async (runId: string, taskId: string): Promise<BenchResultDetail> =>
    hasBackend() ? call("bench/bench_result", { runId, taskId }) : mockBenchResult(runId, taskId),
  listBenchRuns: async (): Promise<BenchRun[]> =>
    (hasBackend() ? await call("bench/list_bench_runs", {}) : mockListBenchRuns()).runs,
  onBenchProgress: (handler: (progress: BenchProgress) => void): Promise<UnlistenFn> =>
    hasBackend() ? subscribe<BenchProgress>("bench/progress", handler) : Promise.resolve(onMockBenchProgress(handler)),
  // Reviews: PR reviews as background jobs on Bridge's own runner. The browser
  // preview has no runner and no GitHub, so it lists nothing and starts nothing
  // rather than inventing a job.
  startReview: (params: { workspaceId: string; number: number; harnesses?: string[]; trigger?: ReviewTrigger; fresh?: boolean }): Promise<ReviewJobResult> =>
    hasBackend()
      ? call("reviews/start_review", { workspaceId: params.workspaceId, number: params.number, harnesses: params.harnesses ?? null, trigger: params.trigger ?? null, fresh: params.fresh ?? null })
      : Promise.reject(new Error(REVIEWS_NEED_DESKTOP)),
  listReviews: (workspaceId: string, number?: number): Promise<ReviewJobList> =>
    hasBackend() ? call("reviews/list_reviews", { workspaceId, number: number ?? null }) : Promise.resolve({ jobs: [] }),
  /** The Reviews dashboard: every review of the last `days` (all time when
   *  absent), of one repository (`owner/name`) when given. The preview has no
   *  reviews, so it answers with an empty overview. */
  reviewOverview: (days?: number, repository?: string): Promise<ReviewOverview> =>
    hasBackend()
      ? call("reviews/review_overview", { days: days ?? null, repository: repository ?? null })
      : Promise.resolve(emptyReviewOverview()),
  /** What a review's passes did: Bridge's request, the reviewer's messages,
   *  each tool and command. The preview has no reviewer, so it has none. */
  reviewActivity: (jobId: string): Promise<ReviewActivityList> =>
    hasBackend() ? call("reviews/review_activity", { jobId }) : Promise.resolve({ entries: [] }),
  onReviewActivity: (handler: (payload: { jobId: string; entry: ReviewActivityEntry }) => void): Promise<UnlistenFn> =>
    hasBackend() ? subscribe<{ jobId: string; entry: ReviewActivityEntry }>("reviews/activity", handler) : Promise.resolve(() => {}),
  getReview: (jobId: string): Promise<ReviewJobDetail> =>
    hasBackend() ? call("reviews/get_review", { jobId }) : Promise.reject(new Error(`No review job ${jobId}`)),
  cancelReview: (jobId: string): Promise<ReviewJobResult> =>
    hasBackend() ? call("reviews/cancel_review", { jobId }) : Promise.reject(new Error(`No review job ${jobId}`)),
  retryReview: (jobId: string): Promise<ReviewJobResult> =>
    hasBackend() ? call("reviews/retry_review", { jobId }) : Promise.reject(new Error(`No review job ${jobId}`)),
  /** Keep, drop or edit findings of a drafted review, all or none. */
  decideReview: (jobId: string, decisions: ReviewFindingDecisionInput[]): Promise<ReviewFindingList> =>
    hasBackend() ? call("reviews/decide_review", { jobId, decisions }) : Promise.reject(new Error(`No review job ${jobId}`)),
  /** Post a drafted review's kept and edited findings as one comment review. */
  postReview: (jobId: string): Promise<ReviewJobResult> =>
    hasBackend() ? call("reviews/post_review", { jobId }) : Promise.reject(new Error(`No review job ${jobId}`)),
  onReviewJobUpdated: (handler: (payload: { job: ReviewJob }) => void): Promise<UnlistenFn> =>
    hasBackend() ? subscribe<{ job: ReviewJob }>("reviews/job_updated", handler) : Promise.resolve(() => {}),
  getReviewJobSettings: async (): Promise<ReviewJobSettings> => {
    if (hasBackend()) return call("reviews/get_review_job_settings");
    return structuredClone(mockReviewJobSettings);
  },
  saveReviewJobSettings: async (settings: ReviewJobSettings): Promise<ReviewJobSettings> => {
    if (hasBackend()) return call("reviews/save_review_job_settings", { settings });
    mockReviewJobSettings = { ...mockReviewJobSettings, ...structuredClone(settings) };
    return structuredClone(mockReviewJobSettings);
  },
  githubCheckout: (workspaceId: string, number: number): Promise<GithubCheckoutResult> =>
    hasBackend() ? call("github/github_checkout", { workspaceId, number }) : Promise.resolve(mockGithubCheckout(workspaceId, number)),
  githubConnect: (workspaceId: string, remoteUrl: string): Promise<GithubConnectResult> =>
    hasBackend() ? call("github/github_connect", { workspaceId, remoteUrl }) : Promise.resolve(mockGithubConnect(remoteUrl)),
  /** The PRs attached to one chat, newest first. `refresh` bypasses the short
   * server caches — a reopened chat or a manual retry. */
  githubSessionPrs: (sessionId: string, refresh = false): Promise<GithubSessionPrsResult> =>
    hasBackend() ? call("github/github_session_prs", { sessionId, refresh }) : Promise.resolve(mockGithubSessionPrs(sessionId)),
  /** Every chat's linked PRs for the chat list; snapshot-only unless `refresh`. */
  githubSidebarPrs: (refresh = false): Promise<GithubSidebarPrsResult> =>
    hasBackend() ? call("github/github_sidebar_prs", { refresh }) : Promise.resolve(mockGithubSidebarPrs()),
  /** A chat's drafted messages, oldest first, discarded ones included. */
  // Apps: core's manifests, their state on this Mac, pins and badges.
  listApps: async (): Promise<ListAppsResult> =>
    hasBackend() ? call("apps/list_apps") : mockListApps(mockBadgeCounts()),
  getPersonalAppDraft: async (params: GetPersonalAppDraftParams): Promise<PersonalAppDraft> =>
    hasBackend() ? call("apps/get_personal_app_draft", params) : mockGetPersonalAppDraft(params),
  getPersonalAppOpen: async (params: GetPersonalAppOpenParams): Promise<PersonalAppOpen> =>
    hasBackend() ? call("apps/get_personal_app_open", params) : mockGetPersonalAppOpen(params),
  /** One call from an opened app; a write first returns `approvalRequired`. */
  callPersonalAppTool: async (params: CallPersonalAppToolParams): Promise<PersonalAppCallResult> =>
    hasBackend() ? call("apps/call_personal_app_tool", params) : mockCallPersonalAppTool(params),
  /** The person opens one of their apps in its own pane. Only this UI calls it. */
  openPersonalAppSurface: async (appId: string): Promise<PersonalAppSurfaceOpen> =>
    hasBackend() ? call("apps/open_personal_app_surface", { appId }) : mockOpenPersonalAppSurface(appId),
  /** The person's own app in one block of their page (A9). Close it with `closePersonalAppSurface`. */
  openPageAppBlock: async (params: OpenPageAppBlockParams): Promise<PersonalAppSurfaceOpen> =>
    hasBackend() ? call("apps/open_page_app_block", params) : mockOpenPersonalAppSurface(params.appId),
  /** The pane closed: its open, and any write waiting in it, go. */
  closePersonalAppSurface: async (openId: string): Promise<ClosePersonalAppSurfaceResult> =>
    hasBackend() ? call("apps/close_personal_app_surface", { openId }) : mockClosePersonalAppSurface(openId),
  deletePersonalApp: async (id: string): Promise<ListPersonalAppsResult> =>
    hasBackend() ? call("apps/delete_personal_app", { id }) : mockDeletePersonalApp(id),
  previewPersonalAppTool: async (params: PreviewPersonalAppToolParams): Promise<unknown> =>
    hasBackend() ? call("apps/preview_personal_app_tool", params) : mockPreviewPersonalAppTool(params),
  /** Whether a live app preview is isolated from the network, WebRTC
   *  included, which CSP cannot block. Only the Mac app can switch WebRTC off
   *  (see preview_isolation.rs); a browser tab cannot, so it is refused live
   *  reads. Mock mode has only fake data. */
  isolateAppPreviews: async (): Promise<boolean> => {
    if (isTauri()) return invoke<boolean>("isolate_app_previews").then(value => value === true, () => false);
    return !hasBackend();
  },
  lockPersonalApp: async (params: LockPersonalAppParams): Promise<LockPersonalAppResult> =>
    hasBackend() ? call("apps/lock_personal_app", params) : mockLockPersonalApp(params),
  setAppPinned: async (id: string, pinned: boolean): Promise<ListAppsResult> =>
    hasBackend() ? call("apps/set_app_pinned", { id, pinned }) : mockSetAppPinned(id, pinned, mockBadgeCounts()),
  setAppEnabled: async (id: string, enabled: boolean): Promise<ListAppsResult> =>
    hasBackend() ? call("apps/set_app_enabled", { id, enabled }) : mockSetAppEnabled(id, enabled, mockBadgeCounts()),
  /** Refetch hint: an app was turned on or off or pinned, or a badge moved.
   *  The mock fires it for its own badge sources too, as core does. */
  onAppsChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("apps/changed", () => handler());
    const relay = () => handler();
    const offApps = onMockAppsChanged(relay);
    const offTrails = onMockTrailsChanged(relay);
    memoryListeners.add(relay);
    mockWorkflowRunListeners.add(relay);
    return () => { offApps(); offTrails(); memoryListeners.delete(relay); mockWorkflowRunListeners.delete(relay); };
  },
  // Trails: one page per piece of work. Mock mode serves demo trails.
  listTrails: (includeArchived = false): Promise<ListTrailsResult> =>
    hasBackend() ? call("trails/list_trails", { includeArchived }) : Promise.resolve(mockListTrails(includeArchived)),
  readTrail: (trailId: string, refresh = false): Promise<ReadTrailResult> =>
    hasBackend() ? call("trails/read_trail", { trailId, refresh }) : Promise.resolve().then(() => mockReadTrail(trailId)),
  /** `preview` also works out what grouping by link would make now. */
  getTrailGrouping: (preview = false): Promise<GetTrailGroupingResult> =>
    hasBackend() ? call("trails/get_trail_grouping", { preview }) : Promise.resolve(mockGetTrailGrouping(preview)),
  setTrailGrouping: (enabled: boolean): Promise<SetTrailGroupingResult> =>
    hasBackend() ? call("trails/set_trail_grouping", { enabled }) : Promise.resolve().then(() => mockSetTrailGrouping(enabled)),
  answerTrailSuggestion: (sessionId: string, accept: boolean): Promise<AnswerTrailSuggestionResult> =>
    hasBackend() ? call("trails/answer_trail_suggestion", { sessionId, accept }) : Promise.resolve().then(() => mockAnswerTrailSuggestion(sessionId, accept)),
  dissolveTrail: (trailId: string): Promise<DissolveTrailResult> =>
    hasBackend() ? call("trails/dissolve_trail", { trailId }) : Promise.resolve().then(() => mockDissolveTrail(trailId)),
  createTrail: (title: string, workspaceId?: string | null, sessionId?: string | null): Promise<CreateTrailResult> =>
    hasBackend() ? call("trails/create_trail", { title, workspaceId: workspaceId ?? undefined, sessionId: sessionId ?? undefined }) : Promise.resolve().then(() => mockCreateTrail(title, workspaceId, sessionId)),
  updateTrail: (trailId: string, change: { title?: string; archived?: boolean }): Promise<UpdateTrailResult> =>
    hasBackend() ? call("trails/update_trail", { trailId, ...change }) : Promise.resolve().then(() => mockUpdateTrail(trailId, change.title, change.archived)),
  addTrailMember: (trailId: string, member: TrailMemberRef): Promise<AddTrailMemberResult> =>
    hasBackend() ? call("trails/add_trail_member", { trailId, member }) : Promise.resolve().then(() => mockAddTrailMember(trailId, member)),
  removeTrailMember: (trailId: string, member: TrailMemberRef): Promise<RemoveTrailMemberResult> =>
    hasBackend() ? call("trails/remove_trail_member", { trailId, member }) : Promise.resolve().then(() => mockRemoveTrailMember(trailId, member)),
  previewTrailBrief: (trailId: string): Promise<PreviewTrailBriefResult> =>
    hasBackend() ? call("trails/preview_trail_brief", { trailId }) : Promise.resolve().then(() => mockPreviewTrailBrief(trailId)),
  /** What a person can put on the trail by hand, by kind, newest first. */
  listTrailCandidates: (trailId: string, kind: TrailMemberKind, query?: string): Promise<ListTrailCandidatesResult> =>
    hasBackend() ? call("trails/list_trail_candidates", { trailId, kind, query: query?.trim() || undefined }) : Promise.resolve().then(() => mockListTrailCandidates(trailId, kind, query)),
  carryTrailBrief: (trailId: string, sessionId: string, items: string[]): Promise<CarryTrailBriefResult> =>
    hasBackend() ? call("trails/carry_trail_brief", { trailId, sessionId, items }) : Promise.resolve().then(() => mockCarryTrailBrief(trailId, sessionId, items)),
  listOutgoing: (sessionId: string): Promise<ListOutgoingResult> =>
    hasBackend() ? call("outgoing/list_outgoing", { sessionId }) : Promise.resolve(mockListOutgoing(sessionId)),
  /** Edit a draft and/or apply its fixable style rules, against the revision
   * the editor saw. A stale revision is refused. */
  updateOutgoing: (id: string, revision: number, body?: string, applyFixes = false, attachments?: string[]): Promise<UpdateOutgoingResult> =>
    hasBackend() ? call("outgoing/update_outgoing", { id, revision, body, applyFixes, attachments }) : mockUpdateOutgoing(id, revision, body, applyFixes, attachments),
  /** One image a draft carries, read and checked again by the core. */
  readOutgoingAttachment: (id: string, index: number): Promise<ReadOutgoingAttachmentResult> =>
    hasBackend() ? call("outgoing/read_outgoing_attachment", { id, index }) : mockReadOutgoingAttachment(id, index),
  /** Review the exact send, then approve it once with the returned token. */
  sendOutgoing: (id: string, revision: number, approved?: boolean, approvalToken?: string): Promise<SendOutgoingResult> =>
    hasBackend() ? call("outgoing/send_outgoing", { id, revision, approved, approvalToken }) : mockSendOutgoing(id, revision, approved, approvalToken),
  /** The rendered text to put on the clipboard; marks the draft copied. */
  copyOutgoing: (id: string, revision: number): Promise<CopyOutgoingResult> =>
    hasBackend() ? call("outgoing/copy_outgoing", { id, revision }) : mockCopyOutgoing(id, revision),
  discardOutgoing: (id: string): Promise<DiscardOutgoingResult> =>
    hasBackend() ? call("outgoing/discard_outgoing", { id }) : mockDiscardOutgoing(id),
  /** Attach a chat to a PR by URL or number; verified server-side against the
   * chat's workspace repository. */
  githubAttachPr: (sessionId: string, reference: string): Promise<GithubAttachPrResult> =>
    hasBackend() ? call("github/github_attach_pr", { sessionId, reference }) : mockGithubAttachPr(sessionId, reference),
  searchGithubRepos: (query: string): Promise<SearchGithubReposResult> =>
    hasBackend() ? call("workspaces/search_github_repos", { query }) : Promise.resolve(mockSearchGithubRepos(query)),
  browserBridgeState: (): Promise<BrowserBridgeSnapshot> => hasBackend() ? call("browser/browser_bridge_state") as Promise<BrowserBridgeSnapshot> : Promise.resolve(structuredClone(mockBrowserBridge)),
  browserFrame: (afterRevision: number): Promise<BrowserFrame | null> => hasBackend()
    ? call("browser/browser_frame", { afterRevision })
    : Promise.resolve(mockBrowserBridge.lease && mockBrowserBridge.screenshot && afterRevision < 1 ? {
      revision: 1, leaseId: mockBrowserBridge.lease.id, dataUrl: mockBrowserBridge.screenshot,
      redactedRegions: mockBrowserBridge.screenshotRedactedRegions,
    } : null),
  installBrowserNativeHost: async (): Promise<string> => {
    if (hasBackend()) return call("browser/install_browser_native_host");
    mockBrowserBridge.nativeHostInstalled = true; mockBrowserBridge.nativeHostManifestPath = "/mock/dev.bridge.deck.browser.json";
    return mockBrowserBridge.nativeHostManifestPath;
  },
  browserAction: async (request: BrowserActionRequest): Promise<string> => {
    if (hasBackend()) return call("browser/browser_action", { request });
    if (request.kind === "list_tabs") mockBrowserBridge.tabs = [{ id: 1, title: "Bridge test tab", url: "https://example.com", domain: "example.com", favIconUrl: null, attached: false }];
    if (request.kind === "attach" && request.tabId) {
      mockBrowserBridge.transportConnected = true; mockBrowserBridge.tabs = mockBrowserBridge.tabs.map(tab => ({ ...tab, attached: tab.id === request.tabId }));
      mockBrowserBridge.lease = { id: crypto.randomUUID(), tabId: request.tabId, domain: "example.com", status: "active", permission: "read_only", attachedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_800_000).toISOString(), lastActivityAt: new Date().toISOString() };
      mockBrowserBridge.status = "reading";
    }
    return crypto.randomUUID();
  },
  setBrowserPermission: async (permission: "read_only" | "interact"): Promise<void> => {
    if (hasBackend()) return unit(call("browser/set_browser_permission", { permission }));
    if (mockBrowserBridge.lease) mockBrowserBridge.lease.permission = permission;
  },
  resolveBrowserApproval: async (approvalId: string, allow: boolean): Promise<void> => {
    if (hasBackend()) return unit(call("browser/resolve_browser_approval", { approvalId, allow }));
    mockBrowserBridge.pendingApproval = null; mockBrowserBridge.status = allow ? "acting" : "paused";
  },
  takeoverBrowser: async (): Promise<void> => { if (hasBackend()) return unit(call("browser/takeover_browser")); mockBrowserBridge.status = "paused"; },
  detachBrowser: async (): Promise<string> => { if (hasBackend()) return call("browser/detach_browser"); mockBrowserBridge.lease = null; mockBrowserBridge.status = "not_attached"; return crypto.randomUUID(); },
  routeBrowser: (request: BrowserRouteRequest): Promise<BrowserRouteDecision> => {
    if (hasBackend()) return call("browser/route_browser", { request });
    const route: BrowserRouteDecision["route"] = request.structuredApiAvailable ? "mcp_api" : request.needsGeoOrProxy || request.unattended || request.needsParallelism && request.remoteProviderConfigured ? "remote_browser" : request.needsUserAuth ? "attached_tab" : request.needsIsolation || request.needsParallelism ? "local_headless" : request.domControlAvailable ? "attached_tab" : "computer_use";
    return Promise.resolve({ route, reason: "Mock routing decision", requiresUserGrant: route === "attached_tab" || route === "computer_use" });
  },
  browserSkills: (): Promise<BrowserSkill[]> => hasBackend() ? call("browser/browser_skills") : Promise.resolve([]),
  configureRemoteBrowser: async (config: RemoteBrowserConfig | null): Promise<void> => { if (hasBackend()) return unit(call("browser/configure_remote_browser", { config })); mockBrowserBridge.remoteProvider = config; },
  startRemoteBrowser: (initialUrl: string): Promise<Record<string, unknown>> => hasBackend() ? call("browser/start_remote_browser", { initialUrl }) as Promise<Record<string, unknown>> : Promise.resolve({ id: "mock-remote", initialUrl }),
  // Browser clones. In the desktop app these hit the real runtime through the
  // `clones/*` wire methods; outside it (dev, tests) they drive the in-memory
  // fixture above so the surface is exercisable without Tauri.
  browserCloneState: async (sessionId?: string): Promise<BrowserCloneSnapshot> => {
    if (hasBackend() && sessionId) return cloneSnapshotFromWire(await call("clones/clone_state", { sessionId }));
    return structuredClone(mockBrowserClone);
  },
  requestClone: async (
    sessionId: string,
    domain: string,
    browser: CloneBrowserKind,
    signInPath: CloneSignInPath,
  ): Promise<BrowserCloneSnapshot> => {
    if (browser === "safari") signInPath = "sign_in_inside";
    if (hasBackend()) return cloneSnapshotFromWire(await call("clones/request_clone", { sessionId, domain, browser, signInPath }));
    mockBrowserClone = {
      status: signInPath === "import" ? "acting" : "waiting_for_you",
      cloneId: "mock-clone-1", domain, signInPath,
      waitingReason: signInPath === "import" ? null : "Sign in and finish two-factor, then hand the clone back.",
      expiresAt: new Date(Date.now() + mockCloneSettings.ttlMinutes * 60_000).toISOString(),
      screenshot: mockCloneFrame(domain), screenshotRedactedRegions: 2, pendingRequest: null, pendingApproval: null,
    };
    return structuredClone(mockBrowserClone);
  },
  // The person's input into a clone they have taken over (click, scroll, typing,
  // a login key). Coordinates are a fraction of the viewport.
  cloneInput: async (sessionId: string, input: CloneInputEvent): Promise<void> => {
    if (hasBackend()) { await call("clones/clone_input", { sessionId, input }); return; }
  },
  takeoverBrowserClone: async (sessionId?: string): Promise<void> => {
    if (hasBackend() && sessionId) { await call("clones/takeover_clone", { sessionId }); return; }
    if (mockBrowserClone.status === "acting" || mockBrowserClone.status === "waiting_for_you") mockBrowserClone = { ...mockBrowserClone, status: "taken_over", waitingReason: null };
  },
  handBackBrowserClone: async (sessionId?: string): Promise<void> => {
    if (hasBackend() && sessionId) { await call("clones/hand_back_clone", { sessionId }); return; }
    if (mockBrowserClone.status === "taken_over") mockBrowserClone = { ...mockBrowserClone, status: "acting" };
  },
  destroyBrowserClone: async (sessionId?: string): Promise<void> => {
    if (hasBackend() && sessionId) { await call("clones/destroy_clone", { sessionId }); return; }
    if (mockBrowserClone.cloneId) mockBrowserClone = noClone("destroyed");
  },
  resolveBrowserCloneApproval: async (approvalId: string, allow: boolean): Promise<void> => {
    if (hasBackend()) throw cloneUnavailable();
    if (mockBrowserClone.pendingApproval?.id === approvalId) mockBrowserClone = { ...mockBrowserClone, pendingApproval: null, status: allow ? "acting" : "waiting_for_you" };
  },
  cloneRequests: async (): Promise<import("./protocol/generated/protocol").CloneRequest[]> => hasBackend() ? call("clones/clone_requests") : [],
  // API keys the agent uses through Bridge without reading them. Nothing here
  // ever returns a value; the mock keeps names and sites only.
  listApiKeys: async (): Promise<ApiKeysSnapshot> => hasBackend() ? call("keys/list_api_keys") : mockApiKeysSnapshot(),
  saveApiKey: async (params: SaveApiKeyParams): Promise<ApiKeysSnapshot> => {
    if (hasBackend()) return call("keys/save_api_key", params);
    const existing = mockApiKeys.saved.find(key => key.name === params.name);
    const fromChat = params.fromReference ? mockApiKeys.chat.find(key => key.reference === params.fromReference) : undefined;
    if (!params.value && !fromChat && !existing) throw new Error(`There is no saved key named ${params.name}. Paste its value to add it.`);
    const kind = fromChat?.kind ?? (params.value ? guessKeyKind(params.value) : existing?.kind) ?? "custom";
    mockApiKeys.saved = [...mockApiKeys.saved.filter(key => key.name !== params.name), { name: params.name, kind, hosts: params.hosts, needsValue: params.value ? false : existing?.needsValue ?? false }].sort((a, b) => a.name.localeCompare(b.name));
    if (fromChat) fromChat.savedAs = params.name;
    return mockApiKeysSnapshot();
  },
  forgetApiKey: async (reference: string): Promise<ApiKeysSnapshot> => {
    if (hasBackend()) return call("keys/forget_api_key", { reference });
    mockApiKeys.saved = mockApiKeys.saved.filter(key => key.name !== reference);
    mockApiKeys.chat = mockApiKeys.chat.filter(key => key.reference !== reference).map(key => key.savedAs === reference ? { ...key, savedAs: undefined } : key);
    return mockApiKeysSnapshot();
  },
  readCloneSettings: async (): Promise<CloneSettingsSnapshot> => hasBackend() ? call("clones/read_clone_settings") : { connected: true, settings: { ...mockCloneSettings } },
  writeCloneSettings: async (settings: CloneSettings): Promise<CloneSettingsSnapshot> => {
    if (hasBackend()) return call("clones/write_clone_settings", { settings });
    mockCloneSettings = { ...settings, defaultSignInPath: settings.defaultBrowser === "safari" ? "sign_in_inside" : settings.defaultSignInPath };
    return { connected: true, settings: { ...mockCloneSettings } };
  },
  // The person answers an agent's clone request. Allow builds the clone and lets
  // the agent act; deny drops it.
  resolveCloneRequest: async (sessionId: string, allow: boolean, requestId: string, settings: CloneSettings): Promise<BrowserCloneSnapshot> => {
    if (settings.defaultBrowser === "safari") settings = { ...settings, defaultSignInPath: "sign_in_inside" };
    if (hasBackend()) return cloneSnapshotFromWire(await call("clones/resolve_clone_request", { sessionId, allow, requestId, browser: settings.defaultBrowser ?? "chrome", signInPath: settings.defaultSignInPath, ttlMinutes: settings.ttlMinutes, agentVision: settings.agentVision ?? true }));
    if (allow) {
      const domain = mockBrowserClone.pendingRequest ?? mockBrowserClone.domain ?? "example.com";
      mockBrowserClone = {
        status: settings.defaultSignInPath === "import" ? "acting" : "waiting_for_you", cloneId: "mock-clone-1", domain, signInPath: settings.defaultSignInPath, pendingRequest: null,
        waitingReason: null, expiresAt: new Date(Date.now() + settings.ttlMinutes * 60_000).toISOString(),
        screenshot: mockCloneFrame(domain), screenshotRedactedRegions: 0, pendingApproval: null, agentVision: settings.agentVision ?? true,
      };
    } else {
      mockBrowserClone = noClone();
    }
    return structuredClone(mockBrowserClone);
  },
  skillCatalog: (): Promise<SkillCatalog> => hasBackend() ? call("skills/skill_catalog") as Promise<SkillCatalog> : Promise.resolve(structuredClone(mockSkills)),
  skillSuggestions: (query: string, provider: SkillProvider): Promise<CapabilitySuggestion[]> => hasBackend() ? call("skills/skill_suggestions", { query, provider }) as Promise<CapabilitySuggestion[]> : Promise.resolve(mockSkills.community.filter(skill => skill.providerStates.some(state => state.provider === provider && state.installed) && `${skill.name} ${skill.description} ${skill.categories.join(" ")}`.toLowerCase().includes(query.toLowerCase())).map(skill => ({ id: skill.id, name: skill.name, command: skill.slug, relevance: `Matches “${query}”`, source: skill.source, providers: [provider], permissions: skill.permissions, risk: skill.risk, installed: true }))),
  previewSkillChange: async (skillId: string, action: SkillAction, targets: SkillProvider[]): Promise<SkillPreview> => {
    if (hasBackend()) return call("skills/preview_skill_change", { skillId, action, targets }) as Promise<SkillPreview>;
    if (skillId.startsWith("shared:")) return mockPreviewSharedSkillChange(skillId, action, targets);
    const skill = mockSkills.community.find(item => item.id === skillId); if (!skill) throw new Error("Skill not found");
    const confirmationId = crypto.randomUUID(); mockSkillConsents.set(confirmationId, { skillId, action, targets });
    return { confirmationId, expiresAt: new Date(Date.now() + 300_000).toISOString(), action, skill: structuredClone(skill), targets, changes: targets.map(provider => `${action} ${skill.name} for ${provider}`), installer: mockSkills.installer };
  },
  executeSkillChange: async (confirmationId: string): Promise<SkillActionResult[]> => {
    if (hasBackend()) return call("skills/execute_skill_change", { confirmationId }) as Promise<SkillActionResult[]>;
    const shared = mockExecuteSharedSkillChange(confirmationId); if (shared) return shared;
    const consent = mockSkillConsents.get(confirmationId); if (!consent) throw new Error("Confirmation is invalid or already used"); mockSkillConsents.delete(confirmationId);
    const skill = mockSkills.community.find(item => item.id === consent.skillId)!;
    for (const target of consent.targets) { const state = skill.providerStates.find(item => item.provider === target)!; state.installed = consent.action === "install"; state.managed = consent.action === "install"; state.installedRef = consent.action === "install" ? skill.pinnedRef : null; }
    return consent.targets.map(provider => ({ provider, action: consent.action, success: true, message: `${consent.action} completed`, error: null }));
  },
  // Team and organization skills in Bridge Cloud. Installing one goes
  // through previewSkillChange/executeSkillChange with its `shared:` id.
  listSharedSkills: async (ownerId: string): Promise<SharedSkillList> => hasBackend() ? call("skills/list_shared_skills", { ownerId }) : mockListSharedSkills(ownerId),
  previewSharedSkillPublish: async (skillId: string, ownerId: string): Promise<SharedSkillPublishPreview> =>
    hasBackend() ? call("skills/preview_shared_skill_publish", { skillId, ownerId }) : mockPreviewSharedSkillPublish(mockSkills.personal.find(skill => skill.id === skillId), ownerId),
  publishSharedSkill: async (confirmationId: string): Promise<SharedSkill> => hasBackend() ? call("skills/publish_shared_skill", { confirmationId }) : mockPublishSharedSkill(confirmationId),
  removeSharedSkill: async (ownerId: string, recordId: string): Promise<SharedSkillList> => hasBackend() ? call("skills/remove_shared_skill", { ownerId, recordId }) : mockRemoveSharedSkill(ownerId, recordId),
  automationCatalog: (): Promise<AutomationCatalog> => hasBackend() ? call("automations/automation_catalog") as Promise<AutomationCatalog> : Promise.resolve(structuredClone(mockAutomations)),
  // Workflows: repeatable jobs on the user's own harness. Validation, approval
  // and widening are Rust's; the mock mirrors only what the screens rely on.
  listWorkflows: async (): Promise<WorkflowList> => {
    if (hasBackend()) return call("workflows/list_workflows");
    return mockWorkflowApi.list();
  },
  getWorkflow: async (workflowId: string): Promise<WorkflowSnapshot> => {
    if (hasBackend()) return call("workflows/get_workflow", { workflowId });
    return { workflow: structuredClone(mockRequireWorkflow(workflowId)) };
  },
  saveWorkflow: async (workflowId: string | null, definition: WorkflowDefinition): Promise<SaveWorkflowResult> => {
    if (hasBackend()) return call("workflows/save_workflow", { workflowId, definition });
    return mockWorkflowApi.save(workflowId, definition);
  },
  approveWorkflow: async (workflowId: string, revisionId: string): Promise<WorkflowSnapshot> => {
    if (hasBackend()) return call("workflows/approve_workflow", { workflowId, revisionId });
    return mockWorkflowApi.approve(workflowId, revisionId);
  },
  deleteWorkflow: async (workflowId: string): Promise<void> => {
    if (hasBackend()) { await call("workflows/delete_workflow", { workflowId }); return; }
    mockWorkflowApi.remove(workflowId);
  },
  setWorkflowEnabled: async (workflowId: string, enabled: boolean): Promise<WorkflowSnapshot> => {
    if (hasBackend()) return call("workflows/set_workflow_enabled", { workflowId, enabled });
    return mockWorkflowApi.setEnabled(workflowId, enabled);
  },
  // Share one of the person's own, project-free workflows with a team. The
  // team gets the definition only: no "always allow" grants, no approvals.
  shareWorkflow: async (workflowId: string, teamOwnerId: string): Promise<ShareWorkflowResult> => {
    if (hasBackend()) return call("workflows/share_workflow", { workflowId, teamOwnerId });
    return mockShareWorkflow(workflowId, teamOwnerId);
  },
  // "Copy to personal": a new personal workflow from a (shared) workflow's
  // current definition, approved by nobody.
  copyWorkflowToPersonal: async (workflowId: string): Promise<SaveWorkflowResult> => {
    if (hasBackend()) return call("workflows/copy_workflow_to_personal", { workflowId });
    const source = (await bridgeApi.getWorkflow(workflowId)).workflow;
    return bridgeApi.saveWorkflow(null, source.definition);
  },
  // Take back one of the current person's "always allow" grants on a workflow.
  revokeAlwaysAllow: async (workflowId: string, toolIdentity: string): Promise<WorkflowSnapshot> => {
    if (hasBackend()) return call("workflows/revoke_always_allow", { workflowId, toolIdentity });
    return mockWorkflowApi.revokeAlwaysAllow(workflowId, toolIdentity);
  },
  workflowOptions: async (): Promise<WorkflowOptions> => {
    if (hasBackend()) return call("workflows/workflow_options");
    return structuredClone(mockWorkflowOptions);
  },
  // Run now. `requestId` makes a double click one run. A dry run may be
  // tried on a past event from `previewWorkflowTrigger`.
  runWorkflow: async (workflowId: string, requestId: string, dryRun = false, event: WorkflowEventSample | null = null): Promise<RunWorkflowResult> => {
    if (hasBackend()) return call("workflows/run_workflow", event ? { workflowId, requestId, dryRun, event } : { workflowId, requestId, dryRun });
    return mockWorkflowApi.run(workflowId, requestId, dryRun);
  },
  // What an event trigger would have done in the last week.
  previewWorkflowTrigger: async (trigger: WorkflowTrigger): Promise<WorkflowTriggerPreview> => {
    if (hasBackend()) return call("workflows/preview_workflow_trigger", { trigger });
    return mockTriggerPreview(trigger);
  },
  listWorkflowTemplates: async (): Promise<WorkflowTemplateList> => {
    if (hasBackend()) return call("workflows/list_workflow_templates");
    return { templates: mockTemplates() };
  },
  // Ask Claude afresh which connectors it has, for the editor's Refresh.
  refreshWorkflowConnectors: async (): Promise<WorkflowOptions> => {
    if (hasBackend()) return call("workflows/refresh_workflow_connectors");
    return structuredClone(mockWorkflowOptions);
  },
  cancelWorkflowRun: async (runId: string): Promise<WorkflowRunSnapshot> => {
    if (hasBackend()) return call("workflows/cancel_workflow_run", { runId });
    const run = mockWorkflowRuns.find(candidate => candidate.id === runId);
    if (!run) throw new Error(`workflow run ${runId} does not exist`);
    throw new Error(`workflow run ${runId} already finished`);
  },
  listWorkflowRuns: async (query: { workflowId?: string | null; unreadOnly?: boolean; limit: number }): Promise<WorkflowRunList> => {
    if (hasBackend()) return call("workflows/list_workflow_runs", { workflowId: query.workflowId ?? null, unreadOnly: query.unreadOnly ?? false, limit: query.limit });
    return mockWorkflowApi.runs(query.workflowId ?? null, query.unreadOnly ?? false, query.limit);
  },
  readWorkflowSettings: async (): Promise<WorkflowSettingsSnapshot> => {
    if (hasBackend()) return call("workflows/read_workflow_settings");
    return structuredClone(mockWorkflowSettings);
  },
  writeWorkflowSettings: async (settings: WorkflowSettings): Promise<WorkflowSettingsSnapshot> => {
    if (hasBackend()) return call("workflows/write_workflow_settings", { settings });
    if (settings.quotaReservePercent < 0 || settings.quotaReservePercent > 90) throw new Error("The quota reserve is between 0 and 90 percent");
    if ((settings.maxConcurrentRuns ?? 2) < 1 || (settings.maxConcurrentRuns ?? 2) > 5) throw new Error("Between 1 and 5 workflows can run at once");
    mockWorkflowSettings = { configured: true, settings: { ...settings } };
    return structuredClone(mockWorkflowSettings);
  },
  // Draft a workflow from a sentence: a tool-less model turn, then Rust's own
  // rules decide what survives. Nothing is saved.
  draftWorkflowFromText: async (text: string, projectId: string | null = null): Promise<WorkflowDraftResult> => {
    if (hasBackend()) return call("workflows/draft_workflow_from_text", { text, projectId });
    const definition = structuredClone(mockWorkflowDefinition);
    definition.name = text.split(/\s+/).slice(0, 6).join(" ");
    definition.steps[0].instructions = text;
    definition.trigger = { kind: "manual" };
    definition.grants = [];
    definition.expectedResult = "";
    return { draft: { definition, notes: ["Drafting needs the desktop app, so this is your sentence as written. Fill in the rest below."] } };
  },
  // Draft from an n8n or Zapier export: Rust translates it without a model
  // and without reading its credentials. Nothing is saved.
  draftWorkflowFromImport: async (content: string, projectId: string | null = null): Promise<WorkflowImportResult> => {
    if (new TextEncoder().encode(content).length > MAX_WORKFLOW_IMPORT_BYTES) {
      throw new Error(WORKFLOW_IMPORT_TOO_LARGE);
    }
    if (hasBackend()) return call("workflows/draft_workflow_from_import", { content, projectId });
    return mockWorkflowImport(content, projectId);
  },
  // Draft from a chat: its first request, its agent, and the servers it used.
  draftWorkflowFromSession: async (sessionId: string): Promise<WorkflowDraftResult> => {
    if (hasBackend()) return call("workflows/draft_workflow_from_session", { sessionId });
    const session = mockState.sessions.find(candidate => candidate.id === sessionId);
    if (!session) throw new Error(`chat ${sessionId} does not exist`);
    const definition = structuredClone(mockWorkflowDefinition);
    definition.name = session.title?.trim() || session.label;
    definition.trigger = { kind: "manual" };
    definition.grants = [];
    return { draft: { definition, notes: [`Made from the chat "${definition.name}". Check the instructions read as a standing job, then set when it runs.`] } };
  },
  // "Always allow for this workflow" on a run's pending card: answers the card
  // and records the tool as this person's grant. No revision, no approval.
  alwaysAllowWorkflowTool: async (workflowId: string, sessionId: string, eventId: number, toolIdentity: string): Promise<AlwaysAllowToolResult> => {
    if (hasBackend()) return call("workflows/always_allow_tool", { workflowId, sessionId, eventId, toolIdentity });
    throw new Error("Approving a workflow run's tool requires the desktop app.");
  },
  markWorkflowRunsRead: async (runIds: string[]): Promise<void> => {
    if (hasBackend()) { await call("workflows/mark_workflow_runs_read", { runIds }); return; }
    const changed = mockWorkflowRuns.filter(run => run.unread && runIds.includes(run.id)).map(run => ({ ...run, unread: false }));
    mockWorkflowRuns = mockWorkflowRuns.map(run => changed.find(candidate => candidate.id === run.id) ?? run);
    changed.forEach(run => mockWorkflowRunListeners.forEach(listener => listener({ run: structuredClone(run) })));
  },
  onWorkflowRunChanged: (handler: (payload: { run: WorkflowRun }) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<{ run: WorkflowRun }>("workflows/run_changed", handler);
    mockWorkflowRunListeners.add(handler);
    return Promise.resolve(() => { mockWorkflowRunListeners.delete(handler); });
  },
  onWorkflowsChanged: (handler: (payload: { workflowId: string }) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<{ workflowId: string }>("workflows/changed", handler);
    return Promise.resolve(() => {});
  },
  saveAutomation: async (draft: SaveAutomationParams): Promise<AutomationSaveResult> => {
    if (hasBackend()) return call("automations/save_automation", draft) as Promise<AutomationSaveResult>;
    if (draft.provider !== "claude") throw new Error(`${draft.provider} does not expose native automation saving`);
    const existing = draft.id ? mockAutomations.automations.find(item => item.provider === draft.provider && item.id === draft.id) : undefined;
    if (draft.id && !existing) throw new Error(`No Claude Code scheduled task with id ${draft.id}`);
    const id = existing?.id ?? crypto.randomUUID();
    if (existing) {
      existing.name = draft.prompt.split(/[.;:\n]/)[0].trim(); existing.prompt = draft.prompt;
      existing.schedule = { kind: "cron", expression: draft.scheduleExpression, human: draft.scheduleExpression };
      existing.recurring = draft.recurring;
    } else {
      mockAutomations.automations.unshift({
        id, provider: "claude", name: draft.prompt.split(/[.;:\n]/)[0].trim(), prompt: draft.prompt,
        schedule: { kind: "cron", expression: draft.scheduleExpression, human: draft.scheduleExpression }, status: "active", recurring: draft.recurring,
        createdAt: Date.now(), nextRunAt: null, lastRunAt: null, cwds: [], model: null, effort: null, runs: [],
      });
    }
    return { provider: "claude", id, created: !existing, message: existing ? "Updated in Claude Code's schedule file" : "Created in Claude Code's schedule file" };
  },
  executeAutomationAction: async (provider: AutomationProvider, id: string, action: AutomationAction): Promise<AutomationActionResult> => {
    if (hasBackend()) return call("automations/execute_automation_action", { provider, id, action }) as Promise<AutomationActionResult>;
    const state = mockAutomations.providers.find(item => item.provider === provider);
    if (!state?.capabilities.includes(action)) throw new Error(`${provider} does not expose native automation ${action} support`);
    const automation = mockAutomations.automations.find(item => item.provider === provider && item.id === id);
    if (!automation) throw new Error(`No ${provider} automation with id ${id}`);
    if (action === "delete") mockAutomations.automations = mockAutomations.automations.filter(item => item !== automation);
    else automation.status = action === "pause" ? "paused" : "active";
    return { provider, id, action, success: true, message: `${action} completed` };
  },
  marketplaceCatalog: (): Promise<MarketplaceCatalog> => hasBackend() ? call("marketplace/marketplace_catalog") as Promise<MarketplaceCatalog> : Promise.resolve(structuredClone(mockMarketplace)),
  marketplaceAppAuthStates: (): Promise<MarketplaceAppAuthState[]> => {
    if (hasBackend()) return call("marketplace/marketplace_app_auth_states") as Promise<MarketplaceAppAuthState[]>;
    const variant = mockMarketplace.providers.find(item => item.provider === "codex")?.variants.find(item => item.appConnectorIds.includes("connector_vercel"));
    const authenticationState = variant?.authenticationState === "connected" ? "connected" : "required";
    return Promise.resolve([
      { provider: "codex", connectorId: "connector_vercel", displayName: null, nativeConnector: false, authenticationState },
      { provider: "claude", connectorId: "plugin:vercel:vercel", displayName: null, nativeConnector: false, authenticationState: "required" },
      { provider: "claude", connectorId: "claude.ai Notion", displayName: "Notion", nativeConnector: true, authenticationState: "connected" },
    ]);
  },
  marketplaceAction: async (provider: MarketplaceProvider, pluginId: string, marketplace: string | null, action: MarketplaceAction): Promise<MarketplaceActionResult> => {
    if (hasBackend()) return call("marketplace/marketplace_action", { provider, pluginId, marketplace, action }) as Promise<MarketplaceActionResult>;
    const entry = mockMarketplace.providers.find(item => item.provider === provider)?.variants.find(item => item.pluginId === pluginId);
    if (!entry) throw new Error(`${provider} plugin not found`);
    if (action === "install") entry.installed = true;
    if (action === "enable") entry.enabled = true;
    if (action === "disable") entry.enabled = false;
    if (action === "uninstall") { entry.installed = false; entry.enabled = false; entry.authenticationState = "unknown"; }
    if (action === "authenticate") entry.authenticationState = "connected";
    return { provider, pluginId, action, success: true, message: `${action} completed`, error: null };
  },
  // ── agents: the managed runtime lifecycle ─────────────────────────────────
  //
  // Thin pass-throughs. Every question the UI asks — which copy would launch, is
  // it Bridge's to remove — is answered by a field in these responses, so no
  // ownership logic is reimplemented here.
  listManagedAgents: (): Promise<ManagedAgentList> =>
    hasBackend() ? call("agents/list_managed_agents") : Promise.resolve(structuredClone(mockManagedAgents)),
  inspectManagedAgent: (agentId: string): Promise<ManagedAgentInspection> => {
    if (hasBackend()) return call("agents/inspect_managed_agent", { agentId });
    const status = mockManagedAgents.agents.find(agent => agent.agentId === agentId);
    // Reject rather than substituting another agent: silently answering about the
    // wrong runtime is the kind of mock that hides a real bug.
    if (!status) return Promise.reject(new Error(`${agentId} is not a built-in agent`));
    return Promise.resolve({ status: structuredClone(status), receipt: null, externalRuntime: null });
  },
  installManagedAgent: (agentId: string): Promise<ManagedAgentOperationResult> =>
    hasBackend() ? call("agents/install_managed_agent", { agentId }) : mockManagedOperation(agentId, "install"),
  repairManagedAgent: (agentId: string): Promise<ManagedAgentOperationResult> =>
    hasBackend() ? call("agents/repair_managed_agent", { agentId }) : mockManagedOperation(agentId, "repair"),
  uninstallManagedAgent: (agentId: string): Promise<ManagedAgentOperationResult> =>
    hasBackend() ? call("agents/uninstall_managed_agent", { agentId }) : mockManagedOperation(agentId, "uninstall"),

  // ── agents: the ACP Registry ───────────────────────────────────────────────
  //
  // Every snapshot also teaches the app the logos and names of installed
  // registry agents, so a chat on one draws its mark everywhere.
  acpRegistry: (): Promise<AcpRegistrySnapshot> =>
    remembered(hasBackend() ? call("agents/acp_registry") : Promise.resolve(structuredClone(mockRegistry))),
  refreshAcpRegistry: (): Promise<AcpRegistrySnapshot> =>
    remembered(hasBackend() ? call("agents/refresh_acp_registry") : Promise.resolve(structuredClone(mockRegistry))),
  installAcpAgent: (agentId: string): Promise<AcpRegistrySnapshot> =>
    remembered(hasBackend() ? call("agents/install_acp_agent", { agentId }) : mockRegistryInstall(agentId)),
  uninstallAcpAgent: (agentId: string): Promise<AcpRegistrySnapshot> =>
    remembered(hasBackend() ? call("agents/uninstall_acp_agent", { agentId }) : mockRegistryUninstall(agentId)),
  authenticateAcpAgent: (agentId: string, methodId: string): Promise<AcpRegistrySnapshot> =>
    remembered(hasBackend() ? call("agents/authenticate_acp_agent", { agentId, methodId }) : Promise.resolve(structuredClone(mockRegistry))),

  health: (): Promise<Health> => hasBackend() ? call("health/health") : Promise.resolve(structuredClone(mockHealth)),
  refreshModelCatalogs: (): Promise<Health> => hasBackend() ? call("health/refresh_model_catalogs") : Promise.resolve(structuredClone(mockHealth)),
  prepareAgentSetup: (agentId: string): Promise<AdapterDescriptor> => {
    if (hasBackend()) return call("health/prepare_agent_setup", { agentId });
    const adapter = mockHealth.adapters.find(item => item.id === agentId);
    return adapter ? Promise.resolve(structuredClone(adapter)) : Promise.reject(new Error(`Unknown coding agent: ${agentId}`));
  },
  // The app's own read: no background runs (connector polls, suggestions,
  // briefings, workflows). `state/get_state` still answers other clients with them.
  state: (): Promise<BridgeState> => hasBackend() ? readAppState() : Promise.resolve(snapshot()),
  /** Fetch one session by id on demand, including background runs omitted from `state()`. */
  getSession: (sessionId: string): Promise<WireSession | null> => hasBackend()
    ? call("sessions/get_session", { sessionId }).then(result => result.session ?? null)
    : Promise.resolve(structuredClone(mockState.sessions.find(item => item.id === sessionId) ?? null)),
  /** Page through sessions newest-first, optionally narrowed to one `kind`. */
  listSessions: (params: ListSessionsParams = {}): Promise<ListSessionsResult> => {
    if (hasBackend()) return call("sessions/list_sessions", params);
    const filtered = [...mockState.sessions]
      .reverse()
      .filter(item => !params.kind || item.kind === params.kind);
    const offset = params.cursor ? Number(params.cursor) : 0;
    const limit = Math.max(1, Math.min(200, params.limit ?? 50));
    const page = filtered.slice(offset, offset + limit);
    const nextCursor = offset + page.length < filtered.length ? String(offset + page.length) : null;
    return Promise.resolve({
      sessions: structuredClone(page),
      total: filtered.length,
      ...(nextCursor ? { nextCursor } : {}),
    });
  },
  modelSetup: (): Promise<ModelSetupState> => hasBackend() ? call("models/get_model_setup") as Promise<ModelSetupState> : Promise.resolve(structuredClone(mockModelSetup)),
  recommendedModelProfiles: (): Promise<ModelProfileDraft[]> => hasBackend() ? call("models/recommended_model_profiles") : Promise.resolve(recommendedProfileDrafts(mockHealth.adapters)),
  saveModelProfiles: (profiles: ModelProfileDraft[]): Promise<ModelSetupState> => hasBackend() ? call("models/save_model_profiles", { profiles }) as Promise<ModelSetupState> : Promise.resolve(saveMockProfiles(profiles)),
  resetModelProfiles: (): Promise<ModelSetupState> => hasBackend() ? call("models/reset_model_profiles") as Promise<ModelSetupState> : Promise.resolve(saveMockProfiles(recommendedProfileDrafts(mockHealth.adapters))),
  // Token and cost usage. One summary per window; the screen never polls.
  usageSummary: (params: SummaryParams): Promise<UsageSummaryResult> =>
    hasBackend() ? call("usage/summary", params) : Promise.resolve(mockUsageSummary(params)),
  // The Insights tab. Blocking while a harness turn runs; the stored report
  // comes back at once when `refresh` is false.
  usageInsights: (params: InsightsParams): Promise<UsageInsightsResult> =>
    hasBackend() ? call("usage/insights", params) : new Promise(resolve => setTimeout(() => resolve(mockUsageInsights(params)), params.refresh ? 900 : 0)),
  /** Org insights (#1437): one report on a scope's usage, written on this Mac and kept by Bridge Cloud. */
  runOrgInsight: (params: RunOrgInsightParams): Promise<UsageRunOrgInsightResult> =>
    hasBackend() ? call("usage/run_org_insight", params) : mockRunOrgInsight(params),
  listOrgInsights: async (params: ListOrgInsightsParams): Promise<UsageListOrgInsightsResult> =>
    hasBackend() ? call("usage/list_org_insights", params) : mockListOrgInsights(params),
  /** Screen Time: the minutes you were active in this window, and which chat was open in them. Recording one twice stores it once. */
  recordPresence: (params: RecordPresenceParams): Promise<UsageRecordPresenceResult> => {
    if (hasBackend()) return call("usage/record_presence", params);
    const before = mockPresenceMinutes.size;
    for (const minute of params.minutes) mockPresenceMinutes.add(minute);
    return Promise.resolve({ recorded: mockPresenceMinutes.size - before });
  },
  /** Screen Time: your time and agent time per local day, the all-time totals, and the range by project, pull request, hour and harness. */
  screenTime: (params: ScreenTimeParams): Promise<UsageScreenTimeResult> =>
    hasBackend() ? call("usage/screen_time", params) : Promise.resolve(mockScreenTime(params)),
  listUsagePriceOverrides: (): Promise<UsagePriceOverride[]> =>
    hasBackend() ? call("usage/list_price_overrides") : Promise.resolve(structuredClone(mockPriceOverrides)),
  setUsagePriceOverride: (params: SetPriceOverrideParams): Promise<UsagePriceOverride[]> => {
    if (hasBackend()) return call("usage/set_price_override", params);
    const override: UsagePriceOverride = { model: params.model, inputMicrousdPerMtok: params.inputMicrousdPerMtok, outputMicrousdPerMtok: params.outputMicrousdPerMtok, cacheReadMicrousdPerMtok: params.cacheReadMicrousdPerMtok ?? null, cacheWriteMicrousdPerMtok: params.cacheWriteMicrousdPerMtok ?? null, updatedAt: new Date().toISOString() };
    mockPriceOverrides = [...mockPriceOverrides.filter(item => item.model !== params.model), override].sort((a, b) => a.model.localeCompare(b.model));
    return Promise.resolve(structuredClone(mockPriceOverrides));
  },
  clearUsagePriceOverride: (model: string): Promise<UsagePriceOverride[]> => {
    if (hasBackend()) return call("usage/clear_price_override", { model });
    mockPriceOverrides = mockPriceOverrides.filter(item => item.model !== model);
    return Promise.resolve(structuredClone(mockPriceOverrides));
  },
  refreshUsageRates: (): Promise<UsagePricingStatus> =>
    hasBackend() ? call("usage/refresh_rates") : Promise.resolve({ ...mockUsagePricing, status: "refreshed", fetchedAt: new Date().toISOString(), overrides: mockPriceOverrides.length }),
  listUsageHistorySources: (): Promise<UsageHistorySource[]> =>
    hasBackend() ? call("usage/list_history_sources") : Promise.resolve(structuredClone(mockHistorySources)),
  scanUsageHistory: (params: ScanHistoryParams = {}): Promise<ScanHistoryResult> => {
    if (hasBackend()) return call("usage/scan_history", params);
    const scanned = mockHistorySources.filter(source => !params.sourceIds || params.sourceIds.includes(source.id));
    for (const source of scanned) {
      if (source.capability !== "supported") continue;
      source.coverageState = "complete";
      source.coverageReason = null;
      source.lastSuccessfulScanAt = new Date().toISOString();
    }
    return Promise.resolve({
      durationMs: 840,
      recordsImported: scanned.some(source => source.agent === "codex") ? 122 : 0,
      recordsSkipped: 0,
      sources: scanned.map(source => ({ sourceId: source.id, agent: source.agent, provider: source.provider, capability: source.capability, location: source.location, coverage: source.coverageState, recordsImported: source.agent === "codex" ? 122 : 0, recordsSkipped: 0, nextCursor: null, warning: source.capability === "unsupported" ? source.coverageReason : null })),
    });
  },
  // ── meter: the CodexBar-style menu-bar companion ──────────────────────────
  //
  // Live windows ride the existing account-usage channel; these two calls only
  // fetch the static provider registry and trigger a refresh. Pace math lives
  // in `src/meter.ts`, ported from the same CodexBar sources as the Rust core.
  getMeterSnapshot: (): Promise<MeterRegistry> =>
    hasBackend() ? call("meter/get_meter_snapshot") : Promise.resolve(structuredClone(mockMeterRegistry)),
  // Raising the main window is the shell's job, not the webview's. Going
  // through `@tauri-apps/api/window` made this an ACL-gated IPC call that the
  // capability file never granted, so every caller got `window.show not
  // allowed` at the click. It also could not work from the meter panel, whose
  // `getCurrentWindow()` is the panel, not `main`. The shell owns the handle
  // and shows it natively, which needs no permission and targets the right
  // window — same channel pattern as `notifyLayoutFullscreen`.
  revealMainWindow: async (): Promise<void> => {
    if (!isTauri()) return;
    const { emit } = await import("@tauri-apps/api/event");
    await emit("bridge-reveal-main");
  },
  refreshMeter: (): Promise<void> => {
    if (hasBackend()) return call("meter/refresh_meter").then(() => undefined);
    return Promise.resolve();
  },
  getMenuBarSettings: (): Promise<MenuBarSettings> => hasBackend()
    ? call("menu_bar/get_menu_bar_settings") : Promise.resolve(structuredClone(mockMenuBarSettings)),
  saveMenuBarSettings: async (settings: MenuBarSettings): Promise<MenuBarSettings> => {
    if (!hasBackend()) { mockMenuBarSettings = structuredClone(settings); return structuredClone(settings); }
    const saved = await call("menu_bar/save_menu_bar_settings", { settings });
    // Persistence already succeeded. A missed presentation hint must not
    // misreport the save; the native host also re-reads preferences on its tick.
    await shellEmit("bridge-menu-bar-settings-changed");
    return saved;
  },
  getProviderUsageOverviews: (): Promise<ProviderUsageOverviews | null> => hasBackend()
    ? call("usage/get_provider_usage_overviews") : Promise.resolve(mockProviderUsageOverviews()),
  refreshProviderUsageOverviews: async (): Promise<ProviderUsageOverviews | null> => {
    if (!hasBackend()) return mockProviderUsageOverviews();
    const snapshot = await call("usage/refresh_provider_usage_overviews_interactive");
    await shellEmit("bridge-provider-usage-overviews", snapshot);
    await shellEmit("bridge-menu-bar-settings-changed");
    return snapshot;
  },
  redeemProviderUsageReset: async (params: RedeemProviderUsageResetParams): Promise<RedeemProviderUsageResetResult> => {
    if (!hasBackend()) {
      mockResetsRedeemed = true;
      return { outcome: "reset", resetsLeft: 1, cleared: ["session", "weekly"], weeklyResetsAt: Math.floor(Date.now() / 1000) + 7 * 86400, cooldownUntil: null };
    }
    const result = await call("usage/redeem_provider_usage_reset", params);
    if (result.outcome === "reset" || result.outcome === "unconfirmed") {
      const snapshot = await call("usage/get_provider_usage_overviews");
      await Promise.all([
        shellEmit("bridge-provider-usage-overviews", snapshot),
        shellEmit("bridge-menu-bar-settings-changed"),
      ]);
    }
    return result;
  },
  onProviderUsageOverviews: (handler: (snapshot: ProviderUsageOverviews) => void): Promise<UnlistenFn> =>
    hasBackend() ? shellListen<ProviderUsageOverviews>("bridge-provider-usage-overviews", handler) : Promise.resolve(() => undefined),
  connectMenuBarOpenCode: async (): Promise<void> => {
    if (!isTauri()) throw new Error("Open Bridge desktop to connect OpenCode.");
    const { emit } = await import("@tauri-apps/api/event");
    await emit("bridge-menu-bar-connect-opencode");
  },
  onMenuBarConnection: (handler: (message: string) => void): Promise<UnlistenFn> => isTauri()
    ? listen<string>("bridge-menu-bar-connection", event => handler(event.payload)) : Promise.resolve(() => undefined),
  onMenuBarSettingsChanged: (handler: () => void): Promise<UnlistenFn> =>
    hasBackend() ? shellListen("bridge-menu-bar-settings-changed", () => handler()) : Promise.resolve(() => undefined),
  getUsageOverview: (): Promise<UsageOverviewSnapshot | null> => hasBackend()
    ? call("usage/get_usage_overview") : Promise.resolve(null),
  refreshUsageOverview: async (): Promise<UsageOverviewSnapshot | null> => {
    if (!hasBackend()) return null;
    const snapshot = await call("usage/refresh_usage_overview");
    await Promise.all([
      shellEmit("bridge-usage-overview", snapshot),
      shellEmit("bridge-menu-bar-settings-changed"),
    ]);
    return snapshot;
  },
  onUsageOverview: (handler: (snapshot: UsageOverviewSnapshot) => void): Promise<UnlistenFn> =>
    hasBackend() ? shellListen<UsageOverviewSnapshot>("bridge-usage-overview", handler) : Promise.resolve(() => undefined),
  onMenuBarSettings: (handler: () => void): Promise<UnlistenFn> => isTauri()
    ? listen("bridge-menu-bar-settings", handler) : Promise.resolve(() => undefined),
  // Opening and closing the meter is window work, so the shell does it. Same
  // channel pattern as `revealMainWindow`: the panel is positioned against the
  // status item's rect, which only the tray handler knows.
  openMeterPanel: async (): Promise<void> => {
    if (!isTauri()) return;
    const { emit } = await import("@tauri-apps/api/event");
    await emit("bridge-meter-panel", "toggle");
  },
  hideMeterPanel: async (): Promise<void> => {
    if (!isTauri()) return;
    const { emit } = await import("@tauri-apps/api/event");
    await emit("bridge-meter-panel", "hide");
  },
  // The desktop shell owns this channel (native tray menu/left-click), not the
  // protocol — same exemption as MENU_COMMAND_EVENT in api.boundary.test.ts.
  onMeterTray: (handler: (action: "refresh") => void): Promise<UnlistenFn> => {
    if (!isTauri()) return Promise.resolve(() => undefined);
    return listen<string>("bridge-meter-tray", event => {
      if (event.payload === "refresh") handler(event.payload);
    });
  },
  // The composer's inline typeahead. Off by default; `configured: false` is a
  // fresh install reading defaults, same distinction Work's settings make.
  getSuggestionSettings: (): Promise<SuggestionSettingsSnapshot> =>
    hasBackend() ? call("models/get_suggestion_settings") : Promise.resolve(structuredClone(mockSuggestionSettings)),
  // Validation is Rust's; this surface may pre-empt an obvious mistake, but a
  // payload that bypasses it is refused server-side by the same rules.
  saveSuggestionSettings: (settings: SuggestionSettings): Promise<SuggestionSettingsSnapshot> => {
    if (hasBackend()) return call("models/save_suggestion_settings", { settings });
    mockSuggestionSettings = { configured: true, settings: structuredClone(settings) };
    return Promise.resolve(structuredClone(mockSuggestionSettings));
  },
  // Bridge Everywhere. The settings, dashboard, connectors and history are
  // protocol methods; the native layer (Accessibility, the practice field) is
  // the Mac app's own, so a browser tab reports it unsupported.
  getEverywhereSettings: (): Promise<EverywhereSettingsSnapshot> =>
    hasBackend() ? call("everywhere/get_everywhere_settings") : Promise.resolve(mockEverywhereSettings()),
  saveEverywhereSettings: async (settings: EverywhereSettings): Promise<EverywhereSettingsSnapshot> => {
    if (!hasBackend()) return mockSaveEverywhereSettings(settings);
    const saved = await call("everywhere/save_everywhere_settings", { settings });
    // The native layer rereads the settings on this hint. The save already
    // succeeded, so a missed hint must not misreport it.
    await shellEmit("bridge-everywhere-settings-changed");
    return saved;
  },
  /** Everywhere's settings changed outside this window, as when the edge handle pauses it. */
  onEverywhereSettingsChanged: (handler: () => void): Promise<UnlistenFn> =>
    hasBackend() ? shellListen("bridge-everywhere-settings-changed", () => handler()) : Promise.resolve(() => undefined),
  getEverywhereOverview: (): Promise<EverywhereOverview> =>
    hasBackend() ? call("everywhere/get_everywhere_overview") : Promise.resolve(mockEverywhereOverview()),
  listEverywhereConnectors: (refresh = false): Promise<ListEverywhereConnectorsResult> =>
    hasBackend() ? call("everywhere/list_everywhere_connectors", { refresh }) : Promise.resolve(mockEverywhereConnectors()),
  listEverywhereSessions: (query?: string, limit?: number): Promise<ListEverywhereSessionsResult> =>
    hasBackend()
      ? call("everywhere/list_everywhere_sessions", { query: query?.trim() || null, limit: limit ?? null })
      : Promise.resolve(mockEverywhereSessions(query)),
  deleteEverywhereHistory: (scope: EverywhereHistoryScope): Promise<DeleteEverywhereHistoryResult> =>
    hasBackend() ? call("everywhere/delete_everywhere_history", { scope }) : Promise.resolve(mockDeleteEverywhereHistory(scope)),
  everywhereNativeStatus: async (): Promise<EverywhereNativeStatus> => {
    if (isTauri()) return invoke<EverywhereNativeStatus>("everywhere_native_status");
    return hasBackend() ? NATIVE_UNSUPPORTED : mockEverywhereNativeStatus();
  },
  /** Shows macOS's Accessibility prompt, and answers the status after it. */
  requestEverywhereAccess: async (): Promise<EverywhereNativeStatus> => {
    if (isTauri()) return invoke<EverywhereNativeStatus>("request_everywhere_access");
    return hasBackend() ? NATIVE_UNSUPPORTED : mockEverywhereNativeStatus();
  },
  /** Shows macOS's Screen Recording prompt, and answers the status after it. */
  requestEverywhereScreenRecording: async (): Promise<EverywhereNativeStatus> => {
    if (isTauri()) return invoke<EverywhereNativeStatus>("request_everywhere_screen_recording");
    return hasBackend() ? NATIVE_UNSUPPORTED : mockEverywhereNativeStatus();
  },
  /** A window the Mac app captured with both Option keys. Only the desktop app has one. */
  onAppshot: (handler: (event: AppshotEvent) => void): Promise<UnlistenFn> =>
    isTauri() ? listen<AppshotEvent>(APPSHOT_EVENT, event => handler(event.payload)) : Promise.resolve(() => undefined),
  /** A Bridge window with a text field to try Everywhere in. */
  openEverywherePractice: async (): Promise<void> => {
    if (isTauri()) await invoke<null>("open_everywhere_practice");
  },
  // Ask the typeahead engine to continue the composer's current draft. The
  // caller is expected to gate this on the setting being enabled and the
  // draft being non-empty — this call does not re-check either for the mock.
  suggestCompletion: (text: string): Promise<SuggestCompletionResult> => {
    if (hasBackend()) return call("models/suggest_completion", { text });
    const suggestion = text.trim().endsWith("?") || text.length < 3 ? "" : " …";
    return Promise.resolve({ suggestion, usedFallback: false, fallbackReason: null });
  },
  configState: (): Promise<ConfigState> => hasBackend() ? call("config/get_config_state") : Promise.resolve(structuredClone(mockConfigState)),
  saveHarnessConfig: (config: HarnessConfig): Promise<ConfigState> => {
    if (hasBackend()) return call("config/save_harness_config", { config });
    mockConfigState.harnesses = mockConfigState.harnesses.map(item => item.id === config.id ? { ...structuredClone(config), isOverride: true } : item);
    // Like the host: every model picker lists Claude and Codex accounts.
    if (supportsAccounts(config.id)) emitState();
    return Promise.resolve(structuredClone(mockConfigState));
  },
  resetHarnessConfig: (id: HarnessConfig["id"]): Promise<ConfigState> => {
    if (hasBackend()) return call("config/reset_harness_config", { id });
    mockConfigState.harnesses = mockConfigState.harnesses.map(item => item.id === id ? { ...item, enabled: true, defaultModel: null, effort: null, systemPrompt: "", advanced: {}, isOverride: false } : item);
    if (supportsAccounts(id)) emitState();
    return Promise.resolve(structuredClone(mockConfigState));
  },
  refreshOpenCodeCatalog: (directory?: string): Promise<OpenCodeCatalog> => {
    if (hasBackend()) return call("config/refresh_opencode_catalog", { directory: directory || null }) as Promise<OpenCodeCatalog>;
    return Promise.resolve(structuredClone(mockOpenCodeCatalog));
  },
  /** `account` connects the key inside that extra OpenCode account's own
   *  folder and returns its catalog; the user's own catalog is untouched. */
  setOpenCodeProviderApiKey: (providerId: string, apiKey: string, directory?: string, account?: string): Promise<OpenCodeCatalog> => {
    if (hasBackend()) return call("config/set_opencode_provider_api_key", { providerId, apiKey, directory: directory || null, ...(account ? { account } : {}) }) as Promise<OpenCodeCatalog>;
    void apiKey;
    if (account) return Promise.resolve(structuredClone(mockOpenCodeCatalog));
    mockOpenCodeCatalog = { ...mockOpenCodeCatalog, providers: mockOpenCodeCatalog.providers.map(provider => provider.id === providerId ? { ...provider, connected: true } : provider) };
    return Promise.resolve(structuredClone(mockOpenCodeCatalog));
  },
  /** Save an extra account's API key (Cursor). The host keeps it in the macOS
   *  Keychain; it never enters the settings record. */
  setAccountApiKey: (harness: string, account: string, apiKey: string): Promise<ConfigState> => {
    if (hasBackend()) return call("config/set_account_api_key", { harness, account, apiKey });
    const config = mockConfigState.harnesses.find(item => item.id === harness);
    const known = accountsOf(config).some(item => item.id === account);
    if (!known) return Promise.reject(new Error(`The account "${account}" is no longer in Settings.`));
    if (!apiKey.trim()) return Promise.reject(new Error("The API key cannot be empty"));
    return Promise.resolve(structuredClone(mockConfigState));
  },
  /** What every account of an agent shares, and what each has on its own.
   *  The host only reads the disk for this. */
  getSharedCapabilities: (harness: string): Promise<SharedCapabilities> => {
    if (hasBackend()) return call("config/get_shared_capabilities", { harness });
    return Promise.resolve(mockSharedCapabilities(harness));
  },
  /** Add an item only one account has to the set every account shares. */
  adoptSharedCapability: (harness: string, account: string, kind: SharedCapabilityKind, name: string): Promise<SharedCapabilities> => {
    if (hasBackend()) return call("config/adopt_shared_capability", { harness, account, kind, name });
    const view = mockSharedCapabilities(harness);
    const owner = view.accounts.find(item => item.id === account);
    if (!owner) return Promise.reject(new Error(`The account "${account}" is no longer in Settings.`));
    mockAdopted.add(`${harness}:${kind}:${name}`);
    return Promise.resolve(mockSharedCapabilities(harness));
  },
  removeOpenCodeProviderAuth: (providerId: string, directory?: string): Promise<OpenCodeCatalog> => {
    if (hasBackend()) return call("config/remove_opencode_provider_auth", { providerId, directory: directory || null }) as Promise<OpenCodeCatalog>;
    mockOpenCodeCatalog = { ...mockOpenCodeCatalog, providers: mockOpenCodeCatalog.providers.map(provider => provider.id === providerId ? { ...provider, connected: false, models: [] } : provider) };
    return Promise.resolve(structuredClone(mockOpenCodeCatalog));
  },
  saveAgentConfig: (agent: AgentDefinition): Promise<ConfigState> => {
    if (hasBackend()) return call("config/save_agent_config", { agent });
    const value = { ...structuredClone(agent), id: agent.id || `custom-${crypto.randomUUID()}`, isDefault: false, updatedAt: new Date().toISOString() };
    const index = mockConfigState.agents.findIndex(item => item.id === value.id);
    if (index >= 0) mockConfigState.agents[index] = value; else mockConfigState.agents.push(value);
    return Promise.resolve(structuredClone(mockConfigState));
  },
  deleteAgentConfig: (id: string): Promise<ConfigState> => {
    if (hasBackend()) return call("config/delete_agent_config", { id });
    const original = mockConfigState.agents.find(item => item.id === id);
    if (original?.isBuiltIn) mockConfigState.agents = mockConfigState.agents.map(item => item.id === id ? { ...item, systemPrompt: "", enabled: true, model: null } : item);
    else mockConfigState.agents = mockConfigState.agents.filter(item => item.id !== id);
    if (mockConfigState.defaultAgentId === id) mockConfigState.defaultAgentId = "bridge-orchestrator";
    mockConfigState.agents = mockConfigState.agents.map(item => ({ ...item, isDefault: item.id === mockConfigState.defaultAgentId }));
    return Promise.resolve(structuredClone(mockConfigState));
  },
  setDefaultAgent: (id: string): Promise<ConfigState> => {
    if (hasBackend()) return call("config/set_default_agent", { id });
    mockConfigState.defaultAgentId = id;
    mockConfigState.agents = mockConfigState.agents.map(item => ({ ...item, isDefault: item.id === id }));
    return Promise.resolve(structuredClone(mockConfigState));
  },
  savePermissionPolicy: (policy: PermissionPolicy): Promise<ConfigState> => {
    if (hasBackend()) return call("config/save_permission_policy", { policy });
    mockConfigState.permissionPolicy = { ...policy, updatedAt: new Date().toISOString() };
    return Promise.resolve(structuredClone(mockConfigState));
  },
  resetAllConfig: (): Promise<ConfigState> => {
    if (hasBackend()) return call("config/reset_all_config");
    mockConfigState.harnesses = mockConfigState.harnesses.map(item => ({ ...item, enabled: true, defaultModel: null, effort: null, systemPrompt: "", advanced: {}, isOverride: false }));
    mockConfigState.agents = mockConfigState.agents.filter(item => item.isBuiltIn).map(item => ({ ...item, enabled: true, model: null, systemPrompt: "", isDefault: item.id === "bridge-orchestrator" }));
    mockConfigState.defaultAgentId = "bridge-orchestrator";
    // Reset clears every configuration row on the real path, the policy included.
    mockConfigState.permissionPolicy = { autoApproveProviderPermissions: false, workerPromptProposalRoles: [], updatedAt: "" };
    // Prompt-section overrides are configuration rows too: cleared, but their
    // history survives as appended reset revisions.
    mockPromptResetAll();
    mockEarlyCompactionGlobal = MOCK_EARLY_COMPACTION_DEFAULT;
    mockEarlyCompactionOptOuts.clear();
    return Promise.resolve(structuredClone(mockConfigState));
  },
  promptStack: (target: PromptTargetChoice, depth?: number): Promise<PromptStackView> =>
    hasBackend() ? call("config/get_prompt_stack", { target, depth: depth ?? null }) : Promise.resolve(mockPromptStack(target, mockPromptDepth(depth))),
  savePromptSection: (target: PromptTargetChoice, sectionId: string, text: string, depth?: number): Promise<PromptSectionMutationResult> => {
    if (hasBackend()) return call("config/save_prompt_section", { target, sectionId, text, depth: depth ?? null });
    return Promise.resolve().then(() => mockPromptMutation(target, sectionId, mockPromptDepth(depth), { state: "overridden", text }));
  },
  resetPromptSection: (target: PromptTargetChoice, sectionId: string, depth?: number): Promise<PromptSectionMutationResult> => {
    if (hasBackend()) return call("config/reset_prompt_section", { target, sectionId, depth: depth ?? null });
    return Promise.resolve().then(() => mockPromptMutation(target, sectionId, mockPromptDepth(depth), { state: "default" }));
  },
  restorePromptRevision: (target: PromptTargetChoice, sectionId: string, revisionId: number, depth?: number): Promise<PromptSectionMutationResult> => {
    if (hasBackend()) return call("config/restore_prompt_revision", { target, sectionId, revisionId, depth: depth ?? null });
    return Promise.resolve().then(() => {
      const resolved = mockPromptDepth(depth);
      const key = `${target}:${sectionId}`;
      const record = mockPromptSections.get(key);
      const restored = record?.revisions.find(revision => revision.id === revisionId);
      if (!restored) throw new Error(`mock prompt revision ${revisionId} does not belong to ${key}`);
      return mockPromptMutation(target, sectionId, resolved, structuredClone(restored.state), revisionId);
    });
  },
  previewCompiledPrompt: (target: PromptTargetChoice, depth?: number): Promise<CompiledPromptPreviewResult> => {
    if (hasBackend()) return call("config/preview_compiled_prompt", { target, depth: depth ?? null });
    return mockPromptPreview(target, mockPromptDepth(depth));
  },
  learningState: (workspaceId: string): Promise<LearningState> => hasBackend() ? call("learning/get_learning_state", { workspaceId }) as Promise<LearningState> : Promise.resolve(structuredClone(mockLearningState)),
  runLearning: (triggerKind: LocalLearningTriggerKind = "manual", workspaceId: string): Promise<LearningRun> => {
    if (hasBackend()) return call("learning/run_learning", { triggerKind, workspaceId }) as Promise<LearningRun>;
    if (mockLearningState.latestRun) {
      const duplicate = { ...structuredClone(mockLearningState.latestRun), triggerKind, duplicate: true };
      return Promise.resolve(duplicate);
    }
    const createdAt = new Date().toISOString();
    const run: LearningRun = { id: crypto.randomUUID(), jobId: "default", triggerKind, idempotencyKey: "default:0:1", evidenceBoundary: 0, basePolicyVersion: 1, status: "noop", report: { reason: "insufficient evidence: 0/5 outcomes", evidenceBoundary: 0, evidenceCount: 0, basePolicyVersion: 1, candidatePolicyVersion: null, qualityBps: null, averageCostMicrousd: null, averageLatencyMs: null, retryRateBps: null, interventionRateBps: null, averageConfidenceBps: null, costComplete: false, evaluatedSpendMicrousd: 0, evaluatedTokens: 0, evaluationExecution: "not_run", replayPassed: null, promotionStatus: "not_requested", policyDiff: {}, recommendationOnly: true }, candidatePolicyVersion: null, cancellationRequested: false, leaseExpiresAt: null, replayPassed: null, promotionStatus: "not_requested", duplicate: false, createdAt, completedAt: createdAt };
    mockLearningState.latestRun = run;
    return Promise.resolve(structuredClone(run));
  },
  cancelLearningRun: (runId: string): Promise<LearningRun> => {
    if (hasBackend()) return call("learning/cancel_learning_run", { runId }) as Promise<LearningRun>;
    if (!mockLearningState.latestRun || mockLearningState.latestRun.id !== runId) return Promise.reject(new Error("Learning run not found"));
    mockLearningState.latestRun = { ...mockLearningState.latestRun, status: "cancelled", cancellationRequested: true, promotionStatus: "cancelled", completedAt: new Date().toISOString() };
    return Promise.resolve(structuredClone(mockLearningState.latestRun));
  },
  updateLearningSchedule: (schedule: LearningSchedule): Promise<LearningSchedule> => {
    if (hasBackend()) return call("learning/update_learning_schedule", { schedule });
    mockLearningState.schedule = structuredClone(schedule);
    return Promise.resolve(structuredClone(schedule));
  },
  approveLearningRun: (runId: string): Promise<LearningRun> => {
    if (hasBackend()) return call("learning/approve_learning_run", { runId }) as Promise<LearningRun>;
    if (!mockLearningState.latestRun || mockLearningState.latestRun.id !== runId || mockLearningState.latestRun.promotionStatus !== "awaiting_approval") return Promise.reject(new Error("Learning run is not awaiting approval"));
    mockLearningState.activePolicyVersion = mockLearningState.latestRun.candidatePolicyVersion ?? mockLearningState.activePolicyVersion;
    mockLearningState.latestRun = { ...mockLearningState.latestRun, promotionStatus: "promoted" };
    return Promise.resolve(structuredClone(mockLearningState.latestRun));
  },
  rollbackRoutingPolicy: (workspaceId: string, targetVersion: number, explanation: string): Promise<LearningState> => {
    if (hasBackend()) return call("routing/rollback_routing_policy", { workspaceId, targetVersion, explanation }) as Promise<LearningState>;
    void targetVersion;
    void explanation;
    mockLearningState.activePolicyVersion += 1;
    mockLearningState.canaryPolicyVersion = null;
    return Promise.resolve(structuredClone(mockLearningState));
  },
  registerLearningTrigger: (kind: ExternalLearningTriggerKind, registrationId: string, credentialRef: string | null, expiresAt: string | null = null): Promise<void> => hasBackend()
    ? unit(call("learning/register_learning_trigger", { kind, registrationId, credentialRef, expiresAt }))
    : Promise.resolve(),
  learningTriggerInstructions: (kind: ExternalLearningTriggerKind, databasePath: string, registrationId: string): Promise<string> => hasBackend()
    ? call("learning/get_learning_trigger_instructions", { kind, databasePath, registrationId })
    : Promise.resolve(`Run \`bridge learning run --database "${databasePath}" --trigger ${kind === "open_code" ? "opencode" : kind}:${registrationId}\` locally as a wake-up trigger only. Bridge owns replay, approval, promotion, and rollback.`),
  enableLearningTrigger: (kind: ExternalLearningTriggerKind, registrationId: string): Promise<void> => hasBackend()
    ? unit(call("learning/enable_learning_trigger", { kind, registrationId }))
    : Promise.resolve(),
  routerPreferences: (workspaceId: string): Promise<RouterPreferences> => hasBackend()
    ? call("routing/get_router_preferences", { workspaceId })
    : Promise.resolve(structuredClone(mockRouterPreferences.get(workspaceId) ?? { mode: "shadow", minimumPassBps: 6500, pinnedHarness: null, pinnedModel: null, excludedHarnesses: [], excludedModels: [] })),
  updateRouterPreferences: (workspaceId: string, preferences: RouterPreferences): Promise<RouterPreferences> => {
    if (hasBackend()) return call("routing/update_router_preferences", { workspaceId, preferences });
    mockRouterPreferences.set(workspaceId, structuredClone(preferences));
    return Promise.resolve(structuredClone(preferences));
  },
  // `limit` asks for only the newest entries of the active branch: the page a
  // long chat paints first, before its full window arrives.
  sessionForest: (sessionId: string, options: { limit?: number } = {}): Promise<SessionForestSnapshot> => hasBackend()
    ? call("sessions/get_session_forest", options.limit === undefined ? { sessionId } : { sessionId, limit: options.limit }) as Promise<SessionForestSnapshot>
    : Promise.resolve(mockForestPage(mockForest(sessionId), options.limit)),
  /** The page of a chat just older than an entry it holds: how a reader
   * scrolls past the snapshot's newest 1,500 entries. */
  earlierEntries: (sessionId: string, beforeEntryId: string, limit?: number): Promise<EarlierEntries> => hasBackend()
    ? call("sessions/get_earlier_entries", limit === undefined ? { sessionId, beforeEntryId } : { sessionId, beforeEntryId, limit }) as Promise<EarlierEntries>
    : Promise.resolve(mockEarlierEntries(mockForest(sessionId).entries, beforeEntryId, limit)),
  // Tens of bytes per poll instead of the entire history; equal digests mean
  // sessionForest would return unchanged store content.
  /** A chat's history on its own: entries and head only, no Git, workspace
   * rows or adoption reads, cut on whole turns. Pass `cursor` (the previous
   * page's `olderCursor`) to read the turns just before it. */
  sessionHistory: (sessionId: string, options: { cursor?: string; maxEntries?: number; maxBytes?: number } = {}): Promise<SessionHistoryPage> => {
    if (!hasBackend()) {
      try { return Promise.resolve(mockSessionHistory(mockForest(sessionId), options)); }
      catch (error) { return Promise.reject(error); }
    }
    const params: { sessionId: string; cursor?: string; maxEntries?: number; maxBytes?: number } = { sessionId };
    if (options.cursor !== undefined) params.cursor = options.cursor;
    if (options.maxEntries !== undefined) params.maxEntries = options.maxEntries;
    if (options.maxBytes !== undefined) params.maxBytes = options.maxBytes;
    return call("sessions/get_session_history", params) as Promise<SessionHistoryPage>;
  },
  sessionForestDigest: (sessionId: string): Promise<string> => hasBackend() ? call("sessions/get_session_forest_digest", { sessionId }).then(result => result.digest) : Promise.resolve(`mock-${sessionId}`),
  sessionForestDigests: (sessionId: string): Promise<{ digest: string; historyDigest?: string }> => hasBackend()
    ? call("sessions/get_session_forest_digest", { sessionId }).then(result => ({
      digest: result.digest,
      ...(typeof result.historyDigest === "string" ? { historyDigest: result.historyDigest } : {}),
    }))
    : bridgeApi.sessionForestDigest(sessionId).then(digest => ({ digest })),
  contextBreakdown: (sessionId: string): Promise<ContextBreakdownResult> => hasBackend() ? call("sessions/get_context_breakdown", { sessionId }) : Promise.resolve(mockContextBreakdown(sessionId)),
  // Same change-token contract as sessionForestDigest, scoped to breakdown
  // inputs: compilations, config revisions, adapter observations, branch.
  contextWindows: (sessionId: string): Promise<ContextWindowsResult> => hasBackend() ? call("sessions/get_context_windows", { sessionId }) : Promise.resolve(mockContextWindows(sessionId)),
  contextBreakdownDigest: (sessionId: string): Promise<string> => hasBackend() ? call("sessions/get_context_breakdown_digest", { sessionId }).then(result => result.digest) : Promise.resolve(mockContextBreakdown(sessionId).digest),
  /** Durable backfill of one session's event log — any session id, including a
   * worker child's. Cursor semantics: pass the last sequence already held. */
  replaySessionEvents: (sessionId: string, afterSequence = 0, limit?: number, tail?: boolean): Promise<AgentEvent[]> => {
    if (hasBackend()) return call("sessions/replay_session_events", { sessionId, afterSequence, limit, tail }) as unknown as Promise<AgentEvent[]>;
    const all = mockState.agentEvents.filter(event => event.sessionId === sessionId && event.sequence > afterSequence).sort((a, b) => a.sequence - b.sequence);
    const page = tail ? all.slice(Math.max(0, all.length - (limit ?? all.length))) : all.slice(0, limit ?? all.length);
    return Promise.resolve(structuredClone(page));
  },
  createCompletionPlan: async (sessionId: string, acceptanceCriteria: string[], changedPaths: string[], repositoryCommands: string[], markdownProjection: string | null = null, markdownCommitted = false): Promise<CompletionSummary> => {
    if (hasBackend()) return call("completion/create_completion_plan", { sessionId, acceptanceCriteria, changedPaths, repositoryCommands, markdownProjection, markdownCommitted });
    const forest = mockForest(sessionId); if (!forest.completion) throw new Error("Mock completion plan is available only on the demo orchestrator"); return forest.completion;
  },
  recordCompletionCheck: async (attemptId: string, run: CompletionCheckRun): Promise<CompletionSummary> => {
    if (hasBackend()) return call("completion/record_completion_check", { attemptId, run });
    const forest = Object.values(mockForests).find(item => item.completion?.attemptId === attemptId); if (!forest?.completion) throw new Error("Completion attempt not found");
    const index = forest.completion.checks.findIndex(check => check.checkId === run.checkId); if (index < 0) throw new Error("Completion check not found"); forest.completion.checks[index] = structuredClone(run); forest.completion.passedRequired = forest.completion.checks.filter(check => check.required && check.status === "passed").length; return structuredClone(forest.completion);
  },
  waiveCompletion: async (attemptId: string, checkIds: string[], reason: string): Promise<CompletionSummary> => {
    if (hasBackend()) return call("completion/waive_completion", { attemptId, checkIds, reason });
    const forest = Object.values(mockForests).find(item => item.completion?.attemptId === attemptId); if (!forest?.completion) throw new Error("Completion attempt not found"); const unresolved = forest.completion.checks.filter(check => check.required && check.status !== "passed").map(check => check.checkId); if (!unresolved.every(checkId => checkIds.includes(checkId))) throw new Error("Waiver must cover every unresolved required check"); forest.completion.verdict = "waived"; forest.completion.waiverReason = reason; return structuredClone(forest.completion);
  },
  // Local state on a suggested task. None of these reaches a connector: marking a task
  // done does not close the thread it came from, and dismissing it does not archive
  // anything. They are notes Bridge makes to itself about something it read.
  workTaskAction: async (taskId: string, action: "done" | "snooze" | "dismiss" | "restore", snoozedUntil: string | null = null): Promise<void> => {
    if (hasBackend()) return unit(call("work/task_action", { taskId, action, snoozedUntil }));
    const task = mockWorkTasks.find(item => item.id === taskId);
    if (!task) throw new Error("Task not found");
    task.state = action === "done" ? "done" : action === "snooze" ? "snoozed" : action === "dismiss" ? "dismissed" : "active";
    return undefined;
  },
  workTaskPin: async (taskId: string, pinned: boolean): Promise<void> => {
    if (hasBackend()) return unit(call("work/task_pin", { taskId, pinned }));
    const task = mockWorkTasks.find(item => item.id === taskId);
    if (task) task.pinned = pinned;
    return undefined;
  },
  // Prepares a draft and returns. Sending is the user's move, which is why nothing here
  // returns a turn id or a run.
  workTaskPrepareSession: async (taskId: string, harness: Harness, model: string | null): Promise<WorkTaskDraft> => {
    if (hasBackend()) return call("work/task_prepare_session", { taskId, harness, model });
    const task = mockWorkTasks.find(item => item.id === taskId);
    if (!task) throw new Error("Task not found");
    return {
      sessionId: "session-prepared",
      title: task.title,
      draft: `From ${task.sourceKind}: ${task.title}\n\n${task.why}`,
    };
  },
  workTaskOpenEvidence: async (taskId: string) => {
    if (hasBackend()) return call("work/task_open_evidence", { taskId });
    const task = mockWorkTasks.find(item => item.id === taskId);
    if (!task?.evidenceTarget) throw new Error("This task has no evidence to open");
    return structuredClone(task.evidenceTarget);
  },
  // The Work board. Read-only and store-only by construction on the Rust side, so
  // this is the whole of what opening the Work screen does — no session is selected,
  // no model starts, and nothing touches the network. The browser fallback below is
  // what vitest and a `bun run dev` preview render, so the screen can be developed
  // and tested without the desktop app.
  workBoard: async (): Promise<WorkBoard> => {
    if (hasBackend()) return call("work/get_work_board");
    return browserWorkBoard();
  },
  // Work's configuration. `configured: false` is a fresh install reading defaults;
  // `configured: true` with `briefing: null` is briefing explicitly switched off —
  // the write path keeps those two states distinguishable.
  readWorkSettings: async (): Promise<WorkSettingsSnapshot> => {
    if (hasBackend()) return call("work/read_settings");
    return structuredClone(mockWorkSettings);
  },
  // Validation is Rust's. The Settings surface may pre-empt an obvious mistake,
  // but a payload that bypasses it is refused by the same rules server-side.
  writeWorkSettings: async (settings: WorkSettings): Promise<WorkSettingsSnapshot> => {
    if (hasBackend()) return call("work/write_settings", { settings });
    mockWorkSettings = { configured: true, settings: structuredClone(settings) };
    return structuredClone(mockWorkSettings);
  },
  // Which harnesses passed the briefing conformance gate, why the others were
  // refused, and the cheapest capable default model for each.
  workBriefingOptions: async (): Promise<WorkBriefingOptions> => {
    if (hasBackend()) return call("work/briefing_options");
    return structuredClone(mockBriefingOptions);
  },
  // Trigger a briefing run. Returns a receipt immediately — a claimed run lands
  // on the run row, and the board's suggestions.state is how the screen follows it.
  runWorkBriefing: async (trigger: "manual" | "focus" | "schedule"): Promise<WorkBriefReceipt> => {
    if (hasBackend()) return call("work/run_briefing", { trigger });
    if (!mockWorkSettings.configured || !mockWorkSettings.settings.briefing) {
      return { outcome: "refused", runId: null, code: "not_configured", detail: "Work has never been configured" };
    }
    return { outcome: "refused", runId: null, code: "desktop_required", detail: "Reading connected integrations requires the desktop app." };
  },
  cancelWorkBriefing: async (): Promise<WorkBriefReceipt> => {
    if (hasBackend()) return call("work/cancel_briefing");
    return { outcome: "refused", runId: null, code: "not_running", detail: "no briefing run is active" };
  },
  // A workspace far behind its base branch produces changes and completion
  // stamps against stale code; `refresh` is the explicit choice the warning offers.
  workspaceBaseDivergence: async (sessionId: string, fetch: boolean): Promise<BaseBranchDivergence> => {
    if (hasBackend()) return call("worktrees/workspace_base_divergence", { sessionId, fetch });
    const workspace = mockState.workspaces.find(item => item.id === mockState.sessions.find(session => session.id === sessionId)?.workspaceId);
    const pushed = mockPushedHeads.get(sessionId);
    if (workspace?.branch && pushed?.branch === workspace.branch) return { baseRef: `origin/${pushed.branch}`, baseCommit: pushed.head, head: mockChatHead, branch: pushed.branch, ahead: 0, behind: 0, refAgeSeconds: null, fetchAttempted: false, fetched: false, dirty: workspace.dirtyFiles > 0, unavailableReason: null };
    return { baseRef: null, baseCommit: null, head: null, branch: null, ahead: 0, behind: 0, refAgeSeconds: null, fetchAttempted: false, fetched: false, dirty: false, unavailableReason: "Base-branch comparison needs the desktop app" };
  },
  /** Local tracking evidence for the chat checkout; never fetches or updates the work board. */
  sessionCheckoutDivergence: async (sessionId: string): Promise<BaseBranchDivergence> => {
    if (hasBackend()) return call("worktrees/session_checkout_divergence", { sessionId });
    const pushed = mockPushedHeads.get(sessionId);
    const workspace = mockState.workspaces.find(item => item.id === mockState.sessions.find(session => session.id === sessionId)?.workspaceId);
    const dirtyFiles = workspace?.dirtyFiles ?? 0;
    if (pushed) return { baseRef: `origin/${pushed.branch}`, baseCommit: pushed.head, head: mockChatHead, branch: pushed.branch, ahead: 0, behind: 0, refAgeSeconds: null, fetchAttempted: false, fetched: false, dirty: dirtyFiles > 0, dirtyFiles, unavailableReason: null };
    return { baseRef: null, baseCommit: null, head: mockChatHead, branch: mockPushBranch(sessionId), ahead: 0, behind: 0, refAgeSeconds: null, fetchAttempted: false, fetched: false, dirty: dirtyFiles > 0, dirtyFiles, unavailableReason: "No upstream" };
  },
  refreshWorkspaceBase: async (sessionId: string): Promise<BaseBranchDivergence> => {
    if (hasBackend()) return call("worktrees/refresh_workspace_base", { sessionId });
    throw new Error("Refreshing the workspace needs the desktop app");
  },
  // Worker output that lives only in a child worktree has not reached the user's
  // task checkout; adopting or discarding it is an explicit decision.
  pendingWorkerAdoptions: async (sessionId: string): Promise<WorkerRepositoryBinding[]> => {
    if (hasBackend()) return call("worktrees/pending_worker_adoptions", { sessionId });
    return sessionId === "session-1" ? [structuredClone(mockPendingAdoption)] : [];
  },
  adoptWorkerWorktree: async (sessionId: string): Promise<WorkerRepositoryBinding> => {
    if (hasBackend()) return call("worktrees/adopt_worker_worktree", { sessionId });
    throw new Error("Adopting a worker worktree needs the desktop app");
  },
  discardWorkerWorktree: async (sessionId: string, reason: string): Promise<WorkerRepositoryBinding> => {
    if (hasBackend()) return call("worktrees/discard_worker_worktree", { sessionId, reason });
    throw new Error("Discarding a worker worktree needs the desktop app");
  },
  // Put one chat away and reclaim the checkout it owns — never its workspace's,
  // which belongs to every other chat in it. History is kept; the conversation
  // is simply no longer listed.
  archiveChat: async (sessionId: string): Promise<ArchiveChatResult> => {
    if (hasBackend()) return call("sessions/archive_chat", { sessionId });
    const owned = mockWorktrees.find(item => item.ownerSessionId === sessionId);
    mockState.sessions = mockState.sessions.filter(session => session.id !== sessionId);
    if (owned && owned.disposition === "reclaimable") {
      mockWorktrees = mockWorktrees.filter(item => item.id !== owned.id);
      emitState();
      return { archived: true, bytesFreed: owned.sizeBytes ?? 0, worktreeDetail: null };
    }
    emitState();
    return { archived: true, bytesFreed: 0, worktreeDetail: owned?.retainedReason ?? null };
  },
  listArchivedChats: async (query = "", offset = 0, rootSessionId: string | null = null): Promise<ArchivedChatsResult> => {
    if (hasBackend()) return call("sessions/list_archived_chats", { query, offset, rootSessionId });
    return { chats: [], hasMore: false };
  },
  workerSettings: async (workspaceId: string): Promise<WorkerSettings> => {
    if (hasBackend()) return call("config/get_worker_settings", { workspaceId });
    return { defaultHarness: null, maxConcurrentWorkers: 0, maxWorkersPerTurn: 0, stallTimeoutSeconds: 600, warmRetentionMinutes: 5, automaticRetry: true, providerFailover: true };
  },
  saveWorkerSettings: async (workspaceId: string, settings: WorkerSettings): Promise<WorkerSettings> => {
    if (hasBackend()) return call("config/save_worker_settings", { workspaceId, settings });
    return structuredClone(settings);
  },
  limitRecoverySettings: async (): Promise<LimitRecoverySettings> => {
    if (hasBackend()) return call("config/get_limit_recovery_settings");
    return structuredClone(mockLimitRecovery);
  },
  saveLimitRecoverySettings: async (settings: LimitRecoverySettings): Promise<LimitRecoverySettings> => {
    if (hasBackend()) return call("config/save_limit_recovery_settings", { settings });
    if (settings.mode === "backup" && !settings.backup?.harness) throw new Error("Choose a backup model before turning on Switch to a backup model");
    mockLimitRecovery = structuredClone(settings);
    return structuredClone(mockLimitRecovery);
  },
  limitRecoveryStatus: async (sessionId: string): Promise<LimitRecoveryStatus> => {
    if (hasBackend()) return call("sessions/limit_recovery_status", { sessionId });
    return { recovery: null };
  },
  cancelLimitRecovery: async (sessionId: string): Promise<LimitRecoveryStatus> => {
    if (hasBackend()) return call("sessions/cancel_limit_recovery", { sessionId });
    return { recovery: null };
  },
  resumeLimitRecovery: async (sessionId: string): Promise<LimitRecoveryStatus> => {
    if (hasBackend()) return call("sessions/resume_limit_recovery", { sessionId });
    return { recovery: null };
  },
  reviewerSettings: async (): Promise<ReviewerSettingsResult> => {
    if (hasBackend()) return call("config/get_reviewer_settings");
    return { settings: { harnesses: {}, systemPrompt: "" }, defaultSystemPrompt: MOCK_REVIEWER_PROMPT };
  },
  saveReviewerSettings: async (settings: ReviewerSettings): Promise<ReviewerSettingsResult> => {
    if (hasBackend()) return call("config/save_reviewer_settings", { settings });
    return { settings: structuredClone(settings), defaultSystemPrompt: MOCK_REVIEWER_PROMPT };
  },
  delegationNotifySettings: async (sessionId?: string): Promise<DelegationNotifySettingsView> => {
    if (hasBackend()) return call("config/get_delegation_notify_settings", { sessionId: sessionId ?? null });
    return mockNotifyView(sessionId);
  },
  saveDelegationNotifySettings: async (sessionId: string | null, level: DelegationNotifyLevel | null): Promise<DelegationNotifySettingsView> => {
    if (hasBackend()) return call("config/save_delegation_notify_settings", { sessionId, level });
    if (sessionId === null) mockNotifyGlobal = level ?? "all";
    else if (level === null) mockNotifyOverrides.delete(sessionId);
    else mockNotifyOverrides.set(sessionId, level);
    return mockNotifyView(sessionId ?? undefined);
  },
  earlyCompactionSettings: async (sessionId?: string): Promise<EarlyCompactionSettings> => {
    if (hasBackend()) return call("config/get_early_compaction_settings", { sessionId: sessionId ?? null });
    return mockEarlyCompactionView(sessionId);
  },
  /** A null `sessionId` sets the global switch. A chat can only opt out (`false`) or remove its opt-out (`null`). */
  saveEarlyCompactionSettings: async (sessionId: string | null, enabled: boolean | null): Promise<EarlyCompactionSettings> => {
    if (hasBackend()) return call("config/save_early_compaction_settings", { sessionId, enabled });
    if (sessionId === null) {
      if (enabled === null) throw new Error("the global early compaction switch must be set, not cleared");
      mockEarlyCompactionGlobal = enabled;
    } else if (enabled === true) {
      throw new Error("a chat can only opt out of early compaction, the global switch turns it on");
    } else if (enabled === false) {
      if (!mockEarlyCompactionEligible(sessionId)) throw new Error("early compaction does not cover this chat, so it cannot opt out");
      mockEarlyCompactionOptOuts.add(sessionId);
    } else {
      mockEarlyCompactionOptOuts.delete(sessionId);
    }
    return mockEarlyCompactionView(sessionId ?? undefined);
  },
  attributionSettings: async (): Promise<AttributionSettings> => {
    if (hasBackend()) return call("config/get_attribution_settings");
    return { hideAiAttribution: false };
  },
  saveAttributionSettings: async (settings: AttributionSettings): Promise<AttributionSettings> => {
    if (hasBackend()) return call("config/save_attribution_settings", { settings });
    return structuredClone(settings);
  },
  chatSearchSettings: async (): Promise<ChatSearchSettings> => {
    if (hasBackend()) return call("config/get_chat_search_settings");
    return structuredClone(mockChatSearchSettings);
  },
  saveChatSearchSettings: async (settings: ChatSearchSettings): Promise<ChatSearchSettings> => {
    if (hasBackend()) return call("config/save_chat_search_settings", { settings });
    const model = settings.model?.trim() || null;
    mockChatSearchSettings = { deepSearch: settings.deepSearch !== false, model };
    return structuredClone(mockChatSearchSettings);
  },
  /** The chat list's pinned chats and manual order. */
  getChatLayout: async (): Promise<ChatLayout> =>
    hasBackend() ? call("sessions/get_chat_layout") : mockChatLayout(),
  /** Pin, unpin or move chats; answers with the layout core kept. */
  arrangeChats: async (params: ArrangeChatsParams): Promise<ChatLayout> => {
    if (hasBackend()) return call("sessions/arrange_chats", params);
    // Core's rule: only top-level chats a person can see hold a place.
    const chats = new Map(mockState.sessions.map(session => [session.id, session]));
    return mockArrangeChats(params, id => { const chat = chats.get(id); return !!chat && !chat.parentSessionId; });
  },
  /** Refetch hint: a chat was pinned, unpinned or moved, in any window. */
  onChatLayoutChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("sessions/chat_layout_changed", () => handler());
    return onMockChatLayoutChanged(handler);
  },
  /** The project groups and where each project, folder and checkout sits. */
  getProjectLayout: async (): Promise<ProjectLayout> =>
    hasBackend() ? call("workspaces/get_project_layout") : mockProjectLayout(),
  /** A new group, at `index` among its container's children (or last). */
  createProjectGroup: async (params: CreateProjectGroupParams): Promise<CreateProjectGroupResult> =>
    hasBackend() ? call("workspaces/create_project_group", params) : mockCreateProjectGroup(params, projectWorld(mockState.projects, mockState.workspaces)),
  /** Rename a group, or change its colour (empty clears it). */
  updateProjectGroup: async (params: UpdateProjectGroupParams): Promise<ProjectLayout> =>
    hasBackend() ? call("workspaces/update_project_group", params) : mockUpdateProjectGroup(params),
  /** Delete a group; what was in it takes its place. Nothing else is deleted. */
  deleteProjectGroup: async (id: string): Promise<ProjectLayout> =>
    hasBackend() ? call("workspaces/delete_project_group", { id }) : mockDeleteProjectGroup(id, projectWorld(mockState.projects, mockState.workspaces)),
  /** Put groups, projects, folders or checkouts first in a container. */
  arrangeProjects: async (params: ArrangeProjectsParams): Promise<ProjectLayout> =>
    hasBackend() ? call("workspaces/arrange_projects", params) : mockArrangeProjects(params, projectWorld(mockState.projects, mockState.workspaces)),
  /** Fold or unfold a group, project or workspace. */
  setProjectCollapsed: async (params: SetProjectCollapsedParams): Promise<ProjectLayout> =>
    hasBackend() ? call("workspaces/set_project_collapsed", params) : mockSetProjectCollapsed(params, projectWorld(mockState.projects, mockState.workspaces)),
  /** Refetch hint: the project layout changed, in any window. */
  onProjectLayoutChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("workspaces/project_layout_changed", () => handler());
    return onMockProjectLayoutChanged(handler);
  },
  unarchiveChat: async (sessionId: string): Promise<void> => {
    if (hasBackend()) { await call("sessions/unarchive_chat", { sessionId }); return; }
    throw new Error("Unarchiving a chat needs the desktop app");
  },
  // What the worktrees cost. Read-only on purpose: reclaiming is the
  // retention sweep's decision, taken against a fresh safety classification,
  // not something a client can ask for out of band.
  // Disk space across the whole Mac. Listings never wait on a walk: sizes
  // still being measured come back null with `measuring` set, and the page
  // asks again.
  storageOverview: async (): Promise<DiskOverview> => {
    if (hasBackend()) return call("storage/storage_overview");
    return mockDiskOverview();
  },
  scanDirectory: async (path: string | null, refresh = false): Promise<DiskListing> => {
    if (hasBackend()) return call("storage/scan_directory", { path, refresh });
    const target = path ?? MOCK_HOME;
    const entries = structuredClone(mockDiskTree[target] ?? []);
    const parent = target === "/" ? null : target.slice(0, target.lastIndexOf("/")) || "/";
    return { path: target, parent, sizeBytes: entries.reduce((total, entry) => total + (entry.sizeBytes ?? 0), 0), measuring: false, unreadable: null, entries, omittedCount: 0, omittedBytes: 0 };
  },
  deletePaths: async (paths: string[], permanent = false): Promise<DiskDeleteResult> => {
    if (hasBackend()) return call("storage/delete_paths", { paths, permanent });
    const result: DiskDeleteResult = { deleted: [], failed: [], bytesFreed: 0, trashed: !permanent };
    for (const path of paths) {
      const parent = path.slice(0, path.lastIndexOf("/"));
      const entry = mockDiskTree[parent]?.find(item => item.path === path);
      const suggestion = mockSuggestionSizes.find(([id, , , relative]) => `${MOCK_HOME}/${relative}` === path && !mockTrashedSuggestions.has(id));
      if (!entry && suggestion && !MOCK_WHOLE_FOLDER_ONLY[suggestion[0]]) {
        mockTrashedSuggestions.add(suggestion[0]);
        result.deleted.push(path);
        result.bytesFreed += MOCK_SUGGESTION_BYTES[suggestion[0]] ?? 0;
        continue;
      }
      if (!entry) { result.failed.push({ path, reason: "It no longer exists." }); continue; }
      if (entry.protectedReason) { result.failed.push({ path, reason: entry.protectedReason }); continue; }
      mockDiskTree = { ...mockDiskTree, [parent]: mockDiskTree[parent].filter(item => item.path !== path) };
      result.deleted.push(path);
      result.bytesFreed += entry.sizeBytes ?? 0;
    }
    return result;
  },
  emptyTrash: async (): Promise<EmptyTrashResult> => {
    if (hasBackend()) return call("storage/empty_trash");
    mockTrashEmpty = true;
    return { emptied: mockTrashEmpty, detail: null };
  },
  // Bridge Notes. Every write goes through the core's one write path; the
  // mock keeps the same shapes and merge rule in memory.
  listNotes: async (params: ListNotesParams = {}): Promise<NotesList> => {
    if (hasBackend()) return call("notes/list_notes", params);
    return mockListNotes(params);
  },
  readNotePage: async (id: string): Promise<NotePage> => {
    if (hasBackend()) return call("notes/read_page", { id });
    return mockReadPage(id);
  },
  /** The page as a publish would build it, for export as files (A10); nothing is uploaded. */
  exportNotePage: async (id: string): Promise<NotePageExport> => {
    if (hasBackend()) return call("notes/export_page", { id });
    return mockExportPage(id);
  },
  captureNote: async (body: string): Promise<Note> => {
    if (hasBackend()) return call("notes/capture_note", { body });
    return mockCaptureNote(body);
  },
  createNotePage: async (params: CreatePageParams): Promise<Note> => {
    if (hasBackend()) return call("notes/create_page", params);
    return mockCreatePage(params);
  },
  editNotePage: async (params: EditPageParams): Promise<NoteEditResult> => {
    if (hasBackend()) return call("notes/edit_page", params);
    return mockEditPage(params);
  },
  updateNote: async (params: UpdateNoteParams): Promise<Note> => {
    if (hasBackend()) return call("notes/update_note", params);
    return mockUpdateNote(params);
  },
  createDatabase: async (params: CreateDatabaseParams): Promise<NotePage> => {
    if (hasBackend()) return call("notes/create_database", params);
    return mockCreateDatabase(params);
  },
  updateDatabaseSchema: async (params: UpdateSchemaParams): Promise<NoteDatabase> => {
    if (hasBackend()) return call("notes/update_schema", params);
    return mockUpdateSchema(params);
  },
  saveDatabaseView: async (params: SaveViewParams): Promise<NoteDatabaseView> => {
    if (hasBackend()) return call("notes/save_view", params);
    return mockSaveView(params);
  },
  deleteDatabaseView: async (params: DeleteViewParams): Promise<void> => {
    if (hasBackend()) { await call("notes/delete_view", params); return; }
    mockDeleteView(params);
  },
  queryDatabase: async (params: QueryDatabaseParams): Promise<DatabaseQueryResult> => {
    if (hasBackend()) return call("notes/query_database", params);
    return mockQueryDatabase(params);
  },
  deleteNote: async (id: string): Promise<void> => {
    if (hasBackend()) { await call("notes/delete_note", { id }); return; }
    mockDeleteNote(id);
  },
  structureNote: async (id: string, harness?: string): Promise<NoteJobQueued> => {
    if (hasBackend()) return call("notes/structure_note", { id, harness: harness ?? null });
    return mockStructureNote({ id, harness });
  },
  extractNoteTasks: async (id: string, harness?: string): Promise<NoteJobQueued> => {
    if (hasBackend()) return call("notes/extract_tasks", { id, harness: harness ?? null });
    return mockExtractTasks({ id, harness });
  },
  splitNoteItem: async (id: string, itemIndex: number): Promise<Note> => {
    if (hasBackend()) return call("notes/split_item", { id, itemIndex });
    return mockSplitItem({ id, itemIndex });
  },
  notePageHistory: async (id: string): Promise<NoteHistory> => {
    if (hasBackend()) return call("notes/page_history", { id });
    return mockPageHistory(id);
  },
  readNoteVersion: async (id: string, seq: number): Promise<NoteVersionPage> => {
    if (hasBackend()) return call("notes/read_version", { id, seq });
    return mockReadVersion(id, seq);
  },
  restoreNoteVersion: async (id: string, seq: number): Promise<NoteEditResult> => {
    if (hasBackend()) return call("notes/restore_version", { id, seq });
    return mockRestoreVersion(id, seq);
  },
  putNoteAssetPart: async (params: { uploadId: string | null; data: string }): Promise<NoteAssetPart> => {
    if (hasBackend()) return call("notes/put_asset_part", params);
    return mockPutAssetPart(params);
  },
  finishNoteAsset: async (params: { uploadId: string; mime: string }): Promise<NoteAsset> => {
    if (hasBackend()) return call("notes/finish_asset", params);
    return mockFinishAsset(params);
  },
  readNoteAsset: async (path: string): Promise<NoteAssetData> => {
    if (hasBackend()) return call("notes/read_asset", { path });
    return mockReadAsset(path);
  },
  notesSettings: async (): Promise<NotesSettings> => {
    if (hasBackend()) return call("notes/get_notes_settings");
    return mockNotesSettings();
  },
  saveNotesSettings: async (params: SaveNotesSettingsParams): Promise<NotesSettings> => {
    if (hasBackend()) return call("notes/save_notes_settings", params);
    return mockSaveNotesSettings(params);
  },
  // Published pages (docs/artifacts.md A2). Signed out or without Bridge
  // Cloud, these answer a plain-words error; the page list answers none.
  publishArtifact: async (params: { pageId: string; name?: string | null }): Promise<PublishArtifactResult> => {
    if (hasBackend()) return call("artifacts/publish_artifact", { pageId: params.pageId, name: params.name ?? null });
    const page = mockReadPage(params.pageId);
    return mockPublishArtifact(params, page.markdown, page.note.title ?? "");
  },
  pageArtifact: async (pageId: string): Promise<Artifact | null> => {
    const list: ArtifactList = hasBackend() ? await call("artifacts/list_artifacts", { filter: "page", pageId }) : mockListPageArtifacts(pageId);
    return list.artifacts[0] ?? null;
  },
  listArtifactVersions: async (artifactId: string): Promise<ArtifactVersionList> => {
    if (hasBackend()) return call("artifacts/list_artifact_versions", { artifactId });
    return mockListArtifactVersions(artifactId);
  },
  nameArtifactVersion: async (artifactId: string, hash: string, name: string | null): Promise<ArtifactVersion> => {
    if (hasBackend()) return call("artifacts/name_artifact_version", { artifactId, hash, name });
    return mockNameArtifactVersion(artifactId, hash, name);
  },
  deleteArtifactVersion: async (artifactId: string, hash: string): Promise<void> => {
    if (hasBackend()) { await call("artifacts/delete_artifact_version", { artifactId, hash }); return; }
    mockDeleteArtifactVersion(artifactId, hash);
  },
  restoreArtifactVersion: async (artifactId: string, hash: string): Promise<Artifact> => {
    if (hasBackend()) return call("artifacts/restore_artifact_version", { artifactId, hash });
    const { artifact, words } = mockRestoreArtifactVersion(artifactId, hash);
    mockEditPage({ id: artifact.pageId, text: words });
    return artifact;
  },
  unpublishArtifact: async (artifactId: string): Promise<Artifact> => {
    if (hasBackend()) return call("artifacts/unpublish_artifact", { artifactId });
    return mockUnpublishArtifact(artifactId);
  },
  // Sharing (A3). A change that widens access asks the person first (D8):
  // these run only from the share dialog, on the person's own click.
  shareArtifact: async (params: ShareArtifactParams): Promise<Artifact> => {
    if (hasBackend()) return call("artifacts/share_artifact", params);
    return mockShareArtifact(params);
  },
  resetArtifactLink: async (artifactId: string): Promise<Artifact> => {
    if (hasBackend()) return call("artifacts/reset_artifact_link", { artifactId });
    return mockResetArtifactLink(artifactId);
  },
  /** The public link's preview image, a base64 PNG (A10). Best effort: see `refreshLinkCard`. */
  putArtifactOgImage: async (artifactId: string, png: string): Promise<Artifact> => {
    if (hasBackend()) return call("artifacts/put_artifact_og_image", { artifactId, png });
    return mockPutArtifactOgImage(artifactId, png);
  },
  revokeArtifactInvite: async (artifactId: string, inviteId: string): Promise<Artifact> => {
    if (hasBackend()) return call("artifacts/revoke_artifact_invite", { artifactId, inviteId });
    return mockRevokeArtifactInvite(artifactId, inviteId);
  },
  decideArtifactAccessRequest: async (params: DecideArtifactAccessRequestParams): Promise<Artifact> => {
    if (hasBackend()) return call("artifacts/decide_artifact_access_request", params);
    return mockDecideArtifactAccessRequest(params);
  },
  // An agent's sharing change that widens access (A6) waits for the person
  // in a card; only these, called from that card, decide it.
  getAgentArtifactChange: async (id: string): Promise<AgentArtifactChange> => {
    if (hasBackend()) return call("artifacts/get_agent_artifact_change", { id });
    return mockGetAgentArtifactChange(id);
  },
  decideAgentArtifactChange: async (id: string, decision: "approve" | "deny"): Promise<AgentArtifactChange> => {
    if (hasBackend()) return call("artifacts/decide_agent_artifact_change", { id, decision });
    return mockDecideAgentArtifactChange(id, decision);
  },
  // An agent's organization change waits for the person in a card;
  // only these, called from that card, decide it.
  getOrgChange: async (id: string): Promise<OrgChange> => {
    if (hasBackend()) return call("sync/get_org_change", { id });
    return mockGetOrgChange(id);
  },
  decideOrgChange: async (id: string, decision: "approve" | "deny"): Promise<OrgChange> => {
    if (hasBackend()) return call("sync/decide_org_change", { id, decision });
    return mockDecideOrgChange(id, decision);
  },
  // One signed-in call to the projects server. `cloudProjects.ts` is its only caller.
  callCloudProjects: async (verb: CloudProjectsVerb, path: string, body?: unknown): Promise<CloudProjectsAnswer> => {
    if (hasBackend()) return call("sync/call_cloud_projects", body === undefined ? { verb, path } : { verb, path, body });
    return mockCallCloudProjects(verb, path, body);
  },
  /** Signs an agent in for cloud chats, in the person's browser. `start` begins; without it, this asks how it goes. */
  signInCloudAgent: async (agent: string, start: boolean): Promise<CloudAgentSignIn> => hasBackend()
    ? call("sync/sign_in_cloud_agent", { agent, start }) : mockSignInCloudAgent(agent, start),
  // Shared with me (A5): lists and readings come from Bridge Cloud and are
  // never stored; a duplicate is a new page in my own space.
  listArtifacts: async (filter: "mine" | "shared_with_me", cursor?: string | null): Promise<ArtifactList> => {
    if (hasBackend()) return call("artifacts/list_artifacts", { filter, cursor: cursor ?? null, limit: 50 });
    return mockListArtifacts(filter);
  },
  openArtifactLink: async (url: string): Promise<OpenArtifactLinkResult> => {
    if (hasBackend()) return call("artifacts/open_artifact_link", { url });
    return mockOpenArtifactLink(url);
  },
  readArtifact: async (artifactId: string): Promise<ArtifactReading> => {
    if (hasBackend()) return call("artifacts/read_artifact", { artifactId });
    return mockReadArtifact(artifactId);
  },
  readArtifactImage: async (artifactId: string, sha256: string): Promise<ArtifactImage> => {
    if (hasBackend()) return call("artifacts/read_artifact_image", { artifactId, sha256 });
    return mockReadArtifactImage(artifactId, sha256);
  },
  duplicateArtifact: async (artifactId: string): Promise<DuplicateArtifactResult> => {
    if (hasBackend()) return call("artifacts/duplicate_artifact", { artifactId });
    const reading = mockReadArtifact(artifactId);
    const content = `> Duplicated from ${reading.title.replace(/[\r\n]+/g, " ").trim()}\n\n${reading.markdown}`;
    return { pageId: mockCreatePage({ title: reading.title.trim() || null, content }).id };
  },
  // A page shared with me that I can edit (A5b) gets a copy on this Mac,
  // synced one room at a time while it is open.
  syncSharedPage: async (artifactId: string): Promise<SharedPage> => {
    if (hasBackend()) return call("artifacts/sync_shared_page", { artifactId });
    return mockSyncSharedPage(artifactId);
  },
  pinSharedPage: async (pageId: string, pinned: boolean): Promise<SharedPage> => {
    if (hasBackend()) return call("artifacts/pin_shared_page", { pageId, pinned });
    return mockPinSharedPage(pageId, pinned);
  },
  // An HTML block's state on a synced page (A9), kept in the page's room.
  getArtifactStorage: async (params: GetArtifactStorageParams): Promise<ArtifactStorageValue> => {
    if (hasBackend()) return call("artifacts/get_artifact_storage", params);
    return mockGetArtifactStorage(params);
  },
  setArtifactStorage: async (params: SetArtifactStorageParams): Promise<ArtifactStorageWritten> => {
    if (hasBackend()) return call("artifacts/set_artifact_storage", params);
    return mockSetArtifactStorage(params);
  },
  deleteArtifactStorage: async (params: DeleteArtifactStorageParams): Promise<ArtifactStorageDeleted> => {
    if (hasBackend()) return call("artifacts/delete_artifact_storage", params);
    return mockDeleteArtifactStorage(params);
  },
  listArtifactStorage: async (params: ListArtifactStorageParams): Promise<ArtifactStorageList> => {
    if (hasBackend()) return call("artifacts/list_artifact_storage", params);
    return mockListArtifactStorage(params);
  },
  // Other people's app blocks (A9): run only through this reader's own
  // connection, after they approve the exact block.
  getArtifactAppConnection: async (params: GetArtifactAppConnectionParams): Promise<ArtifactAppConnection> => {
    if (hasBackend()) return call("artifacts/get_artifact_app_connection", params);
    return { kind: "notConnected", server: "demo" };
  },
  approveArtifactAppConnection: async (params: ApproveArtifactAppConnectionParams): Promise<ApproveArtifactAppConnectionResult> => {
    if (hasBackend()) return call("artifacts/approve_artifact_app_connection", params);
    throw new Error("Apps from shared pages run only in the Bridge Mac app");
  },
  callArtifactAppTool: async (params: CallArtifactAppToolParams): Promise<PersonalAppCallResult> => {
    if (hasBackend()) return call("artifacts/call_artifact_app_tool", params);
    throw new Error("Apps from shared pages run only in the Bridge Mac app");
  },
  removeSharedPage: async (pageId: string): Promise<RemoveSharedPageResult> => {
    if (hasBackend()) return call("artifacts/remove_shared_page", { pageId });
    return mockRemoveSharedPage(pageId);
  },
  copySharedPage: async (pageId: string): Promise<CopySharedPageResult> => {
    if (hasBackend()) return call("artifacts/copy_shared_page", { pageId });
    return mockCopySharedPage(pageId);
  },
  /** A `bridge://a/` link clicked inside a browser tab, sent by the shell. */
  onBrowserArtifactLink: async (handler: (url: string) => void): Promise<UnlistenFn> => {
    if (isTauri()) return listen<string>("bridge-open-artifact", event => handler(event.payload));
    return () => {};
  },
  onArtifactsChanged: async (handler: (payload: ArtifactsChangedPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<ArtifactsChangedPayload>("artifacts/changed", handler);
    return () => {};
  },
  onNotesPageChanged: async (handler: (payload: NotePageChangedPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<NotePageChangedPayload>("notes/page_changed", handler);
    return onMockNotesPageChanged(handler);
  },
  onNotesPassProgress: async (handler: (payload: NotePassProgressPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<NotePassProgressPayload>("notes/pass_progress", handler);
    return onMockNotesPassProgress(handler);
  },
  // Live pages and comments (artifacts A7, A8). The core opens a page's live
  // lane only for a synced page the person edits; the mock has none.
  setActivePage: async (params: SetActivePageParams): Promise<ActivePage> => {
    if (hasBackend()) return call("notes/set_active_page", params);
    return { pageId: params.pageId ?? null, live: "off" };
  },
  onNotesPresenceChanged: async (handler: (payload: NotePresenceChanged) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<NotePresenceChanged>("notes/presence_changed", handler);
    return () => {};
  },
  listPageComments: async (pageId: string): Promise<PageComments> => {
    if (hasBackend()) return call("notes/list_page_comments", { pageId });
    return mockListPageComments(pageId);
  },
  addPageComment: async (params: AddPageCommentParams): Promise<PageComments> => {
    if (hasBackend()) return call("notes/add_page_comment", params);
    return mockAddPageComment(params);
  },
  resolvePageComment: async (pageId: string, threadId: string, resolved: boolean): Promise<PageComments> => {
    if (hasBackend()) return call("notes/resolve_page_comment", { pageId, threadId, resolved });
    return mockResolvePageComment(pageId, threadId, resolved);
  },
  dispatchCommentToAgent: async (pageId: string, commentId: string): Promise<PageComments> => {
    if (hasBackend()) return call("notes/dispatch_comment_to_agent", { pageId, commentId });
    return mockDispatchCommentToAgent(pageId, commentId);
  },
  decideCommentDispatch: async (pageId: string, dispatchId: string, decision: CommentDispatchDecision): Promise<PageComments> => {
    if (hasBackend()) return call("notes/decide_comment_dispatch", { pageId, dispatchId, decision });
    return mockDecideCommentDispatch(pageId, dispatchId, decision);
  },
  onNotesCommentsChanged: async (handler: (payload: NoteCommentsChanged) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<NoteCommentsChanged>("notes/comments_changed", handler);
    return onMockNotesCommentsChanged(handler);
  },
  listWorktrees: async (): Promise<WorktreeInventoryEntry[]> => {
    if (hasBackend()) return call("worktrees/list_worktrees");
    return structuredClone(mockWorktrees);
  },
  worktreeUsage: async (): Promise<WorktreeUsage> => {
    if (hasBackend()) return call("worktrees/worktree_usage");
    return structuredClone(mockWorktreeUsage);
  },
  // A refusal is a result, not a thrown error: the caller renders "no, and
  // here is why" next to the row it asked about.
  reclaimWorktree: async (worktreeId: string, force = false): Promise<WorktreeReclaimResult> => {
    if (hasBackend()) return call("worktrees/reclaim_worktree", { worktreeId, force });
    const entry = mockWorktrees.find(item => item.id === worktreeId);
    if (!entry) throw new Error(`no worktree ${worktreeId} is recorded`);
    // Mirrors is_removable: force overrides only at_risk/unverifiable, never
    // retained (external, live session, unadopted output).
    const forcible = force && (entry.disposition === "at_risk" || entry.disposition === "unverifiable");
    if (entry.disposition !== "reclaimable" && entry.disposition !== "pushed_unmerged" && !forcible) {
      return { reclaimed: false, bytesFreed: 0, disposition: entry.disposition ?? "retained", detail: entry.retainedReason };
    }
    mockWorktrees = mockWorktrees.filter(item => item.id !== worktreeId);
    return { reclaimed: true, bytesFreed: entry.sizeBytes ?? 0, disposition: entry.disposition ?? "reclaimable", detail: null };
  },
  sweepWorktrees: async (): Promise<WorktreeSweepResult> => {
    if (hasBackend()) return call("worktrees/sweep_worktrees");
    const collectable = mockWorktrees.filter(item => item.disposition === "reclaimable");
    mockWorktrees = mockWorktrees.filter(item => item.disposition !== "reclaimable");
    return {
      removed: collectable.length,
      removedBytes: collectable.reduce((total, item) => total + (item.sizeBytes ?? 0), 0),
      retained: mockWorktrees.length,
      retainedBytes: mockWorktrees.reduce((total, item) => total + (item.sizeBytes ?? 0), 0),
      overBudgetBytes: 0,
      skipped: 0,
      measurementsTruncated: 0,
    };
  },
  registerVerifierManifest: async (source: string, manifest: VerifierManifest): Promise<void> => {
    if (hasBackend()) return unit(call("completion/register_verifier_manifest", { source, manifest }));
    mockVerifierManifests.set(manifest.id, structuredClone(manifest));
  },
  verifierCandidates: async (changeLabels: string[], availableCapabilities: string[]): Promise<VerifierCandidate[]> => {
    if (hasBackend()) return call("completion/verifier_candidates", { changeLabels, availableCapabilities });
    return [...mockVerifierManifests.values()].map(manifest => {
      const triggerMatch = !manifest.triggers?.length || manifest.triggers.some(trigger => changeLabels.includes(trigger));
      const missing = (manifest.requiredCapabilities ?? []).filter(capability => !availableCapabilities.includes(capability));
      const exclusionReasons = [...(!triggerMatch ? ["change triggers do not match"] : []), ...(missing.length ? [`missing capabilities: ${missing.join(", ")}`] : [])];
      return { manifest: structuredClone(manifest), eligible: exclusionReasons.length === 0, exclusionReasons };
    });
  },
  activateSessionEntry: async (sessionId: string, entryId: string): Promise<SessionForestSnapshot> => {
    if (hasBackend()) return call("sessions/activate_session_entry", { sessionId, entryId }) as Promise<SessionForestSnapshot>;
    if (!mockForests[sessionId]) mockForest(sessionId);
    const forest = mockForests[sessionId];
    if (!forest.entries.some(entry => entry.id === entryId)) throw new Error("Entry is not in this session");
    if (forest.head) forest.head.activeEntryId = entryId;
    forest.reasons.unshift({ id: nextEventId++, source: "session-forest", kind: "session.head_moved", entityId: sessionId, body: `Conversation head moved to ${entryId}; files were not changed`, createdAt: new Date().toISOString() });
    emitState(); return structuredClone(forest);
  },
  resolveReference: async (id: string): Promise<ResolveReferenceResult> => {
    if (hasBackend()) return call("sessions/resolve_reference", { id }) as Promise<ResolveReferenceResult>;
    const bare = id.replace(/^@session:/, "").replace(/^brio_/, "");
    const session = mockState.sessions.find(candidate => candidate.id === bare || (candidate.id.replace(/-/g, "").startsWith(bare) && bare.length === 8));
    if (session) {
      const head = mockForests[session.id]?.head ?? null;
      return {
        kind: "session",
        sessionId: session.id,
        label: session.label,
        harness: session.harness,
        workspaceId: session.workspaceId ?? null,
        parentSessionId: session.parentSessionId ?? null,
        depth: session.depth ?? 0,
        restorationMode: session.restorationMode,
        continuationFidelity: session.continuationFidelity,
        activeEntryId: head?.activeEntryId ?? null,
        latestCheckpointEntryId: head?.latestCheckpointEntryId ?? null,
        updatedAt: session.startedAt ?? null,
        authorized: true,
      };
    }
    for (const forest of Object.values(mockForests)) {
      const entry = forest.entries.find(candidate => candidate.id === bare);
      if (entry) {
        const summary = String(entry.payload?.text ?? entry.payload?.summary ?? entry.payload?.title ?? "") || "";
        return {
          kind: "entry",
          sessionId: forest.sessionId,
          entryId: entry.id,
          entryKind: entry.kind,
          sequence: Number(entry.sequence),
          summary,
          createdAt: entry.createdAt,
          authorized: true,
        };
      }
    }
    return { kind: "unknown", authorized: false };
  },
  forkSession: async (sessionId: string, entryId: string, title?: string | null, harness?: string | null, model?: string | null, worktreePolicy?: string | null): Promise<ForkSessionResult> => {
    if (hasBackend()) return call("sessions/fork_session", { sessionId, entryId, title, harness, model, worktreePolicy: worktreePolicy ?? "shared" }) as Promise<ForkSessionResult>;
    const source = mockState.sessions.find(session => session.id === sessionId);
    if (!source) throw new Error("Session to fork does not exist");
    if (source.kind === "worker") throw new Error("Worker sessions cannot be forked; fork an orchestrator or direct chat");
    const forest = mockForest(sessionId);
    const cutoff = forest.entries.findIndex(entry => entry.id === entryId);
    if (cutoff < 0) throw new Error("Entry is not in this session");
    const prefix = forest.entries.slice(0, cutoff + 1);
    const forkId = `fork-${nextEventId++}`;
    const entries = prefix.map((entry, index) => ({
      ...entry,
      sessionId: forkId,
      parentEntryId: index === 0 ? null : prefix[index - 1].id,
      sequence: index + 1,
      providerEventId: null,
      createdAt: new Date().toISOString(),
    }));
    const checkpoint = [...entries].reverse().find(entry => entry.kind === "checkpoint");
    const head: SessionForestSnapshot["head"] = {
      sessionId: forkId,
      activeEntryId: entries.at(-1)!.id,
      nativeProviderSessionId: null,
      restorationMode: "checkpoint_restored",
      resumeEligibility: "checkpoint_restored",
      latestCheckpointEntryId: checkpoint?.id ?? null,
      updatedAt: new Date().toISOString(),
    };
    mockForests[forkId] = { ...forest, sessionId: forkId, entries, head, leaves: [entries.at(-1)!] };
    mockState.sessions.push({
      ...source,
      id: forkId,
      label: title?.trim() || `Fork of ${source.label}`,
      title: title?.trim() || `Fork of ${source.label}`,
      harness: harness ?? source.harness,
      model: model ?? source.model,
      status: "idle",
      activeTurnId: null,
      providerSessionId: null,
      // A fork is a top-level conversation, not a delegated worker: the
      // agent-tree fields stay as the source had them and the lineage goes in
      // the fork fields. Mirrors `fork_session_records`.
      parentSessionId: null,
      depth: source.depth ?? 0,
      forkParentSessionId: sessionId,
      forkParentEntryId: entryId,
      restorationMode: "checkpoint_restored",
      continuationFidelity: "projected_at_boundary",
    });
    mockState.events.unshift(
      { id: nextEventId, source: "session-forest", kind: "fork.created", entityId: forkId, body: `Forked from ${sessionId} at ${entryId}`, createdAt: new Date().toISOString() },
    );
    nextEventId += 1;
    emitState();
    return { state: structuredClone(mockState) as BridgeState, sessionId: forkId, snapshot: structuredClone(mockForests[forkId]), fidelity: "projected_at_boundary" };
  },
  compactSession: async (sessionId: string): Promise<void> => {
    if (hasBackend()) return unit(call("sessions/compact_session", { sessionId }));
    if (!mockForests[sessionId]) mockForest(sessionId);
    const forest = mockForests[sessionId];
    const parent = forest.head?.activeEntryId ?? null;
    const sequence = Math.max(0, ...forest.entries.map(entry => entry.sequence));
    const checkpointId = `checkpoint-${nextEventId++}`;
    const compactionId = `compaction-${nextEventId++}`;
    const retainedId = `retained-${nextEventId++}`;
    forest.entries.push(
      forestEntry(checkpointId, sessionId, sequence + 1, "checkpoint", { schemaVersion: 1, summary: "Manual checkpoint", sourceAgent: sessionId }, parent),
      forestEntry(compactionId, sessionId, sequence + 2, "compaction", { schemaVersion: 1, summary: "Manual compaction", reason: "manual", firstRetainedEntryId: retainedId, sourceAgent: sessionId }, checkpointId),
      forestEntry(retainedId, sessionId, sequence + 3, "branch.summary", { summary: "Manual compaction boundary" }, compactionId)
    );
    if (forest.head) { forest.head.activeEntryId = retainedId; forest.head.latestCheckpointEntryId = checkpointId; }
    forest.leaves = [...forest.leaves.filter(entry => entry.id !== parent), forest.entries.at(-1)!];
    forest.reasons.unshift({ id: nextEventId++, source: "compaction", kind: "compaction.completed", entityId: sessionId, body: "manual", createdAt: new Date().toISOString() });
    emitState();
  },
  searchSessionEntries: async (sessionId: string, query: string, limit?: number | null, offset?: number | null): Promise<SearchSessionEntriesResult> => {
    if (hasBackend()) {
      return call("sessions/search_session_entries", {
        sessionId,
        query,
        ...(limit != null ? { limit } : {}),
        ...(offset ? { offset } : {}),
      });
    }
    if (!sessionId.trim()) throw new Error("Recall needs a session id; search cannot run across a workspace");
    const tokens = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    if (!tokens.length) throw new Error("Recall needs a word to search for in this chat");
    const forest = mockForest(sessionId);
    const kinds = new Set(["user.message", "assistant.message", "worker.result", "compaction", "checkpoint", "branch.summary"]);
    const hits = forest.entries
      .filter(entry => kinds.has(entry.kind))
      .filter(entry => {
        const body = `${entry.payload.text ?? ""} ${entry.payload.title ?? ""} ${entry.payload.summary ?? ""}`.toLowerCase();
        return tokens.every(token => body.includes(token));
      })
      .map(entry => ({
        entryId: entry.id,
        kind: entry.kind,
        sequence: entry.sequence,
        snippet: String(entry.payload.text ?? entry.payload.summary ?? entry.payload.title ?? ""),
        createdAt: entry.createdAt,
      }));
    // Page the mock the same way the server does, so the Show more affordance
    // is exercised by `bun run dev` and not only by the desktop app.
    const size = limit ?? 20;
    const start = offset ?? 0;
    return { sessionId, query, hits: hits.slice(start, start + size), offset: start, hasMore: hits.length > start + size };
  },
  /**
   * Find a chat across every chat from what the user remembers. Index only
   * unless `deep` is set; a deep call runs the model stage only when the
   * index is unsure, and can take seconds.
   */
  searchChats: async (query: string, options: { limit?: number; deep?: boolean } = {}): Promise<SearchChatsResult> => {
    if (hasBackend()) {
      return call("sessions/search_chats", {
        query,
        ...(options.limit != null ? { limit: options.limit } : {}),
        ...(options.deep ? { deep: true } : {}),
      });
    }
    return mockSearchChats(query, options);
  },
  /**
   * Write one session's durable record out as JSONL.
   *
   * The result is a path, never the transcript itself: a long session is
   * megabytes, and the point of the export is an artifact you can grep, diff
   * and hand to something that is not Bridge.
   */
  exportSessionTranscript: async (
    sessionId: string,
    options: { scope?: TranscriptExportScope; includeHidden?: boolean; destinationPath?: string } = {},
  ): Promise<ExportSessionTranscriptResult> => {
    if (hasBackend()) {
      return call("sessions/export_session_transcript", {
        sessionId,
        ...(options.scope ? { scope: options.scope } : {}),
        ...(options.includeHidden != null ? { includeHidden: options.includeHidden } : {}),
        ...(options.destinationPath ? { destinationPath: options.destinationPath } : {}),
      });
    }
    // Mock mode has no filesystem. Reporting a plausible path would be a lie a
    // reader could only catch by going to look for the file, so say plainly
    // that the export needs the desktop app.
    throw new Error("Exporting a transcript needs the desktop app; the browser preview has no session store to read.");
  },
  saveMemoryRecord: async (body: string, kind?: string | null, sessionId?: string | null): Promise<MemoryRecord> => {
    if (hasBackend()) {
      return call("memory/save_memory_record", {
        body,
        ...(kind ? { kind } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
    }
    const trimmed = body.trim();
    if (!trimmed) throw new Error("A memory pin needs some text. Empty bodies are not stored.");
    const now = new Date().toISOString();
    const record: MemoryRecord = {
      id: crypto.randomUUID(),
      scopeKey: "account:local",
      kind: kind?.trim() || "preference",
      body: trimmed,
      provenance: "user_explicit",
      status: "active",
      sourceSessionId: sessionId?.trim() || undefined,
      validFrom: now,
      createdAt: now,
      updatedAt: now,
    };
    mockMemoryRecords.unshift(record);
    emitMemoryChanged(record.scopeKey);
    return structuredClone(record);
  },
  listMemoryRecords: async (scopeKey: string, status?: string, page: MemoryPageRequest = {}): Promise<ListMemoryRecordsResult> => {
    if (hasBackend()) return call("memory/list_memory_records", {
      scopeKey,
      ...(status ? { status } : {}),
      ...(page.cursor ? { cursor: page.cursor } : {}),
      ...(page.limit ? { limit: page.limit } : {}),
    });
    const trimmed = scopeKey.trim();
    if (!trimmed) throw new Error("Memory scope is required; it cannot be empty or NULL");
    const wanted = status ?? "active";
    if (wanted !== "active" && wanted !== "proposed" && wanted !== "expired") throw new Error(`Memory list can show active, proposed or expired records, not '${wanted}'.`);
    const limit = page.limit ?? MEMORY_PAGE_SIZE;
    if (limit < 1 || limit > MEMORY_PAGE_SIZE) throw new Error(`A memory page holds 1 to ${MEMORY_PAGE_SIZE} records.`);
    // Core's order and keyset: newest change first, ties by id, and a cursor
    // that names where the last page ended.
    const matching = mockMemoryRecords
      .filter(record => record.scopeKey === trimmed && record.status === wanted)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    let start = 0;
    if (page.cursor) {
      let after: { status: string; updatedAt: string; id: string };
      try { after = JSON.parse(atob(page.cursor)); } catch { throw new Error("That memory page cursor is not valid. Reload the list from its first page."); }
      if (after.status !== wanted) throw new Error(`That memory page cursor lists ${after.status} records, not ${wanted} ones.`);
      start = matching.findIndex(record => record.updatedAt < after.updatedAt || (record.updatedAt === after.updatedAt && record.id < after.id));
      if (start < 0) start = matching.length;
    }
    const records = matching.slice(start, start + limit);
    const last = records[records.length - 1];
    const more = start + limit < matching.length;
    return {
      scopeKey: trimmed,
      records: records.map(record => structuredClone(record)),
      total: matching.length,
      ...(more && last ? { nextCursor: btoa(JSON.stringify({ status: wanted, updatedAt: last.updatedAt, id: last.id })) } : {}),
    };
  },
  reviewMemoryRecords: async (approve: string[], reject: string[], scopeKey = "account:local"): Promise<ReviewMemoryRecordsResult> => {
    if (hasBackend()) return call("memory/review_memory_records", { scopeKey, approve, reject });
    if (approve.length + reject.length > 200) throw new Error("One review can decide at most 200 memory records.");
    const both = approve.find(id => reject.includes(id));
    if (both) throw new Error(`Memory record '${both}' cannot be approved and rejected in one review.`);
    const result: ReviewMemoryRecordsResult = { scopeKey, approved: [], rejected: [], refused: [] };
    const now = new Date().toISOString();
    for (const [id, approving] of [...approve.map(id => [id, true] as const), ...reject.map(id => [id, false] as const)]) {
      const record = mockMemoryRecords.find(item => item.id === id);
      if (!record) { result.refused.push({ id, reason: "This memory record does not exist." }); continue; }
      if (record.status !== "proposed") { result.refused.push({ id, reason: `This record is already ${record.status}, not waiting for review.` }); continue; }
      record.status = approving ? "active" : "rejected";
      if (approving) mockSupersedeTarget(record);
      record.updatedAt = now;
      if (approving) result.approved.push(id); else result.rejected.push(id);
    }
    if (result.approved.length || result.rejected.length) emitMemoryChanged(scopeKey);
    return result;
  },
  supersedeMemoryRecord: async (recordId: string, body: string, kind?: string | null): Promise<MemoryRecord> => {
    if (hasBackend()) return call("memory/supersede_memory_record", { recordId, body, ...(kind ? { kind } : {}) });
    const old = mockMemoryRecords.find(item => item.id === recordId && item.status === "active");
    if (!old) throw new Error("Only an active memory record can be superseded.");
    const trimmed = body.trim();
    if (!trimmed) throw new Error("A memory pin needs some text. Empty bodies are not stored.");
    const now = new Date().toISOString();
    old.status = "superseded";
    old.validTo = now;
    old.updatedAt = now;
    const record: MemoryRecord = {
      id: crypto.randomUUID(),
      scopeKey: old.scopeKey,
      kind: kind?.trim() || old.kind,
      body: trimmed,
      provenance: "user_explicit",
      status: "active",
      sourceSessionId: old.sourceSessionId,
      supersedes: old.id,
      validFrom: now,
      createdAt: now,
      updatedAt: now,
    };
    mockMemoryRecords.unshift(record);
    emitMemoryChanged(record.scopeKey);
    return structuredClone(record);
  },
  approveMemoryRecord: async (recordId: string): Promise<MemoryRecord> => {
    if (hasBackend()) return call("memory/approve_memory_record", { recordId });
    const record = mockMemoryRecords.find(item => item.id === recordId && item.status === "proposed");
    if (!record) throw new Error("Only a proposed memory record can be approved.");
    record.status = "active";
    record.updatedAt = new Date().toISOString();
    mockSupersedeTarget(record);
    emitMemoryChanged(record.scopeKey);
    return structuredClone(record);
  },
  rejectMemoryRecord: async (recordId: string): Promise<MemoryRecord> => {
    if (hasBackend()) return call("memory/reject_memory_record", { recordId });
    const record = mockMemoryRecords.find(item => item.id === recordId && item.status === "proposed");
    if (!record) throw new Error("Only a proposed memory record can be rejected.");
    record.status = "rejected";
    record.updatedAt = new Date().toISOString();
    emitMemoryChanged(record.scopeKey);
    return structuredClone(record);
  },
  getConsolidationSettings: async (): Promise<MemoryConsolidationSettings> => {
    if (hasBackend()) return call("memory/get_consolidation_settings");
    const heldRecords = mockMemoryRecords.filter(item => item.scopeKey === "account:local" && item.status === "active").length;
    return { scopeKey: "account:local", mode: mockConsolidationMode, maxRecords: mockMemoryMaxRecords, heldRecords, allowRemoval: false, debounceSeconds: 600, dreamHour: mockDreamHour };
  },
  /** Nightly cleanup on (`propose`) or `off`, and the local hour it dreams at. */
  updateConsolidationSettings: async (mode: string, dreamHour?: number): Promise<MemoryConsolidationSettings> => {
    if (hasBackend()) return call("memory/update_consolidation_settings", { mode, ...(dreamHour === undefined ? {} : { dreamHour }) });
    if (mode !== "off" && mode !== "propose") throw new Error(`Unknown consolidation mode '${mode}'. Use off or propose.`);
    if (dreamHour !== undefined && (dreamHour < 0 || dreamHour > 23)) throw new Error(`The dream hour is a local hour from 0 to 23, not ${dreamHour}.`);
    mockConsolidationMode = mode;
    if (dreamHour !== undefined) mockDreamHour = dreamHour;
    emitMemoryChanged("account:local");
    return bridgeApi.getConsolidationSettings();
  },
  /** "Dream now": the host runs it on its next maintenance tick. */
  startDream: async (): Promise<MemoryDreamStarted> => {
    if (hasBackend()) return call("memory/start_dream");
    return { runId: "dream-mock", alreadyOpen: false };
  },
  getDreamReport: async (runId: string): Promise<MemoryDreamReport> => {
    if (hasBackend()) return call("memory/get_dream_report", { runId });
    const report = mockDreams[runId];
    if (!report) throw new Error(`No dream has the id '${runId}'.`);
    return structuredClone(report);
  },
  undoDreamOperation: async (runId: string, opIndex: number): Promise<MemoryDreamUndoResult> => {
    if (hasBackend()) return call("memory/undo_dream_operation", { runId, opIndex });
    return mockUndo(runId, [opIndex]);
  },
  undoDream: async (runId: string): Promise<MemoryDreamUndoResult> => {
    if (hasBackend()) return call("memory/undo_dream", { runId });
    const open = (mockDreams[runId]?.operations ?? []).filter(operation => !operation.undoneAt).map(operation => operation.index);
    return mockUndo(runId, open);
  },
  /** The repositories a memory can be about, and what each holds. */
  memoryProjects: async (): Promise<ListMemoryProjectsResult> => {
    if (hasBackend()) return call("memory/list_memory_projects");
    const scopes = [...new Set(["project:acme/storefront", "project:acme/docs", "project:acme/mobile", ...mockMemoryRecords.map(record => record.scopeKey)])]
      .filter(scopeKey => scopeKey.startsWith("project:"));
    const count = (scopeKey: string, status: string) => mockMemoryRecords.filter(record => record.scopeKey === scopeKey && record.status === status).length;
    return {
      projects: scopes
        .map(scopeKey => ({ scopeKey, name: scopeKey.slice("project:".length), active: count(scopeKey, "active"), waiting: count(scopeKey, "proposed"), retired: count(scopeKey, "expired") }))
        .sort((a, b) => (b.active + b.waiting) - (a.active + a.waiting) || a.name.localeCompare(b.name)),
    };
  },
  /** Reads one chat for rules and memories now. Answers as the reading starts.
   *  `restOf` is the finished reading to go on from. */
  learnFromChat: async (sessionId: string, restOf?: string): Promise<ChatLearning> => {
    if (hasBackend()) return call("memory/learn_from_chat", { sessionId, restOf });
    const learning: ChatLearning = { runId: crypto.randomUUID(), sessionId, status: "reading", rules: [], memories: [], alreadyKnown: 0, more: false };
    mockChatLearnings.set(learning.runId, learning);
    return structuredClone(learning);
  },
  /** How a reading is going, and what it learned. */
  getChatLearning: async (runId: string): Promise<ChatLearning> => {
    if (hasBackend()) return call("memory/get_chat_learning", { runId });
    const learning = mockChatLearnings.get(runId);
    if (!learning) throw new Error("That reading no longer exists.");
    if (learning.status === "reading") {
      const now = new Date().toISOString();
      const taught = (id: string, body: string, over: Partial<MemoryRecord>): MemoryRecord =>
        ({ id, scopeKey: "project:acme/storefront", kind: "code_prefer", body, provenance: "model_proposal", status: "active", validFrom: now, createdAt: now, updatedAt: now, ...over });
      const rule = taught(crypto.randomUUID(), "Run only the tests for the files you changed, not the whole suite.", { layer: "taste", evidenceCount: 1, outcomeScore: 1 });
      const memory = taught(crypto.randomUUID(), "The storefront's checkout ships behind a flag until February 2027.", { kind: "decision" });
      mockTasteRules.unshift(rule);
      mockMemoryRecords.unshift(memory);
      Object.assign(learning, { status: "done", rules: [{ record: rule, said: "stop running the whole suite, just the changed ones" }], memories: [memory], alreadyKnown: 2 });
      emitMemoryChanged(rule.scopeKey);
    }
    return structuredClone(learning);
  },
  /** Moves a saved or waiting memory between Memories and a project. The answer has a new id. */
  moveMemoryRecord: async (recordId: string, scopeKey: string): Promise<MemoryRecord> => {
    if (hasBackend()) return call("memory/move_memory_record", { recordId, scopeKey });
    const old = mockMemoryRecords.find(item => item.id === recordId && (item.status === "active" || item.status === "proposed"));
    if (!old) throw new Error("Only a saved or waiting memory can move.");
    if (old.scopeKey === scopeKey) throw new Error("This memory is already there.");
    const now = new Date().toISOString();
    const record: MemoryRecord = { ...structuredClone(old), id: crypto.randomUUID(), scopeKey, supersedes: old.status === "active" ? old.id : undefined, validFrom: now, createdAt: now, updatedAt: now };
    old.status = "superseded";
    mockMemoryRecords.unshift(record);
    emitMemoryChanged(scopeKey);
    return structuredClone(record);
  },
  /** Saved memories that may not be worth keeping. No model is called. */
  /** What the memories are about: the nightly clean-up's named groups. */
  memoryTopics: async (): Promise<MemoryTopics> => {
    if (hasBackend()) return call("memory/get_topics");
    const listed = mockMemoryRecords.filter(record => record.scopeKey === "account:local" && (record.status === "active" || record.status === "proposed"));
    const brief = ({ id, status, kind, body }: MemoryRecord) => ({ id, status, kind, body });
    const topics = MOCK_TOPICS.map(topic => ({ ...topic, records: listed.filter(record => topic.records.includes(record.id)).map(brief) })).filter(topic => topic.records.length > 0);
    const sorted = new Set(topics.flatMap(topic => topic.records.map(record => record.id)));
    return { scopeKey: "account:local", topics, unsorted: listed.filter(record => !sorted.has(record.id)).map(brief), sortedAt: daysAgo(0.3) };
  },
  /** The chats memories and rules came from, to name them in a list. */
  memorySources: async (): Promise<MemorySources> => {
    if (hasBackend()) return call("memory/get_memory_sources");
    return { chats: [...new Set(Object.values(MOCK_STORIES).map(story => story.source))].map(mockMemoryChat) };
  },
  /** What the person said that a memory came from, and the chats that have
   *  been given it since. */
  memoryStory: async (recordId: string): Promise<MemoryStory> => {
    if (hasBackend()) return call("memory/get_memory_story", { recordId });
    const story = MOCK_STORIES[recordId];
    if (!story) return { recordId, chats: [], chatCount: 0 };
    const chats = (story.later ?? []).map(mockMemoryChat);
    return { recordId, source: mockMemoryChat(story.source), said: story.said, chats, chatCount: story.count ?? chats.length };
  },
  /** What a chat started now would be told. Reads only. */
  newChatMemories: async (): Promise<NewChatMemories> => {
    if (hasBackend()) return call("memory/get_new_chat_memories");
    if (!mockMemoryInjection) return { enabled: false, items: [], leftOut: 0, charsUsed: 0, charsMax: 4000 };
    const items = mockMemoryRecords.filter(record => record.scopeKey === "account:local" && record.status === "active")
      .map(record => ({ recordId: record.id, body: record.body, kind: record.kind, reason: "explicit pin" }));
    return { enabled: true, items, leftOut: 0, charsUsed: items.reduce((sum, item) => sum + item.body.length + 40, 400), charsMax: 4000 };
  },
  memoryCleanupSuggestions: async (): Promise<MemoryCleanupSuggestions> => {
    if (hasBackend()) return call("memory/get_cleanup_suggestions");
    return { scopeKey: "account:local", suggestions: mockCleanupSuggestions() };
  },
  /** Move suggestions to Retired, or keep them so they are not suggested again. */
  cleanUpMemory: async (retire: string[], keep: string[]): Promise<MemoryCleanUpResult> => {
    if (hasBackend()) return call("memory/clean_up", { retire, keep });
    const suggested = new Set(mockCleanupSuggestions().map(entry => entry.record.id));
    const result: MemoryCleanUpResult = { retired: [], kept: [], refused: [] };
    const now = new Date().toISOString();
    for (const [id, retiring] of [...retire.map(id => [id, true] as const), ...keep.map(id => [id, false] as const)]) {
      const record = mockMemoryRecords.find(item => item.id === id);
      if (!record || !suggested.has(id)) { result.refused.push({ id, reason: "This memory changed since, so it was left as it is." }); continue; }
      if (retiring) { record.status = "expired"; record.validTo = now; record.updatedAt = now; result.retired.push(id); }
      else { mockKeptMemories.add(id); result.kept.push(id); }
    }
    if (result.retired.length || result.kept.length) emitMemoryChanged("account:local");
    return result;
  },
  /** How memory cleans itself up: proposal expiry, retiring unused memories, the queue's own cap. */
  getRetentionSettings: async (): Promise<MemoryRetentionSettings> => {
    if (hasBackend()) return call("memory/get_retention_settings");
    return mockRetentionSettings();
  },
  setRetentionSettings: async (proposalTtlDays: number, retireUnusedAfterDays: number | null): Promise<MemoryRetentionSettings> => {
    if (hasBackend()) return call("memory/set_retention_settings", { proposalTtlDays, ...(retireUnusedAfterDays ? { retireUnusedAfterDays } : {}) });
    if (![3, 7, 14, 30].includes(proposalTtlDays)) throw new Error(`Proposals can wait 3, 7, 14 or 30 days for review, not ${proposalTtlDays}.`);
    if (retireUnusedAfterDays !== null && ![30, 90, 180].includes(retireUnusedAfterDays)) throw new Error(`Unused memories can retire after 30, 90 or 180 days, or never; not ${retireUnusedAfterDays}.`);
    mockRetention = { proposalTtlDays, retireUnusedAfterDays };
    emitMemoryChanged("account:local");
    return mockRetentionSettings();
  },
  /** A retired or expired memory comes back as a new active record that supersedes it. */
  restoreMemoryRecord: async (recordId: string): Promise<MemoryRecord> => {
    if (hasBackend()) return call("memory/restore_memory_record", { recordId });
    const old = mockMemoryRecords.find(item => item.id === recordId && item.status === "expired");
    if (!old) throw new Error("Only a retired or expired memory can be restored.");
    const now = new Date().toISOString();
    const record: MemoryRecord = { ...structuredClone(old), id: crypto.randomUUID(), status: "active", supersedes: old.id, validFrom: now, validTo: undefined, createdAt: now, updatedAt: now };
    old.status = "superseded";
    mockKeptMemories.add(record.id);
    mockMemoryRecords.unshift(record);
    emitMemoryChanged(record.scopeKey);
    return structuredClone(record);
  },
  getExtractionSettings: async (): Promise<MemoryExtractionSettings> => {
    if (hasBackend()) return call("memory/get_extraction_settings");
    return structuredClone(mockExtractionSettings);
  },
  /** What an extraction runs on is the memory model (`setMemoryModel`). */
  updateExtractionSettings: async (mode: string): Promise<MemoryExtractionSettings> => {
    if (hasBackend()) return call("memory/update_extraction_settings", { mode });
    if (mode !== "remember" && mode !== "propose" && mode !== "auto_apply") {
      throw new Error(`Unknown extraction mode '${mode}'. Use remember, propose, or auto_apply.`);
    }
    mockExtractionSettings = { ...mockExtractionSettings, mode };
    return structuredClone(mockExtractionSettings);
  },
  /** The one harness and model extraction, nightly cleanup and automatic approval run on. */
  getMemoryModel: async (): Promise<MemoryModelSettings> => {
    if (hasBackend()) return call("memory/get_memory_model");
    return mockMemoryModel();
  },
  /** Both pin the memory model; neither clears the pin, so the new-chat model is used. */
  setMemoryModel: async (harness?: string | null, model?: string | null): Promise<MemoryModelSettings> => {
    if (hasBackend()) return call("memory/set_memory_model", { ...(harness ? { harness } : {}), ...(model ? { model } : {}) });
    if (Boolean(harness) !== Boolean(model)) throw new Error("Pin both a harness and a model, or neither to use your new-chat model.");
    if (harness && harness !== "claude") throw new Error(`${harness} cannot run memory jobs, which must be tool-free.`);
    mockMemoryModelPin = harness && model ? { harness, model } : undefined;
    emitMemoryChanged("account:local");
    return mockMemoryModel();
  },
  getMemoryInjection: async (): Promise<MemoryInjectionSettings> => {
    if (hasBackend()) return call("memory/get_memory_injection");
    return { scopeKey: "account:local", enabled: mockMemoryInjection };
  },
  setMemoryInjection: async (enabled: boolean): Promise<MemoryInjectionSettings> => {
    if (hasBackend()) return call("memory/set_memory_injection", { enabled });
    mockMemoryInjection = enabled;
    return { scopeKey: "account:local", enabled };
  },
  getPacketAudit: async (sessionId: string): Promise<MemoryPacketAudit> => {
    if (hasBackend()) return call("memory/get_packet_audit", { sessionId });
    // The mock packet is the active recall-eligible pins, so the transcript's
    // "Recalled N memories" note is exercisable under `bun run dev`.
    const selected = mockMemoryRecords
      .filter(record => record.status === "active" && RECALL_ELIGIBLE.includes(record.id))
      .map(record => ({ recordId: record.id, body: record.body, kind: record.kind, reason: "explicit pin" }));
    return { sessionId, selected, tokenEstimate: selected.reduce((sum, item) => sum + Math.ceil(item.body.length / 4), 0) };
  },
  getMemoryCapabilities: async (): Promise<MemoryCapabilities> => {
    if (hasBackend()) return call("memory/get_memory_capabilities");
    return {
      ledger: { exists: true, scopeKey: "account:local", maxBodyChars: 4000, kinds: ["preference", "fact", "decision", "constraint"] },
      providerNative: [
        { harness: "claude", command: "memory", description: "Edit CLAUDE.md memory files" },
        { harness: "codex", command: "memories", description: "Configure memory use and generation" },
      ],
    };
  },
  deleteMemoryRecord: async (recordId: string): Promise<MemoryRecord> => {
    if (hasBackend()) return call("memory/delete_memory_record", { recordId });
    const record = [...mockMemoryRecords, ...mockTasteRules].find(item => item.id === recordId && item.status === "active");
    if (!record) throw new Error("That memory pin is not active (unknown id or already forgotten).");
    const closedAt = new Date().toISOString();
    record.status = "deleted";
    record.validTo = closedAt;
    record.updatedAt = closedAt;
    emitMemoryChanged(record.scopeKey);
    return structuredClone(record);
  },
  // Memory read-only aggregations, folded from the retrieval audits and the run
  // tables by the host. Display-only: they grant nothing and rank nothing. The
  // mock host folds the deterministic audit above so the surface is exercisable.
  memoryRecallStats: async (scopeKey: string): Promise<MemoryRecallStats> => {
    const trimmed = scopeKey.trim();
    if (!trimmed) throw new Error("Memory scope is required; it cannot be empty or NULL");
    if (hasBackend()) return call("memory/get_recall_stats");
    return deriveRecallStats(mockMemoryRecords.filter(record => record.scopeKey === trimmed), mockPacketAudit);
  },
  memoryActivityLog: async (scopeKey: string): Promise<MemoryActivityEntry[]> => {
    if (!scopeKey.trim()) throw new Error("Memory scope is required; it cannot be empty or NULL");
    if (hasBackend()) return (await call("memory/get_activity_log")).entries;
    return structuredClone(mockActivityLog);
  },
  // Without `refresh` this reads the stored report; running the model is always
  // an explicit action, because it sends memory text to the harness.
  /** Taste rules in one status across every repository. The preview starts
   *  with none; learning from a chat adds one. */
  listTasteRules: (status?: "active" | "proposed" | "paused" | "rejected" | "expired"): Promise<ListTasteRulesResult> =>
    hasBackend() ? call("taste/list_taste_rules", { status: status ?? null }) : Promise.resolve({ rules: structuredClone(mockTasteRules.filter(rule => rule.status === (status ?? "active"))) }),
  /** The review decisions behind one taste rule, oldest first. */
  getTasteEvidence: (recordId: string): Promise<TasteEvidence> =>
    hasBackend() ? call("taste/get_taste_evidence", { recordId }) : Promise.resolve({ signals: [], swept: 0 }),
  /** Pause, resume or pin a taste rule. */
  setTasteRuleState: (recordId: string, change: { state?: "active" | "paused"; pinned?: boolean }): Promise<MemoryRecord> =>
    hasBackend()
      ? call("taste/set_taste_rule_state", { recordId, state: change.state ?? null, pinned: change.pinned ?? null })
      : Promise.reject(new Error("Taste rules need the desktop app.")),
  /** What writing a repository's rules into AGENTS.md, CLAUDE.md and
   *  .cursor/BUGBOT.md would change (`write: false`), or write them. */
  exportTasteRules: (params: ExportTasteRulesParams): Promise<ExportTasteRulesResult> =>
    hasBackend() ? call("taste/export_taste_rules", params) : Promise.reject(new Error("Taste rules need the desktop app.")),
  /** What reading those files back would change (`apply: false`), or apply it. */
  importTasteRules: (params: ImportTasteRulesParams): Promise<ImportTasteRulesResult> =>
    hasBackend() ? call("taste/import_taste_rules", params) : Promise.reject(new Error("Taste rules need the desktop app.")),
  /** Tool requests you keep answering the same way. Suggestions only. */
  listPermissionSuggestions: (): Promise<PermissionSuggestionList> =>
    hasBackend() ? call("taste/list_permission_suggestions") : Promise.resolve({ suggestions: [] }),
  dismissPermissionSuggestion: (key: string): Promise<PermissionSuggestionList> =>
    hasBackend() ? call("taste/dismiss_permission_suggestion", { key }) : Promise.resolve({ suggestions: [] }),
  /** A rule the person writes, active at once. */
  addTasteRule: (params: AddTasteRuleParams): Promise<MemoryRecord> =>
    hasBackend() ? call("taste/add_taste_rule", params) : Promise.reject(new Error("Taste rules need the desktop app.")),
  memoryInsights: (refresh: boolean): Promise<MemoryInsightsResult> => {
    if (hasBackend()) return call("memory/get_insights", { refresh });
    return new Promise(resolve => setTimeout(() => {
      if (!refresh) return resolve(structuredClone(mockMemoryInsights));
      const stats = deriveRecallStats(mockMemoryRecords.filter(record => record.scopeKey === "account:local"), mockPacketAudit);
      mockMemoryInsights = {
        status: "ready",
        generatedAt: new Date().toISOString(),
        harness: "claude",
        model: "claude-sonnet-5-5",
        report: {
          headline: "Most of what you pinned is reaching prompts",
          summary: `${stats.recalledRecords} of ${stats.activeRecords} active memories reached a packet in the last 14 days. Preferences carry most of the weight; a few older facts have never been recalled.`,
          highlights: [
            { title: "Preferences do the work", detail: "Your preference pins are recalled far more often than facts.", tone: "good" },
            { title: "Some memories sit idle", detail: "Several active memories were never recalled in 14 days.", tone: "watch" },
            { title: "Review queue is growing", detail: "Suggested memories are waiting for a decision.", tone: "neutral" },
          ],
          themes: [
            { label: "Workflow rules", share: 0.45, example: "how checks and commits are run" },
            { label: "Design direction", share: 0.35, example: "visual language decisions" },
            { label: "Environment facts", share: 0.2, example: "tooling and machine setup" },
          ],
          recommendations: ["Retire the memories that were never recalled and are no longer true.", "Merge the overlapping workflow notes into one pin."],
          stats: { ...stats, perRecord: [] },
          memoriesAnalysed: stats.activeRecords,
        },
      };
      resolve(structuredClone(mockMemoryInsights));
    }, refresh ? 900 : 0));
  },
  addProject: async (path: string): Promise<BridgeState> => {
    if (hasBackend()) return call("projects/add_project", { path });
    const name = path.split("/").filter(Boolean).at(-1) || "Repository";
    mockState.projects.push({ id: crypto.randomUUID(), name, path, createdAt: new Date().toISOString() }); emitState(); return snapshot();
  },
  createWorkspace: async (title: string): Promise<BridgeState> => {
    if (hasBackend()) return call("workspaces/create_workspace", { title });
    const id = crypto.randomUUID();
    mockState.workspaces.push({ id, projectId: null, city: null, title, branch: null, path: null, status: "idle", dirtyFiles: 0, additions: 0, deletions: 0, createdAt: new Date().toISOString() });
    emitState(); return snapshot();
  },
  createChat: async (harness: Harness, model: string | null, title: string | null, purpose?: "storage" | "notes", autoMode?: boolean): Promise<BridgeState> => {
    if (hasBackend()) return call("sessions/create_chat", { harness, model, title, ...(purpose ? { purpose } : {}), ...(autoMode ? { autoMode } : {}) });
    const id = crypto.randomUUID();
    mockState.sessions.push({ id, workspaceId: null, harness, label: title || "New chat", status: "idle", startedAt: null, endedAt: null, contextPercent: null, usagePercent: null, metricSource: "estimated", providerSessionId: null, activeTurnId: null, model, requestedTier: "fast", restorationMode: "fresh", continuationFidelity: "native", title, kind: "direct", cwd: null, ...(autoMode ? { autoMode: true, autoRunState: "planning" as const } : {}) }); emitState(); return snapshot();
  },
  createAsideChat: async (sourceSessionId: string, harness: Harness, model: string | null, title: string | null): Promise<CreateAsideChatResult> => {
    if (hasBackend()) return call("sessions/create_aside_chat", { sourceSessionId, harness, model, title });
    const source = mockState.sessions.find(item => item.id === sourceSessionId);
    if (!source) throw new Error("Aside source session does not exist");
    const id = crypto.randomUUID();
    mockState.sessions.push({
      id,
      workspaceId: source.workspaceId,
      harness,
      label: title || "New aside",
      status: "idle",
      startedAt: null,
      endedAt: null,
      contextPercent: null,
      usagePercent: null,
      metricSource: "estimated",
      providerSessionId: null,
      activeTurnId: null,
      model,
      requestedTier: "standard",
      restorationMode: "fresh",
      continuationFidelity: "projected_at_boundary",
      title,
      kind: "direct",
      cwd: source.cwd ?? null,
    });
    emitState();
    return {
      state: snapshot(),
      sourceSessionId,
      sessionId: id,
      handoffStatus: "carried",
      fidelity: "projected_at_boundary",
    };
  },
  createWorkspaceSession: async (workspaceId: string, createWorktree = false, kind: WorkspaceSessionKind = "orchestrator", harness?: Harness, model?: string | null, autoMode?: boolean): Promise<BridgeState> => {
    if (hasBackend()) return call("sessions/create_workspace_session", { workspaceId, createWorktree, kind, harness, model, ...(autoMode ? { autoMode } : {}) });
    const id = crypto.randomUUID();
    const workspace = mockState.workspaces.find(item => item.id === workspaceId);
    if (createWorktree && !workspace?.projectId) throw new Error("Connect a Git repository before creating an isolated worktree");
    const cwd = createWorktree ? `/tmp/bridge/worktrees/${id}` : workspace?.path ?? null;
    mockState.sessions.push({ id, workspaceId, harness: kind === "direct" ? harness ?? "codex" : "codex", label: kind === "direct" ? "Chat" : "Orchestrator", status: "idle", startedAt: null, endedAt: null, contextPercent: null, usagePercent: null, metricSource: "estimated", providerSessionId: null, activeTurnId: null, model: kind === "direct" ? model ?? null : null, requestedTier: "fast", restorationMode: "fresh", continuationFidelity: "native", title: null, kind, cwd, ...(autoMode ? { autoMode: true, autoRunState: "planning" as const } : {}) }); emitState(); return snapshot();
  },
  /** `account` is an extra sign-in's id, or the harness id for the user's own
   *  login; omitted keeps the chat's account on the same harness. */
  updateChatModel: async (sessionId: string, harness: Harness, model: string | null, effort?: string | null, account?: string, speed?: string): Promise<BridgeState> => {
    if (hasBackend()) return call("sessions/update_chat_model", { sessionId, harness, model, effort, ...(account === undefined ? {} : { account }), ...(speed === undefined ? {} : { speed }) });
    const session = mockState.sessions.find(item => item.id === sessionId);
    if (session?.activeTurnId) throw new Error("Wait for the current response before switching models");
    if (session && ["direct", "orchestrator"].includes(session.kind ?? "")) {
      const nextAccount = account === undefined ? (session.harness === harness ? session.account ?? null : null) : normalizeAccount(harness, account);
      session.harness = harness; session.model = model; session.account = nextAccount; if (effort) session.effort = effort; if (speed !== undefined) session.speed = speed; session.status = "idle"; session.stopReason = null; session.providerSessionId = null; session.restorationMode = "fresh";
    }
    emitState(); return snapshot();
  },
  carrySessionHandoff: async (targetSessionId: string, sourceSessionId: string): Promise<boolean> => {
    if (hasBackend()) return (await call("sessions/carry_session_handoff", { targetSessionId, sourceSessionId })).carried;
    return false;
  },
  listSlashCommands: async (sessionId?: string): Promise<SlashCommand[]> => {
    if (hasBackend()) return call("slash/list_slash_commands", { sessionId: sessionId ?? null });
    const harness = mockState.sessions.find(session => session.id === sessionId)?.harness;
    const commands: SlashCommand[] = [
      { name: "clear", description: "Start fresh in this chat", harness: "bridge", kind: "builtin" },
      { name: "compact", description: "Compact this chat's context", harness: "bridge", kind: "builtin" },
      { name: "btw", description: "Open a side chat", harness: "bridge", kind: "builtin" },
      ...mockSkills.personal.flatMap(skill => skill.providers.map(provider => ({ name: skill.name, description: skill.description, harness: provider, kind: "skill" }))),
      ...mockSkills.community.flatMap(skill => skill.providerStates.filter(state => state.installed).map(state => ({ name: skill.slug, description: skill.description, harness: state.provider, kind: "skill" }))),
    ];
    return commands.filter(command => !harness || command.harness === "bridge" || command.harness === harness);
  },
  resolveSlashCommand: async (sessionId: string, text: string): Promise<SlashCommandResolve | null> => {
    if (hasBackend()) return call("slash/resolve_slash_command", { sessionId, text });
    return null;
  },
  listWorkspaceFiles: (sessionId: string): Promise<string[]> => hasBackend()
    ? call("workspaces/list_workspace_files", { sessionId })
    : Promise.resolve(["README.md", "docs/delegation-policy.md", "src/App.tsx", "src/api.ts", "src/types.ts", "src/auth/client.ts", "src/auth/tokenStore.ts", "src/components/PolicyCard.tsx", "src-tauri/src/lib.rs", "src-tauri/bridge-core/src/policy.rs", "src-tauri/bridge-core/src/policy_coordinator.rs", "src-tauri/bridge-core/tests/policy_tests.rs"]),
  connectWorkspaceFolder: async (workspaceId: string, path: string): Promise<BridgeState> => {
    if (hasBackend()) return call("workspaces/connect_workspace_folder", { workspaceId, path });
    const workspace = mockState.workspaces.find(item => item.id === workspaceId); if (workspace) { workspace.path = path; workspace.branch = "main"; }
    const firstRun = mockFirstRunScenario();
    if (workspace && firstRun) {
      // The core links a repository to a project and accepts a plain folder without one.
      if (firstRun === "plain" && path === MOCK_DEMO_FOLDER) { workspace.projectId = null; workspace.branch = null; }
      else {
        const projectId = crypto.randomUUID();
        mockState.projects.push({ id: projectId, name: path.split("/").filter(Boolean).pop() ?? "project", path, createdAt: new Date().toISOString() });
        workspace.projectId = projectId;
      }
    }
    emitState(); return snapshot();
  },
  cloneWorkspaceRepo: async (url: string, destination?: string): Promise<BridgeState> => {
    if (hasBackend()) return call("workspaces/clone_workspace_repo", { url, destination: destination || null });
    const title = url.trim().replace(/\/$/, "").split(/[/:]/).pop()?.replace(/\.git$/, "") || "project";
    const id = crypto.randomUUID(); mockState.workspaces.push({ id, title, status: "idle", path: destination || `/tmp/bridge/projects/${title}`, projectId: id, city: "Kyoto", branch: "main", dirtyFiles: 0, additions: 0, deletions: 0, createdAt: new Date().toISOString() }); emitState(); return snapshot();
  },
  startChat: async (sessionId: string): Promise<BridgeState> => {
    if (hasBackend()) return call("sessions/start_chat", { sessionId });
    const session = mockState.sessions.find(item => item.id === sessionId);
    if (session) { session.status = "working"; session.stopReason = null; session.startedAt = new Date().toISOString(); session.endedAt = null; session.providerSessionId = session.providerSessionId ?? `mock-${crypto.randomUUID()}`; session.restorationMode = "fresh"; appendAgent(session.id, "session.started", { status: "working" }); }
    emitState(); return snapshot();
  },
  startChatSession: async (sessionId: string): Promise<StartChatSessionResult> => {
    if (hasBackend()) return call("sessions/start_chat_session", { sessionId });
    await bridgeApi.startChat(sessionId);
    const session = mockState.sessions.find(item => item.id === sessionId);
    if (!session) throw new Error("This conversation is no longer available");
    return { session };
  },
  startSession: async (workspaceId: string, harness?: Harness | null, model?: string | null): Promise<BridgeState> => {
    if (hasBackend()) return call("sessions/start_session", { workspaceId, harness: harness ?? null, model: model ?? null });
    const resolvedHarness = harness ?? "codex";
    let session = mockState.sessions.find(item => item.workspaceId === workspaceId && item.harness === resolvedHarness);
    if (!session) { session = { id: crypto.randomUUID(), workspaceId, harness: resolvedHarness, label: "Orchestrator", status: "idle", startedAt: null, endedAt: null, contextPercent: null, usagePercent: null, metricSource: "estimated", model: model ?? "gpt-5.6-luna", requestedTier: "fast", restorationMode: "fresh", continuationFidelity: "native", kind: "orchestrator" }; mockState.sessions.push(session); }
    session.restorationMode = session.providerSessionId ? "native" : "fresh"; session.status = "working"; session.stopReason = null; session.startedAt = new Date().toISOString(); session.endedAt = null; session.providerSessionId = session.providerSessionId ?? `mock-${crypto.randomUUID()}`; session.model = model ?? session.model ?? "gpt-5.6-luna"; session.label = "Orchestrator";
    const workspace = mockState.workspaces.find(item => item.id === workspaceId); if (workspace) workspace.status = "working";
    appendAgent(session.id, "session.started", { status: "working" }); emitState(); return snapshot();
  },
  stopSession: async (sessionId: string): Promise<BridgeState> => {
    if (hasBackend()) return call("sessions/stop_session", { sessionId });
    const session = mockState.sessions.find(item => item.id === sessionId); if (session) { session.status = "stopped"; session.stopReason = null; session.endedAt = new Date().toISOString(); session.activeTurnId = null; }
    emitState(); return snapshot();
  },
  recordClientLatency: (sessionId: string, flow: "new_chat" | "send", steps: { name: string; atMs: number }[]): Promise<void> => hasBackend()
    ? unit(call("sessions/record_client_latency", { sessionId, flow, steps }))
    : Promise.resolve(),
  prepareTurn: (sessionId: string, text: string): Promise<SanitizedTurn> => hasBackend()
    ? call("sessions/prepare_turn", { sessionId, text })
    : Promise.resolve({ text, interceptions: [] }),
  sendTurn: async (sessionId: string, text: string): Promise<void> => {
    if (hasBackend()) return unit(call("sessions/send_turn", { sessionId, text }));
    const session = mockState.sessions.find(item => item.id === sessionId); if (!session) throw new Error("Structured adapter session is not running");
    // A new turn ends the cut-off mark, as the store does.
    session.status = "working"; session.stopReason = null; session.activeTurnId = `mock-turn-${nextEventId}`;
    appendAgent(sessionId, "message.completed", { itemId: `user-${nextEventId}`, role: "user", status: "completed", text });
    if (session.cloud) {
      mockCloudTurn(sessionId, session.harness, text, {
        say: words => appendAgent(sessionId, "message.completed", { itemId: `assistant-${nextEventId}`, role: "assistant", status: "completed", text: words }),
        run: command => appendAgent(sessionId, "command.completed", { itemId: `command-${nextEventId}`, status: "completed", title: command, data: { type: "commandExecution", command, exitCode: 0, durationMs: 41_000 } }),
        wait: () => { session.status = "waiting"; emitState(); },
        finish: () => { session.status = "ready"; session.activeTurnId = null; emitState(); },
      });
      return;
    }
    const assistantItemId = `assistant-${nextEventId}`;
    appendAgent(sessionId, "message.delta", { itemId: assistantItemId, role: "assistant", status: "streaming", text: "I’ll handle that through the normalized adapter layer. " });
    if (mockFirstRunScenario()) appendAgent(sessionId, "file_change.completed", { itemId: `edit-${nextEventId}`, status: "completed", title: "README.md", data: { path: "README.md", additions: 3, deletions: 1, durationMs: 300, patch: MOCK_FIRST_RUN_PATCH } });
    appendAgent(sessionId, "message.completed", { itemId: assistantItemId, role: "assistant", status: "completed", text: "I’ll handle that through the normalized adapter layer. The GUI remains provider-neutral, and no agent TUI is rendered." });
    session.status = "ready"; session.activeTurnId = null;
    // As the core does: an approved Auto run ends with its turn.
    if (session.autoMode && session.autoRunState === "running") {
      const proposal = mockAutoPlans.get(sessionId);
      const runId = `mock-run-${proposal?.planId ?? sessionId}`;
      session.autoRunState = "completed";
      appendAgent(sessionId, "auto.run_completed", {
        itemId: `auto-run:${runId}`,
        role: "system",
        title: "Auto run completed",
        status: "completed",
        text: "The approved plan ran to the end.",
        data: { runId, status: "completed", source: "host", planId: proposal?.planId ?? null, previousState: "running", error: null, turnId: null },
      });
    }
    emitState();
    // Core writes this row when a top-level chat's turn completes.
    if (!session.parentSessionId) pushMockAttention({ kind: "finished", sessionId, title: "Turn completed", body: `${session.title || session.label} · ${harnessLabel(session.harness)} finished its turn` });
  },
  // The active-turn input contract. Unlike sendTurn this is safe to call while
  // the agent is working: the preference chooses native steering or queueing,
  // and the result says which happened. Attachments ride beside
  // the text; a provider that cannot take them refuses explicitly, which is how
  // the composer surfaces "not supported" instead of dropping bytes.
  submitInput: async (sessionId: string, text: string, attachments?: readonly ComposerAttachment[], activeTurnInput?: "steer" | "queue"): Promise<SubmitInputResult> => {
    const images: TurnImage[] = (attachments ?? []).filter(hasPicture).map(attachment => ({
      mediaType: attachment.mediaType,
      base64Data: attachment.dataUri.split(",")[1] ?? "",
    }));
    const windows = turnWindows(attachments ?? []);
    if (hasBackend()) return call("sessions/submit_input", { sessionId, text, attachments: images.length > 0 ? images : undefined, windows: windows.length > 0 ? windows : undefined, activeTurnInput });
    const session = mockState.sessions.find(item => item.id === sessionId); if (!session) throw new Error("Structured adapter session is not running");
    if (session.activeTurnId && activeTurnInput === "queue") {
      if (images.length) throw new Error("Images cannot be held in the queue; wait for the current step to finish.");
      const queuedInputId = `mock-queued-${nextEventId}`;
      appendAgent(sessionId, "message.completed", { itemId: `user-${nextEventId}`, role: "user", status: "completed", text, data: { delivery: "queued" } });
      mockState.events.unshift({ id: nextEventId++, source: "session", kind: "session.input.queued", entityId: sessionId, body: queuedInputId, createdAt: new Date().toISOString() });
      emitState();
      return { disposition: "queuedForPhaseBoundary", queuedInputId, interceptions: [] };
    }
    if (session.activeTurnId) {
      // The mock has no turn to stop; it records the steer the way the real
      // backend persists it and leaves the running turn to finish.
      appendAgent(sessionId, "message.completed", { itemId: `user-${nextEventId}`, role: "user", status: "completed", text, data: { delivery: "steered", ...(images.length > 0 ? { attachments: images.map(image => ({ mediaType: image.mediaType, dataUri: `data:${image.mediaType};base64,${image.base64Data}` })) } : {}) } });
      emitState();
      return { disposition: "steeredActiveTurn", interceptions: [] };
    }
    if (session.autoMode && (session.autoRunState === "planning" || session.autoRunState === "awaiting_plan_approval" || !session.autoRunState)) {
      if (images.length > 0) {
        throw new Error("An Auto plan is written from text. Remove the attachments, or attach them after the plan is approved.");
      }
      const prev = session.autoRunState === "awaiting_plan_approval" ? mockAutoPlans.get(sessionId) : undefined;
      const goal = prev ? prev.summary : text.trim();
      const revision = prev ? prev.revision + 1 : 1;
      const executionMode: WorkspaceSessionKind = session.kind === "direct" ? "direct" : "orchestrator";
      const planId = `mock-plan-${nextEventId}`;
      const trimmed = text.trim();
      const proposal: AutoPlanProposal = {
        planId,
        summary: prev ? `Revised plan for "${goal}": ${trimmed}` : trimmed,
        steps: executionMode === "direct"
          ? [
              `Inspect repository files related to "${trimmed}"`,
              `Implement "${trimmed}" with minimal scoped edits and self-review`,
              `Run automated verification for "${trimmed}" and collect proof`,
            ]
          : [
              `Inspect repository areas relevant to "${trimmed}" and break down tasks`,
              `Delegate implementation and review of "${trimmed}" to Bridge subagents`,
              `Run automated checks for "${trimmed}" and collect proof`,
            ],
        goalSpec: prev?.goalSpec ?? {
          goalKind: "code_change",
          deliverables: [{ id: "task-branch", kind: "branch", inGit: true }],
          evidence: [
            { id: "build", criterion: "Build succeeds cleanly", kinds: ["command_log"] },
            { id: "tests", criterion: "Automated tests pass", kinds: ["test_report", "command_log"] },
            { id: "scope", criterion: "Diff matches the approved scope", kinds: ["command_log"] },
          ],
          resources: { cpus: 4, memoryMib: 4096, diskGib: 20, maxWallClockSecs: 3600 },
        },
        revision,
        executionMode,
      };
      mockAutoPlans.set(sessionId, proposal);
      session.autoRunState = "awaiting_plan_approval";
      appendAgent(sessionId, "message.completed", { itemId: `user-${nextEventId}`, role: "user", status: "completed", text });
      appendAgent(sessionId, "auto.plan_planning", {
        itemId: `auto-plan:${planId}`,
        role: "assistant",
        title: revision > 1 ? `Revising plan (v${revision})` : "Drafting plan",
        status: "planning",
        text: revision > 1 ? "Revising plan from your feedback (read-only)" : "Reading repository files to write a tailored plan (read-only)",
        data: { planId, revision, executionMode, goal, ...(prev ? { previousPlanId: prev.planId, feedback: trimmed } : {}) },
      });
      appendAgent(sessionId, "auto.plan_proposed", {
        itemId: `auto-plan:${proposal.planId}`,
        role: "assistant",
        title: `Plan & checklist (v${revision})`,
        status: "pending",
        text: proposal.summary,
        data: { ...proposal, verificationChecklist: proposal.goalSpec.evidence.map(e => e.criterion), ...(prev ? { previousPlanId: prev.planId, feedback: trimmed } : {}) },
      });
      emitState();
      return { disposition: "startedNewTurn", interceptions: [] };
    }
    if (session.autoMode && session.autoRunState !== "running") {
      session.autoRunState = "running";
      session.autoNonInteractive = true;
    }
    await bridgeApi.sendTurn(sessionId, text);
    return { disposition: "startedNewTurn", interceptions: [] };
  },
  /** What running this plan in a closed sandbox would use, or why it cannot. */
  getAutoSandbox: async (sessionId: string, planId: string): Promise<AutoSandboxOffer> => {
    if (hasBackend()) return call("sessions/get_auto_sandbox", { sessionId, planId });
    const unavailable = mockState.sessions.find(item => item.id === sessionId)?.harness === "claude"
      ? undefined
      : "Only Claude Code can work in a closed sandbox for now. Choose This Mac.";
    return {
      unavailable,
      setup: { sites: ["registry.npmjs.org"], install: ["npm install -g bun@1", "bun install --frozen-lockfile"] },
      remembered: false,
      uncommittedFiles: 2,
    };
  },
  approveAutoPlan: async (sessionId: string, planId: string, sandbox?: AutoSandboxSetup): Promise<AutoRunActionResult> => {
    if (hasBackend()) return call("sessions/approve_auto_plan", sandbox ? { sessionId, planId, sandbox } : { sessionId, planId });
    const session = mockState.sessions.find(item => item.id === sessionId);
    if (!session || !session.autoMode) throw new Error("Session is not an Auto mode chat");
    const proposal = mockAutoPlans.get(sessionId);
    if (!proposal || proposal.planId !== planId) throw new Error("Plan proposal is stale or missing");
    session.autoRunState = "running";
    session.autoNonInteractive = !sandbox;
    appendAgent(sessionId, "auto.plan_approved", {
      itemId: `auto-plan:${proposal.planId}`,
      role: "assistant",
      title: `Plan v${proposal.revision} approved`,
      status: "approved",
      text: "Approved by human. Running end-to-end with no further prompts.",
      data: {
        planId: proposal.planId,
        revision: proposal.revision,
        executionMode: proposal.executionMode,
        nonInteractive: true,
        ...(sandbox ? { runsIn: "closedSandbox", sandbox: { ...sandbox, uncommittedFiles: 2 } } : {}),
      },
    });
    emitState();
    if (sandbox) {
      mockSandboxRun(session, proposal.planId);
      return { session: structuredClone(session), proposal: structuredClone(proposal) };
    }
    // As the core does: the approved plan is the first turn of the run.
    await bridgeApi.sendTurn(sessionId, `Carry out this approved plan end to end.\n\nGoal:\n${proposal.summary}\n\nPlan:\n${proposal.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`);
    return { session: structuredClone(session), proposal: structuredClone(proposal) };
  },
  reviseAutoPlan: async (sessionId: string, planId: string, feedback: string, goalSpec?: AutoPlanProposal["goalSpec"]): Promise<AutoRunActionResult> => {
    if (hasBackend()) {
      return call("sessions/revise_auto_plan", goalSpec ? { sessionId, planId, feedback, goalSpec } : { sessionId, planId, feedback });
    }
    const session = mockState.sessions.find(item => item.id === sessionId);
    if (!session || !session.autoMode) throw new Error("Session is not an Auto mode chat");
    const prev = mockAutoPlans.get(sessionId);
    if (!prev || prev.planId !== planId) throw new Error("Plan proposal is stale or missing");
    const trimmed = feedback.trim();
    if (!trimmed && !goalSpec) throw new Error("Revision feedback cannot be empty");
    const nextPlanId = `mock-plan-${nextEventId}`;
    const nextRevision = prev.revision + 1;
    const nextGoalSpec = goalSpec ?? prev.goalSpec;
    const proposal: AutoPlanProposal = {
      ...prev,
      summary: trimmed ? `Updated plan (${trimmed}): ${prev.summary}` : prev.summary,
      steps: trimmed
        ? [
            `Re-check repository areas affected by "${trimmed}"`,
            `Apply revised approach: ${trimmed}`,
            `Re-run verification checklist and capture proof`,
          ]
        : prev.steps,
      goalSpec: nextGoalSpec,
      planId: nextPlanId,
      revision: nextRevision,
    };
    mockAutoPlans.set(sessionId, proposal);
    session.autoRunState = "awaiting_plan_approval";
    if (trimmed) {
      appendAgent(sessionId, "message.completed", { itemId: `user-${nextEventId}`, role: "user", status: "completed", text: trimmed });
      appendAgent(sessionId, "auto.plan_planning", {
        itemId: `auto-plan:${nextPlanId}`,
        role: "assistant",
        title: `Revising plan (v${nextRevision})`,
        status: "planning",
        text: "Revising plan from your feedback (read-only)",
        data: { planId: nextPlanId, revision: nextRevision, executionMode: prev.executionMode, goal: prev.summary, previousPlanId: prev.planId, feedback: trimmed },
      });
    }
    appendAgent(sessionId, "auto.plan_proposed", {
      itemId: `auto-plan:${proposal.planId}`,
      role: "assistant",
      title: `Plan & checklist (v${proposal.revision})`,
      status: "pending",
      text: proposal.summary,
      data: { ...proposal, verificationChecklist: nextGoalSpec.evidence.map(e => e.criterion), previousPlanId: prev.planId, ...(trimmed ? { feedback: trimmed } : {}) },
    });
    emitState();
    return { session: structuredClone(session), proposal: structuredClone(proposal) };
  },
  cancelAutoRun: async (sessionId: string): Promise<AutoRunActionResult> => {
    if (hasBackend()) return call("sessions/cancel_auto_run", { sessionId });
    const session = mockState.sessions.find(item => item.id === sessionId);
    if (!session || !session.autoMode) throw new Error("Session is not an Auto mode chat");
    const proposal = mockAutoPlans.get(sessionId) ?? null;
    session.autoRunState = "cancelled";
    clearTimeout(mockSandboxRuns.get(sessionId));
    mockSandboxRuns.delete(sessionId);
    appendAgent(sessionId, "auto.run_cancelled", {
      itemId: proposal ? `auto-plan:${proposal.planId}` : `auto-run:${sessionId}`,
      role: "system",
      title: "Auto run cancelled",
      status: "cancelled",
      text: "Auto run was cancelled.",
      data: proposal ? { planId: proposal.planId } : {},
    });
    emitState();
    return { session: structuredClone(session), proposal: proposal ? structuredClone(proposal) : null };
  },
  voiceCapabilities: (sessionId?: string): Promise<VoiceCapabilitiesResult> => hasBackend()
    ? call("voice/voice_capabilities", { sessionId })
    : Promise.resolve({
        sessionId,
        selectedProvider: null,
        providers: [{
          provider: "local",
          state: "unsupported",
          processing: "onDevice",
          supportedLocales: [],
          unavailableReason: "Voice dictation requires the desktop runtime",
          encoding: "pcm_s16_le",
          sampleRate: 16_000,
          channels: 1,
          maxChunkBytes: 65_536,
          maxSessionBytes: 4_194_304,
        }],
      }),
  voiceStart: (ownerKey: string, provider: VoiceProviderId, sessionId?: string): Promise<VoiceStartResult> =>
    call("voice/voice_start", { ownerKey, sessionId, provider }),
  voiceAppend: (voiceSessionId: string, sequence: number, data: string, samplesPerChannel: number): Promise<void> =>
    unit(call("voice/voice_append", { voiceSessionId, sequence, data, samplesPerChannel })),
  voiceStop: (voiceSessionId: string): Promise<void> =>
    unit(call("voice/voice_stop", { voiceSessionId })),
  voiceCancel: (voiceSessionId: string): Promise<void> =>
    unit(call("voice/voice_cancel", { voiceSessionId })),
  voiceLocalStatus: (): Promise<VoiceLocalStatusResult> => hasBackend()
    ? call("voice/voice_local_status")
    : Promise.resolve({
        state: "unsupported",
        engineVersion: "transcribe-cpp-0.6.0-metal",
        modelId: "nemotron-3.5-asr-streaming-0.6b",
        locale: "en",
        downloadBytes: 754_001_338,
        installedBytes: 754_001_338,
        downloadedBytes: 0,
        reason: "Local dictation setup requires the desktop runtime",
      }),
  voiceLocalSetup: (modelId?: string): Promise<VoiceLocalStatusResult> =>
    call("voice/voice_local_setup", { confirmDownload: true, ...(modelId ? { modelId } : {}) }),
  voiceLocalRemove: (modelId?: string): Promise<VoiceLocalStatusResult> =>
    call("voice/voice_local_remove", { confirmRemoval: true, ...(modelId ? { modelId } : {}) }),
  voiceLocalPrewarm: (): Promise<void> =>
    hasBackend() ? call("voice/voice_local_prewarm").then(() => undefined) : Promise.resolve(),
  voiceConfigGet: (): Promise<VoiceConfigResult> => hasBackend()
    ? call("voice/voice_config_get")
    : Promise.resolve({
        provider: "local",
        localModelId: "nemotron-3.5-asr-streaming-0.6b",
        cloudProvider: "deepgram",
        cloudModelId: "nova-3",
        language: "auto",
        localModels: [],
        cloudProviders: [],
      }),
  voiceConfigUpdate: (params: VoiceConfigSetParams): Promise<VoiceConfigResult> =>
    call("voice/voice_config_set", params),
  voiceCloudKeySet: (provider: VoiceCloudProviderId, apiKey?: string): Promise<VoiceConfigResult> =>
    call("voice/voice_cloud_key_set", { provider, apiKey }),
  dispatchAgentShortcut: async (sessionId: string, token: string, objective: string): Promise<DispatchAgentShortcutResult> => {
    if (hasBackend()) return call("sessions/dispatch_agent_shortcut", { sessionId, token, objective });
    if (!objective.trim()) throw new Error("Agent shortcut objective cannot be empty; add what the specialist should do");
    const session = mockState.sessions.find(item => item.id === sessionId);
    if (!session?.workspaceId) throw new Error("Agent shortcuts need a connected workspace");
    const normalized = normalizeAgentToken(token);
    const aliases: Record<string, string> = { researcher: "research", implementer: "implementation", verifier: "verification", reviewer: "verification", planner: "planning", documenter: "documentation", docs: "documentation" };
    const role = aliases[normalized] ?? normalized;
    const exact = mockConfigState.agents.filter(agent => normalizeAgentToken(agent.id ?? "") === normalized || normalizeAgentToken(agent.name) === normalized);
    const matches = exact.length > 0 ? exact : mockConfigState.agents.filter(agent => agent.role === role);
    if (matches.length !== 1) throw new Error(matches.length > 1 ? `Agent shortcut #${normalized} is ambiguous` : `Unknown agent shortcut #${normalized}`);
    const selected = matches[0];
    if (!selected.enabled) throw new Error(`Agent shortcut #${normalized} targets disabled agent ${selected.name}`);
    if (selected.role === "orchestrator") throw new Error(`Agent shortcut #${normalized} cannot target an orchestrator`);
    if (!mockConfigState.harnesses.some(harness => harness.id === selected.harness && harness.enabled)) throw new Error(`Agent shortcut #${normalized} uses disabled harness ${selected.harness}`);
    appendAgent(sessionId, "message.completed", { itemId: `user-${nextEventId}`, role: "user", status: "completed", text: objective.trim(), data: { delivery: "directAgent", directDispatch: true, agentId: selected.id, agentRole: selected.role } });
    emitState();
    return {
      disposition: selected.role === "implementation" ? "awaitingApproval" : "launched",
      childSessionId: selected.role === "implementation" ? undefined : `mock-worker-${nextEventId}`,
      agentId: selected.id ?? "",
      agentName: selected.name,
      role: selected.role,
      interceptions: [],
    };
  },
  /** Run what the person typed after `!` in the chat's folder. Never a turn:
   *  the run arrives as `command.*` events with `origin: "person"`. */
  runShellCommand: async (sessionId: string, command: string): Promise<RunShellCommandResult> => {
    if (hasBackend()) return call("sessions/run_shell_command", { sessionId, command });
    return mockRunShellCommand(sessionId, command);
  },
  stopShellCommand: async (sessionId: string, itemId: string): Promise<StopShellCommandResult> => {
    if (hasBackend()) return call("sessions/stop_shell_command", { sessionId, itemId });
    return { stopped: mockStopShellCommand(sessionId, itemId) };
  },
  /** The Android phones and emulators on this Mac. */
  listDevices: async (): Promise<DeviceList> => {
    if (hasBackend()) return call("devices/list_devices");
    return { sdkMissing: null, devices: [
      { device: "Pixel_8", name: "Pixel_8", kind: "emulator", running: false, needsApproval: false, osVersion: null },
    ] };
  },
  /** Start a device if needed, and get a one-use link to its live video. */
  openDevice: async (device: string): Promise<DeviceStream> => {
    if (hasBackend()) return call("devices/open_device", { device });
    throw new Error("Devices need the Bridge app.");
  },
  shutDownDevice: async (device: string): Promise<DeviceShutDown> => {
    if (hasBackend()) return call("devices/shut_down_device", { device });
    return { device };
  },
  /** Stop one process an agent left running. `stopped` says the provider
   *  took the request; the row ends when the exit arrives as an event. */
  stopBackgroundTask: async (sessionId: string, itemId: string): Promise<StopBackgroundTaskResult> => {
    if (hasBackend()) return call("sessions/stop_background_task", { sessionId, itemId });
    return { stopped: mockStopBackgroundTask(sessionId, itemId) };
  },
  interruptTurn: async (sessionId: string): Promise<void> => {
    if (hasBackend()) return unit(call("sessions/interrupt_turn", { sessionId }));
    const session = mockState.sessions.find(item => item.id === sessionId);
    if (!session) throw new Error("Session not found");
    session.status = "stopped";
    session.activeTurnId = null;
    appendAgent(sessionId, "turn.completed", { status: "cancelled", title: "Stopped", data: { reason: "user_stopped" } });
    emitState();
  },
  // The user's half of the retry decision. Bridge stopped taking this turn on
  // its own for a cause it cannot show has changed.
  retryWorkerTask: (childSessionId: string): Promise<void> => hasBackend() ? unit(call("sessions/retry_worker_task", { childSessionId })) : Promise.resolve(),
  refreshAccountUsage: (): Promise<void> => hasBackend() ? unit(call("sessions/refresh_account_usage")) : Promise.resolve(),
  resolveApproval: async (sessionId: string, eventId: number, decision: ApprovalDecision, optionId?: string): Promise<InteractionResolutionResult> => {
    if (hasBackend()) return call("approvals/resolve_approval", { sessionId, eventId, decision, optionId });
    const request = mockState.agentEvents.find(item => item.id === eventId);
    if (request) appendAgent(request.sessionId, readWireKind(request.kind) === "permission.requested" ? "permission.resolved" : "approval.resolved", { status: decision, data: { requestEventId: eventId, decision, optionId, resolvedBy: "human" } });
    emitState();
    return { disposition: "resolved", interactionKind: "permission", status: decision, resolvedBy: "human", decision };
  },
  resolveQuestion: async (sessionId: string, eventId: number, action: QuestionAction, answers: Record<string, string[]> = {}): Promise<InteractionResolutionResult> => {
    if (hasBackend()) return call("approvals/resolve_question", { sessionId, eventId, action, answers });
    const request = mockState.agentEvents.find(item => item.id === eventId);
    if (request) appendAgent(request.sessionId, "question.resolved", { status: action === "answer" ? "answered" : action, data: { requestEventId: eventId, decision: action, resolvedBy: "human", ...(action === "answer" ? { submittedAnswers: answers } : {}) } });
    emitState();
    return { disposition: "resolved", interactionKind: "question", status: action === "answer" ? "answered" : action, resolvedBy: "human", decision: action };
  },
  /** `method` picks one terminal sign-in of an agent from the ACP Registry. */
  startProviderLogin: (provider: string, account?: string, method?: string): Promise<{ workspaceId: string; terminalId: string }> =>
    hasBackend() ? call("auth/start_provider_login", { provider, ...(account ? { account } : {}), ...(method ? { method } : {}) }) : Promise.resolve({ workspaceId: "provider-login", terminalId: providerLoginTerminalId(provider, account) }),
  cancelProviderLogin: (provider: string, account?: string): Promise<void> =>
    hasBackend() ? unit(call("auth/cancel_provider_login", { provider, ...(account ? { account } : {}) })) : Promise.resolve(),
  createTerminal: async (params: CreateTerminalParams): Promise<TerminalRecord> => hasBackend() ? call("terminal/create_terminal", { ...params, restart: params.restart ?? false }) : mockCreateTerminal(params),
  terminalSnapshot: async (workspaceId: string, terminalId: string): Promise<TerminalSnapshot> => hasBackend() ? call("terminal/get_terminal_snapshot", { workspaceId, terminalId }) : mockSnapshot(workspaceId, terminalId),
  terminalWorkspace: async (workspaceId: string): Promise<TerminalWorkspace> => hasBackend() ? call("terminal/get_terminal_workspace", { workspaceId }) : mockTerminalWorkspace(workspaceId),
  saveTerminalLayout: async (workspaceId: string, layout: unknown): Promise<void> => hasBackend() ? unit(call("terminal/save_terminal_workspace", { workspaceId, layout })) : mockSaveLayout(workspaceId, layout),
  renameTerminal: async (workspaceId: string, terminalId: string, title: string): Promise<TerminalRecord> => hasBackend() ? call("terminal/rename_terminal", { workspaceId, terminalId, title }) : mockRenameTerminal(workspaceId, terminalId, title),
  /** Every terminal, closed ones included, newest activity first. Without
   *  ids, every workspace that is not archived. */
  listTerminalHistory: async (workspaceIds?: string[]): Promise<TerminalRecord[]> => hasBackend() ? (await call("terminal/list_terminal_history", workspaceIds ? { workspaceIds } : {})).terminals : mockTerminalHistory(workspaceIds),
  /** A closed terminal back in its workspace with its output; starts no process. */
  reopenTerminal: async (workspaceId: string, terminalId: string): Promise<TerminalRecord> => hasBackend() ? call("terminal/reopen_terminal", { workspaceId, terminalId }) : mockReopenTerminal(workspaceId, terminalId),
  /** Ends the terminal's process when one runs, then forgets its output. */
  deleteTerminalHistory: (workspaceId: string, terminalId: string): Promise<void> => hasBackend() ? unit(call("terminal/delete_terminal_history", { workspaceId, terminalId })) : Promise.resolve(mockDeleteTerminalHistory(workspaceId, terminalId)),
  searchTerminalHistory: async (query: string, workspaceIds?: string[]): Promise<TerminalSearchHit[]> => hasBackend() ? (await call("terminal/search_terminal_history", { query, ...(workspaceIds ? { workspaceIds } : {}) })).hits : mockSearchTerminalHistory(query, workspaceIds),
  onTerminalFrame: async (handler: (frame: TerminalFrame) => void): Promise<UnlistenFn> => hasBackend() ? subscribe<TerminalFrame>("terminal-frame", handler) : () => undefined,
  onTerminalLagged: async (handler: () => void): Promise<UnlistenFn> => hasBackend() ? subscribe("stream-lagged", handler) : () => undefined,
  /** The live channel dropped frames. Durable ones come back by cursor replay. */
  onStreamLagged: async (handler: () => void): Promise<UnlistenFn> => hasBackend() ? subscribe("stream-lagged", handler) : () => undefined,
  openTerminal: (workspaceId: string, terminalId: string): Promise<void> => hasBackend() ? unit(call("terminal/open_terminal", { workspaceId, terminalId })) : Promise.resolve(),
  /** `binary` marks a string whose chars are bytes (xterm's X10 mouse reports), not text. Always sent: a Tauri command argument cannot be omitted. */
  writeTerminal: (workspaceId: string, terminalId: string, data: string, binary = false): Promise<void> => hasBackend() ? unit(call("terminal/write_terminal", { workspaceId, terminalId, data, binary })) : Promise.resolve(),
  resizeTerminal: (workspaceId: string, terminalId: string, rows: number, cols: number): Promise<void> => hasBackend() ? unit(call("terminal/resize_terminal", { workspaceId, terminalId, rows, cols })) : Promise.resolve(),
  closeTerminal: (workspaceId: string, terminalId: string): Promise<void> => hasBackend() ? unit(call("terminal/close_terminal", { workspaceId, terminalId })) : Promise.resolve(mockCloseTerminal(workspaceId, terminalId)),
  listTerminals: async (workspaceId: string): Promise<string[]> => {
    if (hasBackend()) return ((await call("terminal/list_terminals", { workspaceId })) as { terminalIds: string[] }).terminalIds;
    return [];
  },
  /** One workspace's Git counts and branch, re-read. Returns the workspace, not
   *  the whole state: the chat on screen polls this every few seconds. */
  refreshWorkspaceStats: async (workspaceId: string): Promise<Workspace | undefined> => {
    if (!hasBackend()) return structuredClone(mockState.workspaces.find(workspace => workspace.id === workspaceId));
    const result = await call("workspaces/refresh_workspace_stats", { workspaceId });
    return result.workspace ?? undefined;
  },
  listWorkspaceBranches: (workspaceId: string): Promise<ListWorkspaceBranchesResult> => {
    if (hasBackend()) return call("workspaces/list_workspace_branches", { workspaceId });
    const current = mockState.workspaces.find(workspace => workspace.id === workspaceId)?.branch ?? null;
    return Promise.resolve({
      current,
      branches: [...new Set([current, "main", "feat/sidebar-polish"].filter((branch): branch is string => !!branch))].sort(),
    });
  },
  checkoutWorkspaceBranch: async (workspaceId: string, branch: string): Promise<BridgeState> => {
    if (hasBackend()) return call("workspaces/checkout_workspace_branch", { workspaceId, branch });
    const workspace = mockState.workspaces.find(item => item.id === workspaceId);
    if (workspace) workspace.branch = branch;
    emitState();
    return snapshot();
  },
  /** Menu picks from the shell. Not a protocol method — the native menu
   *  speaks command ids from `src/keymap.ts`, not RPC. Outside Tauri there is
   *  no menu, so this resolves to a no-op unsubscribe. */
  onMenuCommand: (handler: (id: CommandId) => void): Promise<UnlistenFn> =>
    isTauri()
      ? listen<CommandId>(MENU_COMMAND_EVENT, event => handler(event.payload))
      : Promise.resolve(() => {}),
  /** `bridge-deck --open/--new-chat/...`, from a second launch or the one
   *  this window booted with (asked for once the listener is up). */
  onLaunch: (handler: (launch: LaunchRequest) => void): Promise<UnlistenFn> =>
    isTauri()
      ? listen(LAUNCH_EVENT, event => {
        const launch = parseLaunch(event.payload);
        if (launch) handler(launch);
      }).then(async unlisten => {
        const { emit } = await import("@tauri-apps/api/event");
        await emit(LAUNCH_REQUEST_EVENT);
        return unlisten;
      })
      : Promise.resolve(() => {}),
  /** In-app ⌥⌘F. Not a protocol method — the shell listens on this event name. */
  notifyLayoutFullscreen: (on: boolean): void => {
    if (!isTauri()) return;
    void import("@tauri-apps/api/event").then(({ emit }) => {
      void emit("bridge-layout-fullscreen", on);
    });
  },
  /** Put a project away with every chat in it. Each chat goes through the
   *  chat archive: history kept, its own worktree reclaimed only when clean.
   *  The project's folder is never touched. Restore with `unarchiveProject`. */
  archiveProject: async (workspaceId: string): Promise<ArchiveProjectResult> => {
    if (hasBackend()) return call("workspaces/archive_project", { workspaceId });
    const workspace = mockState.workspaces.find(item => item.id === workspaceId);
    if (!workspace) throw new Error("That project no longer exists");
    const roots = mockState.sessions.filter(item => item.workspaceId === workspaceId && !item.parentSessionId).map(item => item.id);
    const family = new Set(roots);
    for (let grew = true; grew;) {
      grew = false;
      for (const item of mockState.sessions) {
        if (item.parentSessionId && family.has(item.parentSessionId) && !family.has(item.id)) { family.add(item.id); grew = true; }
      }
    }
    let bytesFreed = 0;
    let worktreesKept = 0;
    for (const id of roots) {
      const owned = mockWorktrees.find(item => item.ownerSessionId === id);
      if (!owned) continue;
      if (owned.disposition === "reclaimable") { bytesFreed += owned.sizeBytes ?? 0; mockWorktrees = mockWorktrees.filter(item => item.id !== owned.id); }
      else worktreesKept += 1;
    }
    mockArchivedProjects = [{ workspace, archivedAt: new Date().toISOString(), chats: roots.length, sessions: mockState.sessions.filter(item => family.has(item.id)) }, ...mockArchivedProjects];
    mockState.sessions = mockState.sessions.filter(item => !family.has(item.id));
    mockState.workspaces = mockState.workspaces.filter(item => item.id !== workspaceId);
    emitState();
    return { archivedChats: roots.length, bytesFreed, worktreesKept };
  },
  /** Bring an archived project back with the chats its archive put away. No
   *  worktree is restored and no model starts. */
  unarchiveProject: async (workspaceId: string): Promise<UnarchiveProjectResult> => {
    if (hasBackend()) return call("workspaces/unarchive_project", { workspaceId });
    const archived = mockArchivedProjects.find(item => item.workspace.id === workspaceId);
    if (!archived) throw new Error("That project no longer exists");
    mockArchivedProjects = mockArchivedProjects.filter(item => item !== archived);
    mockState.workspaces = [...mockState.workspaces, archived.workspace];
    mockState.sessions = [...mockState.sessions, ...archived.sessions];
    emitState();
    return { restoredChats: archived.chats };
  },
  listArchivedProjects: async (): Promise<ArchivedProjectsResult> => {
    if (hasBackend()) return call("workspaces/list_archived_projects");
    return { projects: mockArchivedProjects.map(item => ({ id: item.workspace.id, title: item.workspace.title, path: item.workspace.path ?? null, archivedAt: item.archivedAt, chats: item.chats })) };
  },
  archiveWorkspace: async (workspaceId: string): Promise<BridgeState> => {
    if (hasBackend()) return call("workspaces/archive_workspace", { workspaceId });
    mockState.sessions = mockState.sessions.filter(session => session.workspaceId !== workspaceId); mockState.workspaces = mockState.workspaces.filter(workspace => workspace.id !== workspaceId); emitState(); return snapshot();
  },
  /** The checkout's branch, its changes by area (staged, unstaged,
   *  untracked, committed on the branch), the compare with the default
   *  branch, and its ignored paths. Cheap: no patches. */
  workspaceSourceControl: (workspaceId: string): Promise<WorkspaceSourceControlResult> =>
    hasBackend() ? call("workspaces/workspace_source_control", { workspaceId }) : Promise.resolve(mockWorkspaceSourceControl(workspaceId)),
  /** One file's diff in one area, for the Changes row that was opened. */
  workspaceFileDiff: async (workspaceId: string, path: string, area: SourceControlArea, previousPath?: string | null): Promise<WorkspaceFileDiffResult> =>
    hasBackend()
      ? call("workspaces/workspace_file_diff", { workspaceId, path, area, ...(previousPath ? { previousPath } : {}) })
      : mockWorkspaceFileDiff(path, area),
  workspaceChanges: (workspaceId: string): Promise<WorkspaceChangesResult> =>
    hasBackend() ? call("workspaces/workspace_changes", { workspaceId }) : Promise.resolve(mockWorkspaceChanges(workspaceId)),
  /** What one chat's own turns changed. Without `includePatches` only the
   *  counts come back, which is what the header badge polls for. */
  sessionChanges: (sessionId: string, includePatches = false): Promise<SessionChangesResult> =>
    hasBackend() ? call("workspaces/session_changes", { sessionId, includePatches }) : Promise.resolve(mockSessionChanges(sessionId, includePatches)),
  /** Commit what is in the chat's checkout: everything, or exactly `paths`.
   *  Person-initiated only; never offered to an agent. */
  commitSessionChanges: (sessionId: string, message: string, paths?: string[]): Promise<CommitSessionChangesResult> =>
    hasBackend() ? call("workspaces/commit_session_changes", { sessionId, message, paths }) : Promise.resolve(mockCommitSessionChanges(sessionId, message, paths)),
  /** Records the chat's branch, head and remote server-side and issues a single-use push approval. */
  preparePushSessionBranch: (sessionId: string): Promise<PreparePushSessionBranchResult> =>
    hasBackend() ? call("workspaces/prepare_push_session_branch", { sessionId }) : Promise.resolve(mockPreparePushSessionBranch(sessionId)),
  /** Runs the prepared push once; a missing, used, expired or foreign approval is refused. */
  pushSessionBranch: (sessionId: string, approvalId: string): Promise<PushSessionBranchResult> =>
    hasBackend() ? call("workspaces/push_session_branch", { sessionId, approvalId }) : Promise.resolve(mockPushSessionBranch(sessionId, approvalId)),
  /** Checks a pull request for the chat's own branch can be opened and issues a
   *  single-use approval bound to the branch, its commit, the base, the title,
   *  the body and the draft flag. Without `base`, the remote's default branch.
   *  Person-initiated only; never offered to an agent. */
  prepareOpenPullRequest: (sessionId: string, title: string, body: string, draft: boolean, base?: string): Promise<GithubPrepareOpenPullRequestResult> =>
    hasBackend()
      ? call("github/github_prepare_open_pull_request", { sessionId, title, body, draft, base })
      : Promise.resolve(mockPrepareOpenPullRequest(sessionId, title, body, draft, base)),
  /** Opens the prepared pull request once, sending the approved title, body,
   *  draft flag and base again; an open one for the branch is linked instead. */
  openPullRequest: (sessionId: string, approvalId: string, title: string, body: string, draft: boolean, base: string): Promise<GithubOpenPullRequestResult> =>
    hasBackend()
      ? call("github/github_open_pull_request", { sessionId, approvalId, title, body, draft, base })
      : Promise.resolve(mockOpenPullRequest(sessionId, approvalId, title, body, draft, base)),
  listWorkspaceTree: (workspaceId: string): Promise<string[]> =>
    hasBackend() ? call("workspaces/list_workspace_tree", { workspaceId }) : Promise.resolve(mockTreePaths()),
  // `async` rather than `Promise.resolve(mock…())`: the mocks throw on the
  // refusal paths, and wrapping the *call* would throw synchronously instead
  // of rejecting — the one way a mock can behave unlike the daemon.
  readWorkspaceFile: async (workspaceId: string, path: string): Promise<ReadWorkspaceFileResult> =>
    hasBackend() ? call("workspaces/read_workspace_file", { workspaceId, path }) : mockReadFile(path),
  readImageFile: async (path: string): Promise<ReadImageFileResult> =>
    hasBackend() ? call("workspaces/read_image_file", { path }) : {},
  writeWorkspaceFile: async (workspaceId: string, path: string, content: string, baseSha256: string | null): Promise<WriteWorkspaceFileResult> =>
    hasBackend() ? call("workspaces/write_workspace_file", { workspaceId, path, content, baseSha256 }) : mockWriteFile(path, content, baseSha256),
  onTerminal: async (handler: (chunk: TerminalChunk) => void): Promise<UnlistenFn> => hasBackend() ? subscribe<TerminalChunk>("session-output", handler) : () => undefined,
  /** A terminal became an agent session, or its conversation got a title. */
  onTerminalChanged: async (handler: (terminal: TerminalExit) => void): Promise<UnlistenFn> => hasBackend() ? subscribe<TerminalExit>("terminal-changed", handler) : () => undefined,
  onTerminalExited: async (handler: (exit: TerminalExit) => void): Promise<UnlistenFn> => hasBackend() ? subscribe<TerminalExit>("terminal-exited", handler) : () => undefined,
  /**
   * The live conversation stream, one call per frame.
   *
   * The shell coalesces frames on their way across the process boundary — a
   * hundred-step turn is roughly four hundred of them, and one IPC message
   * each woke the webview four hundred times while it was trying to draw. The
   * batch is unpacked here so nothing above this line can tell: every
   * subscriber still sees one frame at a time, in order.
   */
  onAgentEvent: async (handler: (event: AgentEvent) => void): Promise<UnlistenFn> => {
    if (isTauri()) {
      return listen<AgentEvent[]>(AGENT_EVENT_BATCH, event => {
        for (const frame of event.payload) { recordStreamReceipt(frame); observeSendLatency(frame); handler(frame); }
      }, asThisWindow());
    }
    // The daemon itself sends one `agent-event` per frame; only the desktop
    // shell batches them, so the browser takes them as they come.
    if (hasBackend()) return subscribe<AgentEvent>("agent-event", frame => { recordStreamReceipt(frame); observeSendLatency(frame); handler(frame); });
    agentListeners.add(handler);
    return () => agentListeners.delete(handler);
  },
  onAccountUsage: async (handler: (payload: AccountUsagePayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<AccountUsagePayload>("account-usage", handler);
    return () => undefined;
  },
  onVoiceTranscript: async (handler: (payload: VoiceTranscriptPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<VoiceTranscriptPayload>("voice-transcript", handler);
    return () => undefined;
  },
  /**
   * The browser's daemon connection attached, the first time included. A tab
   * can boot before its daemon answers, and nothing else retries the reads
   * that failed then. A subscriber that arrives already attached is not
   * called. The desktop host reconciles on its own, so this never fires there.
   */
  onBackendAttached: (handler: () => void): (() => void) => {
    const web = webDaemon();
    if (!web) return () => undefined;
    let initial = true;
    const off = web.onStatus(status => {
      if (status.state === "attached" && !initial) handler();
    });
    initial = false;
    return off;
  },
  onStateChanged: async (handler: (scope?: StateChangeScope) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("state-changed", payload => handler(parseStateChangeScope(payload)));
    stateListeners.add(handler);
    return () => stateListeners.delete(handler);
  },
  onAdaptersChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("adapters-changed", handler);
    return () => undefined;
  },
  onLearningJobChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("learning-job-changed", handler);
    return () => undefined;
  },
  /** The person's attention rows after a cursor, oldest first. */
  listAttention: async (params: ListAttentionParams = {}): Promise<ListAttentionResult> => {
    // The desktop shell's command takes `unseenOnly` as a plain bool.
    if (hasBackend()) return call("attention/list_attention", { ...params, unseenOnly: params.unseenOnly ?? false });
    return mockListAttention(params);
  },
  /** Seen is a server fact: every client hears about it through `attention/changed`. */
  markAttentionSeen: async (sessionId: string): Promise<MarkAttentionSeenResult> => {
    if (hasBackend()) return call("attention/mark_attention_seen", { sessionId });
    return mockMarkAttentionSeen(sessionId);
  },
  /** Mark as unread: the session's newest unanswered row reads as unread again, on every client. */
  markAttentionUnread: async (sessionId: string): Promise<MarkAttentionUnreadResult> => {
    if (hasBackend()) return call("attention/mark_attention_unread", { sessionId });
    return mockMarkAttentionUnread(sessionId);
  },
  /** What is still unread, rolled up to the chats in the sidebar. */
  unreadSummary: async (): Promise<UnreadSummary> => {
    if (hasBackend()) return call("attention/unread_summary");
    return mockUnreadSummary(id => {
      const session = mockState.sessions.find(item => item.id === id);
      return session ? session.parentSessionId ?? null : undefined;
    });
  },
  /** Renew this client's presence lease; the answer says whether it posts OS banners. */
  reportPresence: async (clientId: string, presence: { focused: boolean; gone?: boolean; canPostBanners?: boolean }): Promise<ReportPresenceResult> => {
    if (hasBackend()) {
      return call("attention/report_presence", {
        clientId,
        clientKind: isTauri() ? "desktop" : "web",
        focused: presence.focused,
        gone: presence.gone ?? false,
        ...(presence.canPostBanners === undefined ? {} : { canPostBanners: presence.canPostBanners }),
      });
    }
    // One client, no daemon: it owns its banners.
    return { bannerOwner: true };
  },
  /** The dock badge. The shell owns the window, so this is an event the shell
   *  listens for, like `revealMainWindow`; zero clears it. */
  setUnreadBadge: async (count: number): Promise<void> => {
    if (!isTauri()) return;
    await shellEmit("bridge-unread-badge", count);
  },
  /** Deliver a chat's stranded input now, resuming its agent if it stopped. */
  deliverQueuedInput: async (sessionId: string): Promise<DeliverQueuedInputResult> => {
    if (hasBackend()) return call("sessions/deliver_queued_input", { sessionId });
    // The mock has no adapters to strand input behind.
    return { disposition: "nothingQueued" };
  },
  /** Refetch hint: reread `listAttention` from your cursor. Carries no rows. */
  onAttentionChanged: async (handler: () => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe("attention/changed", () => handler());
    return onMockAttentionChanged(handler);
  },
  onMemoryChanged: async (handler: (payload: MemoryChangedPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<MemoryChangedPayload>("memory-changed", handler);
    memoryListeners.add(handler);
    return () => memoryListeners.delete(handler);
  },
  /** Cold-start phase narration. Live-only — a client that missed one simply
   *  never shows that phase, so browser/mock mode has nothing to replay. */
  onSessionStartup: async (handler: (payload: SessionStartupPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<SessionStartupPayload>("session-startup", handler);
    return () => undefined;
  },
  onConnectorItemArrived: async (handler: (payload: ConnectorItemArrivedPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<ConnectorItemArrivedPayload>("connectors/item_arrived", handler);
    connectorArrivalListeners.add(handler);
    scheduleMockConnectorArrival();
    return () => connectorArrivalListeners.delete(handler);
  },
  onConnectorCardReady: async (handler: (payload: ConnectorCardReadyPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<ConnectorCardReadyPayload>("connectors/card_ready", handler);
    connectorCardListeners.add(handler);
    return () => connectorCardListeners.delete(handler);
  },
  onConnectorItemResolved: async (handler: (payload: ConnectorItemResolvedPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<ConnectorItemResolvedPayload>("connectors/item_resolved", handler);
    connectorResolvedListeners.add(handler);
    return () => connectorResolvedListeners.delete(handler);
  },
  onConnectorInboxChanged: async (handler: (payload: { family: string }) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<{ family: string }>("connectors/inbox_changed", handler);
    connectorInboxListeners.add(handler);
    return () => connectorInboxListeners.delete(handler);
  },
  onGithubChecksChanged: async (handler: (payload: GithubChecksChangedPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<GithubChecksChangedPayload>("github/checks_changed", handler);
    return () => undefined;
  },
  onTrailsChanged: async (handler: (payload: TrailsChangedPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<TrailsChangedPayload>("trails/changed", handler);
    return onMockTrailsChanged(handler);
  },
  onOutgoingChanged: async (handler: (payload: { sessionId: string; id: string }) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<{ sessionId: string; id: string }>("outgoing/changed", handler);
    return onMockOutgoingChanged(handler);
  },
  onGithubSessionPrsChanged: async (handler: (payload: { sessionId: string }) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<{ sessionId: string }>("github/session_prs_changed", handler);
    sessionPrListeners.add(handler);
    return () => sessionPrListeners.delete(handler);
  },
  onGithubCiFinished: async (handler: (payload: GithubCiFinishedPayload) => void): Promise<UnlistenFn> => {
    if (hasBackend()) return subscribe<GithubCiFinishedPayload>("github/ci_finished", handler);
    githubCiListeners.add(handler);
    return () => githubCiListeners.delete(handler);
  },
};

/* ── Browser-mode file system ──────────────────────────────────────────────
   An in-memory tree so the editor is fully usable — open, edit, save, reopen —
   in `bun run dev` without a daemon. Writes are checked against the same
   hash-conflict rule the Rust side enforces, so the conflict path is
   reachable in the browser too. */

const mockFiles = new Map<string, string>([
  ["README.md", "# Bridge\n\nLocal control room for supervised coding-agent workspaces.\n"],
  ["package.json", "{\n  \"name\": \"bridge-deck\",\n  \"private\": true\n}\n"],
  ["src/main.tsx", "import { createRoot } from \"react-dom/client\";\nimport App from \"./App\";\n\ncreateRoot(document.getElementById(\"root\")!).render(<App />);\n"],
  ["src/App.tsx", "export default function App() {\n  return <main>Bridge</main>;\n}\n"],
  ["src/theme.ts", "export type Theme = \"system\" | \"light\" | \"dark\";\n\nexport function systemTheme(): Theme {\n  return matchMedia(\"(prefers-color-scheme: dark)\").matches ? \"dark\" : \"light\";\n}\n"],
  ["src/components/Markdown.tsx", "export function Markdown({ text }: { text: string }) {\n  return <div>{text}</div>;\n}\n"],
  ["src-tauri/src/lib.rs", "pub fn run() {\n    tauri::Builder::default().run(tauri::generate_context!()).unwrap();\n}\n"],
  ["src-tauri/bridge-core/src/policy.rs", "pub fn allow(path: &str, owner: &str) -> bool {\n    !path.is_empty() && !owner.is_empty()\n}\n"],
  ["scripts/prepare-daemon.sh", "#!/bin/sh\nset -eu\ncargo build --release --bin bridged\n"],
]);

// Browser-mode CI simulation: the first PR-list read arms one CI-finished
// event a few seconds out, so the toast → deep-link flow is exercisable in
// `bun run dev` without a daemon. Never in vitest — a stray timer there would
// fire into an unmounted tree.
let mockCiSimulated = false;
const simulateMockCiFinished = (workspaceId: string) => {
  // `process` exists under vitest (node and jsdom pools) but not in the Vite
  // browser build, so this arms in `bun run dev` only.
  if (mockCiSimulated || typeof process !== "undefined") return;
  mockCiSimulated = true;
  window.setTimeout(() => {
    const payload: GithubCiFinishedPayload = {
      workspaceId,
      number: 340,
      headBranch: "feat/github-surface-core",
      title: "Add the deterministic gh reader",
      failed: 1,
      total: 2,
    };
    githubCiListeners.forEach(listener => listener(payload));
  }, 6000);
};

const mockCheckouts = new Map<number, GithubCheckoutResult>();
const mockGithubCheckout = (_workspaceId: string, number: number): GithubCheckoutResult => {
  const existing = mockCheckouts.get(number);
  if (existing) return { ...existing, reused: true };
  const branch = mockGithubPullRequests(_workspaceId).pullRequests.find(pr => pr.number === number)?.headBranch ?? "main";
  const fresh: GithubCheckoutResult = {
    workspaceId: `ws-pr-${number}`,
    path: `~/.bridge/worktrees/github/pr-${number}-${branch.replace(/[^a-z0-9]+/gi, "-")}`,
    branch,
    reused: false,
  };
  mockCheckouts.set(number, fresh);
  return fresh;
};

const mockGithubPullRequests = (workspaceId: string): GithubPullRequestsResult => (simulateMockCiFinished(workspaceId), {
  pullRequests: [
    { number: 341, title: "Render the native GitHub read surface", state: "open", isDraft: false, author: { login: "atharva" }, headBranch: "feat/github-read-surface", reviewDecision: "reviewRequired", mergeability: "mergeable", mergeStateStatus: "BLOCKED", checks: { total: 3, queued: 0, inProgress: 1, passed: 2, failed: 0, skipped: 0, cancelled: 0 }, url: "https://github.com/Atharva-Kanherkar/bridge-harness/pull/341" },
    { number: 340, title: "Add the deterministic gh reader", state: "open", isDraft: false, author: { login: "bridge" }, headBranch: "feat/github-surface-core", reviewDecision: "approved", mergeability: "conflicting", mergeStateStatus: "DIRTY", checks: { total: 3, queued: 0, inProgress: 1, passed: 1, failed: 1, skipped: 0, cancelled: 0 }, url: "https://github.com/Atharva-Kanherkar/bridge-harness/pull/340" },
  ],
});

const mockGithubStatus = (_workspaceId: string): GithubStatusResult => ({ availability: { status: "available" }, repository: { host: "github.com", owner: "Atharva-Kanherkar", name: "bridge-harness" } });
const mockSearchGithubRepos = (query: string): SearchGithubReposResult => ({
  repositories: ["Atharva-Kanherkar/bridge-harness", "Atharva-Kanherkar/animevocab", "rimo/rimo-frontend"]
    .filter(nameWithOwner => nameWithOwner.toLowerCase().includes(query.trim().toLowerCase()))
    .map(nameWithOwner => ({
      nameWithOwner,
      url: `https://github.com/${nameWithOwner}`,
      sshUrl: `git@github.com:${nameWithOwner}.git`,
      isPrivate: true,
      pushedAt: new Date().toISOString(),
    })),
});
const mockGithubConnect = (remoteUrl: string): GithubConnectResult => {
  const [owner = "bridge", name = "harness"] = remoteUrl.replace(/\.git$/, "").replace(/\/$/, "").split(/[/:]/).slice(-2);
  return { repository: { host: "github.com", owner, name }, initialized: false, replacedRemote: false };
};
// Browser-mode chat PRs. Each attached PR runs a simulated CI: checks start
// queued, move through running, and settle a few seconds apart, so the card's
// live states are visible in `bun run dev` without GitHub. Append
// `?mockChatPrs` to the URL to seed every chat with a PR.
const mockChatPrs = new Map<string, { pr: SessionPullRequest; startedAt: number; failing: boolean }[]>();
const MOCK_CHECKS: ReadonlyArray<[string, string, number]> = [
  ["typecheck", "CI", 2_000], ["lint", "CI", 3_500], ["unit tests", "CI", 9_000],
  ["rust (macos)", "Rust", 14_000], ["bundle size", "Size", 6_000], ["e2e smoke", "E2E", 18_000],
];
function mockChatPrView(entry: { pr: SessionPullRequest; startedAt: number; failing: boolean }): SessionPullRequest {
  const elapsed = Date.now() - entry.startedAt;
  const checkDetails = MOCK_CHECKS.map(([name, workflow, finishesAt], index): SessionPullRequest["checkDetails"][number] => {
    if (elapsed < 800 + index * 250) return { name, workflow, status: "queued", conclusion: null, logUrl: "" };
    if (elapsed < finishesAt) return { name, workflow, status: "inProgress", conclusion: null, logUrl: "" };
    const failed = entry.failing && name === "unit tests";
    return { name, workflow, status: "completed", conclusion: failed ? "failure" : "success", logUrl: `${entry.pr.url}/checks` };
  });
  const checks = { total: 0, queued: 0, inProgress: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const check of checkDetails) {
    checks.total += 1;
    if (check.status === "queued") checks.queued += 1;
    else if (check.status === "inProgress") checks.inProgress += 1;
    else if (check.conclusion === "failure") checks.failed += 1;
    else checks.passed += 1;
  }
  return { ...entry.pr, checks, checkDetails, fetchedAt: new Date().toISOString() };
}
function mockGithubSessionPrs(sessionId: string): GithubSessionPrsResult {
  if (!mockChatPrs.has(sessionId) && typeof location !== "undefined" && new URLSearchParams(location.search).has("mockChatPrs")) {
    mockChatPrs.set(sessionId, [mockChatPrEntry(341, "Show live pull request status in the originating chat", false)]);
  }
  return { pullRequests: (mockChatPrs.get(sessionId) ?? []).map(mockChatPrView) };
}
function mockGithubSidebarPrs(): GithubSidebarPrsResult {
  return { chats: [...mockChatPrs].map(([sessionId, entries]) => ({ sessionId, pullRequests: entries.map(mockChatPrView) })).filter(chat => chat.pullRequests.length > 0) };
}
function mockChatPrEntry(number: number, title: string, failing: boolean) {
  const url = `https://github.com/Atharva-Kanherkar/bridge-harness/pull/${number}`;
  const at = new Date().toISOString();
  const pr: SessionPullRequest = {
    number, title, url, state: "open", isDraft: false, mergeability: "unknown", headBranch: "feat/pr-status-in-chat", headSha: "e3ad782c0ffee",
    checks: { total: 0, queued: 0, inProgress: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 },
    checkDetails: [], attribution: "manual", attachedAt: at, fetchedAt: at, stale: false, error: null,
  };
  return { pr, startedAt: Date.now(), failing };
}
async function mockGithubAttachPr(sessionId: string, reference: string): Promise<GithubAttachPrResult> {
  const match = reference.trim().match(/(?:\/pull\/|^#?)(\d+)\/?$/);
  const number = match ? Number(match[1]) : 0;
  if (!number) throw new Error("Paste a pull request URL like https://github.com/owner/repo/pull/123, or a PR number.");
  const entry = mockChatPrEntry(number, `Mock pull request #${number}`, number % 2 === 0);
  mockChatPrs.set(sessionId, [entry, ...(mockChatPrs.get(sessionId) ?? []).filter(existing => existing.pr.number !== number)]);
  for (const listener of sessionPrListeners) listener({ sessionId });
  return { attached: true, message: `Attached PR #${number}.`, pullRequest: mockChatPrView(entry) };
}
const mockGithubMergeConfig = (): GithubMergeConfigResult => ({ strategies: { merge: true, squash: true, rebase: false }, defaultStrategy: "squash", viewerCanBypass: true });
// Browser-mode writes land in these so `bun run dev` shows a reply appearing
// and a conversation resolving without GitHub.
const mockPostedComments: string[] = [];
const mockThreadResolved = new Map<string, boolean>([["thread-2", true]]);
const mockThreadReplies = new Map<number, string[]>();
const mockLineThreads: Array<{ path: string; line: number; body: string }> = [];
const mockShot = (fill: string, ink: string) => btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="${fill}"/><rect x="32" y="32" width="200" height="14" rx="7" fill="${ink}" opacity=".8"/><rect x="32" y="64" width="576" height="120" rx="10" fill="${ink}" opacity=".12"/><rect x="32" y="204" width="576" height="120" rx="10" fill="${ink}" opacity=".12"/></svg>`);
const MOCK_SHOT_DARK = "https://raw.githubusercontent.com/Atharva-Kanherkar/bridge-harness/pr-assets/mock/pane-dark.png";
const MOCK_SHOT_LIGHT = "https://raw.githubusercontent.com/Atharva-Kanherkar/bridge-harness/pr-assets/mock/pane-light.png";
/** The mock screenshots do not exist on GitHub, so the pane's direct load
 *  fails and it falls back to `githubMedia`, which serves these. That is the
 *  same path a private attachment takes against a real backend. */
const MOCK_GITHUB_MEDIA: Readonly<Record<string, string>> = {
  [MOCK_SHOT_DARK]: mockShot("rgb(19 19 22)", "rgb(244 244 245)"),
  [MOCK_SHOT_LIGHT]: mockShot("rgb(246 245 242)", "rgb(24 24 27)"),
};
const mockGithubMedia = (url: string): Promise<GithubMediaResult> => MOCK_GITHUB_MEDIA[url]
  ? Promise.resolve({ mimeType: "image/svg+xml", data: MOCK_GITHUB_MEDIA[url] })
  : Promise.reject(new Error("Media needs a GitHub connection."));
const mockReviewThreads = (prUrl: string): GithubPullRequestResult["reviewThreads"] => {
  const reply = (rootId: number) => (mockThreadReplies.get(rootId) ?? []).map((body, index) => ({ id: `reply-${rootId}-${index}`, databaseId: rootId * 100 + index, author: { login: "atharva" }, body, createdAt: new Date().toISOString(), url: prUrl, replyToId: null }));
  const thread = (id: string, rootId: number, path: string, line: number, author: string, body: string, diffHunk: string, isOutdated = false) => {
    const isResolved = mockThreadResolved.get(id) ?? false;
    return { id, isResolved, isOutdated, path, line, originalLine: null, diffHunk, viewerCanResolve: !isResolved, viewerCanUnresolve: isResolved, viewerCanReply: true, comments: [{ id: `comment-${rootId}`, databaseId: rootId, author: { login: author }, body, createdAt: now, url: prUrl, replyToId: null }, ...reply(rootId)] };
  };
  return [
    thread("thread-1", 1, "src/api.ts", 42, "reviewer", "Please keep <b>remote HTML</b> inert.", "@@ -40,3 +40,4 @@ export const bridgeApi = {\n   githubStatus,\n-  render: html => html,\n+  render: text => escape(text),\n+  media: loadMedia,"),
    thread("thread-2", 2, "src/components/GitHubPane.tsx", 128, "maintainer", "This selector re-renders the whole list on every poll. Memoize it?", "@@ -126,2 +126,3 @@\n const rows = useRows();\n+const visible = rows.filter(matches);", true),
    ...mockLineThreads.map((entry, index) => thread(`line-${index}`, 50 + index, entry.path, entry.line, "atharva", entry.body, "")),
  ];
};
const mockGithubApprovals = new Map<string, { workspaceId: string; action: GithubAction; expiresAt: number }>();
const mockPrepareGithubAct = (workspaceId: string, action: GithubAction): GithubPrepareActResult => {
  const approvalId = crypto.randomUUID();
  const expiresAt = Date.now() + 120_000;
  mockGithubApprovals.set(approvalId, { workspaceId, action, expiresAt });
  const target = "number" in action ? ` #${action.number}` : "";
  return { approvalId, expiresAt: new Date(expiresAt).toISOString(), statement: `${action.kind}${target}` };
};
const mockExecuteGithubAct = (workspaceId: string, approvalId: string): GithubActResult => {
  const approval = mockGithubApprovals.get(approvalId);
  mockGithubApprovals.delete(approvalId);
  if (!approval) return { executed: false, message: "Declined: the approval is missing or was already used" };
  if (approval.expiresAt < Date.now()) return { executed: false, message: "Declined: the approval expired" };
  if (approval.workspaceId !== workspaceId) return { executed: false, message: "Declined: the approval belongs to another workspace" };
  return mockGithubAct(approval.action);
};
let mockChatHead = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const mockPushedHeads = new Map<string, { branch: string; head: string }>();
const mockPushBranch = (sessionId: string) => mockState.workspaces.find(item => item.id === mockState.sessions.find(session => session.id === sessionId)?.workspaceId)?.branch ?? "feat/mock-chat";
const mockCommitSessionChanges = (sessionId: string, message: string, paths?: string[]): CommitSessionChangesResult => {
  if (!message.trim()) return { status: "refused", reason: "empty_message", message: "Write a commit message first." };
  if (paths?.some(path => path.startsWith("/") || path.split("/").includes(".."))) {
    return { status: "refused", reason: "path_outside_checkout", message: "That path is not inside this chat's checkout." };
  }
  mockChatHead = Array.from(crypto.getRandomValues(new Uint8Array(20)), byte => byte.toString(16).padStart(2, "0")).join("");
  const workspaceId = mockState.sessions.find(session => session.id === sessionId)?.workspaceId;
  const workspace = mockState.workspaces.find(item => item.id === workspaceId);
  const filesChanged = paths?.length ?? workspace?.dirtyFiles ?? 2;
  if (workspace && !paths) { workspace.dirtyFiles = 0; workspace.additions = 0; workspace.deletions = 0; emitState(); }
  return { status: "committed", sha: mockChatHead, branch: "feat/mock-chat", filesChanged, insertions: 12, deletions: 3 };
};
const mockPushApprovals = new Map<string, { sessionId: string; expiresAt: number; headSha: string; branch: string }>();
const mockPreparePushSessionBranch = (sessionId: string): PreparePushSessionBranchResult => {
  const approvalId = crypto.randomUUID();
  const expiresAt = Date.now() + 120_000;
  const branch = mockPushBranch(sessionId);
  mockPushApprovals.set(approvalId, { sessionId, expiresAt, headSha: mockChatHead, branch });
  return {
    status: "prepared",
    approvalId,
    expiresAt: new Date(expiresAt).toISOString(),
    statement: `Push 1 commit on \`${branch}\` (head ${mockChatHead.slice(0, 7)}) to \`origin\` at github.com/example/bridge.`,
    remote: "origin",
    branch,
    headSha: mockChatHead,
  };
};
const mockPushSessionBranch = (sessionId: string, approvalId: string): PushSessionBranchResult => {
  const approval = mockPushApprovals.get(approvalId);
  mockPushApprovals.delete(approvalId);
  if (!approval) return { status: "refused", reason: "approval_unknown", message: "That push approval is unknown or was already used. Prepare the push again." };
  if (approval.expiresAt <= Date.now()) return { status: "refused", reason: "approval_expired", message: "That push approval expired. Prepare the push again." };
  if (approval.sessionId !== sessionId) return { status: "refused", reason: "approval_wrong_session", message: "That push approval belongs to another chat." };
  if (approval.branch !== mockPushBranch(sessionId)) return { status: "refused", reason: "branch_changed", message: "The branch changed after approval. Prepare the push again." };
  if (approval.headSha !== mockChatHead) return { status: "refused", reason: "head_moved", message: "The branch moved after approval. Prepare the push again." };
  const branch = mockPushBranch(sessionId);
  mockPushedHeads.set(sessionId, { branch, head: mockChatHead });
  return { status: "pushed", remote: "origin", branch, headSha: mockChatHead, upToDate: false, setUpstream: true };
};
const MOCK_CHAT_BRANCH = "feat/mock-chat";
type MockPullRequestApproval = { sessionId: string; expiresAt: number; title: string; body: string; draft: boolean; base: string; headSha: string };
const mockPullRequestApprovals = new Map<string, MockPullRequestApproval>();
/** Open pull requests by chat (each mock chat has its own branch) and base, so a second open into the same base links the first. */
const mockOpenPullRequests = new Map<string, Map<string, SessionPullRequest>>();
let mockNextPullRequest = 420;
const isControl = (character: string) => {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code < 0xa0);
};
/** Close enough to `git check-ref-format` for the mock, and never an option. */
const mockValidBranchName = (name: string) =>
  name.length > 0 && !name.startsWith("-") && !name.startsWith("/") && !name.endsWith("/") && !name.endsWith(".lock") && !name.endsWith(".")
  && !name.includes("..") && !name.includes("//") && !name.includes("@{") && ![...name].some(character => isControl(character) || " ~^:?*[\\".includes(character));
/** The refusal a worker or an unknown chat gets before anything else, if any. */
const mockOpenPullRequestCheckout = (sessionId: string): { reason: "worker_checkout" | "no_checkout"; message: string } | null => {
  const session = mockState.sessions.find(item => item.id === sessionId);
  if (!session) return { reason: "no_checkout", message: "This chat has no Git checkout in a workspace to open a pull request from." };
  if (session.kind === "worker" || session.parentSessionId) {
    return { reason: "worker_checkout", message: "This is a worker's checkout. Its work reaches GitHub through the chat that adopts it." };
  }
  return null;
};
const mockPrepareOpenPullRequest = (sessionId: string, title: string, body: string, draft: boolean, base?: string): GithubPrepareOpenPullRequestResult => {
  const refused = (reason: Extract<GithubPrepareOpenPullRequestResult, { status: "refused" }>["reason"], message: string): GithubPrepareOpenPullRequestResult =>
    ({ status: "refused", reason, message });
  const checkout = mockOpenPullRequestCheckout(sessionId);
  if (checkout) return refused(checkout.reason, checkout.message);
  if (!title.trim()) return refused("empty_title", "A pull request needs a title.");
  if ([...title].length > 256) return refused("title_too_long", "The title is longer than 256 characters.");
  if ([...title].some(isControl)) return refused("invalid_title", "The title must be one line without control characters.");
  if (new TextEncoder().encode(body).length > 65_536) return refused("body_too_long", "The description is larger than 64 KiB.");
  if (base !== undefined && !mockValidBranchName(base)) return refused("invalid_base", `${JSON.stringify(base)} is not a branch name.`);
  const target = base ?? "main";
  if (target === MOCK_CHAT_BRANCH) return refused("head_is_base", `\`${MOCK_CHAT_BRANCH}\` is the branch to merge into. Move the work to its own branch first.`);
  const approvalId = crypto.randomUUID();
  const expiresAt = Date.now() + 120_000;
  mockPullRequestApprovals.set(approvalId, { sessionId, expiresAt, title, body, draft, base: target, headSha: mockChatHead });
  return {
    status: "prepared",
    approvalId,
    expiresAt: new Date(expiresAt).toISOString(),
    statement: `Open a ${draft ? "draft " : ""}pull request in example/bridge: \`${MOCK_CHAT_BRANCH}\` into \`${target}\` (head ${mockChatHead.slice(0, 7)}), titled ${JSON.stringify(title)}.`,
    repository: "example/bridge",
    head: MOCK_CHAT_BRANCH,
    headSha: mockChatHead,
    base: target,
    draft,
  };
};
const mockOpenPullRequest = (sessionId: string, approvalId: string, title: string, body: string, draft: boolean, base: string): GithubOpenPullRequestResult => {
  const refused = (reason: Extract<GithubOpenPullRequestResult, { status: "refused" }>["reason"], message: string, detail?: string): GithubOpenPullRequestResult =>
    ({ status: "refused", reason, message, ...(detail ? { detail } : {}) });
  // A worker is refused before the approval is spent, as in the host.
  const checkout = mockOpenPullRequestCheckout(sessionId);
  if (checkout?.reason === "worker_checkout") return refused(checkout.reason, checkout.message);
  const approval = mockPullRequestApprovals.get(approvalId);
  mockPullRequestApprovals.delete(approvalId);
  if (!approval) return refused("approval_unknown", "That approval is unknown or was already used. Prepare the pull request again.");
  if (approval.expiresAt <= Date.now()) return refused("approval_expired", "That approval expired. Prepare the pull request again.");
  if (approval.sessionId !== sessionId) return refused("approval_wrong_session", "That approval belongs to another chat.");
  const changed = "differs from the one you approved. Prepare the pull request again.";
  if (approval.title !== title) return refused("title_changed", `The title ${changed}`);
  if (approval.body !== body) return refused("body_changed", `The description ${changed}`);
  if (approval.base !== base) return refused("base_changed", `The branch to merge into ${changed}`);
  if (approval.draft !== draft) return refused("draft_changed", `The draft setting ${changed}`);
  if (checkout) return refused(checkout.reason, checkout.message);
  // A commit after the approval moves the mock chat's head.
  if (approval.headSha !== mockChatHead) {
    return refused("head_moved", `\`${MOCK_CHAT_BRANCH}\` moved from ${approval.headSha.slice(0, 7)} to ${mockChatHead.slice(0, 7)} after you approved the pull request.`);
  }
  const link = (pullRequest: SessionPullRequest) => {
    const entry = { pr: pullRequest, startedAt: Date.now(), failing: false };
    mockChatPrs.set(sessionId, [entry, ...(mockChatPrs.get(sessionId) ?? []).filter(existing => existing.pr.number !== pullRequest.number)]);
    for (const listener of sessionPrListeners) listener({ sessionId });
    return mockChatPrView(entry);
  };
  const open = mockOpenPullRequests.get(sessionId) ?? new Map<string, SessionPullRequest>();
  const existing = open.get(base);
  if (existing) {
    // Linked as found by hand unless this chat already had it.
    const known = mockChatPrs.get(sessionId)?.find(entry => entry.pr.number === existing.number);
    return { status: "existing", pullRequest: link({ ...existing, attribution: known?.pr.attribution ?? "manual" }) };
  }
  const [otherBase, other] = [...open.entries()][0] ?? [];
  if (other) {
    return refused(
      "already_open_into_another_base",
      `Pull request #${other.number} for this branch is already open into \`${otherBase}\`, not \`${base}\`. Bridge linked nothing and opened nothing.`,
      other.url,
    );
  }
  const number = mockNextPullRequest++;
  const outcome = mockOpenPullRequestOutcome();
  const repository = "github.com/example/bridge";
  if (outcome === "openedUnconfirmed") {
    return {
      status: "openedUnconfirmed", repository, head: MOCK_CHAT_BRANCH, base, recorded: false,
      readBack: { status: "unconfirmed", approvedHeadSha: approval.headSha },
      notice: `GitHub accepted the pull request for \`${MOCK_CHAT_BRANCH}\` into \`${base}\` in ${repository} but did not say which one it opened, and Bridge could not find it. Check the branch on GitHub before preparing again.`,
    };
  }
  if (outcome === "openedElsewhere") {
    return {
      status: "openedElsewhere", url: `https://github.com/someone/else/pull/${number}`, repository: "github.com/someone/else", approvedRepository: repository,
      notice: `GitHub opened pull request #${number} in github.com/someone/else, not in the approved ${repository}. Bridge did not link it. Review or close it on GitHub before preparing again.`,
    };
  }
  const githubHead = outcome === "openedDiffers" ? "0123456789abcdef0123456789abcdef01234567" : outcome === "unconfirmed" ? "" : approval.headSha;
  const { pr } = mockChatPrEntry(number, title, false);
  const opened: SessionPullRequest = { ...pr, isDraft: draft, headBranch: MOCK_CHAT_BRANCH, headSha: githubHead, attribution: "bridgeOpened" };
  if (outcome === "openedDiffers") {
    // Open on GitHub, so preparing again finds it, but never linked as opened by Bridge.
    mockOpenPullRequests.set(sessionId, open.set(base, { ...opened, attribution: "manual" }));
    return {
      status: "openedDiffers", url: opened.url, repository, head: MOCK_CHAT_BRANCH,
      approvedHeadSha: approval.headSha, githubHeadSha: githubHead, approvedBase: base, githubBase: base, recorded: false,
      notice: `GitHub opened pull request #${number}, but on GitHub it is \`${MOCK_CHAT_BRANCH}\` at ${githubHead.slice(0, 7)} into \`${base}\`, not the approved ${approval.headSha.slice(0, 7)} into \`${base}\`. The branch changed after Bridge checked it, so the pull request may hold commits you did not approve. Bridge did not link it. Review it on GitHub.`,
    };
  }
  mockOpenPullRequests.set(sessionId, open.set(base, opened));
  const readBack: Extract<GithubOpenPullRequestResult, { status: "created" }>["readBack"] =
    outcome === "unconfirmed" ? { status: "unconfirmed", approvedHeadSha: approval.headSha } : { status: "confirmed", headSha: approval.headSha, base };
  const notice = outcome === "unconfirmed"
    ? `GitHub opened pull request #${number}, but Bridge could not read back its head commit, so it is not confirmed to be the approved ${approval.headSha.slice(0, 7)}.`
    : undefined;
  return { status: "created", pullRequest: link(opened), readBack, recorded: true, ...(notice ? { notice } : {}) };
};
/** `?mockOpenPullRequest=unconfirmed|openedDiffers|openedUnconfirmed|openedElsewhere` makes the mock's next creates answer that way. */
const mockOpenPullRequestOutcome = () => {
  if (typeof location === "undefined") return "confirmed";
  const outcome = new URLSearchParams(location.search).get("mockOpenPullRequest");
  return outcome === "unconfirmed" || outcome === "openedDiffers" || outcome === "openedUnconfirmed" || outcome === "openedElsewhere" ? outcome : "confirmed";
};
const mockGithubAct = (action: GithubAction): GithubActResult => {
  if (action.kind === "comment" && action.target === "pullRequest") mockPostedComments.push(action.body);
  else if (action.kind === "resolveThread") mockThreadResolved.set(action.threadId, action.resolved);
  else if (action.kind === "reply") mockThreadReplies.set(action.commentId, [...(mockThreadReplies.get(action.commentId) ?? []), action.body]);
  else if (action.kind === "reviewComment") mockLineThreads.push({ path: action.path, line: action.line, body: action.body });
  if (action.kind === "merge" && action.admin) return { executed: true, message: `Merge requested for PR #${action.number} (${action.strategy}), bypassing branch rules.` };
  return { executed: true, message: `Ran ${action.kind}.` };
};
const mockGithubReview = (number: number, harness: string): GithubReviewResult =>
  ({ status: "launched", sessionId: "mock-review", message: `Review started with ${harness} — comments will post to PR #${number} shortly.` });
const mockGithubChecks = (_workspaceId: string, number: number): GithubChecksResult => ({ checks: [
  { name: "test", status: "completed", conclusion: number === 340 ? "failure" : "success", logUrl: "https://github.com/Atharva-Kanherkar/bridge-harness/actions", workflow: "CI" },
  { name: "typecheck", status: "completed", conclusion: "success", logUrl: "", workflow: "CI" },
  { name: "bundle size", status: "inProgress", conclusion: null, logUrl: "", workflow: "Size" },
] });
const mockGithubPullRequest = (workspaceId: string, number: number): GithubPullRequestResult => {
  const summary = mockGithubPullRequests(workspaceId).pullRequests.find(pr => pr.number === number) ?? mockGithubPullRequests(workspaceId).pullRequests[0];
  return {
    pullRequest: {
      summary,
      body: [
        "<!-- this template comment never renders -->",
        "Manage GitHub **without leaving Bridge**. Fixes #339, thanks @atharva.",
        "",
        "- [x] read surface",
        "- [ ] commit list",
        "",
        "See https://github.com/Atharva-Kanherkar/bridge-harness for the design notes.",
        "",
        "GitHub content remains plain text, including <script>alert('inert')</script>.",
        "",
        "A disguised link — <a href=\"javascript:void%200\">click for the logs</a> — renders as text, not an anchor.",
        "",
        "## Screenshots",
        "",
        "| Dark | Light |",
        "|---|---|",
        `| ![The pane, dark](${MOCK_SHOT_DARK}) | ![The pane, light](${MOCK_SHOT_LIGHT}) |`,
      ].join("\n"),
      baseBranch: "main",
      comments: [
        { id: "conversation-1", author: { login: "maintainer" }, body: "This is the main PR conversation.\n\n<details><summary>CI output</summary>\n\n```\nok 12 passed\n```\n\n</details>", createdAt: now, url: `${summary.url}#issuecomment-1` },
        ...mockPostedComments.map((body, index) => ({ id: `posted-${index}`, author: { login: "atharva" }, body, createdAt: new Date().toISOString(), url: `${summary.url}#issuecomment-${index + 2}` })),
      ],
      labels: [{ name: "enhancement", color: "a2eeef", description: "New feature" }],
      commits: [
        { oid: "8f2a1c9d4e5b6a7c8d9e0f1a2b3c4d5e6f708192", abbreviatedOid: "8f2a1c9", messageHeadline: "feat(github): render the read surface", messageBody: "The pane owns its own height now.", committedAt: now, authors: [{ login: "atharva" }] },
        { oid: "1b0c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e", abbreviatedOid: "1b0c3d4", messageHeadline: "test(github): cover the inert render", messageBody: "", committedAt: now, authors: [{ login: "bridge" }] },
      ],
      additions: 18,
      deletions: 4,
      changedFiles: 2,
    },
    reviewThreads: mockReviewThreads(summary.url),
    files: [
      { path: "src/api.ts", previousPath: null, status: "modified", additions: 14, deletions: 4, patch: "@@ -1,2 +1,3 @@\n-old line\n+new line\n context" },
      { path: "assets/github.png", previousPath: null, status: "added", additions: 0, deletions: 0, patch: null },
    ],
  };
};

const mockGithubIssues = (): GithubIssuesResult => ({ issues: [{
  number: 339,
  title: "Native GitHub surface",
  state: "open",
  author: { login: "atharva" },
  labels: [{ name: "enhancement", color: "a2eeef", description: "New feature" }],
  createdAt: now,
  updatedAt: now,
  url: "https://github.com/Atharva-Kanherkar/bridge-harness/issues/339",
}] });

const mockGithubIssue = (number: number): GithubIssueResult => {
  const summary = mockGithubIssues().issues.find(issue => issue.number === number) ?? mockGithubIssues().issues[0];
  return { issue: {
    summary,
    body: "Manage GitHub without leaving Bridge. Remote <script>HTML stays inert</script>.",
    comments: [{ id: "issue-comment-1", author: { login: "reviewer" }, body: "Issue comment", createdAt: now, url: summary.url }],
  } };
};

const mockGithubRepository = (): GithubRepositoryResult => ({
  nameWithOwner: "Atharva-Kanherkar/bridge-harness",
  description: "A native control room for coding-agent work.",
  visibility: "PUBLIC",
  defaultBranch: "main",
  primaryLanguage: "Rust",
  url: "https://github.com/Atharva-Kanherkar/bridge-harness",
  openIssues: 24,
  openPullRequests: 5,
  labels: [
    { name: "bug", color: "d73a4a", description: "Something is broken" },
    { name: "enhancement", color: "a2eeef", description: "New feature" },
  ],
});

/** Not SHA-256 — just a stable content token with the same conflict semantics. */
function mockHash(content: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < content.length; index += 1) {
    hash = Math.imul(hash ^ content.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const mockTreePaths = (): string[] => [...mockFiles.keys()].sort();

function mockReadFile(path: string): ReadWorkspaceFileResult {
  const content = mockFiles.get(path);
  if (content === undefined) throw new Error(`${path} does not exist`);
  return { path, content, sha256: mockHash(content), tooLarge: false, binary: false, sizeBytes: content.length };
}

function mockWriteFile(path: string, content: string, baseSha256: string | null): WriteWorkspaceFileResult {
  const existing = mockFiles.get(path);
  if (baseSha256 === null && existing !== undefined) throw new Error(`${path} already exists`);
  if (baseSha256 !== null && existing === undefined) throw new Error(`${path} no longer exists on disk`);
  if (baseSha256 !== null && mockHash(existing!) !== baseSha256) throw new Error(`${path} changed on disk since it was opened`);
  mockFiles.set(path, content);
  return { sha256: mockHash(content) };
}

/** Browser-mode fixture for the Changes tab: one file per importance tier,
 * plus a lockfile, so the collapse-by-default affordance has something to
 * hide even without a daemon. */
/** The browser build's chats: each owns a few of its folder's files, and the
 *  two demo workspaces' chats own different ones, so they can be told apart. */
const MOCK_FIRST_RUN_PATCH = "@@ -1,3 +1,5 @@\n # project\n-A small project.\n+A small project.\n+\n+Run `make test` before you send a change.\n";

/** A first-run chat's changes: only the file changes its turns recorded. */
function mockFirstRunSessionChanges(sessionId: string, includePatches: boolean): SessionChangesResult {
  const recorded = mockState.agentEvents.filter(event => event.sessionId === sessionId && readWireKind(event.kind) === "file_change.completed");
  if (recorded.length === 0) return { available: false, unavailableReason: "no_turns", turns: 0, additions: 0, deletions: 0, changes: null };
  // One row per path, as the core reports a chat's changes: a file two turns
  // touched is one file with both turns' counts.
  const byPath = new Map<string, { additions: number; deletions: number; patches: string[] }>();
  for (const event of recorded) {
    const data = event.data as { path?: string; additions?: number; deletions?: number; patch?: string };
    const path = data.path ?? "README.md";
    const entry = byPath.get(path) ?? { additions: 0, deletions: 0, patches: [] };
    entry.additions += data.additions ?? 0;
    entry.deletions += data.deletions ?? 0;
    if (data.patch) entry.patches.push(data.patch);
    byPath.set(path, entry);
  }
  const files = [...byPath].map(([path, entry]) => ({
    path, previousPath: null, changeKind: "modified" as const,
    additions: entry.additions, deletions: entry.deletions, patch: includePatches ? entry.patches.join("\n") : "",
    patchTruncated: false, binary: false, importance: "medium" as const, labels: [], lowSignal: false,
  }));
  return {
    available: true,
    turns: recorded.length,
    since: recorded[0].createdAt,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    changes: { baseCommit: null, repositoryState: "normal", totalFiles: files.length, filesTruncated: false, files },
  };
}

function mockSessionChanges(sessionId: string, includePatches: boolean): SessionChangesResult {
  if (mockFirstRunScenario()) return mockFirstRunSessionChanges(sessionId, includePatches);
  const folder = mockWorkspaceChanges();
  const workspaceId = mockState.sessions.find(session => session.id === sessionId)?.workspaceId;
  const own = workspaceId === "demo-2"
    ? ["src-tauri/bridge-core/src/policy.rs"]
    : ["src/components/ChangesPanel.tsx", "src/utils.ts"];
  const files = folder.files
    .filter(file => own.includes(file.path))
    .map(file => includePatches ? file : { ...file, patch: "" });
  return {
    available: true,
    turns: 3,
    since: new Date(Date.now() - 42 * 60_000).toISOString(),
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    changes: { ...folder, baseCommit: null, files, totalFiles: files.length },
  };
}

function mockEntry(path: string, area: SourceControlArea, status: SourceControlEntry["status"], additions: number | null, deletions: number | null, previousPath: string | null = null): SourceControlEntry {
  return { path, previousPath, area, status, additions, deletions, binary: false };
}

function mockWorkspaceSourceControl(workspaceId?: string): WorkspaceSourceControlResult {
  const workspace = mockState.workspaces.find(item => item.id === workspaceId);
  const branch = workspace?.branch || "feat/files-panel";
  const clean = workspace?.dirtyFiles === 0;
  return {
    repositoryState: "normal",
    branch,
    head: mockChatHead,
    upstream: `origin/${branch}`,
    entries: clean ? [] : [
      mockEntry("src-tauri/bridge-core/src/policy.rs", "staged", "modified", 18, 4),
      mockEntry("src-tauri/bridge-core/src/policy.rs", "unstaged", "modified", 2, 0),
      mockEntry("src/App.tsx", "unstaged", "modified", 12, 3),
      mockEntry("src/theme.ts", "unstaged", "deleted", 0, 9),
      mockEntry("scripts/prepare-daemon.sh", "untracked", "untracked", 31, 0),
    ],
    entriesTruncated: false,
    compare: {
      baseRef: "origin/main",
      mergeBase: "a1b2c3d4",
      ahead: 3,
      behind: 1,
      entries: [
        mockEntry("README.md", "committed", "modified", 6, 2),
        mockEntry("src/components/Markdown.tsx", "committed", "added", 120, 0),
        mockEntry("src/main.tsx", "committed", "modified", 4, 1),
      ],
      entriesTruncated: false,
    },
    compareUnavailable: null,
    ignored: [".env.local", "dist/", "node_modules/"],
    ignoredTruncated: false,
  };
}

async function mockWorkspaceFileDiff(path: string, area: SourceControlArea): Promise<WorkspaceFileDiffResult> {
  const known = area === "committed" ? undefined : mockWorkspaceChanges().files.find(file => file.path === path);
  if (known) return { patch: known.patch, truncated: known.patchTruncated, binary: known.binary };
  const lines = (mockFiles.get(path) ?? `// ${path}\n`).split("\n").filter(Boolean).slice(0, 6);
  const body = area === "untracked" || (area === "committed" && path.endsWith("Markdown.tsx"))
    ? lines.map(line => `+${line}`).join("\n")
    : [`-${lines[0] ?? ""}`, `+${lines[0] ?? ""} // ${area}`, ...lines.slice(1).map(line => ` ${line}`)].join("\n");
  return { patch: `@@ -1,${lines.length} +1,${lines.length} @@\n${body}\n`, truncated: false, binary: false };
}

function mockWorkspaceChanges(workspaceId?: string): WorkspaceChangesResult {
  if (workspaceId && mockState.workspaces.find(workspace => workspace.id === workspaceId)?.dirtyFiles === 0) {
    return { baseCommit: mockChatHead, repositoryState: "normal", totalFiles: 0, filesTruncated: false, files: [] };
  }
  return {
    baseCommit: "a1b2c3d4",
    repositoryState: "normal",
    totalFiles: 4,
    filesTruncated: false,
    files: [
      {
        path: "src-tauri/bridge-core/src/policy.rs",
        previousPath: null,
        changeKind: "modified",
        additions: 18,
        deletions: 4,
        patch: "@@ -10,7 +10,21 @@\n-fn allow(path: &str) -> bool {\n+fn allow(path: &str, owner: &str) -> bool {\n     true\n }\n",
        patchTruncated: false,
        binary: false,
        importance: "high",
        labels: ["rust"],
        lowSignal: false,
      },
      {
        path: "src/components/ChangesPanel.tsx",
        previousPath: null,
        changeKind: "modified",
        additions: 42,
        deletions: 6,
        patch: "@@ -1,3 +1,5 @@\n+import { useState } from \"react\";\n export function ChangesPanel() {\n   return null;\n }\n",
        patchTruncated: false,
        binary: false,
        importance: "medium",
        labels: ["frontend"],
        lowSignal: false,
      },
      {
        path: "src/utils.ts",
        previousPath: null,
        changeKind: "modified",
        additions: 3,
        deletions: 1,
        patch: "@@ -4,5 +4,7 @@\n export function slug(value: string) {\n-  return value;\n+  return value.toLowerCase();\n }\n",
        patchTruncated: false,
        binary: false,
        importance: "low",
        labels: ["frontend"],
        lowSignal: false,
      },
      {
        path: "bun.lock",
        previousPath: null,
        changeKind: "modified",
        additions: 240,
        deletions: 12,
        patch: "",
        patchTruncated: false,
        binary: false,
        importance: "low",
        labels: [],
        lowSignal: true,
      },
    ],
  };
}

/// Browser-mode fixtures: one managed, one user-managed, one absent, so the
/// three interesting cards are all reachable without a daemon.
///
/// Treated as immutable. An operation returns a fresh status rather than mutating
/// these, so a browser session does not accumulate state that a real daemon would
/// never report.
let mockRegistry: AcpRegistrySnapshot = structuredClone(mockAcpRegistry);

function remembered(snapshot: Promise<AcpRegistrySnapshot>): Promise<AcpRegistrySnapshot> {
  return snapshot.then(value => { rememberRegistryAgents(value); return value; });
}

function mockRegistryInstall(agentId: string): Promise<AcpRegistrySnapshot> {
  const entry = mockRegistry.agents.find(agent => agent.id === agentId);
  if (!entry || entry.builtIn || !entry.installMethod) return Promise.reject(new Error(`${agentId} cannot be installed here`));
  entry.installed = {
    version: entry.version,
    distribution: entry.installMethod,
    installedAt: new Date().toISOString(),
    updateAvailable: false,
    signInMethods: entry.installed?.signInMethods ?? [],
  };
  return Promise.resolve(structuredClone(mockRegistry));
}

function mockRegistryUninstall(agentId: string): Promise<AcpRegistrySnapshot> {
  const entry = mockRegistry.agents.find(agent => agent.id === agentId);
  if (!entry?.installed) return Promise.reject(new Error(`${agentId} is not installed`));
  entry.installed = null;
  return Promise.resolve(structuredClone(mockRegistry));
}

/** Restore the mock registry between tests. */
export function resetMockAcpRegistry(): void {
  mockRegistry = structuredClone(mockAcpRegistry);
}

const mockManagedAgents: ManagedAgentList = {
  agents: [
    {
      agentId: "claude", label: "Claude Code", state: "ready", backing: "managed", removable: true,
      executable: "/managed-runtimes/agents/claude/installations/a1b2c3/payload/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
      // Deliberately mid-update: mock mode is where the background update is
      // developed and reviewed, so one agent shows Bridge moving it to a newer
      // release.
      version: "0.3.322", pinnedVersion: "0.3.334", updateAvailable: true, updating: true, consecutiveFailures: 0,
    },
    {
      agentId: "codex", label: "Codex", state: "external", backing: "external", removable: false,
      executable: "/opt/homebrew/bin/codex", version: "0.147.0", pinnedVersion: "0.147.0", updateAvailable: false, consecutiveFailures: 0,
    },
    {
      agentId: "cursor", label: "Cursor", state: "external", backing: "external", removable: false,
      executable: "/Users/demo/.local/bin/cursor-agent", pinnedVersion: "mock", updateAvailable: false, consecutiveFailures: 0,
    },
    {
      agentId: "opencode", label: "OpenCode", state: "not_installed", backing: "none", removable: false, pinnedVersion: "mock",
      updateAvailable: false, consecutiveFailures: 0,
    },
  ],
};

/**
 * Mock mode only: `?mockAgents=<state>[,onboarding]` puts one agent in a state
 * where it is installed but cannot start, with the sentence its adapter gives
 * (testing/fixtures/agent-availability/reasons.json). `onboarding` empties the
 * demo projects so the setup wizard shows.
 */
export const MOCK_AGENT_STATES: Record<string, { id: string; reason: string; kind: UnavailableKind; version: string | null }> = {
  "claude-no-node": { id: "claude", reason: "Claude Code needs Node.js 18 or newer. No node was found on PATH.", kind: "cannot_start", version: "0.3.209" },
  "claude-old-node": { id: "claude", reason: "Claude Code needs Node.js 18 or newer. The node at /Users/you/.nvm/versions/node/v16.20.2/bin/node is v16.20.2.", kind: "cannot_start", version: "0.3.209" },
  "codex-old": { id: "codex", reason: "Codex codex-cli 0.147.0 is incompatible with Bridge. Upgrade to Codex 0.153.4 or newer.", kind: "cannot_start", version: "codex-cli 0.147.0" },
  "codex-unreadable": { id: "codex", reason: "Bridge found Codex at /opt/homebrew/bin/codex but could not read its version.", kind: "cannot_start", version: null },
};

export function applyMockAgents(search: string, health: Health, state: { projects: unknown[]; workspaces: unknown[]; sessions: unknown[] }, managed?: ManagedAgentList): void {
  const parts = (new URLSearchParams(search).get("mockAgents") ?? "").split(",").map(part => part.trim());
  for (const part of parts) {
    const blocked = MOCK_AGENT_STATES[part];
    const adapter = blocked && health.adapters.find(item => item.id === blocked.id);
    if (adapter) Object.assign(adapter, { available: false, unavailableReason: blocked.reason, unavailableKind: blocked.kind, version: blocked.version });
    // A version that could not be read is not shown anywhere else either.
    const installation = blocked && blocked.version === null && managed?.agents.find(item => item.agentId === blocked.id);
    if (installation) delete installation.version;
  }
  if (parts.includes("onboarding")) {
    state.projects.length = 0;
    state.workspaces.length = 0;
    state.sessions.length = 0;
  }
}

if (typeof window !== "undefined" && !isTauri() && !webDaemon()) applyMockAgents(window.location.search, mockHealth, mockState, mockManagedAgents);

function mockManagedOperation(agentId: string, kind: ManagedAgentOperationKind): Promise<ManagedAgentOperationResult> {
  const agent = mockManagedAgents.agents.find(item => item.agentId === agentId);
  if (!agent) return Promise.reject(new Error(`${agentId} is not a built-in agent`));
  if (kind === "uninstall") {
    if (!agent.removable) return Promise.reject(new Error(`${agent.label} is user-managed; Bridge will not remove it`));
    const status: ManagedAgentStatus = {
      ...structuredClone(agent), state: "not_installed", backing: "none", removable: false,
      executable: undefined, version: undefined, updateAvailable: false,
    };
    Object.assign(agent, status);
    return Promise.resolve({ agentId, kind, outcome: "removed", status });
  }
  const status: ManagedAgentStatus = {
    // An install lands the version Bridge keeps the agent at, so nothing is due.
    ...structuredClone(agent), state: "ready", backing: "managed", removable: true,
    version: agent.pinnedVersion ?? "0.0.0-mock", updateAvailable: false, updating: false,
  };
  Object.assign(agent, status);
  return Promise.resolve({ agentId, kind, outcome: kind === "repair" ? "repaired" : "installed", status });
}

// A send's own timings go to the daemon's latency ledger. Fire and forget: a
// lost timing row must never surface as an error in the chat.
setLatencyReporter((sessionId, flow, steps) => {
  void bridgeApi.recordClientLatency(sessionId, flow, steps).catch(() => undefined);
});
