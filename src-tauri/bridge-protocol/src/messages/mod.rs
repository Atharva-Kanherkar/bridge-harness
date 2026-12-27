//! Typed method payloads, one module per method domain. Field names are
//! camelCase on the wire, matching both the generated TypeScript and Tauri's
//! invoke-argument conversion.
//!
//! **Every** method in the registry is contracted here: a method that takes
//! arguments names a params struct, and a parameterless method is contracted
//! *as* parameterless (`_` below) so a host can reject any payload sent to it.
//! [`TYPED_METHODS`] is therefore total over [`MethodName::ALL`], and a test
//! below fails the build if it ever stops being.
//!
//! Params structs first contracted in protocol 0.5 refuse unknown fields. The
//! 19 params schemas published before 0.5 stay open until the next major
//! version: minor payload-schema changes are additive, so a 0.5 server must
//! continue to accept every document the 0.4 schemas allowed. Handshake
//! acceptance can still declare a documented minimum-client boundary when an
//! older client cannot safely represent new persisted behavior.
//!
//! Results are contracted wherever a wire DTO exists — including the
//! aggregate `BridgeState` and `SessionForestSnapshot` trees. The remaining
//! domain snapshots are **documented exceptions** in [`DEFERRED_RESULTS`],
//! each naming the core type still to be mirrored; a method missing from both
//! tables fails the coverage test below.

mod account;
mod agents;
mod apps;
mod app_preferences;
mod approvals;
mod artifacts;
mod attention;
mod auth;
mod auto;
mod automations;
mod bench;
mod devices;
mod workflows;
mod limit_recovery;
mod live_pages;
mod browser;
mod clones;
mod companion;
mod slack;
mod phone;
mod keys;
mod common;
mod completion;
mod config;
mod chat_defaults;
mod chat_layout;
mod project_layout;
mod chat_tools;
mod connectors;
mod everywhere;
mod factory;
mod failure;
mod forest;
mod github;
mod imports;
mod learning;
mod marketplace;
mod memory;
mod meter;
mod usage_overview;
mod voice;
mod models;
mod notes;
mod outgoing;
mod projects;
mod reviews;
mod routing;
mod sessions;
mod skills;
mod slash;
mod state;
mod storage;
mod sync;
mod taste;
mod terminal;
mod themes;
mod trails;
mod usage;
mod work;
mod workspaces;
mod worktrees;

pub use account::*;
pub use agents::*;
pub use live_pages::*;
pub use apps::*;
pub use chat_layout::*;
pub use project_layout::*;
pub use app_preferences::*;
pub use approvals::*;
pub use artifacts::*;
pub use companion::*;
pub use slack::*;
pub use phone::*;
pub use attention::*;
pub use auth::*;
pub use auto::*;
pub use automations::*;
pub use bench::*;
pub use devices::*;
pub use workflows::*;
pub use limit_recovery::*;
pub use browser::*;
pub use clones::*;
pub use keys::*;
pub use common::*;
pub use completion::*;
pub use config::*;
pub use chat_defaults::*;
pub use chat_tools::*;
pub use connectors::*;
pub use everywhere::*;
pub use factory::*;
pub use failure::*;
pub use forest::*;
pub use github::*;
pub use imports::*;
pub use learning::*;
pub use marketplace::*;
pub use memory::*;
pub use meter::*;
pub use usage_overview::*;
pub use voice::*;
pub use models::*;
pub use notes::*;
pub use outgoing::*;
pub use projects::*;
pub use reviews::*;
pub use routing::*;
pub use sessions::*;
pub use skills::*;
pub use slash::*;
pub use state::*;
pub use storage::*;
pub use sync::*;
pub use taste::*;
pub use terminal::*;
pub use themes::*;
pub use trails::*;
pub use usage::*;
pub use work::*;
pub use workspaces::*;
pub use worktrees::*;

use schemars::schema_for;
use serde_json::Value;

use crate::methods::MethodName;

/// A method's contracted payloads: its params type name and, when the result
/// shape is the method's own rather than a shared snapshot, its result type
/// name. Type names refer to exported types in this module, and the generated
/// TypeScript `BridgeMethodParams`/`BridgeMethodResults` maps are built from
/// this table.
pub struct TypedMethod {
    pub method: MethodName,
    /// The params type name, or `None` when the method takes no parameters —
    /// that absence is itself contract (a validator rejects any params).
    pub params: Option<&'static str>,
    pub result: Option<&'static str>,
}

/// `_` means "no type here": no params, or a result this slice leaves
/// uncontracted.
macro_rules! payload_name {
    (_) => {
        None
    };
    ($payload:ident) => {
        Some(stringify!($payload))
    };
}

macro_rules! push_payload_schema {
    (_, $schemas:ident) => {};
    ($payload:ident, $schemas:ident) => {
        push_payload(
            &mut $schemas,
            stringify!($payload),
            serde_json::to_value(schema_for!($payload)).unwrap(),
        )
    };
}

/// The single table every payload artifact is derived from: `TYPED_METHODS` for
/// the registry, [`payload_schemas`] for the JSON Schemas and TypeScript. A
/// method cannot be contracted in one and forgotten in the other.
macro_rules! typed_methods {
    ($(($method:ident, $params:tt, $result:tt)),* $(,)?) => {
        pub const TYPED_METHODS: &[TypedMethod] = &[$(
            TypedMethod {
                method: MethodName::$method,
                params: payload_name!($params),
                result: payload_name!($result),
            },
        )*];

        /// JSON Schemas for every contracted payload type, in registry order
        /// and deduplicated — `UnitResult` is the result of many methods.
        pub fn payload_schemas() -> Vec<(&'static str, Value)> {
            let mut schemas: Vec<(&'static str, Value)> = Vec::new();
            $(
                push_payload_schema!($params, schemas);
                push_payload_schema!($result, schemas);
            )*
            schemas
        }
    };
}

fn push_payload(schemas: &mut Vec<(&'static str, Value)>, name: &'static str, schema: Value) {
    if let Some((_, existing)) = schemas.iter().find(|(existing, _)| *existing == name) {
        assert_eq!(existing, &schema, "conflicting schemas for {name}");
        return;
    }
    schemas.push((name, schema));
}

typed_methods![
    // health
    (Health, _, HealthResult),
    (RefreshModelCatalogs, _, HealthResult),
    (PrepareAgentSetup, PrepareAgentSetupParams, AdapterDescriptor),
    (InstallCodexUpdate, _, UnitResult),
    // state — the aggregate application snapshot
    (GetState, _, BridgeState),
    // The same document without Bridge's own background runs: what the app shows.
    (GetAppState, _, BridgeState),
    // What changed in that document since a revision the client holds.
    (GetAppStateDelta, GetAppStateDeltaParams, AppStateDelta),
    // projects
    (AddProject, AddProjectParams, BridgeState),
    // external harness import — explicit local discovery, preview, and commit
    (DiscoverExternalImport, DiscoverExternalImportParams, ExternalImportDiscovery),
    (PreviewExternalImport, PreviewExternalImportParams, ExternalImportPreview),
    (CommitExternalImport, CommitExternalImportParams, ExternalImportCommit),
    (DetectImportSources, _, ImportSourcesDetection),
    (StartImport, StartImportParams, ImportJob),
    (ImportStatus, _, ImportJobStatus),
    (ImportContinuation, ImportContinuationParams, ImportContinuation),
    (ContinueImportedChat, ContinueImportedChatParams, ContinuedImportedChat),
    // github
    (GithubStatus, GithubStatusParams, GithubStatusResult),
    (GithubPullRequests, GithubPrsParams, GithubPullRequestsResult),
    (GithubPullRequest, GithubPrParams, GithubPullRequestResult),
    (GithubChecks, GithubChecksParams, GithubChecksResult),
    (GithubIssues, GithubIssuesParams, GithubIssuesResult),
    (GithubIssue, GithubIssueParams, GithubIssueResult),
    (GithubRepository, GithubRepositoryParams, GithubRepositoryResult),
    (GithubMergeConfig, GithubMergeConfigParams, GithubMergeConfigResult),
    (GithubMedia, GithubMediaParams, GithubMediaResult),
    (GithubPrepareAct, GithubPrepareActParams, GithubPrepareActResult),
    (GithubAct, GithubActParams, GithubActResult),
    (
        GithubPrepareOpenPullRequest,
        GithubPrepareOpenPullRequestParams,
        GithubPrepareOpenPullRequestResult
    ),
    (GithubOpenPullRequest, GithubOpenPullRequestParams, GithubOpenPullRequestResult),
    (GithubReview, GithubReviewParams, GithubReviewResult),
    (GithubCheckout, GithubCheckoutParams, GithubCheckoutResult),
    (GithubConnect, GithubConnectParams, GithubConnectResult),
    (GithubSessionPrs, GithubSessionPrsParams, GithubSessionPrsResult),
    (GithubSidebarPrs, GithubSidebarPrsParams, GithubSidebarPrsResult),
    (GithubAttachPr, GithubAttachPrParams, GithubAttachPrResult),
    // connectors — in-app surfaces over the harness's own MCP servers
    (ConnectorList, ConnectorListParams, ConnectorListResult),
    (ConnectorInbox, ConnectorInboxParams, ConnectorInboxResult),
    (ConnectorAct, ConnectorActParams, ConnectorActResult),
    (ConnectorDismiss, ConnectorDismissParams, ConnectorDismissResult),
    (ConnectorSetSettings, ConnectorSetSettingsParams, ConnectorSetSettingsResult),
    (ConnectorRefresh, ConnectorRefreshParams, ConnectorRefreshResult),
    // workspaces
    (CreateWorkspace, CreateWorkspaceParams, BridgeState),
    (ConnectWorkspaceFolder, ConnectWorkspaceFolderParams, BridgeState),
    (CloneWorkspaceRepo, CloneWorkspaceRepoParams, BridgeState),
    (SearchGithubRepos, SearchGithubReposParams, SearchGithubReposResult),
    (LocateWorkspaceFolders, LocateWorkspaceFoldersParams, LocateWorkspaceFoldersResult),
    (ListWorkspaceFiles, ListWorkspaceFilesParams, ListWorkspaceFilesResult),
    (ListWorkspaceTree, ListWorkspaceTreeParams, ListWorkspaceTreeResult),
    (ReadWorkspaceFile, ReadWorkspaceFileParams, ReadWorkspaceFileResult),
    (WriteWorkspaceFile, WriteWorkspaceFileParams, WriteWorkspaceFileResult),
    (ReadImageFile, ReadImageFileParams, ReadImageFileResult),
    (RefreshWorkspace, RefreshWorkspaceParams, BridgeState),
    (RefreshWorkspaceStats, RefreshWorkspaceStatsParams, RefreshWorkspaceStatsResult),
    (ListWorkspaceBranches, ListWorkspaceBranchesParams, ListWorkspaceBranchesResult),
    (CheckoutWorkspaceBranch, CheckoutWorkspaceBranchParams, BridgeState),
    (ArchiveWorkspace, ArchiveWorkspaceParams, BridgeState),
    (ArchiveProject, ArchiveProjectParams, ArchiveProjectResult),
    (UnarchiveProject, UnarchiveProjectParams, UnarchiveProjectResult),
    (ListArchivedProjects, _, ArchivedProjectsResult),
    (GetProjectLayout, _, ProjectLayout),
    (CreateProjectGroup, CreateProjectGroupParams, CreateProjectGroupResult),
    (UpdateProjectGroup, UpdateProjectGroupParams, ProjectLayout),
    (DeleteProjectGroup, DeleteProjectGroupParams, ProjectLayout),
    (ArrangeProjects, ArrangeProjectsParams, ProjectLayout),
    (SetProjectCollapsed, SetProjectCollapsedParams, ProjectLayout),
    (WorkspaceChanges, WorkspaceChangesParams, WorkspaceChangesResult),
    (WorkspaceSourceControl, WorkspaceSourceControlParams, WorkspaceSourceControlResult),
    (WorkspaceFileDiff, WorkspaceFileDiffParams, WorkspaceFileDiffResult),
    (SessionChanges, SessionChangesParams, SessionChangesResult),
    (CommitSessionChanges, CommitSessionChangesParams, CommitSessionChangesResult),
    (PreparePushSessionBranch, PreparePushSessionBranchParams, PreparePushSessionBranchResult),
    (PushSessionBranch, PushSessionBranchParams, PushSessionBranchResult),
    // sessions
    (GetSession, GetSessionParams, GetSessionResult),
    (ListSessions, ListSessionsParams, ListSessionsResult),
    (GetSessionForest, GetSessionForestParams, SessionForestSnapshot),
    (GetSessionForestDigest, GetSessionForestDigestParams, SessionForestDigestResult),
    (GetEarlierEntries, GetEarlierEntriesParams, GetEarlierEntriesResult),
    (GetSessionHistory, GetSessionHistoryParams, GetSessionHistoryResult),
    (GetContextBreakdown, GetContextBreakdownParams, ContextBreakdownResult),
    (
        GetContextBreakdownDigest,
        GetContextBreakdownDigestParams,
        ContextBreakdownDigestResult
    ),
    (GetContextWindows, GetContextWindowsParams, ContextWindowsResult),
    (ReplaySessionEvents, ReplaySessionEventsParams, ReplaySessionEventsResult),
    (ActivateSessionEntry, ActivateSessionEntryParams, SessionForestSnapshot),
    (CreateChat, CreateChatParams, BridgeState),
    (CreateChatId, CreateChatIdParams, CreateChatIdResult),
    (CreateAsideChat, CreateAsideChatParams, CreateAsideChatResult),
    (ForkSession, ForkSessionParams, ForkSessionResult),
    (ResolveReference, ResolveReferenceParams, ResolveReferenceResult),
    (CreateWorkspaceSession, CreateWorkspaceSessionParams, BridgeState),
    (StartSession, StartSessionParams, BridgeState),
    (StartChat, StartChatParams, BridgeState),
    (StartChatSession, StartChatSessionParams, StartChatSessionResult),
    (UpdateChatModel, UpdateChatModelParams, BridgeState),
    (
        CarrySessionHandoff,
        CarrySessionHandoffParams,
        CarrySessionHandoffResult
    ),
    (PrepareTurn, PrepareTurnParams, SanitizedTurn),
    (RecordClientLatency, RecordClientLatencyParams, UnitResult),
    (SendTurn, SendTurnParams, UnitResult),
    (SubmitInput, SubmitInputParams, SubmitInputResult),
    (ApproveAutoPlan, ApproveAutoPlanParams, AutoRunActionResult),
    (GetAutoSandbox, GetAutoSandboxParams, AutoSandboxOffer),
    (ReviseAutoPlan, ReviseAutoPlanParams, AutoRunActionResult),
    (CancelAutoRun, CancelAutoRunParams, AutoRunActionResult),
    (
        DispatchAgentShortcut,
        DispatchAgentShortcutParams,
        DispatchAgentShortcutResult
    ),
    (CompactSession, CompactSessionParams, UnitResult),
    (SearchSessionEntries, SearchSessionEntriesParams, SearchSessionEntriesResult),
    (SearchChats, SearchChatsParams, SearchChatsResult),
    (ExportSessionTranscript, ExportSessionTranscriptParams, ExportSessionTranscriptResult),
    (InterruptTurn, InterruptTurnParams, UnitResult),
    (RetryWorkerTask, RetryWorkerTaskParams, UnitResult),
    (RefreshAccountUsage, _, UnitResult),
    (StopSession, StopSessionParams, BridgeState),
    (VoiceCapabilities, VoiceCapabilitiesParams, VoiceCapabilitiesResult),
    (VoiceStart, VoiceStartParams, VoiceStartResult),
    (VoiceAppend, VoiceAppendParams, UnitResult),
    (VoiceStop, VoiceStopParams, UnitResult),
    (VoiceCancel, VoiceCancelParams, UnitResult),
    (VoiceLocalStatus, _, VoiceLocalStatusResult),
    (VoiceLocalSetup, VoiceLocalSetupParams, VoiceLocalStatusResult),
    (VoiceLocalRemove, VoiceLocalRemoveParams, VoiceLocalStatusResult),
    (VoiceLocalPrewarm, _, UnitResult),
    (VoiceConfigGet, _, VoiceConfigResult),
    (VoiceConfigSet, VoiceConfigSetParams, VoiceConfigResult),
    (VoiceCloudKeySet, VoiceCloudKeySetParams, VoiceConfigResult),
    // memory
    (SaveMemoryRecord, SaveMemoryRecordParams, MemoryRecord),
    (ListMemoryRecords, ListMemoryRecordsParams, ListMemoryRecordsResult),
    (DeleteMemoryRecord, DeleteMemoryRecordParams, MemoryRecord),
    (GetMemoryCapabilities, _, MemoryCapabilities),
    (SupersedeMemoryRecord, SupersedeMemoryRecordParams, MemoryRecord),
    (ApproveMemoryRecord, ApproveMemoryRecordParams, MemoryRecord),
    (RejectMemoryRecord, RejectMemoryRecordParams, MemoryRecord),
    (ReviewMemoryRecords, ReviewMemoryRecordsParams, ReviewMemoryRecordsResult),
    (GetExtractionSettings, _, MemoryExtractionSettings),
    (UpdateExtractionSettings, UpdateExtractionSettingsParams, MemoryExtractionSettings),
    (GetMemoryInjection, _, MemoryInjectionSettings),
    (SetMemoryInjection, SetMemoryInjectionParams, MemoryInjectionSettings),
    (GetPacketAudit, GetPacketAuditParams, MemoryPacketAudit),
    (GetRecallStats, _, MemoryRecallStats),
    (GetActivityLog, _, MemoryActivityLog),
    (GetInsights, GetInsightsParams, MemoryInsightsResult),
    (ListMemoryRecordsAsOf, ListMemoryRecordsAsOfParams, ListMemoryRecordsResult),
    (GetConsolidationSettings, _, MemoryConsolidationSettings),
    (UpdateConsolidationSettings, UpdateConsolidationSettingsParams, MemoryConsolidationSettings),
    (GetMemoryModel, _, MemoryModelSettings),
    (SetMemoryModel, SetMemoryModelParams, MemoryModelSettings),
    (GetRetentionSettings, _, MemoryRetentionSettings),
    (SetRetentionSettings, SetRetentionSettingsParams, MemoryRetentionSettings),
    (RestoreMemoryRecord, RestoreMemoryRecordParams, MemoryRecord),
    (StartDream, _, MemoryDreamStarted),
    (GetDreamReport, GetDreamReportParams, MemoryDreamReport),
    (UndoDreamOperation, UndoDreamOperationParams, MemoryDreamUndoResult),
    (UndoDream, UndoDreamParams, MemoryDreamUndoResult),
    (GetCleanupSuggestions, _, MemoryCleanupSuggestions),
    (CleanUp, CleanUpParams, MemoryCleanUpResult),
    (GetTopics, _, MemoryTopics),
    (GetMemorySources, _, MemorySources),
    (GetMemoryStory, GetMemoryStoryParams, MemoryStory),
    (GetNewChatMemories, _, NewChatMemories),
    (ListMemoryProjects, _, ListMemoryProjectsResult),
    (MoveMemoryRecord, MoveMemoryRecordParams, MemoryRecord),
    (LearnFromChat, LearnFromChatParams, ChatLearning),
    (GetChatLearning, GetChatLearningParams, ChatLearning),
    // taste
    (ListTasteRules, ListTasteRulesParams, ListTasteRulesResult),
    (GetTasteEvidence, GetTasteEvidenceParams, TasteEvidence),
    (AddTasteRule, AddTasteRuleParams, MemoryRecord),
    (SetTasteRuleState, SetTasteRuleStateParams, MemoryRecord),
    (ExportTasteRules, ExportTasteRulesParams, ExportTasteRulesResult),
    (ImportTasteRules, ImportTasteRulesParams, ImportTasteRulesResult),
    (ListPermissionSuggestions, _, PermissionSuggestionList),
    (DismissPermissionSuggestion, DismissPermissionSuggestionParams, PermissionSuggestionList),
    // approvals
    (ResolveApproval, ResolveApprovalParams, InteractionResolutionResult),
    (ResolveQuestion, ResolveQuestionParams, InteractionResolutionResult),
    // attention
    (ListAttention, ListAttentionParams, ListAttentionResult),
    (MarkAttentionSeen, MarkAttentionSeenParams, MarkAttentionSeenResult),
    (MarkAttentionUnread, MarkAttentionUnreadParams, MarkAttentionUnreadResult),
    (UnreadSummary, _, UnreadSummary),
    (ReportPresence, ReportPresenceParams, ReportPresenceResult),
    (Post, PostParams, PostResult),
    (Wait, WaitParams, WaitResult),
    (DeliverQueuedInput, DeliverQueuedInputParams, DeliverQueuedInputResult),
    // auth — provider sign-in
    (StartProviderLogin, StartProviderLoginParams, StartProviderLoginResult),
    (CancelProviderLogin, CancelProviderLoginParams, UnitResult),
    // terminal
    (OpenTerminal, OpenTerminalParams, UnitResult),
    (WriteTerminal, WriteTerminalParams, UnitResult),
    (ResizeTerminal, ResizeTerminalParams, UnitResult),
    (CloseTerminal, CloseTerminalParams, UnitResult),
    (ListTerminals, ListTerminalsParams, ListTerminalsResult),
    (CreateTerminal, CreateTerminalParams, TerminalRecord),
    (GetTerminalSnapshot, GetTerminalSnapshotParams, TerminalSnapshot),
    (GetTerminalWorkspace, GetTerminalWorkspaceParams, TerminalWorkspace),
    (SaveTerminalWorkspace, SaveTerminalWorkspaceParams, UnitResult),
    (RenameTerminal, RenameTerminalParams, TerminalRecord),
    (ListTerminalHistory, ListTerminalHistoryParams, ListTerminalHistoryResult),
    (ReopenTerminal, ReopenTerminalParams, TerminalRecord),
    (DeleteTerminalHistory, DeleteTerminalHistoryParams, UnitResult),
    (SearchTerminalHistory, SearchTerminalHistoryParams, SearchTerminalHistoryResult),
    // slash commands
    (ListSlashCommands, ListSlashCommandsParams, SlashCommandsResult),
    (ResolveSlashCommand, ResolveSlashCommandParams, SlashCommandResolveResult),
    // completion / verification
    (CreateCompletionPlan, CreateCompletionPlanParams, CompletionSummary),
    (RecordCompletionCheck, RecordCompletionCheckParams, CompletionSummary),
    (ReverifySuperseded, ReverifySupersededParams, CompletionSummary),
    (WaiveCompletion, WaiveCompletionParams, CompletionSummary),
    (RegisterVerifierManifest, RegisterVerifierManifestParams, UnitResult),
    (VerifierCandidates, VerifierCandidatesParams, VerifierCandidatesResult),
    // base-branch divergence
    (WorkspaceBaseDivergence, WorkspaceBaseDivergenceParams, BaseBranchDivergence),
    (SessionCheckoutDivergence, SessionCheckoutDivergenceParams, BaseBranchDivergence),
    (RefreshWorkspaceBase, RefreshWorkspaceBaseParams, BaseBranchDivergence),
    // worker worktree adoption
    (PendingWorkerAdoptions, PendingWorkerAdoptionsParams, PendingWorkerAdoptionsResult),
    (AdoptWorkerWorktree, AdoptWorkerWorktreeParams, WorkerRepositoryBinding),
    (DiscardWorkerWorktree, DiscardWorkerWorktreeParams, WorkerRepositoryBinding),
    // worktree inventory and retention
    (ListWorktrees, _, WorktreeInventoryResult),
    (WorktreeUsageReport, _, WorktreeUsage),
    (ReclaimWorktree, ReclaimWorktreeParams, WorktreeReclaimResult),
    (SweepWorktrees, _, WorktreeSweepResult),
    // disk space across the whole Mac
    (StorageOverview, _, DiskOverview),
    (ScanDirectory, ScanDirectoryParams, DiskListing),
    (DeletePaths, DeletePathsParams, DiskDeleteResult),
    (EmptyTrash, _, EmptyTrashResult),
    // apps: manifests in core, their state, pins and badges
    (ListApps, _, ListAppsResult),
    (SetAppPinned, SetAppPinnedParams, ListAppsResult),
    (SetAppEnabled, SetAppEnabledParams, ListAppsResult),
    (ListPersonalApps, _, ListPersonalAppsResult),
    (GetPersonalApp, GetPersonalAppParams, PersonalApp),
    (GetPersonalAppDraft, GetPersonalAppDraftParams, PersonalAppDraft),
    (PreviewPersonalAppTool, PreviewPersonalAppToolParams, Value),
    (GetPersonalAppOpen, GetPersonalAppOpenParams, PersonalAppOpen),
    (CallPersonalAppTool, CallPersonalAppToolParams, PersonalAppCallResult),
    (LockPersonalApp, LockPersonalAppParams, LockPersonalAppResult),
    (DeletePersonalApp, DeletePersonalAppParams, ListPersonalAppsResult),
    (OpenPersonalAppSurface, OpenPersonalAppSurfaceParams, PersonalAppSurfaceOpen),
    (OpenPageAppBlock, OpenPageAppBlockParams, PersonalAppSurfaceOpen),
    (ClosePersonalAppSurface, ClosePersonalAppSurfaceParams, ClosePersonalAppSurfaceResult),
    // trails: one page per piece of work
    (ListTrails, ListTrailsParams, ListTrailsResult),
    (ReadTrail, ReadTrailParams, ReadTrailResult),
    (CreateTrail, CreateTrailParams, CreateTrailResult),
    (UpdateTrail, UpdateTrailParams, UpdateTrailResult),
    (AddTrailMember, AddTrailMemberParams, AddTrailMemberResult),
    (RemoveTrailMember, RemoveTrailMemberParams, RemoveTrailMemberResult),
    (PreviewTrailBrief, PreviewTrailBriefParams, PreviewTrailBriefResult),
    (CarryTrailBrief, CarryTrailBriefParams, CarryTrailBriefResult),
    (ListTrailCandidates, ListTrailCandidatesParams, ListTrailCandidatesResult),
    (GetTrailGrouping, GetTrailGroupingParams, GetTrailGroupingResult),
    (SetTrailGrouping, SetTrailGroupingParams, SetTrailGroupingResult),
    (AnswerTrailSuggestion, AnswerTrailSuggestionParams, AnswerTrailSuggestionResult),
    (DissolveTrail, DissolveTrailParams, DissolveTrailResult),
    (CreateFactoryInitiative, InitiativeCreateParams, InitiativeCreateResult),
    (ListFactoryInitiatives, InitiativeListParams, InitiativeListResult),
    (ReadFactoryInitiative, InitiativeGetParams, InitiativeGetResult),
    (StartFactoryRun, RunStartParams, FactoryRunResult),
    (ReadFactoryRun, RunGetParams, RunGetResult),
    (ListFactoryRuns, RunListParams, RunListResult),
    (PauseFactoryRun, RunPauseParams, FactoryRunResult),
    (ResumeFactoryRun, RunResumeParams, FactoryRunResult),
    (StopFactoryRun, RunStopParams, FactoryRunResult),
    (ApproveFactoryBlueprint, BlueprintApproveParams, BlueprintApproveResult),
    (ResolveFactoryDecision, DecisionResolveParams, DecisionResolveResult),
    (PreflightFactorySandboxes, SandboxPreflightParams, SandboxPreflightResult),
    // notes
    // outgoing: drafted messages for a person or a place
    (ListOutgoing, ListOutgoingParams, ListOutgoingResult),
    (UpdateOutgoing, UpdateOutgoingParams, UpdateOutgoingResult),
    (CopyOutgoing, CopyOutgoingParams, CopyOutgoingResult),
    (SendOutgoing, SendOutgoingParams, SendOutgoingResult),
    (DiscardOutgoing, DiscardOutgoingParams, DiscardOutgoingResult),
    (ReadOutgoingAttachment, ReadOutgoingAttachmentParams, ReadOutgoingAttachmentResult),
    (ListNotes, ListNotesParams, NotesList),
    (ReadPage, ReadPageParams, NotePage),
    (ExportPage, ExportPageParams, NotePageExport),
    (CaptureNote, CaptureNoteParams, Note),
    (CreatePage, CreatePageParams, Note),
    (EditPage, EditPageParams, NoteEditResult),
    (UpdateNote, UpdateNoteParams, Note),
    (DeleteNote, DeleteNoteParams, UnitResult),
    (StructureNote, StructureNoteParams, NoteJobQueued),
    (ExtractTasks, ExtractTasksParams, NoteJobQueued),
    (SplitItem, SplitItemParams, Note),
    (PageHistory, PageHistoryParams, NoteHistory),
    (ReadVersion, ReadVersionParams, NoteVersionPage),
    (RestoreVersion, RestoreVersionParams, NoteEditResult),
    (PutAssetPart, PutAssetPartParams, NoteAssetPart),
    (FinishAsset, FinishAssetParams, NoteAsset),
    (ReadAsset, ReadAssetParams, NoteAssetData),
    (GetNotesSettings, _, NotesSettings),
    (SaveNotesSettings, SaveNotesSettingsParams, NotesSettings),
    (CreateDatabase, CreateDatabaseParams, NotePage),
    (UpdateSchema, UpdateSchemaParams, NoteDatabase),
    (SaveView, SaveViewParams, NoteDatabaseView),
    (DeleteView, DeleteViewParams, UnitResult),
    (QueryDatabase, QueryDatabaseParams, DatabaseQueryResult),
    // notes: live co-editing and comments on synced pages (A7, A8)
    (SetActivePage, SetActivePageParams, ActivePage),
    (ListPageComments, ListPageCommentsParams, PageComments),
    (AddPageComment, AddPageCommentParams, PageComments),
    (ResolvePageComment, ResolvePageCommentParams, PageComments),
    (DispatchCommentToAgent, DispatchCommentToAgentParams, PageComments),
    (DecideCommentDispatch, DecideCommentDispatchParams, PageComments),
    // artifacts: shared pages
    (PublishArtifact, PublishArtifactParams, PublishArtifactResult),
    (ShareArtifact, ShareArtifactParams, Artifact),
    (UnpublishArtifact, UnpublishArtifactParams, Artifact),
    (DeleteArtifact, DeleteArtifactParams, UnitResult),
    (GetArtifact, GetArtifactParams, Artifact),
    (ListArtifacts, ListArtifactsParams, ArtifactList),
    (ListArtifactVersions, ListArtifactVersionsParams, ArtifactVersionList),
    (NameArtifactVersion, NameArtifactVersionParams, ArtifactVersion),
    (DeleteArtifactVersion, DeleteArtifactVersionParams, UnitResult),
    (RestoreArtifactVersion, RestoreArtifactVersionParams, Artifact),
    (ResetArtifactLink, ResetArtifactLinkParams, Artifact),
    (PutArtifactOgImage, PutArtifactOgImageParams, Artifact),
    (RevokeArtifactInvite, RevokeArtifactInviteParams, Artifact),
    (DecideArtifactAccessRequest, DecideArtifactAccessRequestParams, Artifact),
    (OpenArtifactLink, OpenArtifactLinkParams, OpenArtifactLinkResult),
    (DuplicateArtifact, DuplicateArtifactParams, DuplicateArtifactResult),
    (ReadArtifact, ReadArtifactParams, ArtifactReading),
    (ReadArtifactImage, ReadArtifactImageParams, ArtifactImage),
    (SyncSharedPage, SyncSharedPageParams, SharedPage),
    (PinSharedPage, PinSharedPageParams, SharedPage),
    (RemoveSharedPage, RemoveSharedPageParams, RemoveSharedPageResult),
    (CopySharedPage, CopySharedPageParams, CopySharedPageResult),
    (GetAgentArtifactChange, GetAgentArtifactChangeParams, AgentArtifactChange),
    (DecideAgentArtifactChange, DecideAgentArtifactChangeParams, AgentArtifactChange),
    (GetArtifactStorage, GetArtifactStorageParams, ArtifactStorageValue),
    (SetArtifactStorage, SetArtifactStorageParams, ArtifactStorageWritten),
    (DeleteArtifactStorage, DeleteArtifactStorageParams, ArtifactStorageDeleted),
    (ListArtifactStorage, ListArtifactStorageParams, ArtifactStorageList),
    (GetArtifactAppConnection, GetArtifactAppConnectionParams, ArtifactAppConnection),
    (ApproveArtifactAppConnection, ApproveArtifactAppConnectionParams, ApproveArtifactAppConnectionResult),
    (CallArtifactAppTool, CallArtifactAppToolParams, PersonalAppCallResult),
    (ArchiveChat, ArchiveChatParams, ArchiveChatResult),
    (GetChatLayout, _, ChatLayout),
    (ArrangeChats, ArrangeChatsParams, ChatLayout),
    (RunShellCommand, RunShellCommandParams, RunShellCommandResult),
    (SaveChatUpload, SaveChatUploadParams, SaveChatUploadResult),
    (StopShellCommand, StopShellCommandParams, StopShellCommandResult),
    (StopBackgroundTask, StopBackgroundTaskParams, StopBackgroundTaskResult),
    (GetWorkerSettings, GetWorkerSettingsParams, WorkerSettings),
    (SaveWorkerSettings, SaveWorkerSettingsParams, WorkerSettings),
    (GetChatDefaults, GetChatDefaultsParams, ChatDefaultsView),
    (SaveChatDefaults, SaveChatDefaultsParams, ChatDefaultsView),
    // account: who is signed in to Bridge itself
    (AccountStatus, _, AccountStatus),
    (BeginAccountSignIn, _, BeginAccountSignIn),
    (CancelAccountSignIn, _, AccountStatus),
    (SignOutAccount, _, AccountStatus),
    (TelemetryStatus, _, TeamTelemetryStatus),
    // sync: Bridge Cloud sync, off until the person turns a collection on
    (SyncStatus, _, SyncStatus),
    (SetSyncCollection, SetSyncCollectionParams, SyncStatus),
    (RunSyncNow, _, SyncStatus),
    (AcknowledgeManagedNotice, _, SyncStatus),
    (AcknowledgeTelemetryNotice, _, SyncStatus),
    (ListSyncDevices, _, SyncDevices),
    (RevokeSyncDevice, RevokeSyncDeviceParams, SyncDevices),
    (DeleteCloudData, _, SyncStatus),
    (ListCloudOwners, _, CloudOwners),
    (LeaveCloudOwner, LeaveCloudOwnerParams, CloudOwners),
    (ShareTasteRule, ShareTasteRuleParams, ShareTasteRuleResult),
    (ProposePlaybook, ProposePlaybookParams, Playbook),
    (ListMyPlaybooks, ListMyPlaybooksParams, MyPlaybooks),
    (ListPlaybookDrafts, _, PlaybookDrafts),
    (ResolvePlaybookDraft, ResolvePlaybookDraftParams, ResolvePlaybookDraftResult),
    (GetOrgChange, GetOrgChangeParams, OrgChange),
    (DecideOrgChange, DecideOrgChangeParams, OrgChange),
    (ListCompanions, _, CompanionList),
    (BeginCompanionPairing, _, CompanionPairing),
    (RemoveCompanion, RemoveCompanionParams, CompanionList),
    (SaveCompanionSettings, SaveCompanionSettingsParams, CompanionSettings),
    (SendCompanionTest, _, CompanionTestResult),
    (SlackStatus, _, SlackStatus),
    (ConnectSlack, ConnectSlackParams, SlackStatus),
    (DisconnectSlack, _, SlackStatus),
    (SlackDirectory, _, SlackDirectory),
    (SetSlackChannel, SetSlackChannelParams, SlackStatus),
    (SetSlackPerson, SetSlackPersonParams, SlackStatus),
    (SetSlackTeamKey, SetSlackTeamKeyParams, SlackStatus),
    (PhoneLinkStatus, _, PhoneLinkStatus),
    (SavePhoneLinkSettings, SavePhoneLinkSettingsParams, PhoneLinkStatus),
    (CreatePhoneOffer, _, PhoneOffer),
    (CancelPhoneOffer, CancelPhoneOfferParams, PhoneLinkStatus),
    (RenamePhoneDevice, RenamePhoneDeviceParams, PhoneLinkStatus),
    (RevokePhoneDevice, RevokePhoneDeviceParams, PhoneLinkStatus),
    (ResetPhoneLink, _, PhoneLinkStatus),
    (GetAppPreferences, _, AppPreferences),
    (SaveAppPreferences, SaveAppPreferencesParams, AppPreferences),
    (GetFolderTrust, GetFolderTrustParams, FolderTrust),
    (ListThemes, _, ThemeLibrary),
    (SaveTheme, SaveThemeParams, ThemeWriteResult),
    (RemoveTheme, RemoveThemeParams, ThemeWriteResult),
    (SelectThemes, SelectThemesParams, ThemeWriteResult),
    (SaveThemePack, SaveThemePackParams, ThemeWriteResult),
    (SearchOpenVsx, SearchOpenVsxParams, OpenVsxSearchResult),
    (DownloadOpenVsxPack, DownloadOpenVsxPackParams, OpenVsxPack),
    (GetThemeDraft, GetThemeDraftParams, ThemeDraft),
    (ShareTheme, ShareThemeParams, SharedThemePage),
    (BrowseThemeList, BrowseThemeListParams, ThemeListPage),
    (TakeListedTheme, TakeListedThemeParams, ThemeFile),
    (TakeLinkedTheme, TakeLinkedThemeParams, ThemeFile),
    (ReadListedPicture, ReadListedPictureParams, ArtifactImage),
    (PublishTheme, PublishThemeParams, ThemeListing),
    (ListMyListedThemes, _, ThemeListings),
    (ListWaitingThemes, ListWaitingThemesParams, WaitingThemes),
    (ActOnListedTheme, ActOnListedThemeParams, UnitResult),
    (ResolveChatSettings, ResolveChatSettingsParams, ResolvedChatSettings),
    (CreateConfiguredChat, CreateConfiguredChatParams, ConfiguredChatResult),
    (
        CreateConfiguredChatSession,
        CreateConfiguredChatSessionParams,
        ConfiguredChatSessionResult
    ),
    (GetChatSettings, GetChatSettingsParams, ChatSessionSettings),
    (ListChatAgents, _, ChatAgentsResult),
    (UpdateChatOptions, UpdateChatOptionsParams, ChatSessionSettings),
    (GetChatTools, GetChatToolsParams, GetChatToolsResult),
    (PrewarmChat, PrewarmChatParams, PrewarmChatResult),
    (CancelChatPrewarm, CancelChatPrewarmParams, CancelChatPrewarmResult),
    (WarmChat, WarmChatParams, UnitResult),
    (UpdateChatTools, UpdateChatToolsParams, UpdateChatToolsResult),
    (GetReviewerSettings, _, ReviewerSettingsResult),
    (SaveReviewerSettings, SaveReviewerSettingsParams, ReviewerSettingsResult),
    (GetAttributionSettings, _, AttributionSettings),
    (SaveAttributionSettings, SaveAttributionSettingsParams, AttributionSettings),
    (GetDelegationNotifySettings, GetDelegationNotifySettingsParams, DelegationNotifySettingsView),
    (SaveDelegationNotifySettings, SaveDelegationNotifySettingsParams, DelegationNotifySettingsView),
    (GetEarlyCompactionSettings, GetEarlyCompactionSettingsParams, EarlyCompactionSettingsView),
    (SaveEarlyCompactionSettings, SaveEarlyCompactionSettingsParams, EarlyCompactionSettingsView),
    (GetChatSearchSettings, _, ChatSearchSettings),
    (GetLimitRecoverySettings, _, LimitRecoverySettings),
    (SaveLimitRecoverySettings, SaveLimitRecoverySettingsParams, LimitRecoverySettings),
    (LimitRecoveryStatus, LimitRecoveryStatusParams, LimitRecoveryStatus),
    (CancelLimitRecovery, CancelLimitRecoveryParams, LimitRecoveryStatus),
    (ResumeLimitRecovery, ResumeLimitRecoveryParams, LimitRecoveryStatus),
    (SaveChatSearchSettings, SaveChatSearchSettingsParams, ChatSearchSettings),
    (ListArchivedChats, ListArchivedChatsParams, ArchivedChatsResult),
    (UnarchiveChat, UnarchiveChatParams, UnitResult),
    (RenameChat, RenameChatParams, UnitResult),
    // token and cost usage
    (UsageSummary, SummaryParams, UsageSummaryResult),
    (ListUsagePriceOverrides, _, ListUsagePriceOverridesResult),
    (SetUsagePriceOverride, SetPriceOverrideParams, ListUsagePriceOverridesResult),
    (ClearUsagePriceOverride, ClearPriceOverrideParams, ListUsagePriceOverridesResult),
    (RefreshUsageRates, _, UsagePricingStatus),
    (ListHistorySources, _, ListHistorySourcesResult),
    (ScanHistory, ScanHistoryParams, ScanHistoryResult),
    (UsageInsights, InsightsParams, UsageInsightsResult),
    (UsageRunOrgInsight, RunOrgInsightParams, UsageRunOrgInsightResult),
    (UsageListOrgInsights, ListOrgInsightsParams, UsageListOrgInsightsResult),
    (UsageDraftOrgPlaybook, DraftOrgPlaybookParams, UsageDraftOrgPlaybookResult),
    (UsageRecordPresence, RecordPresenceParams, UsageRecordPresenceResult),
    (UsageScreenTime, ScreenTimeParams, UsageScreenTimeResult),
    (GetMeterSnapshot, _, MeterRegistry),
    (RefreshMeter, _, UnitResult),
    (SaveOpencodeUsageSession, SaveOpencodeUsageSessionParams, UnitResult),
    (GetProviderUsageOverviews, _, ProviderUsageOverviews),
    (RefreshProviderUsageOverviews, _, ProviderUsageOverviews),
    (RefreshProviderUsageOverviewsInteractive, _, ProviderUsageOverviews),
    (RedeemProviderUsageReset, RedeemProviderUsageResetParams, RedeemProviderUsageResetResult),
    (GetUsageOverview, _, UsageOverviewSnapshot),
    (RefreshUsageOverview, _, UsageOverviewSnapshot),
    (GetMenuBarSettings, _, MenuBarSettings),
    (SaveMenuBarSettings, SaveMenuBarSettingsParams, MenuBarSettings),
    // routing
    (GetRouterPreferences, GetRouterPreferencesParams, RouterPreferences),
    (UpdateRouterPreferences, UpdateRouterPreferencesParams, RouterPreferences),
    (RollbackRoutingPolicy, RollbackRoutingPolicyParams, _),
    (GetRoutingEvaluations, GetRoutingEvaluationsParams, RoutingEvaluationsResult),
    (GetEvaluationSettings, GetEvaluationSettingsParams, RoutingEvaluationSettings),
    (UpdateEvaluationSettings, UpdateEvaluationSettingsParams, RoutingEvaluationSettings),
    // model profiles
    (GetModelSetup, _, _),
    (RecommendedModelProfiles, _, RecommendedModelProfilesResult),
    (SaveModelProfiles, SaveModelProfilesParams, _),
    (ResetModelProfiles, _, _),
    // inline composer suggestions
    (GetSuggestionSettings, _, SuggestionSettingsSnapshot),
    (SaveSuggestionSettings, SaveSuggestionSettingsParams, SuggestionSettingsSnapshot),
    (SuggestCompletion, SuggestCompletionParams, SuggestCompletionResult),
    // Bridge Everywhere: autocomplete in every app, Ask, and work sessions
    (GetEverywhereSettings, _, EverywhereSettingsSnapshot),
    (SaveEverywhereSettings, SaveEverywhereSettingsParams, EverywhereSettingsSnapshot),
    (EverywhereComplete, EverywhereCompleteParams, EverywhereCompleteResult),
    (EverywhereAsk, EverywhereAskParams, EverywhereAskResult),
    (RecordEverywhereActivity, RecordEverywhereActivityParams, RecordEverywhereActivityResult),
    (RecordEverywhereAssist, RecordEverywhereAssistParams, UnitResult),
    (ListEverywhereSessions, ListEverywhereSessionsParams, ListEverywhereSessionsResult),
    (DeleteEverywhereHistory, DeleteEverywhereHistoryParams, DeleteEverywhereHistoryResult),
    (GetEverywhereOverview, _, EverywhereOverview),
    (ListEverywhereConnectors, ListEverywhereConnectorsParams, ListEverywhereConnectorsResult),
    // configuration
    (GetConfigState, _, ConfigState),
    (SaveHarnessConfig, SaveHarnessConfigParams, ConfigState),
    (ResetHarnessConfig, ResetHarnessConfigParams, ConfigState),
    (RefreshOpencodeCatalog, RefreshOpencodeCatalogParams, _),
    (SetOpencodeProviderApiKey, SetOpencodeProviderApiKeyParams, _),
    (RemoveOpencodeProviderAuth, RemoveOpencodeProviderAuthParams, _),
    (SetAccountApiKey, SetAccountApiKeyParams, ConfigState),
    (GetSharedCapabilities, GetSharedCapabilitiesParams, SharedCapabilities),
    (AdoptSharedCapability, AdoptSharedCapabilityParams, SharedCapabilities),
    (SaveAgentConfig, SaveAgentConfigParams, ConfigState),
    (DeleteAgentConfig, DeleteAgentConfigParams, ConfigState),
    (SetDefaultAgent, SetDefaultAgentParams, ConfigState),
    (SavePermissionPolicy, SavePermissionPolicyParams, ConfigState),
    (ResetAllConfig, _, ConfigState),
    (GetPromptStack, GetPromptStackParams, PromptStackView),
    (SavePromptSection, SavePromptSectionParams, PromptSectionMutationResult),
    (ResetPromptSection, ResetPromptSectionParams, PromptSectionMutationResult),
    (RestorePromptRevision, RestorePromptRevisionParams, PromptSectionMutationResult),
    (PreviewCompiledPrompt, PreviewCompiledPromptParams, CompiledPromptPreviewResult),
    // adaptive learning
    (GetLearningState, GetLearningStateParams, _),
    (RunLearning, RunLearningParams, _),
    (CancelLearningRun, CancelLearningRunParams, _),
    (UpdateLearningSchedule, UpdateLearningScheduleParams, LearningSchedule),
    (RegisterLearningTrigger, RegisterLearningTriggerParams, UnitResult),
    (GetLearningTriggerInstructions, GetLearningTriggerInstructionsParams, LearningTriggerInstructionsResult),
    (EnableLearningTrigger, EnableLearningTriggerParams, UnitResult),
    (ApproveLearningRun, ApproveLearningRunParams, _),
    // browser bridge
    (BrowserBridgeState, _, _),
    (BrowserFrame, BrowserFrameParams, BrowserFrameResult),
    (InstallBrowserNativeHost, _, InstallBrowserNativeHostResult),
    (BrowserAction, BrowserActionParams, BrowserActionResult),
    (SetBrowserPermission, SetBrowserPermissionParams, UnitResult),
    (ResolveBrowserApproval, ResolveBrowserApprovalParams, UnitResult),
    (TakeoverBrowser, _, UnitResult),
    (DetachBrowser, _, DetachBrowserResult),
    (RouteBrowser, RouteBrowserParams, BrowserRouteDecision),
    (BrowserSkills, _, BrowserSkillsResult),
    (ConfigureRemoteBrowser, ConfigureRemoteBrowserParams, UnitResult),
    (StartRemoteBrowser, StartRemoteBrowserParams, _),
    // browser clones
    (RequestClone, RequestCloneParams, CloneStateResult),
    (CloneState, CloneStateParams, CloneStateResult),
    (TakeoverClone, TakeoverCloneParams, UnitResult),
    (HandBackClone, HandBackCloneParams, UnitResult),
    (DestroyClone, DestroyCloneParams, UnitResult),
    (ResolveCloneRequest, ResolveCloneRequestParams, CloneStateResult),
    (CloneInput, CloneInputParams, UnitResult),
    (ReadCloneSettings, _, CloneSettingsSnapshot),
    (WriteCloneSettings, WriteCloneSettingsParams, CloneSettingsSnapshot),
    (CloneRequests, _, CloneRequestsResult),
    // API keys
    (ListApiKeys, _, ApiKeysSnapshot),
    (SaveApiKey, SaveApiKeyParams, ApiKeysSnapshot),
    (ForgetApiKey, ForgetApiKeyParams, ApiKeysSnapshot),
    // marketplace
    // agents — whether an agent's runtime is installed at all
    (ListManagedAgents, _, ManagedAgentList),
    (InspectManagedAgent, InspectManagedAgentParams, ManagedAgentInspection),
    (InstallManagedAgent, InstallManagedAgentParams, ManagedAgentOperationResult),
    (RepairManagedAgent, RepairManagedAgentParams, ManagedAgentOperationResult),
    (UninstallManagedAgent, UninstallManagedAgentParams, ManagedAgentOperationResult),
    (AcpRegistry, _, AcpRegistrySnapshot),
    (RefreshAcpRegistry, _, AcpRegistrySnapshot),
    (InstallAcpAgent, InstallAcpAgentParams, AcpRegistrySnapshot),
    (UninstallAcpAgent, UninstallAcpAgentParams, AcpRegistrySnapshot),
    (AuthenticateAcpAgent, AuthenticateAcpAgentParams, AcpRegistrySnapshot),
    (MarketplaceCatalog, _, _),
    (MarketplaceAppAuthStates, _, _),
    (MarketplaceAction, MarketplaceActionParams, _),
    // work
    (GetWorkBoard, _, WorkBoard),
    (WorkTaskAction, TaskActionParams, UnitResult),
    (WorkTaskPin, TaskPinParams, UnitResult),
    (WorkTaskPrepareSession, TaskPrepareSessionParams, WorkTaskDraft),
    (WorkTaskOpenEvidence, TaskOpenEvidenceParams, WorkEvidenceTarget),
    (ReadWorkSettings, _, WorkSettingsSnapshot),
    (WriteWorkSettings, WriteSettingsParams, WorkSettingsSnapshot),
    (WorkBriefingOptions, _, WorkBriefingOptions),
    (RunWorkBriefing, RunBriefingParams, WorkBriefReceipt),
    (CancelWorkBriefing, _, WorkBriefReceipt),
    // skills
    (SkillCatalog, _, _),
    (SkillSuggestions, SkillSuggestionsParams, _),
    (PreviewSkillChange, PreviewSkillChangeParams, _),
    (ExecuteSkillChange, ExecuteSkillChangeParams, _),
    (ListSharedSkills, ListSharedSkillsParams, SharedSkillList),
    (PreviewSharedSkillPublish, PreviewSharedSkillPublishParams, SharedSkillPublishPreview),
    (PublishSharedSkill, PublishSharedSkillParams, SharedSkill),
    (RemoveSharedSkill, RemoveSharedSkillParams, SharedSkillList),
    // automations
    (AutomationCatalog, _, _),
    (SaveAutomation, SaveAutomationParams, _),
    (ExecuteAutomationAction, ExecuteAutomationActionParams, _),
    // workflows
    (ListWorkflows, _, WorkflowList),
    (GetWorkflow, GetWorkflowParams, WorkflowSnapshot),
    (SaveWorkflow, SaveWorkflowParams, SaveWorkflowResult),
    (ApproveWorkflow, ApproveWorkflowParams, WorkflowSnapshot),
    (DeleteWorkflow, DeleteWorkflowParams, UnitResult),
    (SetWorkflowEnabled, SetWorkflowEnabledParams, WorkflowSnapshot),
    (ShareWorkflow, ShareWorkflowParams, ShareWorkflowResult),
    (CopyWorkflowToPersonal, CopyWorkflowToPersonalParams, SaveWorkflowResult),
    (RevokeAlwaysAllow, RevokeAlwaysAllowParams, WorkflowSnapshot),
    (WorkflowOptions, _, WorkflowOptions),
    (RunWorkflow, RunWorkflowParams, RunWorkflowResult),
    (CancelWorkflowRun, CancelWorkflowRunParams, WorkflowRunSnapshot),
    (ListWorkflowRuns, ListWorkflowRunsParams, WorkflowRunList),
    (ReadWorkflowSettings, _, WorkflowSettingsSnapshot),
    (WriteWorkflowSettings, WriteWorkflowSettingsParams, WorkflowSettingsSnapshot),
    (AlwaysAllowTool, AlwaysAllowToolParams, AlwaysAllowToolResult),
    (DraftWorkflowFromText, DraftWorkflowFromTextParams, WorkflowDraftResult),
    (DraftWorkflowFromSession, DraftWorkflowFromSessionParams, WorkflowDraftResult),
    (DraftWorkflowFromImport, DraftWorkflowFromImportParams, WorkflowImportResult),
    (MarkWorkflowRunsRead, MarkWorkflowRunsReadParams, UnitResult),
    (PreviewWorkflowTrigger, PreviewWorkflowTriggerParams, WorkflowTriggerPreview),
    (ListWorkflowTemplates, _, WorkflowTemplateList),
    (RefreshWorkflowConnectors, _, WorkflowOptions),
    // reviews
    (StartReview, StartReviewParams, ReviewJobResult),
    (ListReviews, ListReviewsParams, ReviewJobList),
    (ReviewOverview, ReviewOverviewParams, ReviewOverview),
    (ReviewActivity, ReviewActivityParams, ReviewActivityList),
    (GetReview, GetReviewParams, ReviewJobDetail),
    (CancelReview, CancelReviewParams, ReviewJobResult),
    (RetryReview, RetryReviewParams, ReviewJobResult),
    (DecideReview, DecideReviewParams, ReviewFindingList),
    (PostReview, PostReviewParams, ReviewJobResult),
    (GetReviewJobSettings, _, ReviewJobSettings),
    (SaveReviewJobSettings, SaveReviewJobSettingsParams, ReviewJobSettings),
    // bench
    (BenchCandidates, BenchCandidatesParams, BenchCandidates),
    (BenchEstimate, BenchEstimateParams, BenchEstimate),
    (StartBench, StartBenchParams, BenchRunResult),
    (CancelBench, CancelBenchParams, BenchRunResult),
    (BenchRun, BenchRunParams, BenchRunDetail),
    (BenchResult, BenchResultParams, BenchResultDetail),
    (ListBenchRuns, ListBenchRunsParams, BenchRunList),
    // devices
    (ListDevices, _, DeviceList),
    (OpenDevice, OpenDeviceParams, DeviceStream),
    (ShutDownDevice, ShutDownDeviceParams, DeviceShutDown),
];

/// The documented exceptions to result typing: every method whose result is
/// deliberately not yet contracted, with the core type a future slice must
/// mirror. The registry publishes these as `resultDeferred`, so non-TypeScript
/// clients can tell "intentionally untyped, shape is this named core DTO"
/// apart from "someone forgot". A method appearing in neither this table nor
/// with a typed result fails the coverage test.
pub const DEFERRED_RESULTS: &[(MethodName, &str)] = &[
    (MethodName::RollbackRoutingPolicy, "bridge_core::learning_job::LearningState"),
    (MethodName::GetModelSetup, "bridge_core::model_profiles::ModelSetupState"),
    (MethodName::SaveModelProfiles, "bridge_core::model_profiles::ModelSetupState"),
    (MethodName::ResetModelProfiles, "bridge_core::model_profiles::ModelSetupState"),
    (MethodName::RefreshOpencodeCatalog, "bridge_core::opencode_adapter::OpenCodeCatalog"),
    (MethodName::SetOpencodeProviderApiKey, "bridge_core::opencode_adapter::OpenCodeCatalog"),
    (MethodName::RemoveOpencodeProviderAuth, "bridge_core::opencode_adapter::OpenCodeCatalog"),
    (MethodName::GetLearningState, "bridge_core::learning_job::LearningState"),
    (MethodName::RunLearning, "bridge_core::learning_job::LearningRun"),
    (MethodName::CancelLearningRun, "bridge_core::learning_job::LearningRun"),
    (MethodName::ApproveLearningRun, "bridge_core::learning_job::LearningRun"),
    (MethodName::BrowserBridgeState, "bridge_core::browser_bridge::BrowserBridgeSnapshot"),
    (MethodName::StartRemoteBrowser, "provider-defined remote browser session descriptor"),
    (MethodName::MarketplaceCatalog, "bridge_core::marketplace::MarketplaceCatalog"),
    (MethodName::MarketplaceAppAuthStates, "Vec<bridge_core::marketplace::MarketplaceAppAuthState>"),
    (MethodName::MarketplaceAction, "bridge_core::marketplace::MarketplaceActionResult"),
    (MethodName::SkillCatalog, "bridge_core::skill_marketplace::SkillCatalog"),
    (MethodName::SkillSuggestions, "Vec<bridge_core::skill_marketplace::CapabilitySuggestion>"),
    (MethodName::PreviewSkillChange, "bridge_core::skill_marketplace::SkillPreview"),
    (MethodName::ExecuteSkillChange, "Vec<bridge_core::skill_marketplace::SkillActionResult>"),
    (MethodName::AutomationCatalog, "bridge_core::automations::AutomationCatalog"),
    (MethodName::SaveAutomation, "bridge_core::automations::AutomationSaveResult"),
    (MethodName::ExecuteAutomationAction, "bridge_core::automations::AutomationActionResult"),
];

impl TypedMethod {
    /// The contract's entry for a method. Total over [`MethodName::ALL`], so
    /// callers that already hold a `MethodName` never handle a `None`.
    pub fn for_method(method: MethodName) -> &'static TypedMethod {
        TYPED_METHODS
            .iter()
            .find(|typed| typed.method == method)
            .expect("every method is contracted; the coverage test guarantees it")
    }

    /// The wire field names a method's params object carries, sorted, or `None`
    /// when the method is contracted parameterless. Hosts use this to check
    /// their command signatures still match the contract.
    pub fn params_fields(method: MethodName) -> Option<Vec<String>> {
        Some(
            Self::params_schema_fields(method)?
                .into_iter()
                .map(|(name, _)| name)
                .collect(),
        )
    }

    /// The params fields a request must send: the schema's `required` list.
    /// Every other field may be omitted, so a transport that takes flat
    /// arguments must accept it as optional.
    pub fn params_required_fields(method: MethodName) -> Option<Vec<String>> {
        let name = TypedMethod::for_method(method).params?;
        let (_, schema) = payload_schemas()
            .into_iter()
            .find(|(candidate, _)| *candidate == name)
            .unwrap_or_else(|| panic!("{name} has no schema"));
        Some(
            schema
                .get("required")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
        )
    }

    /// The wire fields and JSON Schema fragments for a method's params,
    /// sorted by field name. The shell's drift gate uses the fragments to
    /// compare both argument names and their Rust/JSON types.
    pub fn params_schema_fields(method: MethodName) -> Option<Vec<(String, Value)>> {
        let typed = TypedMethod::for_method(method);
        let name = typed.params?;
        let (_, schema) = payload_schemas()
            .into_iter()
            .find(|(candidate, _)| *candidate == name)
            .unwrap_or_else(|| panic!("{name} has no schema"));
        let properties = schema
            .get("properties")
            .and_then(Value::as_object)
            .unwrap_or_else(|| panic!("{name} is a params type but describes no properties"));
        Some(
            properties
                .iter()
                .map(|(field, schema)| (field.clone(), schema.clone()))
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    const OPEN_UNTIL_NEXT_MAJOR: &[&str] = &[
        "AddProjectParams",
        "CreateWorkspaceParams",
        "ConnectWorkspaceFolderParams",
        "ListWorkspaceFilesParams",
        "RefreshWorkspaceParams",
        "ArchiveWorkspaceParams",
        "GetSessionForestParams",
        "ActivateSessionEntryParams",
        "CreateChatParams",
        "CreateWorkspaceSessionParams",
        "UpdateChatModelParams",
        "ReplaySessionEventsParams",
        "StartSessionParams",
        "StartChatParams",
        "PrepareTurnParams",
        "SendTurnParams",
        "StopSessionParams",
        "InterruptTurnParams",
        "CompactSessionParams",
    ];

    #[test]
    fn every_method_in_the_registry_is_contracted_exactly_once() {
        let mut seen = HashSet::new();
        for entry in TYPED_METHODS {
            assert!(seen.insert(entry.method.as_str()), "duplicate {}", entry.method.as_str());
        }
        for method in MethodName::ALL.iter().copied() {
            assert!(
                seen.contains(method.as_str()),
                "{} has no params contract — add it to typed_methods!",
                method.as_str()
            );
        }
        assert_eq!(
            TYPED_METHODS.len(),
            MethodName::ALL.len(),
            "the payload contract and the method registry must stay 1:1"
        );
    }

    #[test]
    fn every_result_is_typed_or_a_documented_exception() {
        let deferred: HashSet<&str> = DEFERRED_RESULTS
            .iter()
            .map(|(method, _)| method.as_str())
            .collect();
        assert_eq!(
            deferred.len(),
            DEFERRED_RESULTS.len(),
            "a method may be deferred only once"
        );
        for entry in TYPED_METHODS {
            let typed = entry.result.is_some();
            let excused = deferred.contains(entry.method.as_str());
            assert!(
                typed != excused,
                "{} must have exactly one of a typed result or a documented \
                 exception in DEFERRED_RESULTS (typed: {typed}, deferred: {excused})",
                entry.method.as_str()
            );
        }
        for (_, reason) in DEFERRED_RESULTS {
            assert!(
                !reason.trim().is_empty(),
                "every deferred result names the core type still to be mirrored"
            );
        }
    }

    #[test]
    fn parameterless_methods_are_contracted_as_such() {
        // The absence is contract: a host must reject params sent to these.
        for method in [
            MethodName::Health,
            MethodName::GetState,
            MethodName::GetAppState,
            MethodName::RefreshAccountUsage,
            MethodName::GetMemoryCapabilities,
            MethodName::GetExtractionSettings,
            MethodName::GetConsolidationSettings,
            MethodName::GetMemoryInjection,
            MethodName::GetRecallStats,
            MethodName::GetActivityLog,
            MethodName::GetConfigState,
            MethodName::ListChatAgents,
            MethodName::MarketplaceCatalog,
            MethodName::TakeoverBrowser,
            MethodName::GetWorkBoard,
        ] {
            assert!(
                TypedMethod::for_method(method).params.is_none(),
                "{} takes no parameters",
                method.as_str()
            );
            assert!(TypedMethod::params_fields(method).is_none());
        }
    }

    #[test]
    fn params_types_are_named_after_their_method() {
        // A copy-paste in the table would otherwise point a method at another
        // method's params and validate the wrong payload.
        for entry in TYPED_METHODS {
            let Some(params) = entry.params else { continue };
            let expected = format!(
                "{}Params",
                entry
                    .method
                    .command_name()
                    .split('_')
                    .map(|word| {
                        let mut characters = word.chars();
                        match characters.next() {
                            Some(first) => {
                                first.to_ascii_uppercase().to_string() + characters.as_str()
                            }
                            None => String::new(),
                        }
                    })
                    .collect::<String>()
            );
            assert_eq!(params, expected, "{} names the wrong params type", entry.method.as_str());
        }
    }

    #[test]
    fn params_fields_are_the_wire_names_a_host_validates() {
        assert_eq!(
            TypedMethod::params_fields(MethodName::ResizeTerminal),
            Some(vec![
                "cols".to_string(),
                "rows".to_string(),
                "terminalId".to_string(),
                "workspaceId".to_string(),
            ])
        );
        assert_eq!(
            TypedMethod::params_fields(MethodName::ResolveApproval),
            Some(vec!["decision".to_string(), "eventId".to_string(), "optionId".to_string(), "sessionId".to_string()])
        );
    }

    #[test]
    fn unit_returning_methods_share_one_result_contract() {
        for method in [
            MethodName::InterruptTurn,
            MethodName::CompactSession,
            MethodName::RefreshAccountUsage,
            MethodName::OpenTerminal,
            MethodName::SetBrowserPermission,
            MethodName::EnableLearningTrigger,
        ] {
            assert_eq!(
                TypedMethod::for_method(method).result,
                Some("UnitResult"),
                "{} returns JSON null",
                method.as_str()
            );
        }
        let unit_schemas = payload_schemas()
            .into_iter()
            .filter(|(name, _)| *name == "UnitResult")
            .count();
        assert_eq!(unit_schemas, 1, "shared payload types are emitted once");
    }

    #[test]
    fn every_contracted_payload_has_a_schema() {
        let schemas = payload_schemas();
        for entry in TYPED_METHODS {
            for payload in [entry.params, entry.result].into_iter().flatten() {
                assert!(
                    schemas.iter().any(|(name, _)| *name == payload),
                    "{payload} is contracted but has no schema"
                );
            }
        }
    }

    #[test]
    fn params_schema_strictness_preserves_minor_version_compatibility() {
        let schemas = payload_schemas();
        for entry in TYPED_METHODS {
            let Some(params) = entry.params else { continue };
            let schema = &schemas
                .iter()
                .find(|(name, _)| *name == params)
                .unwrap_or_else(|| panic!("{params} has no schema"))
                .1;
            let additional = schema.get("additionalProperties");
            if OPEN_UNTIL_NEXT_MAJOR.contains(&params) {
                assert!(
                    additional.is_none(),
                    "{params} was published open in protocol 0.4 and cannot close in a minor bump"
                );
            } else {
                assert_eq!(
                    additional,
                    Some(&Value::Bool(false)),
                    "{params} was first contracted in 0.5 and must reject unknown fields"
                );
            }
        }
    }
}
