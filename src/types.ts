import type {
  CloneBrowserKind,
  QueuedWorkerRequest as WireQueuedWorkerRequest,
  SessionEntry as WireSessionEntry,
  SessionForestSnapshot as WireSessionForestSnapshot,
  GetEarlierEntriesResult as WireGetEarlierEntriesResult,
  WorkerLease as WireWorkerLease,
  WorkerRuntimeRecord as WireWorkerRuntimeRecord,
  ExternalLearningTriggerKind,
  LearningSchedule,
  LocalLearningTriggerKind,
  MarketplaceAction,
  MarketplaceProvider,
  ModelProfileDraft,
  RemoteBrowserConfig,
  ReplaySessionEvent,
  SkillAction,
  SkillProvider,
  AutomationAction,
  AutomationProvider,
  } from "./protocol/generated/protocol";
import type { WireKind } from "./transcript/wire";

export type { WireKind } from "./transcript/wire";

export type {
  AdapterDescriptor,
  AgentDefinition,
  Note,
  NoteEditResult,
  NoteAsset,
  NoteAssetData,
  NoteAssetPart,
  NoteHistory,
  NoteJob,
  NotePage,
  NotePageExport,
  NoteDatabase,
  NoteDatabaseView,
  NoteProperty,
  NoteOption,
  NoteOptionInput,
  NotePropertyInput,
  NoteViewProperty,
  NoteViewInput,
  NoteSort,
  NoteGroupBy,
  NoteSchemaChange,
  DatabaseRow,
  DatabaseGroup,
  DatabaseQueryResult,
  QueryDatabaseParams,
  NoteVersion,
  NoteVersionPage,
  NotesList,
  NotesSettings,
  StructuredItem,
  StructuredView,
  ApprovalDecision,
  AuthState,
  UnavailableKind,
  AutomationAction,
  AutomationProvider,
  SaveAutomationParams,
  BaseBranchDivergence,
  BridgeEvent,
  BridgeState,
  BrowserActionRequest,
  BrowserFrame,
  BrowserRouteDecision,
  BrowserRouteRequest,
  BrowserSkill,
  CapabilityTier,
  CheckStatus,
   CompletionSummary,
   CompletionVerdict,
   CompiledPromptPreviewResult,
   ConfigState,
   PermissionPolicy,
   ContinuationFidelity,
   EvalKind,
   ExternalLearningTriggerKind,
   HarnessConfig,
   HealthWarning,
   LearningSchedule,
   LocalLearningTriggerKind,
   ModelOption,
   ModelProfileDraft,
   PolicyLimits,
   ProfilePurpose,
   Project,
   PromptLintWarningView,
   PromptProviderLayerStatus,
   PromptRevisionView,
   PromptSectionMutationResult,
   PromptSectionStatePayload,
   PromptSectionView,
   PromptStackView,
   PromptTargetChoice,
   RemoteBrowserConfig,
  RepositoryDivergence,
  RestorationMode,
  ResumeEligibility,
  RouterMode,
  RouterPreferences,
  SanitizedTurn,
  DispatchAgentShortcutResult,
  SecretInterception,
  Session,
  SessionHead,
  SessionStatus,
  SkillAction,
  SkillProvider,
  SlashCommand,
  SlashCommandResolve,
  SearchSessionEntriesResult,
  SessionRecallHit,
  ExportSessionTranscriptResult,
  TranscriptExportScope,
  MemoryRecord,
  ListMemoryRecordsResult,
  ReviewMemoryRecordsResult,
  MemoryRetentionSettings,
  MemoryReviewRefusal,
  MemoryCapabilities,
  ProviderMemoryCommand,
  MemoryExtractionSettings,
  MemoryConsolidationSettings,
  MemoryModelChoice,
  MemoryModelSettings,
  MemoryModelSource,
  ResolvedMemoryModel,
  SkippedMemoryModel,
  MemoryExtractionRun,
  MemoryInjectionSettings,
  MemoryPacketAudit,
  MemoryPacketItem,
  MemoryRecallStat,
  MemoryRecallStats,
  MemoryKindUse,
  MemoryExclusionCount,
  MemoryActivityEntry,
  MemoryActivityLog,
  MemoryCleanUpResult,
  MemoryCleanupSuggestion,
  MemoryCleanupSuggestions,
  MemoryDreamOperation,
  MemoryDreamRecord,
  MemoryDreamReport,
  MemoryDreamSkip,
  MemoryDreamStarted,
  MemoryDreamTally,
  MemoryDreamUndoResult,
  MemoryInsightsReport,
  MemoryInsightsResult,
  MeterProviderEntry,
  MeterRegistry,
  UsageLedgerRow,
  UsageBucket,
  UsageBucketTotals,
  UsageCostSource,
  UsageCoverageState,
  UsageHistoryScanOutcome,
  UsageHistorySource,
  UsagePriceOverride,
  UsagePricingStatus,
  UsageResolution,
  UsageSummarySource,
  InsightsParams,
  UsageInsightsResult,
  UsageInsightsReport,
  UsageInsightsStatus,
  UsageInsightHighlight,
  UsageInsightTheme,
  UsageInsightHarness,
  UsageInsightHour,
  UsageInsightDay,
  UsageInsightGithub,
  UsageInsightTone,
  UsageSummaryResult,
  SummaryParams,
  ScanHistoryParams,
  ScanHistoryResult,
  SetPriceOverrideParams,
  RecordPresenceParams,
  UsageRecordPresenceResult,
  ScreenTimeParams,
  UsageScreenTimeResult,
  ScreenTimeDay,
  ScreenTimeTotals,
  ScreenTimeAgentHistory,
  PresenceChat,
  ScreenTimeProject,
  ScreenTimePullRequests,
  ScreenTimeRepo,
  ScreenTimePullRequest,
  ScreenTimePullRequestState,
  ScreenTimeHour,
  ScreenTimeHarness,
  VerifierCandidate,
  VerifierManifest,
  WorkerRepositoryBinding,
  ArchiveChatResult,
  WorktreeInventoryEntry,
  WorktreeReclaimResult,
  WorktreeSweepResult,
  WorktreeRepositoryUsage,
  WorktreeUsage,
  DiskDeleteResult,
  DiskEntry,
  DiskListing,
  DiskOverview,
  DiskSuggestion,
  DiskVolume,
  EmptyTrashResult,
  Workspace,
  WorkspaceChangesResult,
  SessionChangesResult,
  SessionChangesUnavailable,
  WorkspaceFileChange,
  WorkspaceSourceControlResult,
  WorkspaceFileDiffResult,
  SourceControlArea,
  SourceControlStatus,
  SourceControlEntry,
  SourceControlCompare,
  WorkspaceSessionKind,
  AutoRunState,
  AutoPlanProposal,
  AutoGoalSpec,
  AutoGoalKind,
  AutoDeliverable,
  AutoEvidenceRequest,
  AutoResourceRequest,
  DeliverableKind,
  EvidenceKind,
  GpuKind,
  GpuRequest,
  SandboxCapabilities,
  AutoRunActionResult,
  ApproveAutoPlanParams,
  ReviseAutoPlanParams,
  CancelAutoRunParams,
  RiskTier,
  MarketplaceAction,
  MarketplaceProvider,
  AttentionItem,
  AttentionKind,
  UnreadSummary,
  ApiKeysSnapshot,
  SavedApiKey,
  ChatApiKey,
  SaveApiKeyParams,
} from "./protocol/generated/protocol";

export type {
  ChatToolItem,
  ChatToolKind,
  ChatToolSelection,
  ChatToolSelectionStatus,
  ChatToolSource,
  ChatToolState,
  ChatToolTokens,
  ChatToolsDraft,
  GetChatToolsResult as ChatTools,
} from "./protocol/generated/protocol";

export type {
  EarlyCompactionSettingsView as EarlyCompactionSettings,
} from "./protocol/generated/protocol";

export type {
  ProviderFailure,
  ProviderFailureCategory,
  ProviderFailureSource,
} from "./protocol/generated/protocol";

export type {
  Artifact,
  ArtifactAccessDecision,
  ArtifactAccessRequest,
  ArtifactChangeReason,
  ArtifactEmailInvite,
  ArtifactErrorDetail,
  ArtifactGrant,
  ArtifactGrantChange,
  ArtifactGrantRole,
  ArtifactImage,
  ArtifactLink,
  ArtifactList,
  ArtifactListFilter,
  ArtifactOwnerKind,
  ArtifactPrincipalKind,
  ArtifactPublicLinkSetting,
  ArtifactPublishOutcome,
  ArtifactQuotaResource,
  ArtifactReading,
  ArtifactReadingImage,
  ArtifactRole,
  ArtifactTakedown,
  ArtifactVersion,
  ArtifactVersionList,
  ArtifactVisibility,
  ArtifactsChanged as ArtifactsChangedPayload,
  PublishArtifactResult,
  OpenArtifactLinkResult,
  DuplicateArtifactResult,
  SharedPage,
  SharedPageState,
  RemoveSharedPageResult,
  CopySharedPageResult,
  ShareArtifactParams,
  AgentArtifactChange,
  DecideArtifactAccessRequestParams,
} from "./protocol/generated/protocol";

export type {
  HarnessId as Harness,
  Effort as ReasoningEffort,
  CheckRun as CompletionCheckRun,
  HealthResult as Health,
} from "./protocol/generated/protocol";

export type AgentEvent = Omit<ReplaySessionEvent, "data" | "providerMeta" | "kind"> & {
  kind: WireKind;
  data: Record<string, unknown>;
  providerMeta: Record<string, unknown>;
  causalAnchor?: number;
};

export type SessionEntry = Omit<WireSessionEntry, "payload"> & { payload: Record<string, unknown> };
export type QueuedWorkerRequest = Omit<WireQueuedWorkerRequest, "request"> & { request: Record<string, unknown> };
export type WorkerLease = Omit<WireWorkerLease, "ownedPaths"> & { ownedPaths: string[] };
export type WorkerRuntimeRecord = Omit<WireWorkerRuntimeRecord, "lastResult"> & { lastResult: Record<string, unknown> | null };
export type EarlierEntries = Omit<WireGetEarlierEntriesResult, "entries"> & { entries: SessionEntry[] };
export type SessionForestSnapshot = Omit<WireSessionForestSnapshot, "entries" | "activeProcessEntries" | "leaves" | "workerLeases" | "workerRuntimes" | "workerQueue"> & {
  entries: SessionEntry[];
  activeProcessEntries?: SessionEntry[];
  leaves: SessionEntry[];
  workerLeases: WorkerLease[]; workerRuntimes: WorkerRuntimeRecord[]; workerQueue: QueuedWorkerRequest[];
};

export type AgentRole = "orchestrator" | "research" | "implementation" | "verification" | "planning" | "documentation";

export type WorkerQueueStatus = "queued" | "blocked_on_human" | "dispatching" | "dispatched" | "expired" | "cancelled" | "rejected" | "dead_letter";

export type LearningTriggerKind = LocalLearningTriggerKind | ExternalLearningTriggerKind;

export interface TerminalChunk { sessionId: string; terminalId: string; data: string }
export interface TerminalExit { sessionId: string; terminalId: string }

export interface MemoryChangedPayload { scopeKey: string }

export type DatabaseFilter =
  | { and: DatabaseFilter[] }
  | { or: DatabaseFilter[] }
  | { property: string; op: string; value?: unknown };

export interface NotePageChangedPayload { pageId: string; actor: string; seq: number }
export interface NotePassProgressPayload { jobId: string; pageId: string; kind: string; text: string }

export type SessionStartupPhase = "spawning" | "handshake" | "session_open";
export interface SessionStartupPayload { sessionId: string; phase: SessionStartupPhase }

export type CanonicalWorkerRole = "research" | "implementation" | "verification" | "planning" | "documentation";
export interface ModelProfile extends ModelProfileDraft {
  schemaVersion: number; version: number; profileId: string; canonicalRole: CanonicalWorkerRole; createdAt: string;
}
export interface ModelSetupState { complete: boolean; activeVersion: number | null; profiles: ModelProfile[] }

export interface OpenCodeAuthMethod { kind: string; label: string }
export interface OpenCodeModel {
  id: string; providerId: string; modelId: string; label: string;
  reasoning: boolean; toolCall: boolean; attachment: boolean;
  contextWindow: number | null; outputLimit: number | null;
  inputCost: number | null; outputCost: number | null;
}
export interface OpenCodeProvider {
  id: string; name: string; connected: boolean; source: string | null;
  environmentVariables: string[]; defaultModel: string | null;
  authMethods: OpenCodeAuthMethod[]; models: OpenCodeModel[];
}
export interface OpenCodeCatalog { executablePath: string; version: string; providers: OpenCodeProvider[] }

export type LearningRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "noop";
export interface LearningReport {
  reason: string; evidenceBoundary: number; evidenceCount: number; basePolicyVersion: number;
  candidatePolicyVersion: number | null; qualityBps: number | null; averageCostMicrousd: number | null;
  averageLatencyMs: number | null; retryRateBps: number | null; interventionRateBps: number | null;
  averageConfidenceBps: number | null; costComplete: boolean; evaluatedSpendMicrousd: number;
  evaluatedTokens: number; evaluationExecution: "not_run" | "deterministic_only" | "reused_existing_evidence" | "queued" | "executed" | "evaluation_failed" | "deferred"; replayPassed: boolean | null; promotionStatus: string;
  policyDiff: Record<string, unknown>; recommendationOnly: boolean;
}
export interface LearningRun {
  id: string; jobId: string; triggerKind: LearningTriggerKind; idempotencyKey: string;
  evidenceBoundary: number; basePolicyVersion: number; status: LearningRunStatus;
  report: LearningReport | null; candidatePolicyVersion: number | null; cancellationRequested: boolean;
  leaseExpiresAt: string | null; replayPassed: boolean | null; promotionStatus: string;
  duplicate: boolean; createdAt: string; completedAt: string | null;
}
export interface LearningState {
  schedule: LearningSchedule; latestRun: LearningRun | null;
  activePolicyVersion: number; canaryPolicyVersion: number | null;
  rollbackTargetVersion: number | null;
}

export interface MarketplaceVariant {
  provider: MarketplaceProvider; pluginId: string; name: string;
  nameIsFallback?: boolean; category?: string | null; description: string | null;
  marketplace: string | null; version: string | null; source: string | null; repository: string | null; iconDataUrl: string | null;
  publisher: string | null; capabilities: string[]; mcpEndpoint: string | null; connectorType: string | null;
  appConnectorIds: string[];
  installed: boolean; enabled: boolean; authenticationState: string; sharedAuthMechanism: string | null;
  portableMcp: boolean; compatibilityNotes: string[]; supportedActions: MarketplaceAction[]; providerMetadata: Record<string, unknown>;
}
export interface MarketplaceProviderCatalog {
  provider: MarketplaceProvider; available: boolean; variants: MarketplaceVariant[]; error: string | null;
}
export interface MarketplaceCatalog { providers: MarketplaceProviderCatalog[] }
export interface MarketplaceAppAuthState {
  provider: MarketplaceProvider; connectorId: string; displayName: string | null;
  description?: string | null; iconUrl?: string | null; category?: string | null;
  nativeConnector: boolean; authenticationState: "connected" | "required";
}
export interface MarketplaceActionResult {
  provider: MarketplaceProvider; pluginId: string; action: MarketplaceAction;
  success: boolean; message: string; error: string | null;
}

export interface SkillProviderState {
  provider: SkillProvider; installed: boolean; managed: boolean; installedRef: string | null;
  updateAvailable: boolean; rollbackAvailable: boolean; receiptError: string | null;
}
export interface CommunitySkill {
  id: string; slug: string; name: string; description: string; source: string; sourceUrl: string;
  pinnedRef: string; installs: number; official: boolean; compatibility: SkillProvider[]; fileCount: number;
  permissions: string[]; risk: string; riskSummary: string; categories: string[]; providerStates: SkillProviderState[];
}
export interface PersonalSkill { id: string; name: string; description: string; providers: SkillProvider[]; source: string }
export interface SkillCatalog { community: CommunitySkill[]; personal: PersonalSkill[]; installer: string }
export interface CapabilitySuggestion {
  id: string; name: string; command: string; relevance: string; source: string; providers: SkillProvider[];
  permissions: string[]; risk: string; installed: boolean;
}
export interface SkillPreview {
  confirmationId: string; expiresAt: string; action: SkillAction; skill: CommunitySkill;
  targets: SkillProvider[]; changes: string[]; installer: string;
}
export interface SkillActionResult {
  provider: SkillProvider; action: SkillAction; success: boolean; message: string; error: string | null;
}

export interface AutomationSchedule { kind: "cron" | "rrule" | string; expression: string; human: string }
export type AutomationCapability = "create" | "edit" | "runNow" | "pause" | "resume" | "delete";
export interface AutomationRun {
  id: string; automationId: string; status: string; title: string | null; summary: string | null; createdAt: number | null;
}
export interface UnifiedAutomation {
  id: string; provider: AutomationProvider; name: string; prompt: string; schedule: AutomationSchedule;
  status: "active" | "paused" | "unknown"; recurring: boolean;
  createdAt: number | null; nextRunAt: number | null; lastRunAt: number | null;
  cwds: string[]; model: string | null; effort: string | null; runs: AutomationRun[];
}
export interface AutomationProviderState {
  provider: AutomationProvider; available: boolean; detail: string; count: number; capabilities: AutomationCapability[];
}
export interface AutomationCatalog { automations: UnifiedAutomation[]; providers: AutomationProviderState[] }
export interface AutomationActionResult {
  provider: AutomationProvider; id: string; action: AutomationAction; success: boolean; message: string;
}
export interface AutomationSaveResult {
  provider: AutomationProvider; id: string; created: boolean; message: string;
}

export interface BrowserTab {
  id: number; title: string; url: string; domain: string | null; favIconUrl: string | null; attached: boolean;
}
export interface BrowserLease {
  id: string; tabId: number; domain: string; status: string; permission: "read_only" | "interact";
  attachedAt: string; expiresAt: string; lastActivityAt: string;
}
export interface BrowserAuditEvent {
  id: string; kind: string; summary: string; commandId: string | null; domain: string | null; createdAt: string; data: Record<string, unknown>;
}
export interface BrowserElement {
  id: string; role: string; name: string; tag: string; value: string | null; disabled: boolean;
  sensitiveKind: string | null; contentBoundary: "untrusted_web_content"; promptInjectionSuspected: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}
export interface BrowserTokenAccounting {
  snapshots: number; fullSnapshots: number; deltaSnapshots: number; serializedBytes: number;
  estimatedInputTokens: number; screenshotCount: number;
}
export interface BrowserApproval {
  id: string; commandId: string; action: string; effect: string; domain: string; createdAt: string;
}
export interface BrowserSiteMetric {
  domain: string; actions: number; successes: number; failures: number; totalLatencyMs: number;
  inputTokens: number; screenshots: number; interventions: number; approvals: number; duplicateSideEffects: number;
}
export interface BrowserBridgeSnapshot {
  transportConnected: boolean; extensionId: string; extensionPath: string; nativeHostInstalled: boolean;
  nativeHostManifestPath: string | null; tabs: BrowserTab[]; lease: BrowserLease | null; status: string;
  captureActive: boolean; captureError: string | null;
  screenshot: string | null; screenshotRedactedRegions: number; elements: BrowserElement[];
  viewport: { width?: number; height?: number; scrollX?: number; scrollY?: number } | null;
  promptInjectionSuspected: boolean; promptInjectionSignals: string[]; tokenAccounting: BrowserTokenAccounting; pendingApproval: BrowserApproval | null;
  audit: BrowserAuditEvent[]; debugEvents: Record<string, unknown>[]; siteMetrics: BrowserSiteMetric[];
  remoteProvider: RemoteBrowserConfig | null;
}

export type CloneSignInPath = "import" | "sign_in_inside";

export type BrowserCloneStatus = "none" | "requested" | "starting" | "acting" | "waiting_for_you" | "taken_over" | "destroyed";

export interface BrowserCloneSnapshot {
  status: BrowserCloneStatus;
  cloneId: string | null;
  domain: string | null;
  signInPath: CloneSignInPath | null;
  pendingRequest: string | null;
  pendingRequestId?: string | null;
  extensionPath?: string | null;
  additionalDomains?: string[] | null;
  waitingReason: string | null;
  expiresAt: string | null;
  screenshot: string | null;
  screenshotRedactedRegions: number;
  pendingApproval: BrowserApproval | null;
  agentVision?: boolean;
  agentPointer?: { x: number; y: number; action: string; at: number } | null;
}

export interface CloneSettings {
  defaultBrowser?: CloneBrowserKind;
  defaultSignInPath: CloneSignInPath;
  ttlMinutes: number;
  agentVision?: boolean;
}

export interface CloneSettingsSnapshot {
  connected: boolean;
  settings: CloneSettings;
}
