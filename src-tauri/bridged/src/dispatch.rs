//! Request dispatch: every method in the registry, validated against its
//! contracted params type and routed to its `bridge_core::api` body.
//!
//! The `match` below is exhaustive over [`MethodName`], so adding a method to
//! the registry stops this crate from compiling until the daemon serves it.
//! Params are deserialized as the **wire** types from `bridge_protocol` — the
//! same schemas clients generate against — so casing mistakes, unknown fields,
//! and out-of-set enum values all fail here with `invalid_params` instead of
//! deep inside the runtime.

use bridge_core::model::Harness;
use bridge_core::{api, learning_job, BridgeCore, BridgeError};
use bridge_protocol::messages as wire;
use bridge_protocol::{ErrorCode, MethodName, RpcError, TypedMethod};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

/// Handle one request. `params` is the request's raw params value, if any.
pub fn dispatch(
    core: &Arc<BridgeCore>,
    method: MethodName,
    params: Option<Value>,
) -> Result<Value, RpcError> {
    // The contract knows which methods are parameterless; enforce the absence
    // here so a stray payload is a client error, not silently dropped data.
    if TypedMethod::for_method(method).params.is_none() && params.is_some() {
        return Err(RpcError::new(
            ErrorCode::InvalidParams,
            format!("{} takes no parameters", method.as_str()),
        ));
    }

    match method {
        MethodName::Health => reply(api::health(core)),
        MethodName::RefreshModelCatalogs => reply(api::refresh_model_catalogs(core)),
        MethodName::PrepareAgentSetup => {
            let p: wire::PrepareAgentSetupParams = decode(method, params)?;
            reply(api::prepare_agent_setup(core, &p.agent_id))
        }
        MethodName::InstallCodexUpdate => reply(api::install_codex_update()),
        MethodName::GetState => reply(api::get_state(core)),
        MethodName::GetAppState => reply(api::get_app_state(core)),

        MethodName::GithubStatus => {
            let p: wire::GithubStatusParams = decode(method, params)?;
            reply(api::github_status(core, &p.workspace_id, p.refresh))
        }
        MethodName::GithubPullRequests => {
            let p: wire::GithubPrsParams = decode(method, params)?;
            reply(api::github_prs(core, &p.workspace_id))
        }
        MethodName::GithubPullRequest => {
            let p: wire::GithubPrParams = decode(method, params)?;
            reply(api::github_pr(core, &p.workspace_id, p.number))
        }
        MethodName::GithubIssues => {
            let p: wire::GithubIssuesParams = decode(method, params)?;
            reply(api::github_issues(core, &p.workspace_id))
        }
        MethodName::GithubIssue => {
            let p: wire::GithubIssueParams = decode(method, params)?;
            reply(api::github_issue(core, &p.workspace_id, p.number))
        }
        MethodName::GithubRepository => {
            let p: wire::GithubRepositoryParams = decode(method, params)?;
            reply(api::github_repository(core, &p.workspace_id))
        }
        MethodName::GithubChecks => {
            let p: wire::GithubChecksParams = decode(method, params)?;
            reply(api::github_checks(core, &p.workspace_id, p.number))
        }
        MethodName::GithubMedia => {
            let p: wire::GithubMediaParams = decode(method, params)?;
            reply(api::github_media(core, &p.workspace_id, &p.url))
        }
        MethodName::GithubMergeConfig => {
            let p: wire::GithubMergeConfigParams = decode(method, params)?;
            reply(api::github_merge_config(core, &p.workspace_id))
        }
        MethodName::ConnectorList => {
            let p: wire::ConnectorListParams = decode(method, params)?;
            reply(api::connector_list(core, p.refresh))
        }
        MethodName::ConnectorInbox => {
            let p: wire::ConnectorInboxParams = decode(method, params)?;
            reply(api::connector_inbox(core, p.limit, p.viewing))
        }
        MethodName::ConnectorAct => {
            let p: wire::ConnectorActParams = decode(method, params)?;
            reply(api::connector_act(core, &p.item_key, p.action, p.approved))
        }
        MethodName::ConnectorSetSettings => {
            let p: wire::ConnectorSetSettingsParams = decode(method, params)?;
            reply(api::connector_set_settings(core, p.include_read_mentions))
        }
        MethodName::ConnectorDismiss => {
            let p: wire::ConnectorDismissParams = decode(method, params)?;
            reply(api::connector_dismiss(core, &p.item_key))
        }
        MethodName::ConnectorRefresh => {
            let p: wire::ConnectorRefreshParams = decode(method, params)?;
            reply(api::connector_refresh(core, &p.family))
        }
        MethodName::GithubPrepareAct => {
            let p: wire::GithubPrepareActParams = decode(method, params)?;
            reply(api::github_prepare_act(core, &p.workspace_id, p.action))
        }
        MethodName::GithubAct => {
            let p: wire::GithubActParams = decode(method, params)?;
            reply(api::github_act(core, &p.workspace_id, &p.approval_id))
        }
        MethodName::GithubReview => {
            let p: wire::GithubReviewParams = decode(method, params)?;
            reply(api::github_review(core, &p.workspace_id, p.number, &p.harness, p.session_id))
        }
        MethodName::GithubCheckout => {
            let p: wire::GithubCheckoutParams = decode(method, params)?;
            reply(api::github_checkout(core, &p.workspace_id, p.number))
        }
        MethodName::GithubConnect => {
            let p: wire::GithubConnectParams = decode(method, params)?;
            reply(api::github_connect(core, &p.workspace_id, &p.remote_url))
        }
        MethodName::GithubSessionPrs => {
            let p: wire::GithubSessionPrsParams = decode(method, params)?;
            reply(api::github_session_prs(core, &p.session_id, p.refresh))
        }
        MethodName::GithubSidebarPrs => {
            let p: wire::GithubSidebarPrsParams = decode(method, params)?;
            reply(api::github_sidebar_prs(core, p.refresh))
        }
        MethodName::ListApps => reply(api::list_apps(core)),
        MethodName::ListPersonalApps => reply(api::list_personal_apps(core)),
        MethodName::GetPersonalApp => {
            let p: wire::GetPersonalAppParams = decode(method, params)?;
            reply(api::get_personal_app(core, &p))
        }
        MethodName::GetPersonalAppDraft => {
            let p: wire::GetPersonalAppDraftParams = decode(method, params)?;
            reply(api::get_personal_app_draft(core, &p))
        }
        MethodName::GetPersonalAppOpen => {
            let p: wire::GetPersonalAppOpenParams = decode(method, params)?;
            reply(api::get_personal_app_open(core, &p))
        }
        MethodName::CallPersonalAppTool => {
            let p: wire::CallPersonalAppToolParams = decode(method, params)?;
            reply(api::call_personal_app_tool(core, &p))
        }
        MethodName::PreviewPersonalAppTool => {
            let p: wire::PreviewPersonalAppToolParams = decode(method, params)?;
            reply(api::preview_personal_app_tool(core, &p))
        }
        MethodName::LockPersonalApp => {
            let p: wire::LockPersonalAppParams = decode(method, params)?;
            reply(api::lock_personal_app(core, &p))
        }
        MethodName::DeletePersonalApp => {
            let p: wire::DeletePersonalAppParams = decode(method, params)?;
            reply(api::delete_personal_app(core, &p))
        }
        MethodName::OpenPersonalAppSurface => {
            let p: wire::OpenPersonalAppSurfaceParams = decode(method, params)?;
            reply(api::open_personal_app_surface(core, &p))
        }
        MethodName::ClosePersonalAppSurface => {
            let p: wire::ClosePersonalAppSurfaceParams = decode(method, params)?;
            reply(api::close_personal_app_surface(core, &p))
        }
        MethodName::SetAppPinned => {
            let p: wire::SetAppPinnedParams = decode(method, params)?;
            reply(api::set_app_pinned(core, &p))
        }
        MethodName::SetAppEnabled => {
            let p: wire::SetAppEnabledParams = decode(method, params)?;
            reply(api::set_app_enabled(core, &p))
        }
        MethodName::CreateFactoryInitiative => {
            let p: wire::InitiativeCreateParams = decode(method, params)?;
            reply_factory(api::factory_initiative_create(core, &p))
        }
        MethodName::ListFactoryInitiatives => {
            let p: wire::InitiativeListParams = decode(method, params)?;
            reply_factory(api::factory_initiative_list(core, &p))
        }
        MethodName::ReadFactoryInitiative => {
            let p: wire::InitiativeGetParams = decode(method, params)?;
            reply_factory(api::factory_initiative_get(core, &p))
        }
        MethodName::StartFactoryRun => {
            let p: wire::RunStartParams = decode(method, params)?;
            reply_factory(api::factory_run_start(core, &p))
        }
        MethodName::ReadFactoryRun => {
            let p: wire::RunGetParams = decode(method, params)?;
            reply_factory(api::factory_run_get(core, &p))
        }
        MethodName::ListFactoryRuns => {
            let p: wire::RunListParams = decode(method, params)?;
            reply_factory(api::factory_run_list(core, &p))
        }
        MethodName::PauseFactoryRun => {
            let p: wire::RunPauseParams = decode(method, params)?;
            reply_factory(api::factory_run_pause(core, &p))
        }
        MethodName::ResumeFactoryRun => {
            let p: wire::RunResumeParams = decode(method, params)?;
            reply_factory(api::factory_run_resume(core, &p))
        }
        MethodName::StopFactoryRun => {
            let p: wire::RunStopParams = decode(method, params)?;
            reply_factory(api::factory_run_stop(core, &p))
        }
        MethodName::ApproveFactoryBlueprint => {
            let p: wire::BlueprintApproveParams = decode(method, params)?;
            reply_factory(api::factory_blueprint_approve(core, &p))
        }
        MethodName::ResolveFactoryDecision => {
            let p: wire::DecisionResolveParams = decode(method, params)?;
            reply_factory(api::factory_decision_resolve(core, &p))
        }
        MethodName::PreflightFactorySandboxes => {
            let p: wire::SandboxPreflightParams = decode(method, params)?;
            reply_factory(api::factory_sandbox_preflight(core, &p))
        }
        MethodName::ReadFactoryRunCockpit => {
            let p: wire::RunCockpitParams = decode(method, params)?;
            reply_factory(api::factory_run_cockpit(core, &p))
        }
        MethodName::ReadFactoryTaskLog => {
            let p: wire::TaskLogParams = decode(method, params)?;
            reply_factory(api::factory_task_log(core, &p))
        }
        MethodName::ListFactoryHoldouts => {
            let p: wire::HoldoutListParams = decode(method, params)?;
            reply_factory(api::factory_holdout_list(core, &p))
        }
        MethodName::ReadFactoryHoldout => {
            let p: wire::HoldoutGetParams = decode(method, params)?;
            reply_factory(api::factory_holdout_get(core, &p))
        }
        MethodName::PutFactoryHoldout => {
            let p: wire::HoldoutPutParams = decode(method, params)?;
            reply_factory(api::factory_holdout_put(core, &p))
        }
        MethodName::DeleteFactoryHoldout => {
            let p: wire::HoldoutDeleteParams = decode(method, params)?;
            reply_factory(api::factory_holdout_delete(core, &p))
        }
        MethodName::ListFactoryGates => {
            let p: wire::GateListParams = decode(method, params)?;
            reply_factory(api::factory_gate_list(core, &p))
        }
        MethodName::PutFactoryGate => {
            let p: wire::GatePutParams = decode(method, params)?;
            reply_factory(api::factory_gate_put(core, &p))
        }
        MethodName::DeleteFactoryGate => {
            let p: wire::GateDeleteParams = decode(method, params)?;
            reply_factory(api::factory_gate_delete(core, &p))
        }
        MethodName::ReadFactoryVerification => {
            let p: wire::VerificationGetParams = decode(method, params)?;
            reply_factory(api::factory_verification_get(core, &p))
        }
        MethodName::VerifyFactoryAttestation => {
            let p: wire::AttestationVerifyParams = decode(method, params)?;
            reply_factory(api::factory_attestation_verify(core, &p))
        }
        MethodName::ReadFactoryProof => {
            let p: wire::ProofGetParams = decode(method, params)?;
            reply_factory(api::factory_proof_get(core, &p))
        }
        MethodName::ReadFactoryEvidence => {
            let p: wire::EvidenceGetParams = decode(method, params)?;
            reply_factory(api::factory_evidence_get(core, &p))
        }
        MethodName::LinkFactoryEvidence => {
            let p: wire::EvidenceLinkParams = decode(method, params)?;
            reply_factory(api::factory_evidence_link(core, &p))
        }
        MethodName::ReadFactoryInbox => {
            let p: wire::InboxParams = decode(method, params)?;
            reply_factory(api::factory_inbox(core, &p))
        }
        MethodName::SnoozeFactoryDecision => {
            let p: wire::DecisionSnoozeParams = decode(method, params)?;
            reply_factory(api::factory_decision_snooze(core, &p))
        }
        MethodName::EscalateFactoryDecision => {
            let p: wire::DecisionEscalateParams = decode(method, params)?;
            reply_factory(api::factory_decision_escalate(core, &p))
        }
        MethodName::ReadFactoryAnalytics => {
            let p: wire::AnalyticsGetParams = decode(method, params)?;
            reply_factory(api::factory_analytics_get(core, &p))
        }
        MethodName::ValidateFactoryConfig => {
            let p: wire::ConfigValidateParams = decode(method, params)?;
            reply_factory(api::factory_config_validate(core, &p))
        }
        MethodName::CheckFactoryProposal => {
            let p: wire::ProposalCheckParams = decode(method, params)?;
            if p.reply.len() > wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES {
                return Err(RpcError::new(
                    ErrorCode::InvalidParams,
                    format!("invalid params for {}: reply is over {} bytes", method.as_str(), wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES),
                ));
            }
            reply_factory(api::factory_proposal_check(&p))
        }
        MethodName::ReadFactoryProposalInstructions => {
            let p: wire::ProposalInstructionsParams = decode(method, params)?;
            encode(api::factory_proposal_instructions(&p))
        }
        MethodName::SubmitFactorySignal => {
            let p: wire::SignalSubmitParams = decode(method, params)?;
            reply_factory(api::factory_signal_submit(core, &p))
        }
        MethodName::CheckFactoryMergeEligibility => {
            let p: wire::MergeEligibilityParams = decode(method, params)?;
            reply_factory(api::factory_merge_eligibility(core, &p))
        }
        MethodName::ReportFactoryWatchAlert => {
            let p: wire::WatchAlertParams = decode(method, params)?;
            reply_factory(api::factory_watch_alert(core, &p))
        }
        MethodName::SubmitFactoryLesson => {
            let p: wire::LessonSubmitParams = decode(method, params)?;
            reply_factory(api::factory_lesson_submit(core, &p))
        }
        MethodName::ListFactoryLessons => {
            let p: wire::LessonsListParams = decode(method, params)?;
            reply_factory(api::factory_lessons_list(core, &p))
        }
        MethodName::ExportFactoryAudit => {
            let p: wire::AuditExportParams = decode(method, params)?;
            reply_factory(api::factory_audit_export(core, &p))
        }
        MethodName::ListTrails => {
            let p: wire::ListTrailsParams = decode(method, params)?;
            reply(api::list_trails(core, p.include_archived))
        }
        MethodName::ReadTrail => {
            let p: wire::ReadTrailParams = decode(method, params)?;
            reply(api::read_trail(core, &p.trail_id, p.refresh))
        }
        MethodName::CreateTrail => {
            let p: wire::CreateTrailParams = decode(method, params)?;
            reply(api::create_trail(core, &p))
        }
        MethodName::UpdateTrail => {
            let p: wire::UpdateTrailParams = decode(method, params)?;
            reply(api::update_trail(core, &p))
        }
        MethodName::AddTrailMember => {
            let p: wire::AddTrailMemberParams = decode(method, params)?;
            reply(api::add_trail_member(core, &p.trail_id, &p.member))
        }
        MethodName::RemoveTrailMember => {
            let p: wire::RemoveTrailMemberParams = decode(method, params)?;
            reply(api::remove_trail_member(core, &p.trail_id, &p.member))
        }
        MethodName::PreviewTrailBrief => {
            let p: wire::PreviewTrailBriefParams = decode(method, params)?;
            reply(api::preview_trail_brief(core, &p.trail_id))
        }
        MethodName::CarryTrailBrief => {
            let p: wire::CarryTrailBriefParams = decode(method, params)?;
            reply(api::carry_trail_brief(core, &p))
        }
        MethodName::ListTrailCandidates => {
            let p: wire::ListTrailCandidatesParams = decode(method, params)?;
            reply(api::list_trail_candidates(core, &p))
        }
        MethodName::ListOutgoing => {
            let p: wire::ListOutgoingParams = decode(method, params)?;
            reply(api::list_outgoing(core, &p.session_id))
        }
        MethodName::UpdateOutgoing => {
            let p: wire::UpdateOutgoingParams = decode(method, params)?;
            reply(api::update_outgoing(core, &p.id, p.revision, p.body.as_deref(), p.apply_fixes, p.attachments.as_deref()))
        }
        MethodName::SendOutgoing => {
            let p: wire::SendOutgoingParams = decode(method, params)?;
            reply(api::send_outgoing(core, &p.id, p.revision, p.approved, p.approval_token.as_deref()))
        }
        MethodName::CopyOutgoing => {
            let p: wire::CopyOutgoingParams = decode(method, params)?;
            reply(api::copy_outgoing(core, &p.id, p.revision))
        }
        MethodName::ReadOutgoingAttachment => {
            let p: wire::ReadOutgoingAttachmentParams = decode(method, params)?;
            reply(api::read_outgoing_attachment(core, &p.id, p.index))
        }
        MethodName::DiscardOutgoing => {
            let p: wire::DiscardOutgoingParams = decode(method, params)?;
            reply(api::discard_outgoing(core, &p.id))
        }
        MethodName::GithubAttachPr => {
            let p: wire::GithubAttachPrParams = decode(method, params)?;
            reply(api::github_attach_pr(core, &p.session_id, &p.reference))
        }

        MethodName::AddProject => {
            let p: wire::AddProjectParams = decode(method, params)?;
            reply(api::add_project(core, &p.path))
        }

        MethodName::DiscoverExternalImport => {
            let p: wire::DiscoverExternalImportParams = decode(method, params)?;
            reply(api::discover_external_import(core, &p))
        }
        MethodName::PreviewExternalImport => {
            let p: wire::PreviewExternalImportParams = decode(method, params)?;
            reply(api::preview_external_import(core, &p))
        }
        MethodName::CommitExternalImport => {
            let p: wire::CommitExternalImportParams = decode(method, params)?;
            reply(api::commit_external_import(core, &p))
        }
        MethodName::DetectImportSources => reply(api::detect_import_sources(core)),
        MethodName::StartImport => {
            let p: wire::StartImportParams = decode(method, params)?;
            reply(api::start_import(core, &p))
        }
        MethodName::ImportStatus => reply(api::import_status(core)),
        MethodName::ImportContinuation => {
            let p: wire::ImportContinuationParams = decode(method, params)?;
            reply(api::import_continuation(core, &p))
        }
        MethodName::ContinueImportedChat => {
            let p: wire::ContinueImportedChatParams = decode(method, params)?;
            reply(api::continue_imported_chat(core, &p))
        }

        MethodName::CreateWorkspace => {
            let p: wire::CreateWorkspaceParams = decode(method, params)?;
            reply(api::create_workspace(core, &p.title))
        }
        MethodName::ConnectWorkspaceFolder => {
            let p: wire::ConnectWorkspaceFolderParams = decode(method, params)?;
            reply(api::connect_workspace_folder(core, &p.workspace_id, &p.path))
        }
        MethodName::CloneWorkspaceRepo => {
            let p: wire::CloneWorkspaceRepoParams = decode(method, params)?;
            reply(api::clone_workspace_repo(core, &p.url, p.destination.as_deref()))
        }
        MethodName::SearchGithubRepos => {
            let p: wire::SearchGithubReposParams = decode(method, params)?;
            reply(api::search_github_repos(&p.query))
        }
        MethodName::LocateWorkspaceFolders => {
            let p: wire::LocateWorkspaceFoldersParams = decode(method, params)?;
            reply(api::locate_workspace_folders(&p.query, &p.search_roots))
        }
        MethodName::ListWorkspaceFiles => {
            let p: wire::ListWorkspaceFilesParams = decode(method, params)?;
            reply(api::list_workspace_files(core, &p.session_id))
        }
        MethodName::ListWorkspaceTree => {
            let p: wire::ListWorkspaceTreeParams = decode(method, params)?;
            reply(api::list_workspace_tree(core, &p.workspace_id))
        }
        MethodName::ReadWorkspaceFile => {
            let p: wire::ReadWorkspaceFileParams = decode(method, params)?;
            reply(api::read_workspace_file(core, &p.workspace_id, &p.path))
        }
        MethodName::WriteWorkspaceFile => {
            let p: wire::WriteWorkspaceFileParams = decode(method, params)?;
            reply(api::write_workspace_file(
                core,
                &p.workspace_id,
                &p.path,
                &p.content,
                p.base_sha256.as_deref(),
            ))
        }
        MethodName::RefreshWorkspace => {
            let p: wire::RefreshWorkspaceParams = decode(method, params)?;
            reply(api::refresh_workspace(core, &p.workspace_id))
        }
        MethodName::RefreshWorkspaceStats => {
            let p: wire::RefreshWorkspaceStatsParams = decode(method, params)?;
            reply(api::refresh_workspace_stats(core, &p.workspace_id))
        }
        MethodName::ListWorkspaceBranches => {
            let p: wire::ListWorkspaceBranchesParams = decode(method, params)?;
            reply(api::list_workspace_branches(core, &p.workspace_id))
        }
        MethodName::CheckoutWorkspaceBranch => {
            let p: wire::CheckoutWorkspaceBranchParams = decode(method, params)?;
            reply(api::checkout_workspace_branch(
                core,
                &p.workspace_id,
                &p.branch,
            ))
        }
        MethodName::ArchiveWorkspace => {
            let p: wire::ArchiveWorkspaceParams = decode(method, params)?;
            reply(api::archive_workspace(core, &p.workspace_id))
        }
        MethodName::ArchiveProject => {
            let p: wire::ArchiveProjectParams = decode(method, params)?;
            reply(api::archive_project(core, &p.workspace_id))
        }
        MethodName::UnarchiveProject => {
            let p: wire::UnarchiveProjectParams = decode(method, params)?;
            reply(api::unarchive_project(core, &p.workspace_id))
        }
        MethodName::ListArchivedProjects => reply(api::list_archived_projects(core)),
        MethodName::WorkspaceChanges => {
            let p: wire::WorkspaceChangesParams = decode(method, params)?;
            reply(api::workspace_changes(core, &p.workspace_id))
        }
        MethodName::SessionChanges => {
            let p: wire::SessionChangesParams = decode(method, params)?;
            reply(api::session_changes(core, &p.session_id, p.include_patches.unwrap_or(false)))
        }
        MethodName::CommitSessionChanges => {
            let p: wire::CommitSessionChangesParams = decode(method, params)?;
            reply(api::commit_session_changes(core, &p.session_id, &p.message, p.paths.as_deref()))
        }
        MethodName::PreparePushSessionBranch => {
            let p: wire::PreparePushSessionBranchParams = decode(method, params)?;
            reply(api::prepare_push_session_branch(core, &p.session_id))
        }
        MethodName::PushSessionBranch => {
            let p: wire::PushSessionBranchParams = decode(method, params)?;
            reply(api::push_session_branch(core, &p.session_id, &p.approval_id))
        }
        MethodName::GithubPrepareOpenPullRequest => {
            let p: wire::GithubPrepareOpenPullRequestParams = decode(method, params)?;
            reply(api::prepare_open_pull_request(core, &p.session_id, &p.title, &p.body, p.draft, p.base.as_deref()))
        }
        MethodName::GithubOpenPullRequest => {
            let p: wire::GithubOpenPullRequestParams = decode(method, params)?;
            let request = api::OpenPullRequestRequest { title: &p.title, body: &p.body, draft: p.draft, base: &p.base };
            reply(api::open_pull_request(core, &p.session_id, &p.approval_id, &request))
        }

        MethodName::GetSession => {
            let p: wire::GetSessionParams = decode(method, params)?;
            reply(api::get_session(core, &p.session_id))
        }
        MethodName::ListSessions => {
            let p: wire::ListSessionsParams = decode(method, params)?;
            reply(api::list_sessions(
                core,
                p.kind.as_deref(),
                p.cursor.as_deref(),
                p.limit,
                p.include_archived.unwrap_or(false),
            ))
        }
        MethodName::GetSessionForest => {
            let p: wire::GetSessionForestParams = decode(method, params)?;
            reply(api::get_session_forest(core, &p.session_id, p.limit))
        }
        MethodName::GetSessionForestDigest => {
            let p: wire::GetSessionForestDigestParams = decode(method, params)?;
            reply(api::get_session_forest_digest(core, &p.session_id))
        }
        MethodName::GetEarlierEntries => {
            let p: wire::GetEarlierEntriesParams = decode(method, params)?;
            reply(api::get_earlier_entries(core, &p.session_id, &p.before_entry_id, p.limit))
        }
        MethodName::GetContextBreakdown => {
            let p: wire::GetContextBreakdownParams = decode(method, params)?;
            reply(api::get_context_breakdown(core, &p.session_id))
        }
        MethodName::GetContextWindows => {
            let p: wire::GetContextWindowsParams = decode(method, params)?;
            reply(api::get_context_windows(core, &p.session_id))
        }
        MethodName::GetContextBreakdownDigest => {
            let p: wire::GetContextBreakdownDigestParams = decode(method, params)?;
            reply(api::get_context_breakdown_digest(core, &p.session_id))
        }
        MethodName::ReplaySessionEvents => {
            let p: wire::ReplaySessionEventsParams = decode(method, params)?;
            reply(api::replay_session_events(
                core,
                &p.session_id,
                p.after_sequence,
                p.limit,
                p.tail,
            ))
        }
        MethodName::ActivateSessionEntry => {
            let p: wire::ActivateSessionEntryParams = decode(method, params)?;
            reply(api::activate_session_entry(core, &p.session_id, &p.entry_id))
        }
        MethodName::CreateChatId => {
            let p: wire::CreateChatIdParams = decode(method, params)?;
            reply(api::create_chat_id(core, &p.harness.into(), p.model.as_deref(), p.title.as_deref()))
        }
        MethodName::CreateChat => {
            let p: wire::CreateChatParams = decode(method, params)?;
            reply(api::create_chat(core, &p.harness.into(), p.model.as_deref(), p.title.as_deref(), p.purpose.as_deref()))
        }
        MethodName::CreateAsideChat => {
            let p: wire::CreateAsideChatParams = decode(method, params)?;
            reply(api::create_aside_chat(core, &p.source_session_id, &p.harness.into(), p.model.as_deref(), p.title.as_deref()))
        }
        MethodName::CreateWorkspaceSession => {
            let p: wire::CreateWorkspaceSessionParams = decode(method, params)?;
            let direct_harness = p.harness.map(Into::into);
            reply(api::create_workspace_session_with_model(
                core,
                &p.workspace_id,
                p.create_worktree.unwrap_or(false),
                p.kind.unwrap_or(wire::WorkspaceSessionKind::Orchestrator),
                direct_harness.as_ref(),
                p.model.as_deref(),
            ))
        }
        MethodName::StartSession => {
            let p: wire::StartSessionParams = decode(method, params)?;
            reply(api::start_session(core, p.workspace_id, p.harness.map(Into::into), p.model))
        }
        MethodName::StartChat => {
            let p: wire::StartChatParams = decode(method, params)?;
            reply(api::start_chat(core, p.session_id))
        }
        MethodName::StartChatSession => {
            let p: wire::StartChatSessionParams = decode(method, params)?;
            reply(api::start_chat_session(core, p.session_id))
        }
        MethodName::UpdateChatModel => {
            let p: wire::UpdateChatModelParams = decode(method, params)?;
            reply(api::update_chat_selection(core, &p.session_id, &p.harness.into(), p.model.as_deref(), p.effort.as_deref(), p.account.as_deref(), p.speed.as_deref()))
        }
        MethodName::CarrySessionHandoff => {
            let p: wire::CarrySessionHandoffParams = decode(method, params)?;
            reply(api::carry_session_handoff(core, &p.target_session_id, &p.source_session_id))
        }
        MethodName::PrepareTurn => {
            let p: wire::PrepareTurnParams = decode(method, params)?;
            reply(api::prepare_turn(core, p.session_id, p.text))
        }
        MethodName::RecordClientLatency => {
            let p: wire::RecordClientLatencyParams = decode(method, params)?;
            reply(api::record_client_latency(core, &p))
        }
        MethodName::SendTurn => {
            let p: wire::SendTurnParams = decode(method, params)?;
            reply(api::send_turn(core, p.session_id, p.text))
        }
        MethodName::SubmitInput => {
            let p: wire::SubmitInputParams = decode(method, params)?;
            reply(api::submit_input_with_preference(core, p.session_id, p.text, p.attachments.unwrap_or_default(), p.active_turn_input))
        }
        MethodName::VoiceCapabilities => { let p: wire::VoiceCapabilitiesParams = decode(method, params)?; reply(api::voice_capabilities(core, p)) }
        MethodName::VoiceStart => { let p: wire::VoiceStartParams = decode(method, params)?; reply(api::voice_start(core, p)) }
        MethodName::VoiceAppend => { let p: wire::VoiceAppendParams = decode(method, params)?; reply(api::voice_append(core, p)) }
        MethodName::VoiceStop => { let p: wire::VoiceStopParams = decode(method, params)?; reply(api::voice_stop(core, p)) }
        MethodName::VoiceCancel => { let p: wire::VoiceCancelParams = decode(method, params)?; reply(api::voice_cancel(core, p)) }
        MethodName::VoiceLocalStatus => reply(api::voice_local_status(core)),
        MethodName::VoiceLocalSetup => { let p: wire::VoiceLocalSetupParams = decode(method, params)?; reply(api::voice_local_setup(core, p)) }
        MethodName::VoiceLocalRemove => { let p: wire::VoiceLocalRemoveParams = decode(method, params)?; reply(api::voice_local_remove(core, p)) }
        MethodName::DispatchAgentShortcut => {
            let p: wire::DispatchAgentShortcutParams = decode(method, params)?;
            reply(api::dispatch_agent_shortcut(
                core,
                p.session_id,
                p.token,
                p.objective,
            ))
        }
        MethodName::CompactSession => {
            let p: wire::CompactSessionParams = decode(method, params)?;
            reply(api::compact_session(core, &p.session_id))
        }
        MethodName::SearchSessionEntries => {
            let p: wire::SearchSessionEntriesParams = decode(method, params)?;
            reply(api::search_session_entries(
                core,
                &p.session_id,
                &p.query,
                p.limit,
                p.offset,
            ))
        }
        MethodName::SearchChats => {
            let p: wire::SearchChatsParams = decode(method, params)?;
            reply(api::search_chats(core, &p))
        }
        MethodName::ExportSessionTranscript => {
            let p: wire::ExportSessionTranscriptParams = decode(method, params)?;
            reply(api::export_session_transcript(
                core,
                &p.session_id,
                p.scope,
                p.include_hidden,
                p.destination_path.as_deref(),
            ))
        }
        MethodName::SaveMemoryRecord => {
            let p: wire::SaveMemoryRecordParams = decode(method, params)?;
            reply(api::save_memory_record(
                core,
                &p.body,
                p.kind.as_deref(),
                p.session_id.as_deref(),
            ))
        }
        MethodName::ListMemoryRecords => {
            let p: wire::ListMemoryRecordsParams = decode(method, params)?;
            reply(api::list_memory_records(
                core,
                &p.scope_key,
                p.layer.as_deref(),
                p.status.as_deref(),
                p.cursor.as_deref(),
                p.limit,
            ))
        }
        MethodName::DeleteMemoryRecord => {
            let p: wire::DeleteMemoryRecordParams = decode(method, params)?;
            reply(api::delete_memory_record(core, &p.record_id))
        }
        MethodName::GetMemoryCapabilities => reply(api::get_memory_capabilities(core)),
        MethodName::SupersedeMemoryRecord => {
            let p: wire::SupersedeMemoryRecordParams = decode(method, params)?;
            reply(api::supersede_memory_record(
                core,
                &p.record_id,
                &p.body,
                p.kind.as_deref(),
            ))
        }
        MethodName::ApproveMemoryRecord => {
            let p: wire::ApproveMemoryRecordParams = decode(method, params)?;
            reply(api::approve_memory_record(core, &p.record_id))
        }
        MethodName::RejectMemoryRecord => {
            let p: wire::RejectMemoryRecordParams = decode(method, params)?;
            reply(api::reject_memory_record(core, &p.record_id))
        }
        MethodName::ReviewMemoryRecords => {
            let p: wire::ReviewMemoryRecordsParams = decode(method, params)?;
            reply(api::review_memory_records(core, &p.scope_key, &p.approve, &p.reject))
        }
        MethodName::GetExtractionSettings => reply(api::get_extraction_settings(core)),
        MethodName::GetMemoryInjection => reply(api::get_memory_injection(core)),
        MethodName::SetMemoryInjection => {
            let p: wire::SetMemoryInjectionParams = decode(method, params)?;
            reply(api::set_memory_injection(core, p.enabled))
        }
        MethodName::GetPacketAudit => {
            let p: wire::GetPacketAuditParams = decode(method, params)?;
            reply(api::get_packet_audit(core, &p.session_id))
        }
        MethodName::ListMemoryRecordsAsOf => {
            let p: wire::ListMemoryRecordsAsOfParams = decode(method, params)?;
            reply(api::list_memory_records_as_of(core, &p.scope_key, &p.at))
        }
        MethodName::GetRecallStats => reply(api::get_recall_stats(core)),
        MethodName::GetActivityLog => reply(api::get_activity_log(core)),
        MethodName::GetInsights => {
            let p: wire::GetInsightsParams = decode(method, params)?;
            reply(api::get_memory_insights(core, &p))
        }
        MethodName::GetConsolidationSettings => reply(api::get_consolidation_settings(core)),
        MethodName::UpdateConsolidationSettings => {
            let p: wire::UpdateConsolidationSettingsParams = decode(method, params)?;
            // `harness` and `model` are deprecated mirrors; the memory model
            // is set with memory/set_memory_model.
            reply(api::update_consolidation_settings(
                core,
                &p.mode,
                p.max_records,
                p.allow_removal,
                p.debounce_seconds,
                p.dream_hour,
            ))
        }
        MethodName::UpdateExtractionSettings => {
            let p: wire::UpdateExtractionSettingsParams = decode(method, params)?;
            reply(api::update_extraction_settings(core, &p.mode))
        }
        MethodName::GetRetentionSettings => reply(api::get_retention_settings(core)),
        MethodName::SetRetentionSettings => {
            let p: wire::SetRetentionSettingsParams = decode(method, params)?;
            reply(api::set_retention_settings(
                core,
                p.proposal_ttl_days,
                p.retire_unused_after_days,
                p.max_proposals,
            ))
        }
        MethodName::RestoreMemoryRecord => {
            let p: wire::RestoreMemoryRecordParams = decode(method, params)?;
            reply(api::restore_memory_record(core, &p.record_id))
        }
        MethodName::StartDream => reply(api::start_dream(core)),
        MethodName::ListTasteRules => {
            let p: wire::ListTasteRulesParams = decode(method, params)?;
            reply(api::list_taste_rules(core, p.status.as_deref()))
        }
        MethodName::GetTasteEvidence => {
            let p: wire::GetTasteEvidenceParams = decode(method, params)?;
            reply(api::get_taste_evidence(core, &p.record_id))
        }
        MethodName::AddTasteRule => {
            let p: wire::AddTasteRuleParams = decode(method, params)?;
            reply(api::add_taste_rule(core, &p))
        }
        MethodName::SetTasteRuleState => {
            let p: wire::SetTasteRuleStateParams = decode(method, params)?;
            reply(api::set_taste_rule_state(core, &p))
        }
        MethodName::ExportTasteRules => {
            let p: wire::ExportTasteRulesParams = decode(method, params)?;
            reply(api::export_taste_rules(core, &p))
        }
        MethodName::ListPermissionSuggestions => reply(api::list_permission_suggestions(core)),
        MethodName::DismissPermissionSuggestion => {
            let p: wire::DismissPermissionSuggestionParams = decode(method, params)?;
            reply(api::dismiss_permission_suggestion(core, &p.key))
        }
        MethodName::ImportTasteRules => {
            let p: wire::ImportTasteRulesParams = decode(method, params)?;
            reply(api::import_taste_rules(core, &p))
        }
        MethodName::GetDreamReport => {
            let p: wire::GetDreamReportParams = decode(method, params)?;
            reply(api::get_dream_report(core, &p.run_id))
        }
        MethodName::UndoDreamOperation => {
            let p: wire::UndoDreamOperationParams = decode(method, params)?;
            reply(api::undo_dream_operation(core, &p.run_id, p.op_index))
        }
        MethodName::UndoDream => {
            let p: wire::UndoDreamParams = decode(method, params)?;
            reply(api::undo_dream(core, &p.run_id))
        }
        MethodName::GetMemoryModel => reply(api::get_memory_model(core)),
        MethodName::SetMemoryModel => {
            let p: wire::SetMemoryModelParams = decode(method, params)?;
            reply(api::set_memory_model(core, p.harness.as_deref(), p.model.as_deref()))
        }
        MethodName::RetryWorkerTask => {
            let p: wire::RetryWorkerTaskParams = decode(method, params)?;
            reply(api::retry_worker_task(core, &p.child_session_id))
        }
        MethodName::InterruptTurn => {
            let p: wire::InterruptTurnParams = decode(method, params)?;
            reply(api::interrupt_turn(core, &p.session_id))
        }
        MethodName::RefreshAccountUsage => reply(api::refresh_account_usage(core)),
        MethodName::StopSession => {
            let p: wire::StopSessionParams = decode(method, params)?;
            reply(api::stop_session(core, p.session_id))
        }

        MethodName::ListAttention => {
            let p: wire::ListAttentionParams = decode(method, params)?;
            reply(api::list_attention(core, &p))
        }
        MethodName::DeliverQueuedInput => {
            let p: wire::DeliverQueuedInputParams = decode(method, params)?;
            reply(api::deliver_queued_input(core, &p))
        }
        MethodName::MarkAttentionSeen => {
            let p: wire::MarkAttentionSeenParams = decode(method, params)?;
            reply(api::mark_attention_seen(core, &p))
        }
        MethodName::MarkAttentionUnread => {
            let p: wire::MarkAttentionUnreadParams = decode(method, params)?;
            reply(api::mark_attention_unread(core, &p))
        }
        MethodName::UnreadSummary => reply(api::unread_summary(core)),
        MethodName::Wait => {
            // Long-lived: it holds this connection, never the database.
            let p: wire::WaitParams = decode(method, params)?;
            reply(api::wait_session(core, &p))
        }
        MethodName::Post => {
            let p: wire::PostParams = decode(method, params)?;
            reply(api::post_attention(core, &p))
        }
        MethodName::ReportPresence => {
            let p: wire::ReportPresenceParams = decode(method, params)?;
            reply(api::report_presence(core, &p))
        }
        MethodName::ResolveApproval => {
            let p: wire::ResolveApprovalParams = decode(method, params)?;
            reply(api::resolve_approval(
                core,
                &p.session_id,
                p.event_id,
                &unit_variant_wire_value(&p.decision),
                p.option_id.as_deref(),
            ))
        }
        MethodName::ResolveQuestion => {
            let p: wire::ResolveQuestionParams = decode(method, params)?;
            reply(api::resolve_question(
                core,
                &p.session_id,
                p.event_id,
                &unit_variant_wire_value(&p.action),
                p.answers,
            ))
        }

        MethodName::StartProviderLogin => {
            let p: wire::StartProviderLoginParams = decode(method, params)?;
            reply(api::start_provider_login(core, &p.provider, p.account.as_deref(), p.method.as_deref()))
        }
        MethodName::CancelProviderLogin => {
            let p: wire::CancelProviderLoginParams = decode(method, params)?;
            reply(api::cancel_provider_login(core, &p.provider, p.account.as_deref()))
        }

        MethodName::CreateTerminal => {
            let p: wire::CreateTerminalParams = decode(method, params)?;
            reply(api::create_terminal(core, &p))
        }
        MethodName::GetTerminalSnapshot => {
            let p: wire::GetTerminalSnapshotParams = decode(method, params)?;
            reply(api::get_terminal_snapshot(core, &p.workspace_id, &p.terminal_id))
        }
        MethodName::GetTerminalWorkspace => {
            let p: wire::GetTerminalWorkspaceParams = decode(method, params)?;
            reply(api::get_terminal_workspace(core, &p.workspace_id))
        }
        MethodName::SaveTerminalWorkspace => {
            let p: wire::SaveTerminalWorkspaceParams = decode(method, params)?;
            reply(api::save_terminal_workspace(core, &p.workspace_id, p.layout))
        }
        MethodName::RenameTerminal => {
            let p: wire::RenameTerminalParams = decode(method, params)?;
            reply(api::rename_terminal(core, &p.workspace_id, &p.terminal_id, &p.title))
        }
        MethodName::OpenTerminal => {
            let p: wire::OpenTerminalParams = decode(method, params)?;
            reply(api::open_terminal(core, &p.workspace_id, &p.terminal_id))
        }
        MethodName::WriteTerminal => {
            let p: wire::WriteTerminalParams = decode(method, params)?;
            reply(if p.binary {
                api::write_terminal_binary(core, &p.workspace_id, &p.terminal_id, &p.data)
            } else {
                api::write_terminal(core, &p.workspace_id, &p.terminal_id, &p.data)
            })
        }
        MethodName::ResizeTerminal => {
            let p: wire::ResizeTerminalParams = decode(method, params)?;
            reply(api::resize_terminal(core, &p.workspace_id, &p.terminal_id, p.rows, p.cols))
        }
        MethodName::CloseTerminal => {
            let p: wire::CloseTerminalParams = decode(method, params)?;
            reply(api::close_terminal(core, &p.workspace_id, &p.terminal_id))
        }
        MethodName::ListTerminals => {
            let p: wire::ListTerminalsParams = decode(method, params)?;
            reply(Ok(wire::ListTerminalsResult {
                terminal_ids: api::list_terminals(core, &p.workspace_id),
            }))
        }

        MethodName::ListSlashCommands => {
            let p: wire::ListSlashCommandsParams = decode(method, params)?;
            reply(api::list_slash_commands(core, p.session_id.as_deref()))
        }
        MethodName::ResolveSlashCommand => {
            let p: wire::ResolveSlashCommandParams = decode(method, params)?;
            reply(api::resolve_slash_command(core, &p.text, &p.session_id))
        }

        MethodName::CreateCompletionPlan => {
            let p: wire::CreateCompletionPlanParams = decode(method, params)?;
            reply(api::create_completion_plan(
                core,
                &p.session_id,
                p.acceptance_criteria,
                p.changed_paths,
                p.repository_commands,
                p.markdown_projection,
                p.markdown_committed,
            ))
        }
        MethodName::ReverifySuperseded => {
            let p: wire::ReverifySupersededParams = decode(method, params)?;
            reply(api::reverify_superseded(core, &p.attempt_id))
        }
        MethodName::RecordCompletionCheck => {
            let p: wire::RecordCompletionCheckParams = decode(method, params)?;
            let run = into_core(method, &p.run)?;
            reply(api::record_completion_check(core, &p.attempt_id, &run))
        }
        MethodName::WaiveCompletion => {
            let p: wire::WaiveCompletionParams = decode(method, params)?;
            reply(api::waive_completion(core, &p.attempt_id, &p.check_ids, &p.reason))
        }
        MethodName::RegisterVerifierManifest => {
            let p: wire::RegisterVerifierManifestParams = decode(method, params)?;
            let manifest = into_core(method, &p.manifest)?;
            reply(api::register_verifier_manifest(core, &p.source, &manifest))
        }
        MethodName::WorkspaceBaseDivergence => {
            let p: wire::WorkspaceBaseDivergenceParams = decode(method, params)?;
            reply(api::workspace_base_divergence(core, &p.session_id, p.fetch))
        }
        MethodName::SessionCheckoutDivergence => {
            let p: wire::SessionCheckoutDivergenceParams = decode(method, params)?;
            reply(api::session_checkout_divergence(core, &p.session_id))
        }
        MethodName::RefreshWorkspaceBase => {
            let p: wire::RefreshWorkspaceBaseParams = decode(method, params)?;
            reply(api::refresh_workspace_base(core, &p.session_id))
        }
        MethodName::PendingWorkerAdoptions => {
            let p: wire::PendingWorkerAdoptionsParams = decode(method, params)?;
            reply(api::pending_worker_adoptions(core, &p.session_id))
        }
        MethodName::AdoptWorkerWorktree => {
            let p: wire::AdoptWorkerWorktreeParams = decode(method, params)?;
            reply(api::adopt_worker_worktree(core, &p.session_id))
        }
        MethodName::DiscardWorkerWorktree => {
            let p: wire::DiscardWorkerWorktreeParams = decode(method, params)?;
            reply(api::discard_worker_worktree(core, &p.session_id, &p.reason))
        }
        MethodName::ListWorktrees => reply(api::list_worktrees(core)),
        MethodName::WorktreeUsageReport => reply(api::worktree_usage(core)),
        MethodName::ReclaimWorktree => {
            let p: wire::ReclaimWorktreeParams = decode(method, params)?;
            reply(api::reclaim_worktree(core, &p.worktree_id, p.force))
        }
        MethodName::SweepWorktrees => reply(api::sweep_worktrees(core)),
        MethodName::StorageOverview => reply(api::storage_overview(core)),
        MethodName::ScanDirectory => {
            let p: wire::ScanDirectoryParams = decode(method, params)?;
            reply(api::scan_directory(core, &p))
        }
        MethodName::DeletePaths => {
            let p: wire::DeletePathsParams = decode(method, params)?;
            reply(api::delete_paths(core, &p))
        }
        MethodName::EmptyTrash => reply(api::empty_trash(core)),
        MethodName::ListNotes => {
            let p: wire::ListNotesParams = decode(method, params)?;
            reply(api::list_notes(core, &p))
        }
        MethodName::ReadPage => {
            let p: wire::ReadPageParams = decode(method, params)?;
            reply(api::read_page(core, &p))
        }
        MethodName::CaptureNote => {
            let p: wire::CaptureNoteParams = decode(method, params)?;
            reply(api::capture_note(core, &p))
        }
        MethodName::CreatePage => {
            let p: wire::CreatePageParams = decode(method, params)?;
            reply(api::create_page(core, &p))
        }
        MethodName::EditPage => {
            let p: wire::EditPageParams = decode(method, params)?;
            reply(api::edit_page(core, &p))
        }
        MethodName::UpdateNote => {
            let p: wire::UpdateNoteParams = decode(method, params)?;
            reply(api::update_note(core, &p))
        }
        MethodName::DeleteNote => {
            let p: wire::DeleteNoteParams = decode(method, params)?;
            reply(api::delete_note(core, &p))
        }
        MethodName::CreateDatabase => {
            let p: wire::CreateDatabaseParams = decode(method, params)?;
            reply(api::create_database(core, &p))
        }
        MethodName::UpdateSchema => {
            let p: wire::UpdateSchemaParams = decode(method, params)?;
            reply(api::update_schema(core, &p))
        }
        MethodName::SaveView => {
            let p: wire::SaveViewParams = decode(method, params)?;
            reply(api::save_view(core, &p))
        }
        MethodName::DeleteView => {
            let p: wire::DeleteViewParams = decode(method, params)?;
            reply(api::delete_view(core, &p))
        }
        MethodName::QueryDatabase => {
            let p: wire::QueryDatabaseParams = decode(method, params)?;
            reply(api::query_database(core, &p))
        }
        MethodName::StructureNote => {
            let p: wire::StructureNoteParams = decode(method, params)?;
            reply(api::structure_note(core, &p))
        }
        MethodName::ExtractTasks => {
            let p: wire::ExtractTasksParams = decode(method, params)?;
            reply(api::extract_tasks(core, &p))
        }
        MethodName::SplitItem => {
            let p: wire::SplitItemParams = decode(method, params)?;
            reply(api::split_item(core, &p))
        }
        MethodName::PageHistory => {
            let p: wire::PageHistoryParams = decode(method, params)?;
            reply(api::page_history(core, &p))
        }
        MethodName::ReadVersion => {
            let p: wire::ReadVersionParams = decode(method, params)?;
            reply(api::read_version(core, &p))
        }
        MethodName::RestoreVersion => {
            let p: wire::RestoreVersionParams = decode(method, params)?;
            reply(api::restore_version(core, &p))
        }
        MethodName::PutAssetPart => {
            let p: wire::PutAssetPartParams = decode(method, params)?;
            reply(api::put_asset_part(core, &p))
        }
        MethodName::FinishAsset => {
            let p: wire::FinishAssetParams = decode(method, params)?;
            reply(api::finish_asset(core, &p))
        }
        MethodName::ReadAsset => {
            let p: wire::ReadAssetParams = decode(method, params)?;
            reply(api::read_asset(core, &p))
        }
        MethodName::SaveNotesSettings => {
            let p: wire::SaveNotesSettingsParams = decode(method, params)?;
            reply(api::save_notes_settings(core, &p))
        }
        MethodName::GetNotesSettings => reply(api::get_notes_settings(core)),
        MethodName::ArchiveChat => {
            let p: wire::ArchiveChatParams = decode(method, params)?;
            reply(api::archive_chat(core, &p.session_id))
        }
        MethodName::ListArchivedChats => {
            let p: wire::ListArchivedChatsParams = decode(method, params)?;
            reply(api::list_archived_chats(core, &p))
        }
        MethodName::GetWorkerSettings => {
            let p: wire::GetWorkerSettingsParams = decode(method, params)?;
            reply(api::get_worker_settings(core, &p.workspace_id))
        }
        MethodName::SaveWorkerSettings => {
            let p: wire::SaveWorkerSettingsParams = decode(method, params)?;
            reply(api::save_worker_settings(core, &p.workspace_id, &p.settings))
        }
        MethodName::GetChatDefaults => { let p:wire::GetChatDefaultsParams=decode(method,params)?; reply(api::get_chat_defaults(core,p.project_id.as_deref())) },
        MethodName::SaveChatDefaults => { let p:wire::SaveChatDefaultsParams=decode(method,params)?; reply(api::save_chat_defaults(core,&p)) },
        MethodName::AccountStatus => reply(api::account_status(core)),
        MethodName::BeginAccountSignIn => reply(api::begin_account_sign_in(core)),
        MethodName::CancelAccountSignIn => reply(api::cancel_account_sign_in(core)),
        MethodName::SignOutAccount => reply(api::sign_out_account(core)),
        MethodName::SyncStatus => reply(api::sync_status(core)),
        MethodName::SetSyncCollection => { let p:wire::SetSyncCollectionParams=decode(method,params)?; reply(api::set_sync_collection(core,&p)) },
        MethodName::RunSyncNow => reply(api::run_sync_now(core)),
        MethodName::AcknowledgeManagedNotice => reply(api::acknowledge_managed_notice(core)),
        MethodName::ListSyncDevices => reply(api::list_sync_devices(core)),
        MethodName::RevokeSyncDevice => { let p:wire::RevokeSyncDeviceParams=decode(method,params)?; reply(api::revoke_sync_device(core,&p)) },
        MethodName::DeleteCloudData => reply(api::delete_cloud_data(core)),
        MethodName::ListCloudOwners => reply(api::list_cloud_owners(core)),
        MethodName::LeaveCloudOwner => { let p:wire::LeaveCloudOwnerParams=decode(method,params)?; reply(api::leave_cloud_owner(core,&p)) },
        MethodName::ShareTasteRule => { let p:wire::ShareTasteRuleParams=decode(method,params)?; reply(api::share_taste_rule(core,&p)) },
        MethodName::ListCompanions => reply(api::list_companions(core)),
        MethodName::BeginCompanionPairing => reply(api::begin_companion_pairing(core)),
        MethodName::RemoveCompanion => { let p:wire::RemoveCompanionParams=decode(method,params)?; reply(api::remove_companion(core,&p)) },
        MethodName::SaveCompanionSettings => { let p:wire::SaveCompanionSettingsParams=decode(method,params)?; reply(api::save_companion_settings(core,&p)) },
        MethodName::SendCompanionTest => reply(api::send_companion_test(core)),
        MethodName::GetAppPreferences => reply(api::get_app_preferences(core)),
        MethodName::SaveAppPreferences => { let p:wire::SaveAppPreferencesParams=decode(method,params)?; reply(api::save_app_preferences(core,&p)) },
        MethodName::ResolveChatSettings => { let p:wire::ResolveChatSettingsParams=decode(method,params)?; reply(api::resolve_chat_settings(core,&p)) },
        MethodName::CreateConfiguredChat => { let p:wire::CreateConfiguredChatParams=decode(method,params)?; reply(api::create_configured_chat(core,&p)) },
        MethodName::CreateConfiguredChatSession => {
            let p: wire::CreateConfiguredChatSessionParams = decode(method, params)?;
            reply(api::create_configured_chat_session(core, &p.into()))
        }
        MethodName::GetChatSettings => { let p:wire::GetChatSettingsParams=decode(method,params)?; reply(api::get_chat_settings(core,&p.session_id)) },
        MethodName::UpdateChatOptions => { let p:wire::UpdateChatOptionsParams=decode(method,params)?; reply(api::update_chat_options(core,&p)) },
        MethodName::GetChatTools => { let p:wire::GetChatToolsParams=decode(method,params)?; reply(api::get_chat_tools(core,&p)) },
        MethodName::UpdateChatTools => { let p:wire::UpdateChatToolsParams=decode(method,params)?; reply(api::update_chat_tools(core,&p)) },
        MethodName::GetLimitRecoverySettings => reply(api::get_limit_recovery_settings(core)),
        MethodName::SaveLimitRecoverySettings => {
            let p: wire::SaveLimitRecoverySettingsParams = decode(method, params)?;
            reply(api::save_limit_recovery_settings(core, &p.settings))
        }
        MethodName::LimitRecoveryStatus => {
            let p: wire::LimitRecoveryStatusParams = decode(method, params)?;
            reply(api::limit_recovery_status(core, &p.session_id))
        }
        MethodName::CancelLimitRecovery => {
            let p: wire::CancelLimitRecoveryParams = decode(method, params)?;
            reply(api::cancel_limit_recovery(core, &p.session_id))
        }
        MethodName::ResumeLimitRecovery => {
            let p: wire::ResumeLimitRecoveryParams = decode(method, params)?;
            reply(api::resume_limit_recovery(core, &p.session_id))
        }
        MethodName::GetReviewerSettings => reply(api::get_reviewer_settings(core)),
        MethodName::SaveReviewerSettings => {
            let p: wire::SaveReviewerSettingsParams = decode(method, params)?;
            reply(api::save_reviewer_settings(core, &p.settings))
        }
        MethodName::GetChatSearchSettings => reply(api::get_chat_search_settings(core)),
        MethodName::SaveChatSearchSettings => {
            let p: wire::SaveChatSearchSettingsParams = decode(method, params)?;
            reply(api::save_chat_search_settings(core, &p))
        }
        MethodName::GetDelegationNotifySettings => {
            let p: wire::GetDelegationNotifySettingsParams = decode(method, params)?;
            reply(api::get_delegation_notify_settings(core, &p))
        }
        MethodName::SaveDelegationNotifySettings => {
            let p: wire::SaveDelegationNotifySettingsParams = decode(method, params)?;
            reply(api::save_delegation_notify_settings(core, &p))
        }
        MethodName::GetEarlyCompactionSettings => {
            let p: wire::GetEarlyCompactionSettingsParams = decode(method, params)?;
            reply(api::get_early_compaction_settings(core, &p))
        }
        MethodName::SaveEarlyCompactionSettings => {
            let p: wire::SaveEarlyCompactionSettingsParams = decode(method, params)?;
            reply(api::save_early_compaction_settings(core, &p))
        }
        MethodName::GetAttributionSettings => reply(api::get_attribution_settings(core)),
        MethodName::SaveAttributionSettings => {
            let p: wire::SaveAttributionSettingsParams = decode(method, params)?;
            reply(api::save_attribution_settings(core, &p))
        }
        MethodName::UnarchiveChat => {
            let p: wire::UnarchiveChatParams = decode(method, params)?;
            reply(api::unarchive_chat(core, &p.session_id))
        }
        MethodName::UsageSummary => {
            let p: wire::SummaryParams = decode(method, params)?;
            let request = into_core(method, &p)?;
            reply(api::usage_summary(core, &request))
        }
        MethodName::UsageInsights => {
            let p: wire::InsightsParams = decode(method, params)?;
            reply(api::usage_insights(core, &p))
        }
        MethodName::UsageRecordPresence => {
            let p: wire::RecordPresenceParams = decode(method, params)?;
            reply(api::usage_record_presence(core, &p))
        }
        MethodName::UsageScreenTime => {
            let p: wire::ScreenTimeParams = decode(method, params)?;
            reply(api::usage_screen_time(core, &p))
        }
        MethodName::ListUsagePriceOverrides => reply(api::list_usage_price_overrides(core)),
        MethodName::SetUsagePriceOverride => {
            let p: wire::SetPriceOverrideParams = decode(method, params)?;
            reply(api::set_usage_price_override(
                core,
                &p.model,
                p.input_microusd_per_mtok,
                p.output_microusd_per_mtok,
                p.cache_read_microusd_per_mtok,
                p.cache_write_microusd_per_mtok,
            ))
        }
        MethodName::ClearUsagePriceOverride => {
            let p: wire::ClearPriceOverrideParams = decode(method, params)?;
            reply(api::clear_usage_price_override(core, &p.model))
        }
        MethodName::RefreshUsageRates => reply(api::refresh_usage_rates(core)),
        MethodName::ListHistorySources => reply(api::list_usage_history_sources(core)),
        MethodName::ScanHistory => {
            let p: wire::ScanHistoryParams = decode(method, params)?;
            reply(api::scan_usage_history(
                core,
                p.max_records.map(|max| usize::try_from(max).unwrap_or(usize::MAX)),
                p.source_ids.as_deref(),
            ))
        }
        MethodName::GetMeterSnapshot => reply(Ok(api::meter_snapshot())),
        MethodName::RefreshMeter => reply(api::refresh_meter(core)),
        MethodName::SaveOpencodeUsageSession => {
            let p: wire::SaveOpencodeUsageSessionParams = decode(method, params)?;
            reply(api::save_opencode_usage_session(core, &p.cookie, &p.workspace))
        }
        MethodName::GetProviderUsageOverviews => reply(api::get_provider_usage_overviews(core)),
        MethodName::RefreshProviderUsageOverviews => reply(api::refresh_provider_usage_overviews(core)),
        MethodName::RefreshProviderUsageOverviewsInteractive => reply(api::refresh_provider_usage_overviews_interactive(core)),
        MethodName::RedeemProviderUsageReset => {
            let p: wire::RedeemProviderUsageResetParams = decode(method, params)?;
            reply(api::redeem_provider_usage_reset(core, &p))
        }
        MethodName::GetUsageOverview => reply(api::get_usage_overview(core)),
        MethodName::RefreshUsageOverview => reply(api::refresh_usage_overview(core)),
        MethodName::GetMenuBarSettings => reply(api::get_menu_bar_settings(core)),
        MethodName::SaveMenuBarSettings => {
            let p: wire::SaveMenuBarSettingsParams = decode(method, params)?;
            reply(api::save_menu_bar_settings(core, &p.settings))
        }
        MethodName::VerifierCandidates => {
            let p: wire::VerifierCandidatesParams = decode(method, params)?;
            reply(api::verifier_candidates(core, &p.change_labels, p.available_capabilities))
        }

        MethodName::GetRouterPreferences => {
            let p: wire::GetRouterPreferencesParams = decode(method, params)?;
            reply(api::get_router_preferences(core, &p.workspace_id))
        }
        MethodName::UpdateRouterPreferences => {
            let p: wire::UpdateRouterPreferencesParams = decode(method, params)?;
            let preferences = into_core(method, &p.preferences)?;
            reply(api::update_router_preferences(core, &p.workspace_id, &preferences))
        }
        MethodName::RollbackRoutingPolicy => {
            let p: wire::RollbackRoutingPolicyParams = decode(method, params)?;
            reply(api::rollback_routing_policy(
                core,
                &p.workspace_id,
                p.target_version,
                &p.explanation,
            ))
        }

        MethodName::GetRoutingEvaluations => {
            let p: wire::GetRoutingEvaluationsParams = decode(method, params)?;
            reply(api::get_routing_evaluations(core, &p.workspace_id))
        }
        MethodName::GetEvaluationSettings => {
            let p: wire::GetEvaluationSettingsParams = decode(method, params)?;
            reply(api::get_evaluation_settings(core, &p.workspace_id))
        }
        MethodName::UpdateEvaluationSettings => {
            let p: wire::UpdateEvaluationSettingsParams = decode(method, params)?;
            reply(api::update_evaluation_settings(
                core,
                &p.workspace_id,
                &p.mode,
                p.harness.as_deref(),
                p.model.as_deref(),
            ))
        }

        MethodName::GetModelSetup => reply(api::get_model_setup(core)),
        MethodName::RecommendedModelProfiles => reply(api::recommended_model_profiles(core)),
        MethodName::SaveModelProfiles => {
            let p: wire::SaveModelProfilesParams = decode(method, params)?;
            let profiles: Vec<_> = into_core(method, &p.profiles)?;
            reply(api::save_model_profiles(core, &profiles))
        }
        MethodName::ResetModelProfiles => reply(api::reset_model_profiles(core)),

        MethodName::GetSuggestionSettings => reply(api::get_suggestion_settings(core)),
        MethodName::SaveSuggestionSettings => {
            let p: wire::SaveSuggestionSettingsParams = decode(method, params)?;
            reply(api::save_suggestion_settings(core, &p))
        }
        MethodName::SuggestCompletion => {
            let p: wire::SuggestCompletionParams = decode(method, params)?;
            reply(api::suggest_completion(core, &p))
        }

        MethodName::GetEverywhereSettings => reply(api::get_everywhere_settings(core)),
        MethodName::SaveEverywhereSettings => {
            let p: wire::SaveEverywhereSettingsParams = decode(method, params)?;
            reply(api::save_everywhere_settings(core, &p))
        }
        MethodName::EverywhereComplete => {
            let p: wire::EverywhereCompleteParams = decode(method, params)?;
            reply(api::everywhere_complete(core, &p))
        }
        MethodName::EverywhereAsk => {
            let p: wire::EverywhereAskParams = decode(method, params)?;
            reply(api::everywhere_ask(core, &p))
        }
        MethodName::RecordEverywhereActivity => {
            let p: wire::RecordEverywhereActivityParams = decode(method, params)?;
            reply(api::record_everywhere_activity(core, &p))
        }
        MethodName::RecordEverywhereAssist => {
            let p: wire::RecordEverywhereAssistParams = decode(method, params)?;
            reply(api::record_everywhere_assist(core, &p))
        }
        MethodName::ListEverywhereSessions => {
            let p: wire::ListEverywhereSessionsParams = decode(method, params)?;
            reply(api::list_everywhere_sessions(core, &p))
        }
        MethodName::DeleteEverywhereHistory => {
            let p: wire::DeleteEverywhereHistoryParams = decode(method, params)?;
            reply(api::delete_everywhere_history(core, &p))
        }
        MethodName::GetEverywhereOverview => reply(api::get_everywhere_overview(core)),
        MethodName::ListEverywhereConnectors => {
            let p: wire::ListEverywhereConnectorsParams = decode(method, params)?;
            reply(api::list_everywhere_connectors(core, &p))
        }

        MethodName::GetConfigState => reply(api::get_config_state(core)),
        MethodName::SaveHarnessConfig => {
            let p: wire::SaveHarnessConfigParams = decode(method, params)?;
            reply(api::save_harness_config(core, into_core(method, &p.config)?))
        }
        MethodName::ResetHarnessConfig => {
            let p: wire::ResetHarnessConfigParams = decode(method, params)?;
            reply(api::reset_harness_config(core, &p.id))
        }
        MethodName::RefreshOpencodeCatalog => {
            let p: wire::RefreshOpencodeCatalogParams = decode(method, params)?;
            reply(api::refresh_opencode_catalog(core, p.directory))
        }
        MethodName::SetOpencodeProviderApiKey => {
            let p: wire::SetOpencodeProviderApiKeyParams = decode(method, params)?;
            reply(api::set_opencode_provider_api_key(core, &p.provider_id, &p.api_key, p.directory, p.account))
        }
        MethodName::SetAccountApiKey => {
            let p: wire::SetAccountApiKeyParams = decode(method, params)?;
            reply(api::set_account_api_key(core, &p.harness, &p.account, &p.api_key))
        }
        MethodName::GetSharedCapabilities => {
            let p: wire::GetSharedCapabilitiesParams = decode(method, params)?;
            reply(api::get_shared_capabilities(core, &p.harness))
        }
        MethodName::AdoptSharedCapability => {
            let p: wire::AdoptSharedCapabilityParams = decode(method, params)?;
            reply(api::adopt_shared_capability(core, &p.harness, &p.account, p.kind, &p.name))
        }
        MethodName::RemoveOpencodeProviderAuth => {
            let p: wire::RemoveOpencodeProviderAuthParams = decode(method, params)?;
            reply(api::remove_opencode_provider_auth(core, &p.provider_id, p.directory))
        }
        MethodName::SaveAgentConfig => {
            let p: wire::SaveAgentConfigParams = decode(method, params)?;
            reply(api::save_agent_config(core, into_core(method, &p.agent)?))
        }
        MethodName::DeleteAgentConfig => {
            let p: wire::DeleteAgentConfigParams = decode(method, params)?;
            reply(api::delete_agent_config(core, &p.id))
        }
        MethodName::SetDefaultAgent => {
            let p: wire::SetDefaultAgentParams = decode(method, params)?;
            reply(api::set_default_agent(core, &p.id))
        }
        MethodName::ResetAllConfig => reply(api::reset_all_config(core)),
        MethodName::SavePermissionPolicy => {
            let p: wire::SavePermissionPolicyParams = decode(method, params)?;
            reply(api::save_permission_policy(
                core,
                into_core(method, &p.policy)?,
            ))
        }
        MethodName::GetPromptStack => {
            let p: wire::GetPromptStackParams = decode(method, params)?;
            reply(api::get_prompt_stack(
                core,
                api::prompt_target(p.target),
                p.depth,
            ))
        }
        MethodName::SavePromptSection => {
            let p: wire::SavePromptSectionParams = decode(method, params)?;
            reply(api::save_prompt_section(
                core,
                api::prompt_target(p.target),
                &p.section_id,
                &p.text,
                p.depth,
            ))
        }
        MethodName::ResetPromptSection => {
            let p: wire::ResetPromptSectionParams = decode(method, params)?;
            reply(api::reset_prompt_section(
                core,
                api::prompt_target(p.target),
                &p.section_id,
                p.depth,
            ))
        }
        MethodName::RestorePromptRevision => {
            let p: wire::RestorePromptRevisionParams = decode(method, params)?;
            reply(api::restore_prompt_revision(
                core,
                api::prompt_target(p.target),
                &p.section_id,
                p.revision_id,
                p.depth,
            ))
        }
        MethodName::PreviewCompiledPrompt => {
            let p: wire::PreviewCompiledPromptParams = decode(method, params)?;
            reply(api::preview_compiled_prompt(
                core,
                api::prompt_target(p.target),
                p.depth,
            ))
        }

        MethodName::GetLearningState => {
            let p: wire::GetLearningStateParams = decode(method, params)?;
            reply(api::get_learning_state(core, &p.workspace_id))
        }
        MethodName::RunLearning => {
            let p: wire::RunLearningParams = decode(method, params)?;
            let kind = match p.trigger_kind {
                wire::LocalLearningTriggerKind::Manual => learning_job::LearningTriggerKind::Manual,
                wire::LocalLearningTriggerKind::InApp => learning_job::LearningTriggerKind::InApp,
            };
            reply(api::run_learning(core, kind, &p.workspace_id))
        }
        MethodName::CancelLearningRun => {
            let p: wire::CancelLearningRunParams = decode(method, params)?;
            reply(api::cancel_learning_run(core, &p.run_id))
        }
        MethodName::UpdateLearningSchedule => {
            let p: wire::UpdateLearningScheduleParams = decode(method, params)?;
            let schedule = into_core(method, &p.schedule)?;
            reply(api::update_learning_schedule(core, &schedule))
        }
        MethodName::RegisterLearningTrigger => {
            let p: wire::RegisterLearningTriggerParams = decode(method, params)?;
            reply(api::register_learning_trigger(
                core,
                external_trigger(p.kind),
                &p.registration_id,
                p.credential_ref.as_deref(),
                p.expires_at.as_deref(),
            ))
        }
        MethodName::GetLearningTriggerInstructions => {
            let p: wire::GetLearningTriggerInstructionsParams = decode(method, params)?;
            reply(api::get_learning_trigger_instructions(
                external_trigger(p.kind),
                &p.database_path,
                &p.registration_id,
            ))
        }
        MethodName::EnableLearningTrigger => {
            let p: wire::EnableLearningTriggerParams = decode(method, params)?;
            reply(api::enable_learning_trigger(core, external_trigger(p.kind), &p.registration_id))
        }
        MethodName::ApproveLearningRun => {
            let p: wire::ApproveLearningRunParams = decode(method, params)?;
            reply(api::approve_learning_run(core, &p.run_id))
        }

        MethodName::BrowserBridgeState => reply(api::browser_bridge_state(core)),
        MethodName::BrowserFrame => {
            let p: wire::BrowserFrameParams = decode(method, params)?;
            reply(api::browser_frame(core, p.after_revision))
        }
        MethodName::InstallBrowserNativeHost => reply(api::install_browser_native_host(core)),
        MethodName::BrowserAction => {
            let p: wire::BrowserActionParams = decode(method, params)?;
            reply(api::browser_action(core, into_core(method, &p.request)?))
        }
        MethodName::SetBrowserPermission => {
            let p: wire::SetBrowserPermissionParams = decode(method, params)?;
            reply(api::set_browser_permission(core, &unit_variant_wire_value(&p.permission)))
        }
        MethodName::ResolveBrowserApproval => {
            let p: wire::ResolveBrowserApprovalParams = decode(method, params)?;
            reply(api::resolve_browser_approval(core, &p.approval_id, p.allow))
        }
        MethodName::TakeoverBrowser => reply(api::takeover_browser(core)),
        MethodName::DetachBrowser => reply(api::detach_browser(core)),
        MethodName::RouteBrowser => {
            let p: wire::RouteBrowserParams = decode(method, params)?;
            encode(api::route_browser(into_core(method, &p.request)?))
        }
        MethodName::BrowserSkills => encode(api::browser_skills()),
        MethodName::RequestClone => {
            let p: wire::RequestCloneParams = decode(method, params)?;
            reply(api::request_clone(core, &p))
        }
        MethodName::CloneState => {
            let p: wire::CloneStateParams = decode(method, params)?;
            reply(api::clone_state(core, &p.session_id))
        }
        MethodName::TakeoverClone => {
            let p: wire::TakeoverCloneParams = decode(method, params)?;
            reply(api::takeover_clone(core, &p.session_id))
        }
        MethodName::HandBackClone => {
            let p: wire::HandBackCloneParams = decode(method, params)?;
            reply(api::hand_back_clone(core, &p.session_id))
        }
        MethodName::DestroyClone => {
            let p: wire::DestroyCloneParams = decode(method, params)?;
            reply(api::destroy_clone(core, &p.session_id))
        }
        MethodName::CloneInput => {
            let p: wire::CloneInputParams = decode(method, params)?;
            reply(api::clone_input(core, &p.session_id, &p.input))
        }
        MethodName::ResolveCloneRequest => {
            let p: wire::ResolveCloneRequestParams = decode(method, params)?;
            reply(api::resolve_clone_request(core, &p.session_id, p.allow, &p.request_id, p.sign_in_path, p.ttl_minutes, p.agent_vision, p.browser))
        }
        MethodName::ReadCloneSettings => reply(api::read_clone_settings(core)),
        MethodName::ListApiKeys => reply(api::list_api_keys(core)),
        MethodName::SaveApiKey => {
            let p: wire::SaveApiKeyParams = decode(method, params)?;
            reply(api::save_api_key(core, &p))
        }
        MethodName::ForgetApiKey => {
            let p: wire::ForgetApiKeyParams = decode(method, params)?;
            reply(api::forget_api_key(core, &p.reference))
        }
        MethodName::WriteCloneSettings => {
            let p: wire::WriteCloneSettingsParams = decode(method, params)?;
            reply(api::write_clone_settings(core, &p.settings))
        }
        MethodName::CloneRequests => encode(api::clone_requests(core)),
        MethodName::ConfigureRemoteBrowser => {
            let p: wire::ConfigureRemoteBrowserParams = decode(method, params)?;
            let config = match &p.config {
                Some(config) => Some(into_core(method, config)?),
                None => None,
            };
            reply(api::configure_remote_browser(core, config))
        }
        MethodName::StartRemoteBrowser => {
            let p: wire::StartRemoteBrowserParams = decode(method, params)?;
            reply(api::start_remote_browser(core, &p.initial_url))
        }

        MethodName::MarketplaceCatalog => encode(api::marketplace_catalog()),
        MethodName::MarketplaceAppAuthStates => reply(api::marketplace_app_auth_states()),
        MethodName::ListManagedAgents => {
            reply_managed(api::list_managed_agents(core))
        }
        MethodName::InspectManagedAgent => {
            let p: wire::InspectManagedAgentParams = decode(method, params)?;
            reply_managed(api::inspect_managed_agent(core, &p.agent_id))
        }
        MethodName::InstallManagedAgent => {
            let p: wire::InstallManagedAgentParams = decode(method, params)?;
            reply_managed(api::install_managed_agent(core, &p.agent_id))
        }
        MethodName::RepairManagedAgent => {
            let p: wire::RepairManagedAgentParams = decode(method, params)?;
            reply_managed(api::repair_managed_agent(core, &p.agent_id))
        }
        MethodName::UninstallManagedAgent => {
            let p: wire::UninstallManagedAgentParams = decode(method, params)?;
            reply_managed(api::uninstall_managed_agent(core, &p.agent_id))
        }
        MethodName::AcpRegistry => encode(api::acp_registry(core)),
        MethodName::RefreshAcpRegistry => encode(api::refresh_acp_registry(core)),
        MethodName::InstallAcpAgent => {
            let p: wire::InstallAcpAgentParams = decode(method, params)?;
            reply(api::install_acp_agent(core, &p.agent_id))
        }
        MethodName::UninstallAcpAgent => {
            let p: wire::UninstallAcpAgentParams = decode(method, params)?;
            reply(api::uninstall_acp_agent(core, &p.agent_id))
        }
        MethodName::AuthenticateAcpAgent => {
            let p: wire::AuthenticateAcpAgentParams = decode(method, params)?;
            reply(api::authenticate_acp_agent(core, &p.agent_id, &p.method_id))
        }
        MethodName::MarketplaceAction => {
            let p: wire::MarketplaceActionParams = decode(method, params)?;
            reply(api::marketplace_action(
                into_core(method, &p.provider)?,
                &p.plugin_id,
                p.marketplace.as_deref(),
                into_core(method, &p.action)?,
            ))
        }

        MethodName::GetWorkBoard => reply(api::get_work_board(core)),
        MethodName::WorkTaskAction => {
            let params: wire::TaskActionParams = decode(method, params)?;
            reply(api::work_task_action(core, &params).map(|()| ()))
        }
        MethodName::WorkTaskPin => {
            let params: wire::TaskPinParams = decode(method, params)?;
            reply(api::work_task_pin(core, &params).map(|()| ()))
        }
        MethodName::WorkTaskPrepareSession => {
            let params: wire::TaskPrepareSessionParams = decode(method, params)?;
            reply(api::work_task_prepare_session(core, &params))
        }
        MethodName::WorkTaskOpenEvidence => {
            let params: wire::TaskOpenEvidenceParams = decode(method, params)?;
            reply(api::work_task_open_evidence(core, &params))
        }
        MethodName::ReadWorkSettings => reply(api::read_work_settings(core)),
        MethodName::WriteWorkSettings => {
            let params: wire::WriteSettingsParams = decode(method, params)?;
            reply(api::write_work_settings(core, &params))
        }
        MethodName::WorkBriefingOptions => encode(api::work_briefing_options(core)),
        MethodName::RunWorkBriefing => {
            let params: wire::RunBriefingParams = decode(method, params)?;
            reply(api::run_work_briefing(core, &params))
        }
        MethodName::CancelWorkBriefing => reply(api::cancel_work_briefing(core)),

        MethodName::SkillCatalog => reply(api::skill_catalog(core)),
        MethodName::SkillSuggestions => {
            let p: wire::SkillSuggestionsParams = decode(method, params)?;
            reply(api::skill_suggestions(core, &p.query, into_core(method, &p.provider)?))
        }
        MethodName::PreviewSkillChange => {
            let p: wire::PreviewSkillChangeParams = decode(method, params)?;
            let targets: Vec<_> = into_core(method, &p.targets)?;
            reply(api::preview_skill_change(
                core,
                &p.skill_id,
                into_core(method, &p.action)?,
                &targets,
            ))
        }
        MethodName::ExecuteSkillChange => {
            let p: wire::ExecuteSkillChangeParams = decode(method, params)?;
            reply(api::execute_skill_change(core, &p.confirmation_id))
        }

        MethodName::AutomationCatalog => reply(api::automation_catalog(core)),
        MethodName::SaveAutomation => {
            let p: wire::SaveAutomationParams = decode(method, params)?;
            reply(api::save_automation(
                core,
                into_core(method, &p.provider)?,
                p.id.as_deref(),
                &p.prompt,
                &p.schedule_expression,
                p.recurring,
            ))
        }
        MethodName::ForkSession => {
            let p: wire::ForkSessionParams = decode(method, params)?;
            reply(api::fork_session(
                core,
                &p.session_id,
                &p.entry_id,
                p.title.as_deref(),
                p.harness.clone().map(Harness::from).as_ref(),
                p.model.as_deref(),
                &p.worktree_policy,
            ))
        }
        MethodName::ResolveReference => {
            let p: wire::ResolveReferenceParams = decode(method, params)?;
            reply(api::resolve_reference(core, &p.id))
        }
        MethodName::ExecuteAutomationAction => {
            let p: wire::ExecuteAutomationActionParams = decode(method, params)?;
            reply(api::execute_automation_action(
                core,
                into_core(method, &p.provider)?,
                &p.id,
                into_core(method, &p.action)?,
            ))
        }

        MethodName::ListWorkflows => reply(api::list_workflows(core)),
        MethodName::GetWorkflow => {
            let p: wire::GetWorkflowParams = decode(method, params)?;
            reply(api::get_workflow(core, &p))
        }
        MethodName::SaveWorkflow => {
            let p: wire::SaveWorkflowParams = decode(method, params)?;
            reply(api::save_workflow(core, &p))
        }
        MethodName::ApproveWorkflow => {
            let p: wire::ApproveWorkflowParams = decode(method, params)?;
            reply(api::approve_workflow(core, &p))
        }
        MethodName::DeleteWorkflow => {
            let p: wire::DeleteWorkflowParams = decode(method, params)?;
            reply(api::delete_workflow(core, &p))
        }
        MethodName::SetWorkflowEnabled => {
            let p: wire::SetWorkflowEnabledParams = decode(method, params)?;
            reply(api::set_workflow_enabled(core, &p))
        }
        MethodName::WorkflowOptions => encode(api::workflow_options(core)),
        MethodName::RunWorkflow => {
            let p: wire::RunWorkflowParams = decode(method, params)?;
            reply(api::run_workflow(core, &p))
        }
        MethodName::CancelWorkflowRun => {
            let p: wire::CancelWorkflowRunParams = decode(method, params)?;
            reply(api::cancel_workflow_run(core, &p))
        }
        MethodName::ListWorkflowRuns => {
            let p: wire::ListWorkflowRunsParams = decode(method, params)?;
            reply(api::list_workflow_runs(core, &p))
        }
        MethodName::ReadWorkflowSettings => reply(api::read_workflow_settings(core)),
        MethodName::DraftWorkflowFromText => {
            let p: wire::DraftWorkflowFromTextParams = decode(method, params)?;
            reply(api::draft_workflow_from_text(core, &p))
        }
        MethodName::DraftWorkflowFromSession => {
            let p: wire::DraftWorkflowFromSessionParams = decode(method, params)?;
            reply(api::draft_workflow_from_session(core, &p))
        }
        MethodName::DraftWorkflowFromImport => {
            let p: wire::DraftWorkflowFromImportParams = decode(method, params)?;
            reply(api::draft_workflow_from_import(core, &p))
        }
        MethodName::MarkWorkflowRunsRead => {
            let p: wire::MarkWorkflowRunsReadParams = decode(method, params)?;
            reply(api::mark_workflow_runs_read(core, &p))
        }
        MethodName::PreviewWorkflowTrigger => {
            let p: wire::PreviewWorkflowTriggerParams = decode(method, params)?;
            reply(api::preview_workflow_trigger(core, &p))
        }
        MethodName::ListWorkflowTemplates => reply(api::list_workflow_templates(core)),
        MethodName::RefreshWorkflowConnectors => encode(api::refresh_workflow_connectors(core)),
        MethodName::StartReview => {
            let p: wire::StartReviewParams = decode(method, params)?;
            reply(api::start_review(core, &p))
        }
        MethodName::ListReviews => {
            let p: wire::ListReviewsParams = decode(method, params)?;
            reply(api::list_reviews(core, &p))
        }
        MethodName::ReviewActivity => {
            let p: wire::ReviewActivityParams = decode(method, params)?;
            reply(api::review_activity(core, &p))
        }
        MethodName::ReviewOverview => {
            let p: wire::ReviewOverviewParams = decode(method, params)?;
            reply(api::review_overview(core, &p))
        }
        MethodName::GetReview => {
            let p: wire::GetReviewParams = decode(method, params)?;
            reply(api::get_review(core, &p))
        }
        MethodName::CancelReview => {
            let p: wire::CancelReviewParams = decode(method, params)?;
            reply(api::cancel_review(core, &p))
        }
        MethodName::RetryReview => {
            let p: wire::RetryReviewParams = decode(method, params)?;
            reply(api::retry_review(core, &p))
        }
        MethodName::DecideReview => {
            let p: wire::DecideReviewParams = decode(method, params)?;
            reply(api::decide_review(core, &p))
        }
        MethodName::PostReview => {
            let p: wire::PostReviewParams = decode(method, params)?;
            reply(api::post_review(core, &p))
        }
        MethodName::GetReviewJobSettings => reply(api::get_review_job_settings(core)),
        MethodName::SaveReviewJobSettings => {
            let p: wire::SaveReviewJobSettingsParams = decode(method, params)?;
            reply(api::save_review_job_settings(core, &p))
        }
        MethodName::AlwaysAllowTool => {
            let p: wire::AlwaysAllowToolParams = decode(method, params)?;
            reply(api::always_allow_tool(core, &p))
        }
        MethodName::WriteWorkflowSettings => {
            let p: wire::WriteWorkflowSettingsParams = decode(method, params)?;
            reply(api::write_workflow_settings(core, &p))
        }
    }
}

/// Deserialize a method's contracted params type. A method whose params are
/// all optional accepts an omitted `params` key as the empty object.
fn decode<T: DeserializeOwned>(method: MethodName, params: Option<Value>) -> Result<T, RpcError> {
    let value = params.unwrap_or_else(|| Value::Object(serde_json::Map::new()));
    serde_json::from_value(value).map_err(|error| {
        RpcError::new(
            ErrorCode::InvalidParams,
            format!("invalid params for {}: {error}", method.as_str()),
        )
    })
}

/// Convert a wire mirror into its core DTO through their (test-pinned)
/// identical JSON representation. A failure here means the mirror drifted —
/// an internal contract bug, never a client error.
fn into_core<W: Serialize, T: DeserializeOwned>(method: MethodName, value: &W) -> Result<T, RpcError> {
    serde_json::to_value(value)
        .and_then(serde_json::from_value)
        .map_err(|error| {
            RpcError::new(
                ErrorCode::InternalError,
                format!(
                    "protocol mirror for {} no longer matches the runtime type: {error}",
                    method.as_str()
                ),
            )
        })
}

/// The wire string of a unit enum variant (e.g. `ApprovalDecision::Accept`
/// → `"accept"`), for api functions that take the validated set as `&str`.
fn unit_variant_wire_value<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .expect("unit enum variants serialize as strings")
}

fn external_trigger(kind: wire::ExternalLearningTriggerKind) -> learning_job::LearningTriggerKind {
    match kind {
        wire::ExternalLearningTriggerKind::Codex => learning_job::LearningTriggerKind::Codex,
        wire::ExternalLearningTriggerKind::Claude => learning_job::LearningTriggerKind::Claude,
        wire::ExternalLearningTriggerKind::OpenCode => learning_job::LearningTriggerKind::OpenCode,
    }
}

/// Serialize a fallible api result into the response value.
fn reply<T: Serialize>(result: Result<T, BridgeError>) -> Result<Value, RpcError> {
    match result {
        Ok(value) => encode(value),
        Err(error) => Err(RpcError::new(ErrorCode::from(&error), error.to_string())),
    }
}

/// Serialize a Factory result. A refusal keeps its stable reason code in the
/// error's `data.reason` (`self_promotion`, `sha_mismatch`, `lease_held`, ...)
/// under the generic `invalid` code; a storage failure keeps its own code.
fn reply_factory<T: Serialize>(result: Result<T, bridge_core::factory::store::FactoryError>) -> Result<Value, RpcError> {
    match result {
        Ok(value) => encode(value),
        Err(bridge_core::factory::store::FactoryError::Store(error)) => {
            Err(RpcError::new(ErrorCode::from(&error), error.to_string()))
        }
        Err(error) => Err(RpcError::with_data(ErrorCode::Invalid, error.to_string(), serde_json::json!({ "reason": error.code() }))),
    }
}

/// Serialize a managed-agent result, preserving its stable domain code.
///
/// A parallel of [`reply`] rather than a reuse of it: the seven managed-agent
/// conditions live in their own error type precisely so they keep their own
/// 3000-range codes instead of being flattened into `BridgeError::Invalid`.
fn reply_managed<T: Serialize>(
    result: Result<T, bridge_core::managed_agents::ManagedAgentError>,
) -> Result<Value, RpcError> {
    match result {
        Ok(value) => encode(value),
        Err(error) => Err(RpcError::new(ErrorCode::from(&error), error.to_string())),
    }
}

/// Serialize an infallible api result into the response value.
fn encode<T: Serialize>(value: T) -> Result<Value, RpcError> {
    serde_json::to_value(value).map_err(|error| {
        RpcError::new(ErrorCode::InternalError, format!("result failed to serialize: {error}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn core(data_dir: &std::path::Path) -> Arc<BridgeCore> {
        Arc::new(
            BridgeCore::boot(bridge_core::BootConfig {
                data_dir: data_dir.to_path_buf(),
                browser_extension_path: data_dir.join("no-extension"),
                events: None,
            })
            .unwrap(),
        )
    }

    #[test]
    fn workflows_save_list_and_approve_through_the_daemon() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        assert_eq!(dispatch(&core, MethodName::ListWorkflows, None).unwrap(), json!({ "workflows": [] }));
        let model = core
            .adapter_registry
            .descriptors()
            .into_iter()
            .find(|descriptor| descriptor.id == "claude")
            .and_then(|descriptor| descriptor.models.first().map(|model| model.id.clone()))
            .expect("the built-in registry carries Claude's catalog");
        let definition = json!({
            "name": "Morning brief",
            "steps": [{ "harness": "claude", "model": model, "instructions": "Summarise the day." }],
            "trigger": { "kind": "manual" },
            "files": "none",
            "budget": { "maxWallSeconds": 600, "maxTurns": 24, "maxToolCalls": 64, "maxOutputTokens": null, "costCeilingMicrousd": null }
        });
        let saved = dispatch(&core, MethodName::SaveWorkflow, Some(json!({ "definition": definition }))).unwrap();
        assert_eq!(saved["needsApproval"], true);
        let id = saved["workflow"]["id"].as_str().unwrap().to_owned();
        let revision = saved["workflow"]["revisionId"].as_str().unwrap().to_owned();

        let listed = dispatch(&core, MethodName::ListWorkflows, None).unwrap();
        assert_eq!(listed["workflows"][0]["id"], id);
        assert_eq!(listed["workflows"][0]["projectId"], Value::Null);

        let approved = dispatch(&core, MethodName::ApproveWorkflow, Some(json!({ "workflowId": id, "revisionId": revision }))).unwrap();
        assert_eq!(approved["workflow"]["approved"], true);

        let error = dispatch(&core, MethodName::GetWorkflow, Some(json!({ "workflowId": id, "extra": 1 }))).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
        let error = dispatch(&core, MethodName::ListWorkflows, Some(json!({}))).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidParams.code());

        // A run is dispatched for real. Turn Claude off first so it settles as
        // a provider failure without ever starting a provider in a test.
        {
            let db = core.db.lock().unwrap();
            let mut claude = bridge_core::agent_config::harness_config(&db, "claude").expect("Claude's built-in config");
            claude.enabled = false;
            bridge_core::agent_config::save_harness(&db, claude).unwrap();
        }
        let first = dispatch(&core, MethodName::RunWorkflow, Some(json!({ "workflowId": id, "requestId": "r1", "dryRun": true }))).unwrap();
        assert_eq!(first["created"], true);
        let second = dispatch(&core, MethodName::RunWorkflow, Some(json!({ "workflowId": id, "requestId": "r1", "dryRun": true }))).unwrap();
        assert_eq!(second["created"], false);
        assert_eq!(second["run"]["id"], first["run"]["id"]);
        let runs = dispatch(&core, MethodName::ListWorkflowRuns, Some(json!({ "workflowId": id, "limit": 10 }))).unwrap();
        assert_eq!(runs["runs"][0]["id"], first["run"]["id"]);
        let settled = (0..100).find_map(|_| {
            let runs = dispatch(&core, MethodName::ListWorkflowRuns, Some(json!({ "workflowId": id, "limit": 1 }))).unwrap();
            let status = runs["runs"][0]["status"].as_str().unwrap_or_default().to_owned();
            if status == "failed" { Some(runs["runs"][0].clone()) } else { std::thread::sleep(std::time::Duration::from_millis(50)); None }
        }).expect("the run settles");
        assert_eq!(settled["failureCode"], "provider_failed");
        assert!(settled["summary"].as_str().unwrap().contains("disabled"));
        let settings = dispatch(&core, MethodName::ReadWorkflowSettings, None).unwrap();
        assert_eq!(settings["settings"]["quotaReservePercent"], 25);

        let options = dispatch(&core, MethodName::WorkflowOptions, None).unwrap();
        let codex = options["harnesses"].as_array().unwrap().iter().find(|harness| harness["id"] == "codex").unwrap();
        assert_eq!(codex["connectorsAllowed"], false);
        assert!(codex["connectorsReason"].as_str().unwrap().contains("per-tool"));
    }

    /// Live: runs one real Claude workflow with no tools and waits for it to
    /// settle. Spends a few hundred Haiku tokens, so it is run by hand:
    /// `cargo test -p bridged --lib live_claude_workflow_run -- --ignored --nocapture`.
    #[test]
    #[ignore = "starts a real Claude session"]
    fn live_claude_workflow_run_settles_on_its_result_block() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let definition = json!({
            "name": "Hello smoke",
            "steps": [{ "harness": "claude", "model": "haiku", "instructions": "Say hello in one short sentence. Use no tools." }],
            "trigger": { "kind": "manual" },
            "files": "none",
            "budget": { "maxWallSeconds": 180, "maxTurns": 4, "maxToolCalls": 4, "maxOutputTokens": null, "costCeilingMicrousd": null },
            "expectedResult": "One sentence."
        });
        let saved = dispatch(&core, MethodName::SaveWorkflow, Some(json!({ "definition": definition }))).unwrap();
        let id = saved["workflow"]["id"].as_str().unwrap().to_owned();
        let revision = saved["workflow"]["revisionId"].as_str().unwrap().to_owned();
        dispatch(&core, MethodName::ApproveWorkflow, Some(json!({ "workflowId": id, "revisionId": revision }))).unwrap();
        dispatch(&core, MethodName::RunWorkflow, Some(json!({ "workflowId": id, "requestId": "live", "dryRun": true }))).unwrap();
        let settled = (0..400).find_map(|_| {
            let runs = dispatch(&core, MethodName::ListWorkflowRuns, Some(json!({ "workflowId": id, "limit": 1 }))).unwrap();
            let run = runs["runs"][0].clone();
            match run["status"].as_str().unwrap_or_default() {
                "succeeded" | "failed" | "unverified" | "cancelled" => Some(run),
                _ => { std::thread::sleep(std::time::Duration::from_millis(500)); None }
            }
        }).expect("the run settles within its budget");
        eprintln!("settled: {settled:#}");
        assert_eq!(settled["status"], "succeeded", "{settled:#}");
        assert!(settled["tokens"].as_i64().unwrap_or(0) > 0);
    }

    #[test]
    fn both_hosts_start_the_trail_maintenance_loop() {
        // Automatic adds and their toasts stop under a host that forgets it.
        for (host, source) in [("bridged", include_str!("lib.rs")), ("desktop", include_str!("../../src/lib.rs"))] {
            assert!(
                source.contains("trails::live::start_trail_maintenance(core.clone())"),
                "{host} does not start trail maintenance"
            );
        }
    }

    #[test]
    fn trails_answer_through_dispatch() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let created = dispatch(&core, MethodName::CreateTrail, Some(json!({"title": "  Archive a chat "}))).unwrap();
        let id = created["trail"]["id"].as_str().unwrap().to_owned();
        assert_eq!(created["trail"]["title"], "Archive a chat");
        assert_eq!(created["trail"]["state"], "inProgress");
        let listed = dispatch(&core, MethodName::ListTrails, Some(json!({}))).unwrap();
        assert_eq!(listed["trails"][0]["id"], id);
        let read = dispatch(&core, MethodName::ReadTrail, Some(json!({"trailId": id}))).unwrap();
        assert_eq!(read["trail"]["events"], json!([]));
        let preview = dispatch(&core, MethodName::PreviewTrailBrief, Some(json!({"trailId": id}))).unwrap();
        assert_eq!(preview["items"], json!([]));
        assert!(preview["budgetTokens"].as_u64().unwrap() > 0);
        let missing = dispatch(&core, MethodName::AddTrailMember, Some(json!({"trailId": id, "member": {"kind": "session", "ref": "nope"}})));
        assert!(missing.is_err());
        let refused = dispatch(&core, MethodName::ListTrails, Some(json!({"bogus": true})));
        assert!(refused.is_err(), "unknown fields are refused");
    }

    #[test]
    fn factory_methods_round_trip_and_refuse_unknown_fields() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let created = dispatch(
            &core,
            MethodName::CreateFactoryInitiative,
            Some(json!({"title": "Ship onboarding", "goal": "First chat in 60s"})),
        )
        .unwrap();
        let initiative_id = created["initiative"]["id"].as_str().unwrap().to_owned();
        assert_eq!(created["initiative"]["ownerId"], "local:person");
        assert_eq!(created["initiative"]["orgId"], Value::Null);
        let started = dispatch(&core, MethodName::StartFactoryRun, Some(json!({"initiativeId": initiative_id, "autonomyTier": "l1"}))).unwrap();
        let run_id = started["run"]["id"].as_str().unwrap().to_owned();
        assert_eq!(started["run"]["stage"], "shaping");
        assert_eq!(started["run"]["overlay"], "running");
        assert_eq!(started["run"]["autonomyCeiling"], "l4");
        let read = dispatch(&core, MethodName::ReadFactoryRun, Some(json!({"runId": run_id}))).unwrap();
        assert_eq!(read["revisions"], json!([]));
        assert_eq!(read["tasks"], json!([]));
        assert_eq!(read["decisions"], json!([]));
        let paused = dispatch(&core, MethodName::PauseFactoryRun, Some(json!({"runId": run_id}))).unwrap();
        assert_eq!(paused["run"]["overlay"], "paused");
        let again = dispatch(&core, MethodName::PauseFactoryRun, Some(json!({"runId": run_id}))).unwrap_err();
        assert_eq!(again.code, ErrorCode::Invalid.code());
        assert_eq!(again.data, Some(json!({"reason": "invalid_overlay_transition"})), "a refusal keeps its stable reason");
        let resumed = dispatch(&core, MethodName::ResumeFactoryRun, Some(json!({"runId": run_id}))).unwrap();
        assert_eq!(resumed["run"]["overlay"], "running");
        let listed = dispatch(&core, MethodName::ListFactoryRuns, Some(json!({}))).unwrap();
        assert_eq!(listed["runs"][0]["id"], run_id);
        let initiatives = dispatch(&core, MethodName::ListFactoryInitiatives, None).unwrap();
        assert_eq!(initiatives["initiatives"][0]["id"], initiative_id);
        let initiative = dispatch(&core, MethodName::ReadFactoryInitiative, Some(json!({"initiativeId": initiative_id}))).unwrap();
        assert_eq!(initiative["runs"][0]["id"], run_id);
        let approve = dispatch(
            &core,
            MethodName::ApproveFactoryBlueprint,
            Some(json!({"runId": run_id, "revisionId": "nope", "expectedSha256": "0"})),
        );
        assert_eq!(approve.unwrap_err().data, Some(json!({"reason": "not_found"})), "no such revision");
        assert!(dispatch(&core, MethodName::ResolveFactoryDecision, Some(json!({"decisionId": "nope", "answer": "yes"}))).is_err());
        let over_budget = dispatch(
            &core,
            MethodName::StartFactoryRun,
            Some(json!({"initiativeId": initiative_id, "autonomyTier": "l1", "budgetUsdCents": -1})),
        )
        .unwrap_err();
        assert_eq!(over_budget.data, Some(json!({"reason": "invalid"})));
        let stopped = dispatch(&core, MethodName::StopFactoryRun, Some(json!({"runId": run_id}))).unwrap();
        assert_eq!(stopped["run"]["overlay"], "stopped");
        let finished = dispatch(&core, MethodName::ResumeFactoryRun, Some(json!({"runId": run_id}))).unwrap_err();
        assert_eq!(finished.data, Some(json!({"reason": "run_terminal"})));
        for (method, params) in [
            (MethodName::StartFactoryRun, json!({"initiativeId": initiative_id, "autonomyTier": "l1", "ownerId": "someone-else"})),
            (MethodName::CreateFactoryInitiative, json!({"title": "t", "goal": "g", "orgId": "org"})),
            (MethodName::ApproveFactoryBlueprint, json!({"runId": run_id, "revisionId": "r", "expectedSha256": "x", "approvedBy": "agent"})),
            (MethodName::ListFactoryRuns, json!({"bogus": true})),
            (MethodName::StartFactoryRun, json!({"initiativeId": initiative_id, "autonomyTier": "l9"})),
        ] {
            assert!(dispatch(&core, method, Some(params.clone())).is_err(), "{} refuses {params}", method.as_str());
        }
    }

    #[test]
    fn sandbox_preflight_answers_admission_per_run_without_touching_the_engine() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let created = dispatch(&core, MethodName::CreateFactoryInitiative, Some(json!({"title": "Sandboxes", "goal": "Run tasks safely"}))).unwrap();
        let initiative_id = created["initiative"]["id"].as_str().unwrap().to_owned();
        let run = |tier: &str| {
            let started = dispatch(&core, MethodName::StartFactoryRun, Some(json!({"initiativeId": initiative_id, "autonomyTier": tier}))).unwrap();
            started["run"]["id"].as_str().unwrap().to_owned()
        };
        let (low, high) = (run("l1"), run("l3"));
        // Only the local worktree: the container engine is never asked.
        let local = |run_id: &str| {
            let result = dispatch(&core, MethodName::PreflightFactorySandboxes, Some(json!({"provider": "localWorktree", "runId": run_id}))).unwrap();
            assert_eq!(result["providers"].as_array().unwrap().len(), 1);
            assert_eq!(result["providers"][0]["kind"], "localWorktree");
            assert_eq!(result["providers"][0]["egressEnforced"], false);
            assert_eq!(result["egressProxy"]["listening"], false);
            result["providers"][0]["admission"].clone()
        };
        assert_eq!(local(&low), json!({"admitted": true}));
        let refused = local(&high);
        assert_eq!(refused["admitted"], false);
        assert_eq!(refused["code"], "local_worktree_tier");
        let audit_before = bridge_core::factory::store::list_audit_events(&core.db.lock().unwrap(), &bridge_core::factory::store::OwnerScope::new("local:person", None), Some(&high)).unwrap().len();
        local(&high);
        let audit_after = bridge_core::factory::store::list_audit_events(&core.db.lock().unwrap(), &bridge_core::factory::store::OwnerScope::new("local:person", None), Some(&high)).unwrap().len();
        assert_eq!(audit_before, audit_after, "a preflight is a question: nothing is audited");
        let unasked = dispatch(&core, MethodName::PreflightFactorySandboxes, Some(json!({"provider": "localWorktree"}))).unwrap();
        assert!(unasked["providers"][0].get("admission").is_none());
        let missing = dispatch(&core, MethodName::PreflightFactorySandboxes, Some(json!({"provider": "localWorktree", "runId": "nope"}))).unwrap_err();
        assert_eq!(missing.data, Some(json!({"reason": "not_found"})));
        for params in [json!({"bogus": true}), json!({"provider": "vm"})] {
            assert!(dispatch(&core, MethodName::PreflightFactorySandboxes, Some(params.clone())).is_err(), "refuses {params}");
        }
    }

    #[test]
    fn holdouts_gates_verification_and_attestations_answer_for_the_owner_only() {
        use bridge_core::factory::{attestation, machine::Actor, store as factory};
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let mine = factory::OwnerScope::new("local:person", None);
        let theirs = factory::OwnerScope::new("someone-else", None);
        let person = Actor::Person("local".into());

        // Holdouts: summaries list, the owner reads the scenario.
        let holdout = json!({"repoId": "acme/app", "name": "big-sums", "symptom": "Large sums come out wrong.", "files": {"check.sh": "test 1 = 1\n"}, "runnerCmd": ["sh", "-c", "sh \"$HOLDOUT_DIR/check.sh\""]});
        let put = dispatch(&core, MethodName::PutFactoryHoldout, Some(holdout)).unwrap();
        let holdout_id = put["holdout"]["id"].as_str().unwrap().to_owned();
        assert!(put["holdout"].get("files").is_none() && put["holdout"].get("runnerCmd").is_none(), "a summary only");
        let listed = dispatch(&core, MethodName::ListFactoryHoldouts, Some(json!({"repoId": "acme/app"}))).unwrap();
        assert_eq!(listed["holdouts"].as_array().unwrap().len(), 1);
        assert!(listed["holdouts"][0].get("files").is_none());
        let read = dispatch(&core, MethodName::ReadFactoryHoldout, Some(json!({"id": holdout_id}))).unwrap();
        assert_eq!(read["holdout"]["files"]["check.sh"], "test 1 = 1\n");
        let their_holdout = {
            let db = core.db.lock().unwrap();
            let params = wire::HoldoutPutParams {
                id: None,
                repo_id: "acme/app".into(),
                name: "their-scenario".into(),
                symptom: "Something breaks.".into(),
                files: std::collections::BTreeMap::from([("t.sh".to_owned(), "exit 0\n".to_owned())]),
                runner_cmd: vec!["sh".into(), "t.sh".into()],
                timeout_seconds: None,
                active: None,
            };
            factory::put_holdout(&db, &theirs, &params, &person, chrono::Utc::now()).unwrap().id
        };
        let hidden = dispatch(&core, MethodName::ReadFactoryHoldout, Some(json!({"id": their_holdout}))).unwrap_err();
        assert_eq!(hidden.data, Some(json!({"reason": "not_found"})));
        assert_eq!(dispatch(&core, MethodName::ListFactoryHoldouts, Some(json!({}))).unwrap()["holdouts"].as_array().unwrap().len(), 1);
        assert_eq!(dispatch(&core, MethodName::DeleteFactoryHoldout, Some(json!({"id": their_holdout}))).unwrap()["deleted"], false);
        assert_eq!(dispatch(&core, MethodName::DeleteFactoryHoldout, Some(json!({"id": holdout_id}))).unwrap()["deleted"], true);

        // Gates.
        let gate = dispatch(&core, MethodName::PutFactoryGate, Some(json!({"repoId": "acme/app", "name": "unit", "dimension": "deterministicGates", "argv": ["cargo", "test"]}))).unwrap();
        assert_eq!(gate["gate"]["timeoutSeconds"], 900);
        let gate_id = gate["gate"]["id"].as_str().unwrap().to_owned();
        assert_eq!(dispatch(&core, MethodName::ListFactoryGates, Some(json!({"repoId": "acme/app"}))).unwrap()["gates"].as_array().unwrap().len(), 1);
        let holdout_gate = json!({"repoId": "acme/app", "name": "h", "dimension": "holdoutScenarios", "argv": ["true"]});
        assert!(dispatch(&core, MethodName::PutFactoryGate, Some(holdout_gate)).is_err(), "holdouts are not gates");
        assert_eq!(dispatch(&core, MethodName::DeleteFactoryGate, Some(json!({"id": gate_id}))).unwrap()["deleted"], true);

        // A task with a signed attestation on a commit.
        let created = dispatch(&core, MethodName::CreateFactoryInitiative, Some(json!({"title": "Verify", "goal": "Attest"}))).unwrap();
        let initiative_id = created["initiative"]["id"].as_str().unwrap().to_owned();
        let started = dispatch(&core, MethodName::StartFactoryRun, Some(json!({"initiativeId": initiative_id, "autonomyTier": "l2"}))).unwrap();
        let run_id = started["run"]["id"].as_str().unwrap().to_owned();
        let commit = "c".repeat(40);
        let key = attestation::AttestationKey::load_or_create(&core.database_path.with_file_name(attestation::KEY_FILE)).unwrap();
        let (task_id, attestation_id) = {
            let db = core.db.lock().unwrap();
            let body = json!({"version": 1, "title": "T", "goal": "G", "summary": "S", "tasks": [{"key": "a", "title": "Do a", "risk": "low", "dependsOn": []}]});
            let reply = format!("```bridge-factory-blueprint\n{body}\n```\n");
            let revision = factory::record_blueprint(&db, &mine, &run_id, &Actor::Agent("planner".into()), &reply, chrono::Utc::now()).unwrap();
            let (_, tasks) = factory::approve_blueprint(&db, &mine, &run_id, &revision.id, &revision.sha256, &person, chrono::Utc::now()).unwrap();
            let record = factory::get_run_record(&db, &mine, &run_id).unwrap().unwrap();
            let predicate = attestation::Predicate {
                schema_version: attestation::SCHEMA_VERSION,
                org_id: None,
                owner_id: "local:person".into(),
                run_id: run_id.clone(),
                task_id: tasks[0].id.clone(),
                repo: "acme/app".into(),
                base_sha: "0".repeat(40),
                commit_sha: commit.clone(),
                blueprint_sha256: None,
                factory_config_sha256: None,
                policy_hash: "p".into(),
                runner_id: None,
                sandbox_digest: None,
                checks: Vec::new(),
                holdout_digest: None,
                evidence_digests: Vec::new(),
                signals: Vec::new(),
                created_at: "2026-12-06T00:00:00Z".into(),
            };
            let signed = attestation::sign(&attestation::Statement::new(predicate), &key).unwrap();
            let new = factory::NewAttestation { commit_sha: &commit, envelope_json: &signed.envelope_json, payload_sha256: &signed.payload_sha256, signature: &signed.signature, key_id: &signed.key_id };
            let id = factory::insert_attestation(&db, &record, &tasks[0].id, &new, "system:verifier", chrono::Utc::now()).unwrap();
            (tasks[0].id.clone(), id)
        };
        let headless = dispatch(&core, MethodName::ReadFactoryVerification, Some(json!({"taskId": task_id}))).unwrap();
        assert!(headless.get("commitSha").is_none() && headless["checks"] == json!([]));
        let verification = dispatch(&core, MethodName::ReadFactoryVerification, Some(json!({"taskId": task_id, "commitSha": commit}))).unwrap();
        assert_eq!(verification["attestation"]["id"], attestation_id.as_str());
        assert!(dispatch(&core, MethodName::ReadFactoryVerification, Some(json!({"taskId": task_id, "commitSha": "HEAD"}))).is_err());
        let verified = dispatch(&core, MethodName::VerifyFactoryAttestation, Some(json!({"attestationId": attestation_id}))).unwrap();
        assert_eq!((verified["valid"].clone(), verified["stale"].clone()), (json!(true), json!(false)), "{verified}");
        assert_eq!(verified["keyId"], key.key_id().as_str());
        assert_eq!(verified["statement"]["subject"][0]["digest"]["gitCommit"], commit.as_str());

        // Another owner's attestation and task are not found.
        let other = dispatch(&core, MethodName::ReadFactoryVerification, Some(json!({"taskId": "nope"}))).unwrap_err();
        assert_eq!(other.data, Some(json!({"reason": "not_found"})));
        let other = dispatch(&core, MethodName::VerifyFactoryAttestation, Some(json!({"attestationId": "nope"}))).unwrap_err();
        assert_eq!(other.data, Some(json!({"reason": "not_found"})));
        assert!(dispatch(&core, MethodName::VerifyFactoryAttestation, Some(json!({"attestationId": attestation_id, "extra": 1}))).is_err());
    }

    #[test]
    fn proof_and_evidence_answer_for_the_owner_only() {
        use base64::Engine as _;
        use bridge_core::factory::{evidence_scrub::Scrubber, evidence_vault, machine::Actor, store as factory};
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let mine = factory::OwnerScope::new("local:person", None);
        let theirs = factory::OwnerScope::new("someone-else", None);
        let person = Actor::Person("local".into());
        let vault = evidence_vault::LocalEncryptedVault::beside(&core.database_path);
        let commit = "c".repeat(40);
        let blueprint = |db: &rusqlite::Connection, scope: &factory::OwnerScope, run_id: &str| {
            let body = json!({"version": 1, "title": "T", "goal": "G", "summary": "S", "tasks": [{"key": "a", "title": "Do a", "risk": "low", "dependsOn": []}]});
            let reply = format!("```bridge-factory-blueprint\n{body}\n```\n");
            let revision = factory::record_blueprint(db, scope, run_id, &Actor::Agent("planner".into()), &reply, chrono::Utc::now()).unwrap();
            let (_, tasks) = factory::approve_blueprint(db, scope, run_id, &revision.id, &revision.sha256, &person, chrono::Utc::now()).unwrap();
            (factory::get_run_record(db, scope, run_id).unwrap().unwrap().run, tasks[0].id.clone())
        };
        let store_log = |db: &rusqlite::Connection, run: &wire::FactoryRun, task_id: &str, text: &str| {
            let put = evidence_vault::PutArtifact {
                run,
                retention_days: 30,
                task_id,
                commit_sha: &commit,
                kind: wire::FactoryEvidenceKind::Log,
                name: "gate-unit.log",
                content_type: "text/plain",
                bytes: text.as_bytes(),
                actor: "system:verifier",
            };
            vault.put_scrubbed(db, &Scrubber::new(Vec::new()), &put, chrono::Utc::now()).unwrap()
        };

        let created = dispatch(&core, MethodName::CreateFactoryInitiative, Some(json!({"title": "Proof", "goal": "Evidence"}))).unwrap();
        let initiative_id = created["initiative"]["id"].as_str().unwrap().to_owned();
        let started = dispatch(&core, MethodName::StartFactoryRun, Some(json!({"initiativeId": initiative_id, "autonomyTier": "l2"}))).unwrap();
        let run_id = started["run"]["id"].as_str().unwrap().to_owned();
        let (task_id, artifact_id, their_artifact) = {
            let db = core.db.lock().unwrap();
            let (run, task_id) = blueprint(&db, &mine, &run_id);
            let artifact = store_log(&db, &run, &task_id, "ok 1 sums\nmail ada@example.com\n");
            let initiative = factory::create_initiative(&db, &theirs, &person, "Theirs", "G", None, chrono::Utc::now()).unwrap();
            let request = factory::StartRun { initiative_id: initiative.id, ..Default::default() };
            let their_run = factory::start_run(&db, &theirs, &person, &request, &[], chrono::Utc::now()).unwrap();
            let (their_run, their_task) = blueprint(&db, &theirs, &their_run.id);
            let theirs_artifact = store_log(&db, &their_run, &their_task, "theirs\n");
            (task_id, artifact.id, theirs_artifact.id)
        };

        let proof = dispatch(&core, MethodName::ReadFactoryProof, Some(json!({"taskId": task_id, "commitSha": commit}))).unwrap();
        assert_eq!(proof["artifacts"].as_array().unwrap().len(), 1, "{proof}");
        assert_eq!(proof["artifacts"][0]["redactions"]["email"], 1);
        assert_eq!(proof["stale"], false, "no attestation, nothing stale");
        assert!(proof.get("attestation").is_none());
        let read = dispatch(&core, MethodName::ReadFactoryEvidence, Some(json!({"artifactId": artifact_id}))).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(read["dataBase64"].as_str().unwrap()).unwrap();
        assert_eq!(String::from_utf8(bytes).unwrap(), "ok 1 sums\nmail [redacted:email]\n");
        assert_eq!(read["contentType"], "text/plain");
        let link = dispatch(&core, MethodName::LinkFactoryEvidence, Some(json!({"artifactId": artifact_id}))).unwrap_err();
        assert_eq!(link.data, Some(json!({"reason": "evidence_local_only"})), "not uploaded yet");

        for method in [MethodName::ReadFactoryEvidence, MethodName::LinkFactoryEvidence] {
            let hidden = dispatch(&core, method, Some(json!({"artifactId": their_artifact}))).unwrap_err();
            assert_eq!(hidden.data, Some(json!({"reason": "not_found"})), "{method:?}");
        }
        let hidden = dispatch(&core, MethodName::ReadFactoryProof, Some(json!({"taskId": "nope"}))).unwrap_err();
        assert_eq!(hidden.data, Some(json!({"reason": "not_found"})));
        assert!(dispatch(&core, MethodName::ReadFactoryProof, Some(json!({"taskId": task_id, "commitSha": "HEAD"}))).is_err());
        assert!(dispatch(&core, MethodName::ReadFactoryEvidence, Some(json!({"artifactId": artifact_id, "extra": 1}))).is_err());
    }

    #[test]
    fn the_audit_export_verifies_the_callers_chain_and_refuses_a_tampered_one() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let created = dispatch(&core, MethodName::CreateFactoryInitiative, Some(json!({"title": "Audit", "goal": "Prove it"}))).unwrap();
        let initiative_id = created["initiative"]["id"].as_str().unwrap().to_owned();
        dispatch(&core, MethodName::StartFactoryRun, Some(json!({"initiativeId": initiative_id, "autonomyTier": "l1"}))).unwrap();

        let exported = dispatch(&core, MethodName::ExportFactoryAudit, Some(json!({"format": "jsonl"}))).unwrap();
        let verified = exported["verified"].as_u64().unwrap();
        assert!(verified >= 1, "{exported}");
        assert_eq!(exported["events"].as_u64(), Some(verified));
        assert_eq!(exported["data"].as_str().unwrap().lines().count() as u64, verified);
        let siem = dispatch(&core, MethodName::ExportFactoryAudit, Some(json!({"format": "siem", "since": "2000-01-01T00:00:00Z"}))).unwrap();
        assert_eq!(siem["verified"].as_u64(), Some(verified + 1), "the first export was audited");
        assert!(dispatch(&core, MethodName::ExportFactoryAudit, Some(json!({"format": "xml"}))).is_err());
        assert!(dispatch(&core, MethodName::ExportFactoryAudit, Some(json!({"format": "csv", "since": "soon"}))).is_err());

        core.db.lock().unwrap().execute("UPDATE factory_audit_events SET payload_json = '{}' WHERE seq = 1", []).unwrap();
        let refused = dispatch(&core, MethodName::ExportFactoryAudit, Some(json!({"format": "csv"}))).unwrap_err();
        assert!(format!("{refused:?}").contains("audit_chain_broken"), "{refused:?}");
    }

    #[test]
    fn the_factory_file_is_checked_without_storing_anything() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let valid = dispatch(&core, MethodName::ValidateFactoryConfig, Some(json!({"text": "schema_version = 1\n[autonomy]\ndefault_tier = \"L2\"\n"}))).unwrap();
        assert_eq!(valid["valid"], true, "{valid}");
        assert_eq!(valid["effective"]["maxAutonomyTier"], "l2");
        assert_eq!(valid["locked"], json!([]), "a personal owner has no organization");
        let invalid = dispatch(&core, MethodName::ValidateFactoryConfig, Some(json!({"text": "schema_version = 1\n[repo]\nci = true\n"}))).unwrap();
        assert_eq!(invalid["valid"], false);
        assert_eq!(invalid["problems"][0]["path"], "repo.ci");
        assert_eq!(invalid["problems"][0]["code"], "unknown_field");
        assert!(dispatch(&core, MethodName::ValidateFactoryConfig, Some(json!({"text": "", "path": "x"}))).is_err());
        let exported = dispatch(&core, MethodName::ExportFactoryAudit, Some(json!({"format": "jsonl"}))).unwrap();
        assert_eq!(exported["events"], 0, "checking a file is not audited: it changes nothing");
    }

    #[test]
    fn proposals_are_checked_without_storing_anything() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        // A reply with small mistakes reads, with every repair named.
        let body = json!({"blueprint": {"title": "T", "goal": "G", "summary": "S",
            "tasks": [{"key": "Data Base", "title": "D", "risk": "Low"}, {"key": "api", "title": "A", "risk": "low", "deps": ["data base"]}]}});
        let repaired = dispatch(&core, MethodName::CheckFactoryProposal, Some(json!({"kind": "blueprint", "reply": format!("```json\n{body}\n```")}))).unwrap();
        assert_eq!(repaired["valid"], true, "{repaired}");
        assert_eq!(repaired["document"]["tasks"][1]["dependsOn"], json!(["data-base"]));
        assert!(repaired["sha256"].as_str().is_some_and(|sha| sha.len() == 64));
        let codes: Vec<&str> = repaired["repairs"].as_array().unwrap().iter().filter_map(|note| note["code"].as_str()).collect();
        for code in ["unlabelled_fence", "unwrapped", "version_defaulted", "task_key_slugged", "enum_case", "key_renamed", "dependency_matched"] {
            assert!(codes.contains(&code), "{code} in {codes:?}");
        }
        assert!(repaired.get("repairPrompt").is_none());
        // What can't be read comes back all at once, with the prompt.
        let refused = dispatch(&core, MethodName::CheckFactoryProposal, Some(json!({"kind": "prototypeTake", "reply": "```bridge-factory-prototype\n{\"title\": \"\"}\n```"}))).unwrap();
        assert_eq!(refused["valid"], false);
        let paths: Vec<&str> = refused["problems"].as_array().unwrap().iter().filter_map(|note| note["path"].as_str()).collect();
        assert_eq!(paths, ["summary", "approach", "estimatedTasks", "title"]);
        assert!(refused["repairPrompt"].as_str().unwrap().contains("- title: title is empty."), "{refused}");
        // Over the limit, or with an unknown field, the params are refused.
        let huge = "x".repeat(wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES + 1);
        let error = dispatch(&core, MethodName::CheckFactoryProposal, Some(json!({"kind": "blueprint", "reply": huge}))).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
        let error = dispatch(&core, MethodName::CheckFactoryProposal, Some(json!({"kind": "blueprint", "reply": "", "record": true}))).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
        // Instructions for both kinds, each with its fence.
        for (kind, fence) in [("blueprint", "bridge-factory-blueprint"), ("prototypeTake", "bridge-factory-prototype")] {
            let answer = dispatch(&core, MethodName::ReadFactoryProposalInstructions, Some(json!({"kind": kind}))).unwrap();
            assert_eq!(answer["fence"], fence);
            assert!(answer["instructions"].as_str().unwrap().contains(&format!("```{fence}\n{{")), "{answer}");
        }
        let exported = dispatch(&core, MethodName::ExportFactoryAudit, Some(json!({"format": "jsonl"}))).unwrap();
        assert_eq!(exported["events"], 0, "checking a proposal is not audited: it changes nothing");
    }

    #[test]
    fn a_signal_starts_one_run_and_its_repeats_coalesce() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let signal = |delivery: &str| json!({"source": "sentry", "deliveryId": delivery, "subject": "issue-42", "title": "500s", "body": "trace"});
        let accepted = dispatch(&core, MethodName::SubmitFactorySignal, Some(signal("d1"))).unwrap();
        assert_eq!(accepted["outcome"], "accepted", "{accepted}");
        assert_eq!(accepted["workflow"], "bug_triage");
        let run_id = accepted["runId"].as_str().unwrap().to_owned();
        let again = dispatch(&core, MethodName::SubmitFactorySignal, Some(signal("d2"))).unwrap();
        assert_eq!(again["outcome"], "coalesced");
        assert_eq!(again["runId"], run_id.as_str());
        assert_eq!(again["deliveries"], 2);
        let mut with_tier = signal("d3");
        with_tier["autonomyTier"] = json!("l4");
        assert!(dispatch(&core, MethodName::SubmitFactorySignal, Some(with_tier)).is_err(), "a signal has no tier field");
    }

    #[test]
    fn merge_eligibility_and_watch_alerts_check_their_input_and_scope() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let ask = |params: Value| dispatch(&core, MethodName::CheckFactoryMergeEligibility, Some(params));
        let missing = ask(json!({"taskId": "nope", "paths": ["src/a.rs"]})).unwrap_err();
        assert!(format!("{missing:?}").contains("not_found"), "{missing:?}");
        let traversal = ask(json!({"taskId": "nope", "paths": ["../etc/passwd"]})).unwrap_err();
        assert!(format!("{traversal:?}").contains("repository path"), "{traversal:?}");
        assert!(ask(json!({"taskId": "nope", "paths": [], "autonomyTier": "l4"})).is_err(), "no tier field");

        let alert = |source: &str| json!({"source": source, "firedAt": "2026-12-01T00:00:00Z", "summary": "5xx up"});
        let ignored = dispatch(&core, MethodName::ReportFactoryWatchAlert, Some(alert("sentry"))).unwrap();
        assert_eq!(ignored, json!({"regressed": [], "repeated": [], "ignored": true}));
        assert!(dispatch(&core, MethodName::ReportFactoryWatchAlert, Some(alert("pagerduty"))).is_err());
    }

    #[test]
    fn a_lesson_without_cites_is_refused_and_lessons_list_answers_for_the_repository() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let lesson = json!({"title": "Await", "kind": "taste_rule", "body": "b", "cites": [], "change": {"verb": "avoid", "rule": "x"}});
        let reply = format!("```bridge-factory-lesson\n{lesson}\n```");
        let refused = dispatch(&core, MethodName::SubmitFactoryLesson, Some(json!({"repoId": "acme/app", "reply": reply}))).unwrap();
        assert_eq!(refused["refused"], "ungrounded", "{refused}");
        assert!(dispatch(&core, MethodName::SubmitFactoryLesson, Some(json!({"repoId": "not a repo", "reply": reply}))).is_err());
        let listed = dispatch(&core, MethodName::ListFactoryLessons, Some(json!({"repoId": "acme/app"}))).unwrap();
        assert_eq!(listed, json!({"lessons": [], "recurring": []}));
    }

    #[test]
    fn the_inbox_snooze_escalate_and_analytics_answer_for_the_callers_owner() {
        use bridge_core::factory::{machine::Actor, store as factory};
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let created = dispatch(&core, MethodName::CreateFactoryInitiative, Some(json!({"title": "Inbox", "goal": "One queue"}))).unwrap();
        let initiative_id = created["initiative"]["id"].as_str().unwrap().to_owned();
        let started = dispatch(&core, MethodName::StartFactoryRun, Some(json!({"initiativeId": initiative_id, "autonomyTier": "l2"}))).unwrap();
        let run_id = started["run"]["id"].as_str().unwrap().to_owned();
        let mine = factory::OwnerScope::new("local:person", None);
        let (held, waiting) = {
            let db = core.db.lock().unwrap();
            let card = |kind: &str| factory::NewDecision {
                kind: kind.into(),
                question: "Go on?".into(),
                options: vec!["approve".into(), "reject".into()],
                ..Default::default()
            };
            let agent = Actor::Agent("builder".into());
            let held = factory::create_decision(&db, &mine, &run_id, &agent, &card("budget_exceeded"), chrono::Utc::now()).unwrap();
            let waiting = factory::create_decision(&db, &mine, &run_id, &agent, &card("release"), chrono::Utc::now()).unwrap();
            (held.id, waiting.id)
        };

        let inbox = dispatch(&core, MethodName::ReadFactoryInbox, Some(json!({}))).unwrap();
        let groups: Vec<(&str, &str)> = inbox["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|card| (card["decision"]["id"].as_str().unwrap(), card["group"].as_str().unwrap()))
            .collect();
        assert!(groups.contains(&(held.as_str(), "blocked")) && groups.contains(&(waiting.as_str(), "needsApproval")), "{inbox}");
        assert_eq!(inbox["cards"][0]["canResolve"], true);

        let until = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        let snoozed = dispatch(&core, MethodName::SnoozeFactoryDecision, Some(json!({"decisionId": waiting, "until": until}))).unwrap();
        assert!(snoozed["decision"]["snoozeUntil"].is_string());
        let too_long = (chrono::Utc::now() + chrono::Duration::days(8)).to_rfc3339();
        assert!(dispatch(&core, MethodName::SnoozeFactoryDecision, Some(json!({"decisionId": held, "until": too_long}))).is_err());
        let raised = dispatch(&core, MethodName::EscalateFactoryDecision, Some(json!({"decisionId": held}))).unwrap();
        assert!(raised["decision"]["escalatedAt"].is_string());
        let inbox = dispatch(&core, MethodName::ReadFactoryInbox, Some(json!({}))).unwrap();
        assert_eq!(inbox["cards"][0]["decision"]["id"], held.as_str(), "escalated first");
        let hidden = dispatch(&core, MethodName::EscalateFactoryDecision, Some(json!({"decisionId": "nope"}))).unwrap_err();
        assert_eq!(hidden.data, Some(json!({"reason": "not_found"})));

        let analytics = dispatch(&core, MethodName::ReadFactoryAnalytics, Some(json!({}))).unwrap();
        assert_eq!((analytics["runs"].as_i64(), analytics["costCents"].as_i64()), (Some(1), Some(0)));
        assert_eq!(analytics["failuresByDimension"].as_array().unwrap().len(), 9);
        assert!(analytics.get("costPerPrCents").is_none(), "no pull requests yet");
        assert!(dispatch(&core, MethodName::ReadFactoryAnalytics, Some(json!({"since": "yesterday"}))).is_err());
    }

    #[test]
    fn the_run_cockpit_and_task_log_answer_for_owned_runs_only() {
        use bridge_core::factory::{machine::Actor, store as factory};
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let created = dispatch(&core, MethodName::CreateFactoryInitiative, Some(json!({"title": "Cockpit", "goal": "See the run"}))).unwrap();
        let initiative_id = created["initiative"]["id"].as_str().unwrap().to_owned();
        let params = json!({"initiativeId": initiative_id, "autonomyTier": "l2", "baseBranch": "trunk", "budgetRuntimeSeconds": 600});
        let started = dispatch(&core, MethodName::StartFactoryRun, Some(params)).unwrap();
        let run_id = started["run"]["id"].as_str().unwrap().to_owned();
        assert_eq!(started["run"]["baseBranch"], "trunk");

        // A Blueprint with one task, so there is a log to read.
        let mine = factory::OwnerScope::new("local:person", None);
        let person = Actor::Person("local".into());
        let task_id = {
            let db = core.db.lock().unwrap();
            let body = json!({"version": 1, "title": "T", "goal": "G", "summary": "S", "tasks": [{"key": "a", "title": "Do a", "risk": "low", "dependsOn": []}]});
            let reply = format!("```bridge-factory-blueprint\n{body}\n```\n");
            let revision = factory::record_blueprint(&db, &mine, &run_id, &Actor::Agent("planner".into()), &reply, chrono::Utc::now()).unwrap();
            let (_, tasks) = factory::approve_blueprint(&db, &mine, &run_id, &revision.id, &revision.sha256, &person, chrono::Utc::now()).unwrap();
            for line in ["one", "two", "three"] {
                factory::append_task_log(&db, &mine, &tasks[0].id, wire::FactoryLogStream::Builder, line, chrono::Utc::now()).unwrap();
            }
            tasks[0].id.clone()
        };

        let cockpit = dispatch(&core, MethodName::ReadFactoryRunCockpit, Some(json!({"runId": run_id}))).unwrap();
        assert_eq!(cockpit["run"]["id"], run_id.as_str());
        assert_eq!(cockpit["tasks"][0]["key"], "a");
        assert!(cockpit["lanes"]["runCap"].as_u64().unwrap() >= 1);
        assert_eq!(cockpit["lanes"]["held"], json!([]));
        let stages: Vec<&str> = cockpit["routes"].as_array().unwrap().iter().map(|route| route["stage"].as_str().unwrap()).collect();
        assert_eq!(stages, ["shaping", "blueprint", "securityReview", "architectureReview", "build", "lintFix", "rebaseConflict", "verify"]);
        assert_eq!(cockpit["routes"][4]["purpose"], "implementer");
        assert_eq!(cockpit["budgets"][0]["scope"], "run");
        assert_eq!(cockpit["budgets"][0]["limitRuntimeSeconds"], 600);
        assert_eq!(cockpit["budgets"][0]["spentMicrousd"], 0);

        let page = dispatch(&core, MethodName::ReadFactoryTaskLog, Some(json!({"taskId": task_id, "limit": 2}))).unwrap();
        let texts: Vec<&str> = page["lines"].as_array().unwrap().iter().map(|line| line["text"].as_str().unwrap()).collect();
        assert_eq!(texts, ["one", "two"]);
        let after = page["lines"][1]["seq"].as_i64().unwrap();
        let rest = dispatch(&core, MethodName::ReadFactoryTaskLog, Some(json!({"taskId": task_id, "afterSeq": after}))).unwrap();
        assert_eq!(rest["lines"][0]["text"], "three");
        assert_eq!(rest["lines"].as_array().unwrap().len(), 1);

        // Another owner's run and task are not found.
        let theirs = factory::OwnerScope::new("someone-else", None);
        let (their_run, their_task) = {
            let db = core.db.lock().unwrap();
            let initiative = factory::create_initiative(&db, &theirs, &person, "Theirs", "Not yours", None, chrono::Utc::now()).unwrap();
            let request = factory::StartRun { initiative_id: initiative.id, ..Default::default() };
            let run = factory::start_run(&db, &theirs, &person, &request, &[], chrono::Utc::now()).unwrap();
            let body = json!({"version": 1, "title": "T", "goal": "G", "summary": "S", "tasks": [{"key": "b", "title": "Do b", "risk": "low", "dependsOn": []}]});
            let reply = format!("```bridge-factory-blueprint\n{body}\n```\n");
            let revision = factory::record_blueprint(&db, &theirs, &run.id, &Actor::Agent("planner".into()), &reply, chrono::Utc::now()).unwrap();
            let (_, tasks) = factory::approve_blueprint(&db, &theirs, &run.id, &revision.id, &revision.sha256, &person, chrono::Utc::now()).unwrap();
            (run.id, tasks[0].id.clone())
        };
        let hidden = dispatch(&core, MethodName::ReadFactoryRunCockpit, Some(json!({"runId": their_run}))).unwrap_err();
        assert_eq!(hidden.data, Some(json!({"reason": "not_found"})));
        let hidden = dispatch(&core, MethodName::ReadFactoryTaskLog, Some(json!({"taskId": their_task}))).unwrap_err();
        assert_eq!(hidden.data, Some(json!({"reason": "not_found"})));
        for (method, params) in [(MethodName::ReadFactoryRunCockpit, json!({"runId": run_id, "extra": 1})), (MethodName::ReadFactoryTaskLog, json!({"taskId": task_id, "limit": -1}))] {
            assert!(dispatch(&core, method, Some(params.clone())).is_err(), "refuses {params}");
        }
    }

    #[test]
    fn client_latency_lands_in_the_ledger_and_refuses_free_text() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let steps = json!([{"name": "prepare_turn", "atMs": 12}, {"name": "first_output_painted", "atMs": 4100}]);

        let recorded = dispatch(&core, MethodName::RecordClientLatency, Some(json!({"sessionId": "chat", "flow": "send", "steps": steps})));
        assert_eq!(recorded.unwrap(), Value::Null);
        let (kind, entity, body): (String, String, String) = core.db.lock().unwrap()
            .query_row("SELECT kind, entity_id, body FROM events WHERE source='latency'", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap();
        assert_eq!((kind.as_str(), entity.as_str()), ("latency.client", "chat"));
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({"flow": "send", "steps": [["prepare_turn", 12], ["first_output_painted", 4100]]}));

        let prose = json!([{"name": "the user typed this", "atMs": 1}]);
        assert!(dispatch(&core, MethodName::RecordClientLatency, Some(json!({"sessionId": "chat", "flow": "send", "steps": prose}))).is_err());
        assert!(dispatch(&core, MethodName::RecordClientLatency, Some(json!({"sessionId": "chat", "flow": "other", "steps": []}))).is_err());
        assert!(dispatch(&core, MethodName::RecordClientLatency, Some(json!({"sessionId": "chat", "flow": "send", "steps": [], "text": "x"}))).is_err(), "unknown fields are refused");
    }

    #[test]
    fn personal_apps_answer_through_dispatch() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let mut events = core.events.subscribe();
        let manifest = bridge_core::apps::personal::Manifest {
            name: "Slack DM".into(),
            intent: "Message a teammate".into(),
            harness: "claude".into(),
            account: None,
            cwd: None,
            server: "claude.ai Slack".into(),
            reads: vec!["slack_search_users".into()],
            writes: vec!["slack_send_message".into()],
            view_html: "<button>Send</button>".into(),
            sample_args: None,
        };
        let draft = bridge_core::apps::personal::create_draft(&core.db.lock().unwrap(), None, &manifest, chrono::Utc::now()).unwrap();

        assert_eq!(dispatch(&core, MethodName::ListPersonalApps, None).unwrap(), json!({"apps": []}));
        assert!(dispatch(&core, MethodName::ListPersonalApps, Some(json!({}))).is_err(), "list takes no parameters");
        assert!(dispatch(&core, MethodName::LockPersonalApp, Some(json!({"draftId": draft.id, "contentHash": "sha256:wrong"}))).is_err());
        let locked = dispatch(&core, MethodName::LockPersonalApp, Some(json!({"draftId": draft.id, "contentHash": draft.content_hash}))).unwrap();
        assert_eq!(locked["kind"], "locked");
        assert_eq!(locked["app"]["id"], "slack-dm");
        assert_eq!(locked["app"]["version"], 1);
        assert!(events.drain_pending(), "locking publishes apps/changed");

        let listed = dispatch(&core, MethodName::ListPersonalApps, None).unwrap();
        assert_eq!(listed["apps"][0]["contentHash"], draft.content_hash);
        assert!(listed["apps"][0].get("viewHtml").is_none(), "the list carries no views");
        let got = dispatch(&core, MethodName::GetPersonalApp, Some(json!({"id": "slack-dm"}))).unwrap();
        assert_eq!(got["viewHtml"], "<button>Send</button>");
        assert!(dispatch(&core, MethodName::GetPersonalApp, Some(json!({"id": "slack-dm", "x": 1}))).is_err());

        let after = dispatch(&core, MethodName::DeletePersonalApp, Some(json!({"id": "slack-dm"}))).unwrap();
        assert_eq!(after, json!({"apps": []}));
        assert!(events.drain_pending(), "deleting publishes apps/changed");
        assert!(dispatch(&core, MethodName::GetPersonalApp, Some(json!({"id": "slack-dm"}))).is_err());
    }

    #[test]
    fn apps_answer_through_dispatch() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let mut events = core.events.subscribe();
        let listed = dispatch(&core, MethodName::ListApps, None).unwrap();
        assert_eq!(listed["apps"].as_array().unwrap().len(), 13);
        assert_eq!(listed["apps"][0]["manifest"]["id"], "notes");
        assert_eq!(listed["apps"][0]["pinned"], Value::Null);
        assert!(dispatch(&core, MethodName::ListApps, Some(json!({}))).is_err(), "list_apps takes no parameters");

        let pinned = dispatch(&core, MethodName::SetAppPinned, Some(json!({"id": "pulls", "pinned": true}))).unwrap();
        let pulls = pinned["apps"].as_array().unwrap().iter().find(|app| app["manifest"]["id"] == "pulls").unwrap().clone();
        assert_eq!(pulls["pinned"], 0);
        assert!(events.drain_pending(), "pinning publishes apps/changed");

        let off = dispatch(&core, MethodName::SetAppEnabled, Some(json!({"id": "pulls", "enabled": false}))).unwrap();
        let pulls = off["apps"].as_array().unwrap().iter().find(|app| app["manifest"]["id"] == "pulls").unwrap().clone();
        assert_eq!((pulls["enabled"].clone(), pulls["pinned"].clone()), (json!(false), Value::Null));

        let store = dispatch(&core, MethodName::SetAppEnabled, Some(json!({"id": "store", "enabled": false}))).unwrap_err();
        assert!(store.message.contains("The Store cannot be turned off."), "{}", store.message);
        assert!(dispatch(&core, MethodName::SetAppPinned, Some(json!({"id": "notes", "pinned": true, "x": 1}))).is_err());
    }

    #[test]
    fn both_hosts_start_the_workflow_maintenance_loop() {
        // I-4: the daemon and the embedded desktop host must both tick, or
        // schedules silently stop under one of them.
        for (host, source) in [("bridged", include_str!("lib.rs")), ("desktop", include_str!("../../src/lib.rs"))] {
            assert!(
                source.contains("workflow_trigger::start_workflow_maintenance(core.clone())"),
                "{host} does not start workflow maintenance"
            );
        }
    }

    #[test]
    fn both_hosts_resume_an_interrupted_import() {
        // An import Bridge quit in the middle of carries on under whichever
        // host owns core next.
        for (host, source) in [("bridged", include_str!("lib.rs")), ("desktop", include_str!("../../src/lib.rs"))] {
            assert!(
                source.contains("import_job::start_import_maintenance(core.clone())"),
                "{host} does not resume an interrupted import"
            );
        }
    }

    #[test]
    fn voice_probe_before_chat_creation_reports_setup_without_selecting_a_provider() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let result = dispatch(&core, MethodName::VoiceCapabilities, Some(json!({}))).unwrap();
        assert!(result.get("sessionId").is_none());
        assert!(result.get("selectedProvider").is_none());
        let local = result["providers"].as_array().unwrap().iter()
            .find(|provider| provider["provider"] == "local").unwrap();
        assert_eq!(local["state"], "needsSetup");
        assert_eq!(local["processing"], "onDevice");
        assert_eq!(local["recoveryAction"], "setup");

        let error = dispatch(&core, MethodName::VoiceStart,
            Some(json!({"ownerKey":"fresh-draft", "provider":"local"}))).unwrap_err();
        assert!(error.message.contains("setup"));
        assert!(core.adapters.lock().unwrap().is_empty());
        assert_eq!(core.db.lock().unwrap().query_row("SELECT count(*) FROM sessions", [],
            |row| row.get::<_, i64>(0)).unwrap(), 0);
    }

    #[test]
    fn local_voice_setup_and_removal_require_explicit_confirmation() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let status = dispatch(&core, MethodName::VoiceLocalStatus, None).unwrap();
        assert!(matches!(status["state"].as_str(), Some("notInstalled" | "unsupported")));

        for (method, params) in [
            (MethodName::VoiceLocalSetup, Some(json!({"confirmDownload": false}))),
            (MethodName::VoiceLocalRemove, Some(json!({"confirmRemoval": false}))),
        ] {
            let error = dispatch(&core, method, params).unwrap_err();
            assert_eq!(error.code, ErrorCode::Invalid.code());
            assert!(error.message.contains("explicit"));
        }
        for method in [MethodName::VoiceLocalSetup, MethodName::VoiceLocalRemove] {
            let error = dispatch(&core, method, Some(json!({}))).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidParams.code());
        }
    }

    #[test]
    fn voice_dispatch_rejects_unknown_providers_and_the_old_ownerless_contract() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        for params in [
            json!({"ownerKey":"draft", "provider":"automatic"}),
            json!({"sessionId":"chat", "provider":"codex"}),
            json!({"ownerKey":"draft", "provider":"local", "fallback":"codex"}),
        ] {
            let error = dispatch(&core, MethodName::VoiceStart, Some(params)).unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidParams.code());
        }
        assert!(core.adapters.lock().unwrap().is_empty());
    }

    #[test]
    fn the_work_board_is_served_and_takes_no_parameters() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());

        let board = dispatch(&core, MethodName::GetWorkBoard, None).expect("a board");
        assert!(board["facts"].is_array(), "an empty install still gets a board");
        assert_eq!(board["tasks"], json!([]));
        assert_eq!(board["latestRun"], Value::Null);
        assert_eq!(board["suggestions"]["state"], json!("not_configured"));

        // The absence of params is contract, so a payload is a client error
        // rather than something quietly ignored.
        let error = dispatch(&core, MethodName::GetWorkBoard, Some(json!({})))
            .expect_err("params must be refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
    }

    #[test]
    fn attention_ledger_reads_and_marks_seen_through_the_daemon() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let empty = dispatch(&core, MethodName::ListAttention, None).unwrap();
        assert_eq!(empty, json!({"items": [], "latestSequence": 0}));
        let nothing_unread = dispatch(&core, MethodName::UnreadSummary, None).unwrap();
        assert_eq!(nothing_unread, json!({"total": 0, "needsYou": 0, "byChat": {}, "bySession": {}}));
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,harness,label,status,kind,title) VALUES('s','claude','Chat','ready','direct','Fix login')",
                [],
            )
            .unwrap();
            let mut ended = bridge_core::agent::NormalizedEvent::new("turn.completed");
            ended.status = Some("completed".into());
            bridge_core::store::session_event(&db, "s", &ended, &json!({})).unwrap();
        }
        let page = dispatch(&core, MethodName::ListAttention, Some(json!({"unseenOnly": true}))).unwrap();
        assert_eq!(page["latestSequence"], json!(1));
        assert_eq!(page["items"][0]["kind"], json!("finished"));
        assert_eq!(page["items"][0]["severity"], json!("informational"));
        assert_eq!(page["items"][0]["body"], json!("Fix login · Claude finished its turn"));
        let unread = dispatch(&core, MethodName::UnreadSummary, None).unwrap();
        assert_eq!(unread, json!({"total": 1, "needsYou": 0, "byChat": {"s": "finished"}, "bySession": {"s": "finished"}}));

        let seen = dispatch(&core, MethodName::MarkAttentionSeen, Some(json!({"sessionId": "s"}))).unwrap();
        assert_eq!(seen, json!({"updated": 1}));
        let unseen = dispatch(&core, MethodName::ListAttention, Some(json!({"unseenOnly": true}))).unwrap();
        assert_eq!(unseen["items"], json!([]));
        assert_eq!(dispatch(&core, MethodName::UnreadSummary, None).unwrap()["total"], json!(0));

        // Mark as unread brings the chat's dot and badge back; a second call has nothing to do.
        let unmarked = dispatch(&core, MethodName::MarkAttentionUnread, Some(json!({"sessionId": "s"}))).unwrap();
        assert_eq!(unmarked, json!({"updated": 1}));
        let unread = dispatch(&core, MethodName::UnreadSummary, None).unwrap();
        assert_eq!(unread, json!({"total": 1, "needsYou": 0, "byChat": {"s": "finished"}, "bySession": {"s": "finished"}}));
        assert_eq!(dispatch(&core, MethodName::MarkAttentionUnread, Some(json!({"sessionId": "s"}))).unwrap(), json!({"updated": 0}));
        assert_eq!(dispatch(&core, MethodName::MarkAttentionSeen, Some(json!({"sessionId": "s"}))).unwrap(), json!({"updated": 1}));
        let error = dispatch(&core, MethodName::MarkAttentionUnread, Some(json!({"sessionId": "s", "all": true})))
            .expect_err("unknown fields are refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());

        let error = dispatch(&core, MethodName::MarkAttentionSeen, None).expect_err("a session is required");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
        let error = dispatch(&core, MethodName::ListAttention, Some(json!({"cursor": 1}))).expect_err("unknown fields are refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());

        let nothing = dispatch(&core, MethodName::DeliverQueuedInput, Some(json!({"sessionId": "s"}))).unwrap();
        assert_eq!(nothing, json!({"disposition": "nothingQueued"}), "nothing queued, nothing resumed");
        let error = dispatch(&core, MethodName::DeliverQueuedInput, Some(json!({"sessionId": "s", "force": true})))
            .expect_err("unknown fields are refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
    }

    #[test]
    fn a_wait_returns_when_another_thread_ends_the_turn() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        core.db
            .lock()
            .unwrap()
            .execute("INSERT INTO sessions(id,harness,label,status,kind,title,active_turn_id) VALUES('s','claude','Chat','working','direct','Fix login','t1')", [])
            .unwrap();
        let writer = {
            let core = core.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(200));
                let db = core.db.lock().unwrap();
                db.execute("UPDATE sessions SET status='ready', active_turn_id=NULL WHERE id='s'", []).unwrap();
                let mut ended = bridge_core::agent::NormalizedEvent::new("turn.completed");
                ended.status = Some("completed".into());
                bridge_core::store::session_event(&db, "s", &ended, &json!({})).unwrap();
            })
        };
        let result = dispatch(&core, MethodName::Wait, Some(json!({"sessionId": "s", "until": ["finished", "needsYou"], "timeoutMs": 5000}))).unwrap();
        writer.join().unwrap();
        assert_eq!(result["state"], json!("finished"));
        assert_eq!(result["matched"], json!(true));
        assert_eq!(result["item"]["kind"], json!("finished"));
        let error = dispatch(&core, MethodName::Wait, Some(json!({"sessionId": "s", "until": []}))).expect_err("an empty until is refused");
        assert_eq!(error.code, ErrorCode::Invalid.code());
        let error = dispatch(&core, MethodName::Wait, Some(json!({"sessionId": "s", "until": ["idle"], "turnId": "t1"}))).expect_err("unknown fields are refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
    }

    #[test]
    fn an_agent_post_lands_in_the_ledger_through_the_daemon() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        core.db
            .lock()
            .unwrap()
            .execute("INSERT INTO sessions(id,harness,label,status,kind,title) VALUES('s','claude','Chat','ready','direct','Fix login')", [])
            .unwrap();
        let posted = dispatch(&core, MethodName::Post, Some(json!({"sessionId": "s", "title": "Which database?", "severity": "actionable"}))).unwrap();
        assert_eq!(posted, json!({"shown": true, "reason": "shown"}));
        let page = dispatch(&core, MethodName::ListAttention, None).unwrap();
        assert_eq!(page["items"][0]["kind"], json!("posted"));
        assert_eq!(page["items"][0]["severity"], json!("actionable"));
        assert_eq!(page["items"][0]["title"], json!("Which database?"));
        let error = dispatch(&core, MethodName::Post, Some(json!({"sessionId": "s", "title": "  "}))).expect_err("an empty title is refused");
        assert_eq!(error.code, ErrorCode::Invalid.code());
        let error = dispatch(&core, MethodName::Post, Some(json!({"sessionId": "s", "title": "x", "sound": "request"}))).expect_err("unknown fields are refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
    }

    #[test]
    fn presence_names_one_banner_owner_through_the_daemon() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        let report = |client: &str, kind: &str, focused: bool| {
            dispatch(&core, MethodName::ReportPresence, Some(json!({"clientId": client, "clientKind": kind, "focused": focused}))).unwrap()
        };
        assert_eq!(report("desk", "desktop", false), json!({"bannerOwner": true}));
        assert_eq!(report("other", "desktop", false), json!({"bannerOwner": false}));
        assert_eq!(report("web", "web", true), json!({"bannerOwner": true}));
        assert_eq!(report("desk", "desktop", false), json!({"bannerOwner": false}), "the focused web client owns");
        let capable = dispatch(&core, MethodName::ReportPresence, Some(json!({"clientId": "web", "clientKind": "web", "canPostBanners": true, "focused": false}))).unwrap();
        assert_eq!(capable, json!({"bannerOwner": true}), "the tab can post banners and was focused last");
        let gone = dispatch(&core, MethodName::ReportPresence, Some(json!({"clientId": "web", "clientKind": "web", "focused": false, "gone": true}))).unwrap();
        assert_eq!(gone, json!({"bannerOwner": false}));
        assert_eq!(report("desk", "desktop", false), json!({"bannerOwner": true}));
        let error = dispatch(&core, MethodName::ReportPresence, Some(json!({"clientId": "x", "clientKind": "desktop", "focused": true, "visibleSessionId": "s"})))
            .expect_err("unknown fields are refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
    }

    #[test]
    fn context_windows_route_and_enforce_their_params() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        dispatch(&core, MethodName::GetContextWindows, Some(json!({"sessionId": "missing"})))
            .expect_err("unknown sessions must error, not list nothing");
        let error = dispatch(&core, MethodName::GetContextWindows, None)
            .expect_err("params are required");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
        let error = dispatch(
            &core,
            MethodName::GetContextWindows,
            Some(json!({"sessionId": "s", "extra": 1})),
        )
        .expect_err("unknown fields are refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
    }

    #[test]
    fn context_breakdown_methods_route_and_enforce_their_params() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());

        // Both methods route into the core surface; an unknown session is a
        // server-side disagreement rather than a transport failure.
        let error = dispatch(
            &core,
            MethodName::GetContextBreakdown,
            Some(json!({"sessionId": "missing"})),
        )
        .expect_err("unknown sessions must error");
        assert_eq!(error.code, ErrorCode::Database.code());

        let error = dispatch(&core, MethodName::GetContextBreakdownDigest, None)
            .expect_err("params are required");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());

        let error = dispatch(
            &core,
            MethodName::GetContextBreakdown,
            Some(json!({"sessionId": "s", "extra": 1})),
        )
        .expect_err("unknown fields are refused");
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
    }

    #[test]
    fn github_repository_workspace_methods_route_through_the_daemon() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());

        for (method, params) in [
            (
                MethodName::GithubIssues,
                json!({"workspaceId": "missing"}),
            ),
            (
                MethodName::GithubIssue,
                json!({"workspaceId": "missing", "number": 7}),
            ),
            (
                MethodName::GithubRepository,
                json!({"workspaceId": "missing"}),
            ),
        ] {
            let error = dispatch(&core, method, Some(params))
                .expect_err("unknown workspaces must reach the core surface");
            assert_eq!(error.code, ErrorCode::Database.code());
        }
    }

    #[test]
    fn early_compaction_settings_route_and_load_the_switch_at_boot() {
        let fixture = tempfile::tempdir().unwrap();
        let core = core(fixture.path());
        core.db
            .lock()
            .unwrap()
            .execute("INSERT INTO sessions(id,harness,label,status,kind,title) VALUES('chat-1','claude','Chat','ready','direct','Notes')", [])
            .unwrap();
        let off = json!({"enabled": false, "globalEnabled": false, "sessionOptedOut": false, "sessionEligible": false});
        assert_eq!(dispatch(&core, MethodName::GetEarlyCompactionSettings, None).unwrap(), off);
        assert_eq!(
            dispatch(&core, MethodName::GetEarlyCompactionSettings, Some(json!({"sessionId": "chat-1"}))).unwrap(),
            json!({"enabled": false, "globalEnabled": false, "sessionOptedOut": false, "sessionEligible": true})
        );
        assert!(!core.early_compaction.enabled());

        let on = dispatch(&core, MethodName::SaveEarlyCompactionSettings, Some(json!({"enabled": true}))).unwrap();
        assert_eq!(on, json!({"enabled": true, "globalEnabled": true, "sessionOptedOut": false, "sessionEligible": false}));
        assert!(core.early_compaction.enabled());
        let opted_out = dispatch(&core, MethodName::SaveEarlyCompactionSettings, Some(json!({"sessionId": "chat-1", "enabled": false}))).unwrap();
        assert_eq!(opted_out, json!({"enabled": false, "globalEnabled": true, "sessionOptedOut": true, "sessionEligible": true}));

        let error = dispatch(&core, MethodName::SaveEarlyCompactionSettings, Some(json!({"sessionId": "chat-missing", "enabled": false}))).unwrap_err();
        assert_eq!(error.code, ErrorCode::Invalid.code(), "a chat outside the scope cannot opt out");
        let error = dispatch(&core, MethodName::SaveEarlyCompactionSettings, Some(json!({"sessionId": "chat-1", "enabled": true}))).unwrap_err();
        assert_eq!(error.code, ErrorCode::Invalid.code(), "a chat cannot turn the feature on");
        let error = dispatch(&core, MethodName::SaveEarlyCompactionSettings, Some(json!({}))).unwrap_err();
        assert_eq!(error.code, ErrorCode::Invalid.code(), "a global save needs a value");
        let error = dispatch(&core, MethodName::SaveEarlyCompactionSettings, Some(json!({"enabled": true, "thresholdTokens": 1}))).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidParams.code());
        let error = dispatch(&core, MethodName::GetEarlyCompactionSettings, Some(json!({"sessionId": "chat-1", "extra": 1}))).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidParams.code());

        // A new boot reads the switch from the store, not from the old core.
        drop(core);
        let rebooted = self::core(fixture.path());
        assert!(rebooted.early_compaction.enabled(), "startup loads the saved switch");
        assert_eq!(
            dispatch(&rebooted, MethodName::GetEarlyCompactionSettings, Some(json!({"sessionId": "chat-1"}))).unwrap(),
            opted_out
        );
    }
}
