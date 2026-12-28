// The frontend's type vocabulary. Protocol shapes come from the GENERATED
// contract (`src/protocol/generated/protocol.ts`) — never restate one here;
// regenerate with:
//   cargo run --manifest-path src-tauri/Cargo.toml -p bridge-protocol --bin generate-protocol-artifacts
//
// What legitimately lives in this file:
// 1. Renames of generated types to the names the app grew up with.
// 2. Documented *refinements* derived from generated types (never restated).
// 3. Result shapes the contract still defers (`resultDeferred` in
//    methods.json) and notification payloads without a schema yet. These are
//    the only hand-written shapes left; each will move to the generated file
//    when its slice of the contract lands.

import type {
  CloneBrowserKind,
  QueuedWorkerRequest as WireQueuedWorkerRequest,
  SessionEntry as WireSessionEntry,
  SessionForestSnapshot as WireSessionForestSnapshot,
  GetEarlierEntriesResult as WireGetEarlierEntriesResult,
  GetSessionHistoryResult as WireGetSessionHistoryResult,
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

// ---------------------------------------------------------------------------
// Contracted shapes, re-exported under their app names.
// ---------------------------------------------------------------------------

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
  MemorySources,
  MemoryStory,
  MemoryStoryChat,
  MemoryTopic,
  MemoryTopics,
  NewChatMemories,
  MemoryRecallStat,
  MemoryRecallStats,
  MemoryKindUse,
  MemoryExclusionCount,
  MemoryActivityEntry,
  MemoryActivityLog,
  MemoryCleanUpResult,
  MemoryCleanupSuggestion,
  MemoryCleanupSuggestions,
  MemoryProject,
  ListMemoryProjectsResult,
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
  AutoSandboxOffer,
  AutoSandboxSetup,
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

// Artifacts: notes pages shared with people, teams, an organization or the web
// (docs/artifacts.md). Publishing, versions, sharing, the Shared list, links,
// reading and duplicating work.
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
  CloudProjectsAnswer,
  CloudAgentSignIn,
  CloudProjectsVerb,
  OrgChange,
  OrgChangeRow,
} from "./protocol/generated/protocol";

export type {
  HarnessId as Harness,
  Effort as ReasoningEffort,
  CheckRun as CompletionCheckRun,
  HealthResult as Health,
} from "./protocol/generated/protocol";

// ---------------------------------------------------------------------------
// Refinements derived from contracted shapes.
// ---------------------------------------------------------------------------

/** A durable/live agent event. The contract types `data`/`providerMeta` as
 * arbitrary structured JSON; every producer emits objects, and the
 * conversation UI reads them as objects, so the frontend narrows here.
 *
 * `kind` is branded rather than a bare string: the wire vocabulary belongs to
 * the transcript codec, and branding it turns "one more per-harness branch in a
 * component" into a compile error. See `src/transcript/wire.ts`. */
export type AgentEvent = Omit<ReplaySessionEvent, "data" | "providerMeta" | "kind"> & {
  kind: WireKind;
  data: Record<string, unknown>;
  providerMeta: Record<string, unknown>;
  /**
   * The durable `sequence` this transient (sequence-0) event trailed the
   * first time it was buffered. `appendAgentEventBatch` preserves it through
   * coalesced deltas, whose eviction order can differ from causal order.
   */
  causalAnchor?: number;
};

/** Structured-JSON fields the contract leaves open (`unknown`) but every
 * core serializer emits in one shape; the frontend narrows to that shape. */
export type SessionEntry = Omit<WireSessionEntry, "payload"> & { payload: Record<string, unknown> };
export type QueuedWorkerRequest = Omit<WireQueuedWorkerRequest, "request"> & { request: Record<string, unknown> };
export type WorkerLease = Omit<WireWorkerLease, "ownedPaths"> & { ownedPaths: string[] };
export type WorkerRuntimeRecord = Omit<WireWorkerRuntimeRecord, "lastResult"> & { lastResult: Record<string, unknown> | null };
/** A page of a chat older than an entry the client holds. */
export type EarlierEntries = Omit<WireGetEarlierEntriesResult, "entries"> & { entries: SessionEntry[] };
/** A turn-aligned page of a chat's history, read without Git or workspace
 * rows: what a chat paints first and pages back through. */
export type SessionHistoryPage = Omit<WireGetSessionHistoryResult, "entries"> & { entries: SessionEntry[] };
export type SessionForestSnapshot = Omit<WireSessionForestSnapshot, "entries" | "activeProcessEntries" | "leaves" | "workerLeases" | "workerRuntimes" | "workerQueue"> & {
  entries: SessionEntry[];
  activeProcessEntries?: SessionEntry[];
  leaves: SessionEntry[];
  workerLeases: WorkerLease[]; workerRuntimes: WorkerRuntimeRecord[]; workerQueue: QueuedWorkerRequest[];
};

/** UI narrowing of `AgentDefinition.role` (a contract string). */
export type AgentRole = "orchestrator" | "research" | "implementation" | "verification" | "planning" | "documentation";

/** UI narrowing of `QueuedWorkerRequest.queueStatus` (a contract string). */
export type WorkerQueueStatus = "queued" | "blocked_on_human" | "dispatching" | "dispatched" | "expired" | "cancelled" | "rejected" | "dead_letter";

/** Every trigger a learning run can report, local and external. */
export type LearningTriggerKind = LocalLearningTriggerKind | ExternalLearningTriggerKind;

// ---------------------------------------------------------------------------
// Notification payloads without a contracted schema yet.
// ---------------------------------------------------------------------------

export interface TerminalChunk { sessionId: string; terminalId: string; data: string }
export interface TerminalExit { sessionId: string; terminalId: string }

/** `memory-changed` refetch hint: names the scope, never carries a record. */
export interface MemoryChangedPayload { scopeKey: string }

/** A database filter: the generated contract carries it as JSON. Refined here
 *  to the grammar the core's planner accepts (`notes/query.rs`). */
export type DatabaseFilter =
  | { and: DatabaseFilter[] }
  | { or: DatabaseFilter[] }
  | { property: string; op: string; value?: unknown };

/** `notes/page_changed`: a page committed a change. A refetch hint; `actor`
 *  is `person`, `agent:<harness>:<session>`, `file-import` or `model:*`. */
export interface NotePageChangedPayload { pageId: string; actor: string; seq: number }
/** `notes/pass_progress`: a Structure or Turn into tasks reply so far. */
export interface NotePassProgressPayload { jobId: string; pageId: string; kind: string; text: string }

/** `session-startup` cold-start phase, observed at a real adapter launch
 *  boundary. Transient and best-effort: never replayed, never a timer. */
export type SessionStartupPhase = "spawning" | "handshake" | "session_open";
export interface SessionStartupPayload { sessionId: string; phase: SessionStartupPhase }

// ---------------------------------------------------------------------------
// Deferred result shapes (`resultDeferred` methods). Hand-written until their
// contract slice lands; keep field-for-field with the core serializers.
// ---------------------------------------------------------------------------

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
/** A shared skill's install preview: who wrote it and every file it writes.
 *  Core's `SharedSkillDetail`; preview results are not contracted yet. */
export interface SharedSkillDetail {
  ownerId: string; recordId: string; authorName?: string | null; version: number; rev: number;
  files: { path: string; text: string }[];
}
export interface SkillPreview {
  confirmationId: string; expiresAt: string; action: SkillAction; skill: CommunitySkill;
  targets: SkillProvider[]; changes: string[]; installer: string;
  /** Present for a team's or organization's skill. */
  shared?: SharedSkillDetail;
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

// ---------------------------------------------------------------------------
// Browser clones (dock surface, UI slice). No wire method exposes clones yet,
// so these are UI-local shapes, not restated protocol types. When the protocol
// slice lands they move to the generated contract and this block shrinks to
// renames. Approvals reuse `BrowserApproval`: a clone asks for the same
// sensitive-effect grants an attached tab does.
// ---------------------------------------------------------------------------

/** How a clone gets signed in: seed it from the real browser's cookies for an
 *  approved domain, or leave it blank and let the user sign in inside it. */
export type CloneSignInPath = "import" | "sign_in_inside";

/** `none` is "no clone yet"; `destroyed` is "one just ended" (destroy or TTL),
 *  kept distinct so the surface can say the profile is gone. */
export type BrowserCloneStatus = "none" | "requested" | "starting" | "acting" | "waiting_for_you" | "taken_over" | "destroyed";

export interface BrowserCloneSnapshot {
  status: BrowserCloneStatus;
  cloneId: string | null;
  domain: string | null;
  signInPath: CloneSignInPath | null;
  /** The domain the agent asked for, awaiting the person. Set while `requested`. */
  pendingRequest: string | null;
  pendingRequestId?: string | null;
  extensionPath?: string | null;
  additionalDomains?: string[] | null;
  /** Why the agent stopped (login wall, 2FA). Set only while waiting_for_you. */
  waitingReason: string | null;
  /** The TTL deadline; the clone destroys itself when it passes. */
  expiresAt: string | null;
  /** Latest local frame for the person, as a data URL. */
  screenshot: string | null;
  screenshotRedactedRegions: number;
  pendingApproval: BrowserApproval | null;
  /** The agent also sees screenshots of this clone. */
  agentVision?: boolean;
  /** Where the agent's pointer last landed (viewport fractions); `at` is when. */
  agentPointer?: { x: number; y: number; action: string; at: number } | null;
}

export interface CloneSettings {
  defaultBrowser?: CloneBrowserKind;
  defaultSignInPath: CloneSignInPath;
  ttlMinutes: number;
  /** Screenshots reach the agent. On unless the person turns it off. */
  agentVision?: boolean;
}

export interface CloneSettingsSnapshot {
  /** False when the runtime has no clone backend, so nothing would honour a write. */
  connected: boolean;
  settings: CloneSettings;
}
