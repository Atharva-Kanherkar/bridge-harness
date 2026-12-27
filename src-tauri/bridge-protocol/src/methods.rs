//! The method namespace: every request a Bridge client can make, grouped by
//! domain. Wire names are `domain/command`, where `command` is the exact
//! Tauri command name — the migration compatibility adapter maps an invoke to
//! its method by name alone.
//!
//! A test in the shell crate parses `generate_handler![...]` and asserts this
//! registry matches the registered command surface 1:1, so adding a command
//! without extending the contract (or vice versa) fails the build gates.

macro_rules! methods {
    ($(($variant:ident, $domain:literal, $command:literal)),* $(,)?) => {
        /// A method in the registry. See the module docs for naming rules.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum MethodName {
            $($variant),*
        }

        impl MethodName {
            pub const ALL: &'static [MethodName] = &[$(MethodName::$variant),*];

            /// The domain used for grouping and capability advertisement.
            pub const fn domain(self) -> &'static str {
                match self { $(MethodName::$variant => $domain),* }
            }

            /// The Tauri command this method corresponds to during migration.
            pub const fn command_name(self) -> &'static str {
                match self { $(MethodName::$variant => $command),* }
            }

            /// The wire name: `domain/command`.
            pub const fn as_str(self) -> &'static str {
                match self { $(MethodName::$variant => concat!($domain, "/", $command)),* }
            }
        }
    };
}

methods![
    // health
    (Health, "health", "health"),
    (RefreshModelCatalogs, "health", "refresh_model_catalogs"),
    (PrepareAgentSetup, "health", "prepare_agent_setup"),
    (InstallCodexUpdate, "health", "install_codex_update"),
    // state — the aggregate application snapshot
    (GetState, "state", "get_state"),
    (GetAppState, "state", "get_app_state"),
    (GetAppStateDelta, "state", "get_app_state_delta"),
    // projects
    (AddProject, "projects", "add_project"),
    // external harness import
    (DiscoverExternalImport, "imports", "discover_external_import"),
    (PreviewExternalImport, "imports", "preview_external_import"),
    (CommitExternalImport, "imports", "commit_external_import"),
    (DetectImportSources, "imports", "detect_import_sources"),
    (StartImport, "imports", "start_import"),
    (ImportStatus, "imports", "import_status"),
    (ImportContinuation, "imports", "import_continuation"),
    (ContinueImportedChat, "imports", "continue_imported_chat"),
    // github — read-only repository pull-request surface
    (GithubStatus, "github", "github_status"),
    (GithubPullRequests, "github", "github_prs"),
    (GithubPullRequest, "github", "github_pr"),
    (GithubChecks, "github", "github_checks"),
    (GithubIssues, "github", "github_issues"),
    (GithubIssue, "github", "github_issue"),
    (GithubRepository, "github", "github_repository"),
    (GithubMergeConfig, "github", "github_merge_config"),
    (GithubMedia, "github", "github_media"),
    (GithubPrepareAct, "github", "github_prepare_act"),
    (GithubAct, "github", "github_act"),
    (GithubPrepareOpenPullRequest, "github", "github_prepare_open_pull_request"),
    (GithubOpenPullRequest, "github", "github_open_pull_request"),
    (GithubReview, "github", "github_review"),
    (GithubCheckout, "github", "github_checkout"),
    (GithubConnect, "github", "github_connect"),
    (GithubSessionPrs, "github", "github_session_prs"),
    (GithubSidebarPrs, "github", "github_sidebar_prs"),
    (GithubAttachPr, "github", "github_attach_pr"),
    // connectors — in-app surfaces over the harness's own authenticated MCP servers
    (ConnectorList, "connectors", "connector_list"),
    (ConnectorInbox, "connectors", "connector_inbox"),
    (ConnectorAct, "connectors", "connector_act"),
    (ConnectorDismiss, "connectors", "connector_dismiss"),
    (ConnectorRefresh, "connectors", "connector_refresh"),
    (ConnectorSetSettings, "connectors", "connector_set_settings"),
    // workspaces
    (CreateWorkspace, "workspaces", "create_workspace"),
    (ConnectWorkspaceFolder, "workspaces", "connect_workspace_folder"),
    (CloneWorkspaceRepo, "workspaces", "clone_workspace_repo"),
    (SearchGithubRepos, "workspaces", "search_github_repos"),
    (LocateWorkspaceFolders, "workspaces", "locate_workspace_folders"),
    (ListWorkspaceFiles, "workspaces", "list_workspace_files"),
    (ListWorkspaceTree, "workspaces", "list_workspace_tree"),
    (ReadWorkspaceFile, "workspaces", "read_workspace_file"),
    (WriteWorkspaceFile, "workspaces", "write_workspace_file"),
    (ReadImageFile, "workspaces", "read_image_file"),
    (RefreshWorkspace, "workspaces", "refresh_workspace"),
    (RefreshWorkspaceStats, "workspaces", "refresh_workspace_stats"),
    (ListWorkspaceBranches, "workspaces", "list_workspace_branches"),
    (CheckoutWorkspaceBranch, "workspaces", "checkout_workspace_branch"),
    (ArchiveWorkspace, "workspaces", "archive_workspace"),
    (ArchiveProject, "workspaces", "archive_project"),
    (UnarchiveProject, "workspaces", "unarchive_project"),
    (ListArchivedProjects, "workspaces", "list_archived_projects"),
    (GetProjectLayout, "workspaces", "get_project_layout"),
    (CreateProjectGroup, "workspaces", "create_project_group"),
    (UpdateProjectGroup, "workspaces", "update_project_group"),
    (DeleteProjectGroup, "workspaces", "delete_project_group"),
    (ArrangeProjects, "workspaces", "arrange_projects"),
    (SetProjectCollapsed, "workspaces", "set_project_collapsed"),
    (WorkspaceChanges, "workspaces", "workspace_changes"),
    (WorkspaceSourceControl, "workspaces", "workspace_source_control"),
    (WorkspaceFileDiff, "workspaces", "workspace_file_diff"),
    (SessionChanges, "workspaces", "session_changes"),
    (CommitSessionChanges, "workspaces", "commit_session_changes"),
    (PreparePushSessionBranch, "workspaces", "prepare_push_session_branch"),
    (PushSessionBranch, "workspaces", "push_session_branch"),
    // sessions
    (GetSession, "sessions", "get_session"),
    (ListSessions, "sessions", "list_sessions"),
    (GetSessionForest, "sessions", "get_session_forest"),
    (GetSessionForestDigest, "sessions", "get_session_forest_digest"),
    (GetEarlierEntries, "sessions", "get_earlier_entries"),
    (GetSessionHistory, "sessions", "get_session_history"),
    (GetContextBreakdown, "sessions", "get_context_breakdown"),
    (GetContextBreakdownDigest, "sessions", "get_context_breakdown_digest"),
    (GetContextWindows, "sessions", "get_context_windows"),
    (ReplaySessionEvents, "sessions", "replay_session_events"),
    (ActivateSessionEntry, "sessions", "activate_session_entry"),
    (CreateChat, "sessions", "create_chat"),
    (CreateChatId, "sessions", "create_chat_id"),
    (CreateAsideChat, "sessions", "create_aside_chat"),
    (ForkSession, "sessions", "fork_session"),
    (ResolveReference, "sessions", "resolve_reference"),
    (CreateWorkspaceSession, "sessions", "create_workspace_session"),
    (StartSession, "sessions", "start_session"),
    (StartChat, "sessions", "start_chat"),
    (StartChatSession, "sessions", "start_chat_session"),
    (UpdateChatModel, "sessions", "update_chat_model"),
    (CarrySessionHandoff, "sessions", "carry_session_handoff"),
    (PrepareTurn, "sessions", "prepare_turn"),
    (RecordClientLatency, "sessions", "record_client_latency"),
    (SendTurn, "sessions", "send_turn"),
    (SubmitInput, "sessions", "submit_input"),
    (ApproveAutoPlan, "sessions", "approve_auto_plan"),
    (GetAutoSandbox, "sessions", "get_auto_sandbox"),
    (ReviseAutoPlan, "sessions", "revise_auto_plan"),
    (CancelAutoRun, "sessions", "cancel_auto_run"),
    (DispatchAgentShortcut, "sessions", "dispatch_agent_shortcut"),
    (CompactSession, "sessions", "compact_session"),
    (SearchSessionEntries, "sessions", "search_session_entries"),
    (SearchChats, "sessions", "search_chats"),
    (ExportSessionTranscript, "sessions", "export_session_transcript"),
    (InterruptTurn, "sessions", "interrupt_turn"),
    (RetryWorkerTask, "sessions", "retry_worker_task"),
    (RefreshAccountUsage, "sessions", "refresh_account_usage"),
    (StopSession, "sessions", "stop_session"),
    (VoiceCapabilities, "voice", "voice_capabilities"),
    (VoiceStart, "voice", "voice_start"),
    (VoiceAppend, "voice", "voice_append"),
    (VoiceStop, "voice", "voice_stop"),
    (VoiceCancel, "voice", "voice_cancel"),
    (VoiceLocalStatus, "voice", "voice_local_status"),
    (VoiceLocalSetup, "voice", "voice_local_setup"),
    (VoiceLocalRemove, "voice", "voice_local_remove"),
    (VoiceLocalPrewarm, "voice", "voice_local_prewarm"),
    (VoiceConfigGet, "voice", "voice_config_get"),
    (VoiceConfigSet, "voice", "voice_config_set"),
    (VoiceCloudKeySet, "voice", "voice_cloud_key_set"),
    (ArchiveChat, "sessions", "archive_chat"),
    (GetChatLayout, "sessions", "get_chat_layout"),
    (ArrangeChats, "sessions", "arrange_chats"),
    (RunShellCommand, "sessions", "run_shell_command"),
    (SaveChatUpload, "sessions", "save_chat_upload"),
    (StopShellCommand, "sessions", "stop_shell_command"),
    (StopBackgroundTask, "sessions", "stop_background_task"),
    (GetWorkerSettings, "config", "get_worker_settings"),
    (SaveWorkerSettings, "config", "save_worker_settings"),
    (GetChatDefaults, "config", "get_chat_defaults"),
    (SaveChatDefaults, "config", "save_chat_defaults"),
    (GetAppPreferences, "config", "get_app_preferences"),
    (SaveAppPreferences, "config", "save_app_preferences"),
    (GetFolderTrust, "config", "get_folder_trust"),
    (ListThemes, "config", "list_themes"),
    (SaveTheme, "config", "save_theme"),
    (RemoveTheme, "config", "remove_theme"),
    (SelectThemes, "config", "select_themes"),
    (SaveThemePack, "config", "save_theme_pack"),
    (SearchOpenVsx, "config", "search_open_vsx"),
    (DownloadOpenVsxPack, "config", "download_open_vsx_pack"),
    (GetThemeDraft, "config", "get_theme_draft"),
    (ShareTheme, "config", "share_theme"),
    (BrowseThemeList, "config", "browse_theme_list"),
    (TakeListedTheme, "config", "take_listed_theme"),
    (TakeLinkedTheme, "config", "take_linked_theme"),
    (ReadListedPicture, "config", "read_listed_picture"),
    (PublishTheme, "config", "publish_theme"),
    (ListMyListedThemes, "config", "list_my_listed_themes"),
    (ListWaitingThemes, "config", "list_waiting_themes"),
    (ActOnListedTheme, "config", "act_on_listed_theme"),
    (ResolveChatSettings, "sessions", "resolve_chat_settings"),
    (CreateConfiguredChat, "sessions", "create_configured_chat"),
    (CreateConfiguredChatSession, "sessions", "create_configured_chat_session"),
    (GetChatSettings, "sessions", "get_chat_settings"),
    (ListChatAgents, "sessions", "list_chat_agents"),
    (UpdateChatOptions, "sessions", "update_chat_options"),
    (GetChatTools, "sessions", "get_chat_tools"),
    (PrewarmChat, "sessions", "prewarm_chat"),
    (CancelChatPrewarm, "sessions", "cancel_chat_prewarm"),
    (WarmChat, "sessions", "warm_chat"),
    (UpdateChatTools, "sessions", "update_chat_tools"),
    (GetReviewerSettings, "config", "get_reviewer_settings"),
    (SaveReviewerSettings, "config", "save_reviewer_settings"),
    (GetAttributionSettings, "config", "get_attribution_settings"),
    (SaveAttributionSettings, "config", "save_attribution_settings"),
    (GetDelegationNotifySettings, "config", "get_delegation_notify_settings"),
    (SaveDelegationNotifySettings, "config", "save_delegation_notify_settings"),
    (GetEarlyCompactionSettings, "config", "get_early_compaction_settings"),
    (SaveEarlyCompactionSettings, "config", "save_early_compaction_settings"),
    (GetChatSearchSettings, "config", "get_chat_search_settings"),
    (SaveChatSearchSettings, "config", "save_chat_search_settings"),
    (GetLimitRecoverySettings, "config", "get_limit_recovery_settings"),
    (SaveLimitRecoverySettings, "config", "save_limit_recovery_settings"),
    (LimitRecoveryStatus, "sessions", "limit_recovery_status"),
    (CancelLimitRecovery, "sessions", "cancel_limit_recovery"),
    (ResumeLimitRecovery, "sessions", "resume_limit_recovery"),
    (ListArchivedChats, "sessions", "list_archived_chats"),
    (UnarchiveChat, "sessions", "unarchive_chat"),
    (RenameChat, "sessions", "rename_chat"),
    // memory — explicit named-scope pins; not recall, not the router
    (SaveMemoryRecord, "memory", "save_memory_record"),
    (ListMemoryRecords, "memory", "list_memory_records"),
    (DeleteMemoryRecord, "memory", "delete_memory_record"),
    (GetMemoryCapabilities, "memory", "get_memory_capabilities"),
    (SupersedeMemoryRecord, "memory", "supersede_memory_record"),
    (ApproveMemoryRecord, "memory", "approve_memory_record"),
    (RejectMemoryRecord, "memory", "reject_memory_record"),
    (ReviewMemoryRecords, "memory", "review_memory_records"),
    (GetExtractionSettings, "memory", "get_extraction_settings"),
    (UpdateExtractionSettings, "memory", "update_extraction_settings"),
    (GetMemoryInjection, "memory", "get_memory_injection"),
    (SetMemoryInjection, "memory", "set_memory_injection"),
    (GetPacketAudit, "memory", "get_packet_audit"),
    // read-only analytics over the retrieval audits and run tables; only
    // `get_insights` with `refresh` starts a harness turn.
    (GetRecallStats, "memory", "get_recall_stats"),
    (GetActivityLog, "memory", "get_activity_log"),
    (GetInsights, "memory", "get_insights"),
    // consolidation and nightly dreams. A dream is queued by the nightly
    // cadence, a full scope or "Dream now", and always executed by the host
    // that owns the data directory; a client can only ask for one, read its
    // report, and undo its changes.
    (ListMemoryRecordsAsOf, "memory", "list_memory_records_as_of"),
    (GetConsolidationSettings, "memory", "get_consolidation_settings"),
    (UpdateConsolidationSettings, "memory", "update_consolidation_settings"),
    (GetMemoryModel, "memory", "get_memory_model"),
    (SetMemoryModel, "memory", "set_memory_model"),
    (GetRetentionSettings, "memory", "get_retention_settings"),
    (SetRetentionSettings, "memory", "set_retention_settings"),
    (RestoreMemoryRecord, "memory", "restore_memory_record"),
    (StartDream, "memory", "start_dream"),
    (GetDreamReport, "memory", "get_dream_report"),
    (UndoDreamOperation, "memory", "undo_dream_operation"),
    (UndoDream, "memory", "undo_dream"),
    // memories not worth keeping, which only the person clears, and the topics
    // a dream sorts the rest into
    (GetCleanupSuggestions, "memory", "get_cleanup_suggestions"),
    (CleanUp, "memory", "clean_up"),
    (GetTopics, "memory", "get_topics"),
    // the chats memories came from, one memory's story, and what the next
    // chat would be told; all only read
    (GetMemorySources, "memory", "get_memory_sources"),
    (GetMemoryStory, "memory", "get_memory_story"),
    (GetNewChatMemories, "memory", "get_new_chat_memories"),
    // what is about a repository rather than about the person
    (ListMemoryProjects, "memory", "list_memory_projects"),
    (MoveMemoryRecord, "memory", "move_memory_record"),
    (LearnFromChat, "memory", "learn_from_chat"),
    (GetChatLearning, "memory", "get_chat_learning"),
    // taste — rules learned from what a person keeps, edits and drops; they
    // are memory records, approved and edited through the memory methods
    (ListTasteRules, "taste", "list_taste_rules"),
    (GetTasteEvidence, "taste", "get_taste_evidence"),
    (AddTasteRule, "taste", "add_taste_rule"),
    (SetTasteRuleState, "taste", "set_taste_rule_state"),
    (ExportTasteRules, "taste", "export_taste_rules"),
    (ImportTasteRules, "taste", "import_taste_rules"),
    (ListPermissionSuggestions, "taste", "list_permission_suggestions"),
    (DismissPermissionSuggestion, "taste", "dismiss_permission_suggestion"),
    // approvals
    (ResolveApproval, "approvals", "resolve_approval"),
    (ResolveQuestion, "approvals", "resolve_question"),
    // attention — what a person should know about, decided in core
    (ListAttention, "attention", "list_attention"),
    (MarkAttentionSeen, "attention", "mark_attention_seen"),
    (MarkAttentionUnread, "attention", "mark_attention_unread"),
    (UnreadSummary, "attention", "unread_summary"),
    (ReportPresence, "attention", "report_presence"),
    (Post, "attention", "post"),
    (Wait, "sessions", "wait"),
    // Delivering a chat's queued input on request is a session operation the
    // attention escalation offers; it lives beside its caller for reading.
    (DeliverQueuedInput, "sessions", "deliver_queued_input"),
    // auth — provider sign-in
    (StartProviderLogin, "auth", "start_provider_login"),
    (CancelProviderLogin, "auth", "cancel_provider_login"),
    // terminal
    (OpenTerminal, "terminal", "open_terminal"),
    (WriteTerminal, "terminal", "write_terminal"),
    (ResizeTerminal, "terminal", "resize_terminal"),
    (CloseTerminal, "terminal", "close_terminal"),
    (ListTerminals, "terminal", "list_terminals"),
    (CreateTerminal, "terminal", "create_terminal"),
    (GetTerminalSnapshot, "terminal", "get_terminal_snapshot"),
    (GetTerminalWorkspace, "terminal", "get_terminal_workspace"),
    (SaveTerminalWorkspace, "terminal", "save_terminal_workspace"),
    (RenameTerminal, "terminal", "rename_terminal"),
    (ListTerminalHistory, "terminal", "list_terminal_history"),
    (ReopenTerminal, "terminal", "reopen_terminal"),
    (DeleteTerminalHistory, "terminal", "delete_terminal_history"),
    (SearchTerminalHistory, "terminal", "search_terminal_history"),
    // slash commands
    (ListSlashCommands, "slash", "list_slash_commands"),
    (ResolveSlashCommand, "slash", "resolve_slash_command"),
    // completion / verification
    (CreateCompletionPlan, "completion", "create_completion_plan"),
    (RecordCompletionCheck, "completion", "record_completion_check"),
    (ReverifySuperseded, "completion", "reverify_superseded"),
    (WaiveCompletion, "completion", "waive_completion"),
    (RegisterVerifierManifest, "completion", "register_verifier_manifest"),
    (VerifierCandidates, "completion", "verifier_candidates"),
    // base-branch divergence
    (WorkspaceBaseDivergence, "worktrees", "workspace_base_divergence"),
    (SessionCheckoutDivergence, "worktrees", "session_checkout_divergence"),
    (RefreshWorkspaceBase, "worktrees", "refresh_workspace_base"),
    // worker worktree adoption
    (PendingWorkerAdoptions, "worktrees", "pending_worker_adoptions"),
    (AdoptWorkerWorktree, "worktrees", "adopt_worker_worktree"),
    (DiscardWorkerWorktree, "worktrees", "discard_worker_worktree"),
    // worktree inventory and retention
    (ListWorktrees, "worktrees", "list_worktrees"),
    (WorktreeUsageReport, "worktrees", "worktree_usage"),
    (ReclaimWorktree, "worktrees", "reclaim_worktree"),
    (SweepWorktrees, "worktrees", "sweep_worktrees"),
    (StorageOverview, "storage", "storage_overview"),
    (ScanDirectory, "storage", "scan_directory"),
    (DeletePaths, "storage", "delete_paths"),
    (EmptyTrash, "storage", "empty_trash"),
    // apps: manifests in core, their state, pins and badges
    (ListApps, "apps", "list_apps"),
    (SetAppPinned, "apps", "set_app_pinned"),
    (SetAppEnabled, "apps", "set_app_enabled"),
    // personal apps: views the person's harness built for one MCP server
    (ListPersonalApps, "apps", "list_personal_apps"),
    (GetPersonalApp, "apps", "get_personal_app"),
    (GetPersonalAppDraft, "apps", "get_personal_app_draft"),
    (PreviewPersonalAppTool, "apps", "preview_personal_app_tool"),
    (GetPersonalAppOpen, "apps", "get_personal_app_open"),
    (CallPersonalAppTool, "apps", "call_personal_app_tool"),
    (LockPersonalApp, "apps", "lock_personal_app"),
    (DeletePersonalApp, "apps", "delete_personal_app"),
    (OpenPersonalAppSurface, "apps", "open_personal_app_surface"),
    (OpenPageAppBlock, "apps", "open_page_app_block"),
    (ClosePersonalAppSurface, "apps", "close_personal_app_surface"),
    // trails: one page per piece of work, joining chats, notes, PRs and drafts
    (ListTrails, "trails", "list_trails"),
    (ReadTrail, "trails", "read_trail"),
    (CreateTrail, "trails", "create_trail"),
    (UpdateTrail, "trails", "update_trail"),
    (AddTrailMember, "trails", "add_trail_member"),
    (RemoveTrailMember, "trails", "remove_trail_member"),
    (PreviewTrailBrief, "trails", "preview_trail_brief"),
    (CarryTrailBrief, "trails", "carry_trail_brief"),
    (ListTrailCandidates, "trails", "list_trail_candidates"),
    (GetTrailGrouping, "trails", "get_trail_grouping"),
    (SetTrailGrouping, "trails", "set_trail_grouping"),
    (AnswerTrailSuggestion, "trails", "answer_trail_suggestion"),
    (DissolveTrail, "trails", "dissolve_trail"),
    // Bridge Factory: initiatives, runs, Blueprint approval and decisions
    (CreateFactoryInitiative, "factory", "initiative_create"),
    (ListFactoryInitiatives, "factory", "initiative_list"),
    (ReadFactoryInitiative, "factory", "initiative_get"),
    (StartFactoryRun, "factory", "run_start"),
    (ReadFactoryRun, "factory", "run_get"),
    (ListFactoryRuns, "factory", "run_list"),
    (PauseFactoryRun, "factory", "run_pause"),
    (ResumeFactoryRun, "factory", "run_resume"),
    (StopFactoryRun, "factory", "run_stop"),
    (ApproveFactoryBlueprint, "factory", "blueprint_approve"),
    (ResolveFactoryDecision, "factory", "decision_resolve"),
    (PreflightFactorySandboxes, "factory", "sandbox_preflight"),
    // outgoing: messages a chat drafts for a person or a place
    (ListOutgoing, "outgoing", "list_outgoing"),
    (UpdateOutgoing, "outgoing", "update_outgoing"),
    (CopyOutgoing, "outgoing", "copy_outgoing"),
    (SendOutgoing, "outgoing", "send_outgoing"),
    (DiscardOutgoing, "outgoing", "discard_outgoing"),
    (ReadOutgoingAttachment, "outgoing", "read_outgoing_attachment"),
    // notes: local pages people and agents both write; model passes on request
    (ListNotes, "notes", "list_notes"),
    (ReadPage, "notes", "read_page"),
    (ExportPage, "notes", "export_page"),
    (CaptureNote, "notes", "capture_note"),
    (CreatePage, "notes", "create_page"),
    (EditPage, "notes", "edit_page"),
    (UpdateNote, "notes", "update_note"),
    (DeleteNote, "notes", "delete_note"),
    (StructureNote, "notes", "structure_note"),
    (ExtractTasks, "notes", "extract_tasks"),
    (SplitItem, "notes", "split_item"),
    (PageHistory, "notes", "page_history"),
    (ReadVersion, "notes", "read_version"),
    (RestoreVersion, "notes", "restore_version"),
    (PutAssetPart, "notes", "put_asset_part"),
    (FinishAsset, "notes", "finish_asset"),
    (ReadAsset, "notes", "read_asset"),
    (GetNotesSettings, "notes", "get_notes_settings"),
    (SaveNotesSettings, "notes", "save_notes_settings"),
    (CreateDatabase, "notes", "create_database"),
    (UpdateSchema, "notes", "update_schema"),
    (SaveView, "notes", "save_view"),
    (DeleteView, "notes", "delete_view"),
    (QueryDatabase, "notes", "query_database"),
    (SetActivePage, "notes", "set_active_page"),
    (ListPageComments, "notes", "list_page_comments"),
    (AddPageComment, "notes", "add_page_comment"),
    (ResolvePageComment, "notes", "resolve_page_comment"),
    (DispatchCommentToAgent, "notes", "dispatch_comment_to_agent"),
    (DecideCommentDispatch, "notes", "decide_comment_dispatch"),
    // artifacts: notes pages shared with people, teams, organizations or the web
    (PublishArtifact, "artifacts", "publish_artifact"),
    (ShareArtifact, "artifacts", "share_artifact"),
    (UnpublishArtifact, "artifacts", "unpublish_artifact"),
    (DeleteArtifact, "artifacts", "delete_artifact"),
    (GetArtifact, "artifacts", "get_artifact"),
    (ListArtifacts, "artifacts", "list_artifacts"),
    (ListArtifactVersions, "artifacts", "list_artifact_versions"),
    (NameArtifactVersion, "artifacts", "name_artifact_version"),
    (DeleteArtifactVersion, "artifacts", "delete_artifact_version"),
    (RestoreArtifactVersion, "artifacts", "restore_artifact_version"),
    (ResetArtifactLink, "artifacts", "reset_artifact_link"),
    (PutArtifactOgImage, "artifacts", "put_artifact_og_image"),
    (RevokeArtifactInvite, "artifacts", "revoke_artifact_invite"),
    (DecideArtifactAccessRequest, "artifacts", "decide_artifact_access_request"),
    (OpenArtifactLink, "artifacts", "open_artifact_link"),
    (DuplicateArtifact, "artifacts", "duplicate_artifact"),
    (ReadArtifact, "artifacts", "read_artifact"),
    (ReadArtifactImage, "artifacts", "read_artifact_image"),
    (SyncSharedPage, "artifacts", "sync_shared_page"),
    (PinSharedPage, "artifacts", "pin_shared_page"),
    (RemoveSharedPage, "artifacts", "remove_shared_page"),
    (CopySharedPage, "artifacts", "copy_shared_page"),
    (GetAgentArtifactChange, "artifacts", "get_agent_artifact_change"),
    (DecideAgentArtifactChange, "artifacts", "decide_agent_artifact_change"),
    (GetArtifactStorage, "artifacts", "get_artifact_storage"),
    (SetArtifactStorage, "artifacts", "set_artifact_storage"),
    (DeleteArtifactStorage, "artifacts", "delete_artifact_storage"),
    (ListArtifactStorage, "artifacts", "list_artifact_storage"),
    (GetArtifactAppConnection, "artifacts", "get_artifact_app_connection"),
    (ApproveArtifactAppConnection, "artifacts", "approve_artifact_app_connection"),
    (CallArtifactAppTool, "artifacts", "call_artifact_app_tool"),
    // token and cost usage
    (UsageSummary, "usage", "summary"),
    (ListUsagePriceOverrides, "usage", "list_price_overrides"),
    (SetUsagePriceOverride, "usage", "set_price_override"),
    (ClearUsagePriceOverride, "usage", "clear_price_override"),
    (RefreshUsageRates, "usage", "refresh_rates"),
    (ListHistorySources, "usage", "list_history_sources"),
    (ScanHistory, "usage", "scan_history"),
    (UsageInsights, "usage", "insights"),
    (UsageRunOrgInsight, "usage", "run_org_insight"),
    (UsageListOrgInsights, "usage", "list_org_insights"),
    (UsageDraftOrgPlaybook, "usage", "draft_org_playbook"),
    (UsageRecordPresence, "usage", "record_presence"),
    (UsageScreenTime, "usage", "screen_time"),
    // menu-bar meter (CodexBar port)
    (GetMeterSnapshot, "meter", "get_meter_snapshot"),
    (RefreshMeter, "meter", "refresh_meter"),
    (SaveOpencodeUsageSession, "usage", "save_opencode_usage_session"),
    (GetProviderUsageOverviews, "usage", "get_provider_usage_overviews"),
    (RefreshProviderUsageOverviews, "usage", "refresh_provider_usage_overviews"),
    (RefreshProviderUsageOverviewsInteractive, "usage", "refresh_provider_usage_overviews_interactive"),
    (RedeemProviderUsageReset, "usage", "redeem_provider_usage_reset"),
    (GetUsageOverview, "usage", "get_usage_overview"),
    (RefreshUsageOverview, "usage", "refresh_usage_overview"),
    (GetMenuBarSettings, "menu_bar", "get_menu_bar_settings"),
    (SaveMenuBarSettings, "menu_bar", "save_menu_bar_settings"),
    // routing
    (GetRouterPreferences, "routing", "get_router_preferences"),
    (UpdateRouterPreferences, "routing", "update_router_preferences"),
    (RollbackRoutingPolicy, "routing", "rollback_routing_policy"),
    // bounded outcome evaluation. Read and settings only: a run is queued by
    // the learning job and executed by the host that owns the data directory,
    // never by a client asking for one.
    (GetRoutingEvaluations, "routing", "get_routing_evaluations"),
    (GetEvaluationSettings, "routing", "get_evaluation_settings"),
    (UpdateEvaluationSettings, "routing", "update_evaluation_settings"),
    // model profiles
    (GetModelSetup, "models", "get_model_setup"),
    (RecommendedModelProfiles, "models", "recommended_model_profiles"),
    (SaveModelProfiles, "models", "save_model_profiles"),
    (ResetModelProfiles, "models", "reset_model_profiles"),
    // inline composer suggestions
    (GetSuggestionSettings, "models", "get_suggestion_settings"),
    (SaveSuggestionSettings, "models", "save_suggestion_settings"),
    (SuggestCompletion, "models", "suggest_completion"),
    // Bridge Everywhere: autocomplete in every app, Ask, and work sessions
    (GetEverywhereSettings, "everywhere", "get_everywhere_settings"),
    (SaveEverywhereSettings, "everywhere", "save_everywhere_settings"),
    (EverywhereComplete, "everywhere", "everywhere_complete"),
    (EverywhereAsk, "everywhere", "everywhere_ask"),
    (RecordEverywhereActivity, "everywhere", "record_everywhere_activity"),
    (RecordEverywhereAssist, "everywhere", "record_everywhere_assist"),
    (ListEverywhereSessions, "everywhere", "list_everywhere_sessions"),
    (DeleteEverywhereHistory, "everywhere", "delete_everywhere_history"),
    (GetEverywhereOverview, "everywhere", "get_everywhere_overview"),
    (ListEverywhereConnectors, "everywhere", "list_everywhere_connectors"),
    // account — who is signed in to Bridge itself; no method carries a token
    (AccountStatus, "account", "account_status"),
    (BeginAccountSignIn, "account", "begin_account_sign_in"),
    (CancelAccountSignIn, "account", "cancel_account_sign_in"),
    (SignOutAccount, "account", "sign_out_account"),
    (TelemetryStatus, "account", "telemetry_status"),
    // sync — Bridge Cloud sync; no method carries a token or a record payload
    (SyncStatus, "sync", "sync_status"),
    (SetSyncCollection, "sync", "set_sync_collection"),
    (RunSyncNow, "sync", "run_sync_now"),
    (AcknowledgeManagedNotice, "sync", "acknowledge_managed_notice"),
    (AcknowledgeTelemetryNotice, "sync", "acknowledge_telemetry_notice"),
    (ListSyncDevices, "sync", "list_sync_devices"),
    (RevokeSyncDevice, "sync", "revoke_sync_device"),
    (DeleteCloudData, "sync", "delete_cloud_data"),
    (ListCloudOwners, "sync", "list_cloud_owners"),
    (LeaveCloudOwner, "sync", "leave_cloud_owner"),
    (ShareTasteRule, "sync", "share_taste_rule"),
    (ProposePlaybook, "sync", "propose_playbook"),
    (ListMyPlaybooks, "sync", "list_my_playbooks"),
    (ListPlaybookDrafts, "sync", "list_playbook_drafts"),
    (ResolvePlaybookDraft, "sync", "resolve_playbook_draft"),
    (GetOrgChange, "sync", "get_org_change"),
    (DecideOrgChange, "sync", "decide_org_change"),
    // companion — a paired iPhone; no method carries a token or a push token
    (ListCompanions, "companion", "list_companions"),
    (BeginCompanionPairing, "companion", "begin_companion_pairing"),
    (RemoveCompanion, "companion", "remove_companion"),
    (SaveCompanionSettings, "companion", "save_companion_settings"),
    (SendCompanionTest, "companion", "send_companion_test"),
    // slack: the person's own Slack app, connected from this Mac. The tokens
    // go in once and never come back out.
    (SlackStatus, "slack", "slack_status"),
    (ConnectSlack, "slack", "connect_slack"),
    (DisconnectSlack, "slack", "disconnect_slack"),
    (SlackDirectory, "slack", "slack_directory"),
    (SetSlackChannel, "slack", "set_slack_channel"),
    (SetSlackPerson, "slack", "set_slack_person"),
    (SetSlackTeamKey, "slack", "set_slack_team_key"),
    // phone: the Bridge phone app on the local network. Managed from the
    // Mac only: none of these is on the phone's own allowlist.
    (PhoneLinkStatus, "phone", "phone_link_status"),
    (SavePhoneLinkSettings, "phone", "save_phone_link_settings"),
    (CreatePhoneOffer, "phone", "create_phone_offer"),
    (CancelPhoneOffer, "phone", "cancel_phone_offer"),
    (RenamePhoneDevice, "phone", "rename_phone_device"),
    (RevokePhoneDevice, "phone", "revoke_phone_device"),
    (ResetPhoneLink, "phone", "reset_phone_link"),
    // configuration
    (GetConfigState, "config", "get_config_state"),
    (SaveHarnessConfig, "config", "save_harness_config"),
    (ResetHarnessConfig, "config", "reset_harness_config"),
    (RefreshOpencodeCatalog, "config", "refresh_opencode_catalog"),
    (SetOpencodeProviderApiKey, "config", "set_opencode_provider_api_key"),
    (RemoveOpencodeProviderAuth, "config", "remove_opencode_provider_auth"),
    (SetAccountApiKey, "config", "set_account_api_key"),
    (GetSharedCapabilities, "config", "get_shared_capabilities"),
    (AdoptSharedCapability, "config", "adopt_shared_capability"),
    (SaveAgentConfig, "config", "save_agent_config"),
    (DeleteAgentConfig, "config", "delete_agent_config"),
    (SetDefaultAgent, "config", "set_default_agent"),
    (ResetAllConfig, "config", "reset_all_config"),
    (SavePermissionPolicy, "config", "save_permission_policy"),
    (GetPromptStack, "config", "get_prompt_stack"),
    (SavePromptSection, "config", "save_prompt_section"),
    (ResetPromptSection, "config", "reset_prompt_section"),
    (RestorePromptRevision, "config", "restore_prompt_revision"),
    (PreviewCompiledPrompt, "config", "preview_compiled_prompt"),
    // adaptive learning
    (GetLearningState, "learning", "get_learning_state"),
    (RunLearning, "learning", "run_learning"),
    (CancelLearningRun, "learning", "cancel_learning_run"),
    (UpdateLearningSchedule, "learning", "update_learning_schedule"),
    (RegisterLearningTrigger, "learning", "register_learning_trigger"),
    (GetLearningTriggerInstructions, "learning", "get_learning_trigger_instructions"),
    (EnableLearningTrigger, "learning", "enable_learning_trigger"),
    (ApproveLearningRun, "learning", "approve_learning_run"),
    // browser bridge
    (BrowserBridgeState, "browser", "browser_bridge_state"),
    (BrowserFrame, "browser", "browser_frame"),
    (InstallBrowserNativeHost, "browser", "install_browser_native_host"),
    (BrowserAction, "browser", "browser_action"),
    (SetBrowserPermission, "browser", "set_browser_permission"),
    (ResolveBrowserApproval, "browser", "resolve_browser_approval"),
    (TakeoverBrowser, "browser", "takeover_browser"),
    (DetachBrowser, "browser", "detach_browser"),
    (RouteBrowser, "browser", "route_browser"),
    (BrowserSkills, "browser", "browser_skills"),
    (ConfigureRemoteBrowser, "browser", "configure_remote_browser"),
    (StartRemoteBrowser, "browser", "start_remote_browser"),
    // browser clones — throwaway signed-in browsers an agent drives
    (RequestClone, "clones", "request_clone"),
    (CloneState, "clones", "clone_state"),
    (TakeoverClone, "clones", "takeover_clone"),
    (HandBackClone, "clones", "hand_back_clone"),
    (DestroyClone, "clones", "destroy_clone"),
    (ResolveCloneRequest, "clones", "resolve_clone_request"),
    (CloneInput, "clones", "clone_input"),
    (ReadCloneSettings, "clones", "read_clone_settings"),
    (WriteCloneSettings, "clones", "write_clone_settings"),
    (CloneRequests, "clones", "clone_requests"),
    // API keys — keys an agent uses through Bridge without reading them
    (ListApiKeys, "keys", "list_api_keys"),
    (SaveApiKey, "keys", "save_api_key"),
    (ForgetApiKey, "keys", "forget_api_key"),
    // agents — the runtime lifecycle for the built-in integrations. Distinct
    // from `marketplace`, which is about plugins running inside an agent.
    (ListManagedAgents, "agents", "list_managed_agents"),
    (InspectManagedAgent, "agents", "inspect_managed_agent"),
    (InstallManagedAgent, "agents", "install_managed_agent"),
    (RepairManagedAgent, "agents", "repair_managed_agent"),
    (UninstallManagedAgent, "agents", "uninstall_managed_agent"),
    // agents from the ACP Registry: any third-party agent that speaks the
    // Agent Client Protocol, installed and run as an ordinary harness.
    (AcpRegistry, "agents", "acp_registry"),
    (RefreshAcpRegistry, "agents", "refresh_acp_registry"),
    (InstallAcpAgent, "agents", "install_acp_agent"),
    (UninstallAcpAgent, "agents", "uninstall_acp_agent"),
    (AuthenticateAcpAgent, "agents", "authenticate_acp_agent"),
    // marketplace
    (MarketplaceCatalog, "marketplace", "marketplace_catalog"),
    (MarketplaceAppAuthStates, "marketplace", "marketplace_app_auth_states"),
    (MarketplaceAction, "marketplace", "marketplace_action"),
    // work — the ranked board of what needs doing. Facts are store-only, so
    // this method reads SQLite and starts nothing.
    (GetWorkBoard, "work", "get_work_board"),
    (WorkTaskAction, "work", "task_action"),
    (WorkTaskPin, "work", "task_pin"),
    (WorkTaskPrepareSession, "work", "task_prepare_session"),
    (WorkTaskOpenEvidence, "work", "task_open_evidence"),
    // work settings and the briefing surface. Reading and writing settings is
    // what makes a briefing reachable from a fresh install at all; the options
    // method reports which harnesses passed the conformance gate and why the
    // others were refused.
    (ReadWorkSettings, "work", "read_settings"),
    (WriteWorkSettings, "work", "write_settings"),
    (WorkBriefingOptions, "work", "briefing_options"),
    // triggers. Both funnel through the one claim path in bridge-core; the
    // receipt says whether this call started the run, observed somebody
    // else's, or was refused with a stable code.
    (RunWorkBriefing, "work", "run_briefing"),
    (CancelWorkBriefing, "work", "cancel_briefing"),
    // skills
    (SkillCatalog, "skills", "skill_catalog"),
    (SkillSuggestions, "skills", "skill_suggestions"),
    (PreviewSkillChange, "skills", "preview_skill_change"),
    (ExecuteSkillChange, "skills", "execute_skill_change"),
    // shared skills: a team's or organization's skills in Bridge Cloud.
    // Installing one goes through preview/execute above with a
    // `shared:<owner>:<record>` id.
    (ListSharedSkills, "skills", "list_shared_skills"),
    (PreviewSharedSkillPublish, "skills", "preview_shared_skill_publish"),
    (PublishSharedSkill, "skills", "publish_shared_skill"),
    (RemoveSharedSkill, "skills", "remove_shared_skill"),
    // automations — each harness's native scheduled jobs, one catalog
    (AutomationCatalog, "automations", "automation_catalog"),
    (SaveAutomation, "automations", "save_automation"),
    (ExecuteAutomationAction, "automations", "execute_automation_action"),
    // workflows: repeatable jobs Bridge runs on the user's own harness
    (ListWorkflows, "workflows", "list_workflows"),
    (GetWorkflow, "workflows", "get_workflow"),
    (SaveWorkflow, "workflows", "save_workflow"),
    (ApproveWorkflow, "workflows", "approve_workflow"),
    (DeleteWorkflow, "workflows", "delete_workflow"),
    (SetWorkflowEnabled, "workflows", "set_workflow_enabled"),
    (ShareWorkflow, "workflows", "share_workflow"),
    (CopyWorkflowToPersonal, "workflows", "copy_workflow_to_personal"),
    (RevokeAlwaysAllow, "workflows", "revoke_always_allow"),
    (WorkflowOptions, "workflows", "workflow_options"),
    (RunWorkflow, "workflows", "run_workflow"),
    (CancelWorkflowRun, "workflows", "cancel_workflow_run"),
    (ListWorkflowRuns, "workflows", "list_workflow_runs"),
    (ReadWorkflowSettings, "workflows", "read_workflow_settings"),
    (WriteWorkflowSettings, "workflows", "write_workflow_settings"),
    (AlwaysAllowTool, "workflows", "always_allow_tool"),
    (DraftWorkflowFromText, "workflows", "draft_workflow_from_text"),
    (DraftWorkflowFromSession, "workflows", "draft_workflow_from_session"),
    (DraftWorkflowFromImport, "workflows", "draft_workflow_from_import"),
    (MarkWorkflowRunsRead, "workflows", "mark_workflow_runs_read"),
    (PreviewWorkflowTrigger, "workflows", "preview_workflow_trigger"),
    (ListWorkflowTemplates, "workflows", "list_workflow_templates"),
    (RefreshWorkflowConnectors, "workflows", "refresh_workflow_connectors"),
    // reviews: pull-request reviews as stored background jobs Bridge runs
    (StartReview, "reviews", "start_review"),
    (ListReviews, "reviews", "list_reviews"),
    (ReviewOverview, "reviews", "review_overview"),
    (ReviewActivity, "reviews", "review_activity"),
    (GetReview, "reviews", "get_review"),
    (CancelReview, "reviews", "cancel_review"),
    (RetryReview, "reviews", "retry_review"),
    (DecideReview, "reviews", "decide_review"),
    (PostReview, "reviews", "post_review"),
    (GetReviewJobSettings, "reviews", "get_review_job_settings"),
    (SaveReviewJobSettings, "reviews", "save_review_job_settings"),
    // bench: the person's own chats replayed against a model and graded
    (BenchCandidates, "bench", "bench_candidates"),
    (BenchEstimate, "bench", "bench_estimate"),
    (StartBench, "bench", "start_bench"),
    (CancelBench, "bench", "cancel_bench"),
    (BenchRun, "bench", "bench_run"),
    (BenchResult, "bench", "bench_result"),
    (ListBenchRuns, "bench", "list_bench_runs"),
    // devices: Android phones and emulators shown live
    (ListDevices, "devices", "list_devices"),
    (OpenDevice, "devices", "open_device"),
    (ShutDownDevice, "devices", "shut_down_device"),
];

impl MethodName {
    /// Parse a wire name (`domain/command`).
    pub fn parse(method: &str) -> Option<MethodName> {
        MethodName::ALL.iter().copied().find(|candidate| candidate.as_str() == method)
    }

    /// Look up the method for a Tauri command name.
    pub fn from_command(command: &str) -> Option<MethodName> {
        MethodName::ALL.iter().copied().find(|candidate| candidate.command_name() == command)
    }

    /// All domains, sorted and deduplicated — the server's capability list.
    pub fn domains() -> Vec<&'static str> {
        let mut domains: Vec<&'static str> =
            MethodName::ALL.iter().map(|method| method.domain()).collect();
        domains.sort_unstable();
        domains.dedup();
        domains
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn wire_names_and_commands_are_unique_and_parse_back() {
        let mut wire = HashSet::new();
        let mut commands = HashSet::new();
        for method in MethodName::ALL.iter().copied() {
            assert!(wire.insert(method.as_str()), "duplicate wire name {}", method.as_str());
            assert!(
                commands.insert(method.command_name()),
                "duplicate command {}",
                method.command_name()
            );
            assert_eq!(MethodName::parse(method.as_str()), Some(method));
            assert_eq!(MethodName::from_command(method.command_name()), Some(method));
            assert_eq!(
                method.as_str(),
                format!("{}/{}", method.domain(), method.command_name())
            );
        }
        assert_eq!(MethodName::parse("no-such/method"), None);
        assert_eq!(MethodName::from_command("no_such_command"), None);
    }

    #[test]
    fn reserved_names_stay_outside_the_registry() {
        assert_eq!(MethodName::parse(crate::HANDSHAKE_METHOD), None);
        assert_eq!(MethodName::parse(crate::CANCEL_METHOD), None);
    }

    #[test]
    fn domains_are_sorted_and_deduplicated() {
        let domains = MethodName::domains();
        let mut sorted = domains.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(domains, sorted);
        assert!(domains.contains(&"sessions"));
        assert!(domains.contains(&"terminal"));
        assert!(domains.contains(&"approvals"));
    }
}
