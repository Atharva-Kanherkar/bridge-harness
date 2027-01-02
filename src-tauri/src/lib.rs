pub use bridge_core::{
    completion, learning_job, learning_router, model_profiles, policy_replay, router_replay,
    routing_policy,
};

pub mod agent_batch;
pub mod daemon_host;
mod continue_command;
mod continue_hook;
mod dev_capture;
mod dock_badge;
mod embedded_browser;
mod everywhere_native;
pub mod menu;
mod main_window;
pub mod meter_tray;
mod menu_bar;
pub mod window_chrome;
pub mod omarchy;
pub mod omarchy_setup;
pub mod launch;
pub mod linux_desktop;
pub mod notifications;
pub mod quick_prompt;
mod diagnostics;
mod nightly_updater;
mod export_file;
mod machines;
mod preview_isolation;
mod recovery_prompt;
mod host_start;
#[cfg(test)]
#[path = "../bridged/tests/test_agents/mod.rs"]
mod test_agents;

use bridge_core::api;
use bridge_core::managed_agents;
use bridge_core::live_turn;
use bridge_core::model::*;
use bridge_core::{
    agent_config, automations, browser_bridge, marketplace, opencode_adapter,
    prompt_studio, secret_interception, skill_marketplace, slash,
};
use bridge_protocol::messages::{self as wire, CarrySessionHandoffResult, PromptTargetChoice};
use bridge_core::{start_health_server, BootConfig, BridgeCore, BridgeError};
use std::{
    path::PathBuf,
    sync::Arc,
};
use tauri::{AppHandle, Emitter, Listener, Manager, State};

// Every command below delegates to `bridge_core::api` — the host-agnostic body
// of each protocol method, shared with the `bridged` daemon. The shell's only
// concerns are Tauri argument decoding and blocking-pool placement: anything
// that can touch Git, processes, PTYs, or the network runs via
// `spawn_blocking` so native work never lands on the macOS UI thread.

/// Run a blocking api call on the blocking pool with a labeled failure.
async fn blocking<T, F>(task_label: &'static str, work: F) -> Result<T, BridgeError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, BridgeError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| BridgeError::Invalid(format!("{task_label} task failed: {error}")))?
}

#[tauri::command]
async fn health(state: State<'_, Arc<BridgeCore>>) -> Result<api::Health, BridgeError> {
    api::health(state.inner())
}

#[tauri::command]
async fn discover_external_import(
    provider: String,
    approved_roots: Vec<String>,
    selected_export: Option<String>,
    source_version: Option<String>,
    schema_version: Option<String>,
    format_versions: std::collections::BTreeMap<String, String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ExternalImportDiscovery, BridgeError> {
    let core = state.inner().clone();
    blocking("Discover external import", move || {
        api::discover_external_import(
            &core,
            &wire::DiscoverExternalImportParams {
                provider,
                approved_roots,
                selected_export,
                source_version,
                schema_version,
                format_versions,
            },
        )
    })
    .await
}

#[tauri::command]
async fn preview_external_import(
    discovery_id: String,
    artifact_ids: Vec<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ExternalImportPreview, BridgeError> {
    let core = state.inner().clone();
    blocking("Preview external import", move || {
        api::preview_external_import(
            &core,
            &wire::PreviewExternalImportParams {
                discovery_id,
                artifact_ids,
            },
        )
    })
    .await
}

#[tauri::command]
async fn commit_external_import(
    discovery_id: String,
    plan: wire::ExternalImportPlan,
    artifact_ids: Option<Vec<String>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ExternalImportCommit, BridgeError> {
    let core = state.inner().clone();
    blocking("Commit external import", move || {
        api::commit_external_import(
            &core,
            &wire::CommitExternalImportParams { discovery_id, plan, artifact_ids },
        )
    })
    .await
}

#[tauri::command]
async fn detect_import_sources(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ImportSourcesDetection, BridgeError> {
    let core = state.inner().clone();
    blocking("Detect import sources", move || api::detect_import_sources(&core)).await
}

#[tauri::command]
async fn start_import(
    tool: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ImportJob, BridgeError> {
    let core = state.inner().clone();
    blocking("Start import", move || {
        api::start_import(&core, &wire::StartImportParams { tool })
    })
    .await
}

#[tauri::command]
async fn import_continuation(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ImportContinuation, BridgeError> {
    let core = state.inner().clone();
    blocking("Import continuation", move || {
        api::import_continuation(&core, &wire::ImportContinuationParams { session_id })
    })
    .await
}

#[tauri::command]
async fn continue_imported_chat(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ContinuedImportedChat, BridgeError> {
    let core = state.inner().clone();
    blocking("Continue imported chat", move || {
        api::continue_imported_chat(&core, &wire::ContinueImportedChatParams { session_id })
    })
    .await
}

#[tauri::command]
async fn continue_native_session(
    harness: String,
    native_session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ContinuedImportedChat, BridgeError> {
    let core = state.inner().clone();
    blocking("Continue native session", move || {
        api::continue_native_session(&core, &wire::ContinueNativeSessionParams { harness, native_session_id })
    })
    .await
}

#[tauri::command]
async fn import_status(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ImportJobStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Import status", move || api::import_status(&core)).await
}

#[tauri::command]
async fn github_status(workspace_id: String, refresh: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubStatusResult, BridgeError> {
    let refresh = refresh.unwrap_or_default();
    let core = state.inner().clone();
    blocking("GitHub status", move || api::github_status(&core, &workspace_id, refresh)).await
}

#[tauri::command]
async fn connector_list(refresh: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ConnectorListResult, BridgeError> {
    let refresh = refresh.unwrap_or_default();
    let core = state.inner().clone();
    blocking("Connector list", move || api::connector_list(&core, refresh)).await
}

#[tauri::command]
async fn connector_inbox(limit: Option<u32>, viewing: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ConnectorInboxResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Connector inbox", move || api::connector_inbox(&core, limit, viewing.unwrap_or(false))).await
}

#[tauri::command]
async fn connector_act(item_key: String, action: wire::ConnectorActionRequest, approved: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ConnectorActResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Connector action", move || api::connector_act(&core, &item_key, action, approved)).await
}

#[tauri::command]
async fn connector_set_settings(include_read_mentions: bool, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ConnectorSetSettingsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Connector settings", move || api::connector_set_settings(&core, include_read_mentions)).await
}

#[tauri::command]
async fn connector_dismiss(item_key: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ConnectorDismissResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Connector dismiss", move || api::connector_dismiss(&core, &item_key)).await
}

#[tauri::command]
async fn connector_refresh(family: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ConnectorRefreshResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Connector refresh", move || api::connector_refresh(&core, &family)).await
}

#[tauri::command]
async fn github_prs(workspace_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubPullRequestsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub pull-request list", move || api::github_prs(&core, &workspace_id)).await
}

#[tauri::command]
async fn github_pr(workspace_id: String, number: u64, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubPullRequestResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub pull request", move || api::github_pr(&core, &workspace_id, number)).await
}

#[tauri::command]
async fn github_checks(workspace_id: String, number: u64, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubChecksResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub checks", move || api::github_checks(&core, &workspace_id, number)).await
}

#[tauri::command]
async fn github_issues(workspace_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubIssuesResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub issue list", move || api::github_issues(&core, &workspace_id)).await
}

#[tauri::command]
async fn github_issue(workspace_id: String, number: u64, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubIssueResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub issue", move || api::github_issue(&core, &workspace_id, number)).await
}

#[tauri::command]
async fn github_repository(workspace_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubRepositoryResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub repository", move || api::github_repository(&core, &workspace_id)).await
}

#[tauri::command]
async fn github_merge_config(workspace_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubMergeConfigResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub merge config", move || api::github_merge_config(&core, &workspace_id)).await
}

#[tauri::command]
async fn github_media(workspace_id: String, url: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubMediaResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub media", move || api::github_media(&core, &workspace_id, &url)).await
}

#[tauri::command]
async fn github_prepare_act(workspace_id: String, action: wire::GithubAction, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubPrepareActResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub action approval", move || api::github_prepare_act(&core, &workspace_id, action)).await
}

#[tauri::command]
async fn github_act(workspace_id: String, approval_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubActResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub action", move || api::github_act(&core, &workspace_id, &approval_id)).await
}

#[tauri::command]
async fn github_review(workspace_id: String, number: u64, harness: String, session_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubReviewResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub PR review", move || api::github_review(&core, &workspace_id, number, &harness, session_id)).await
}

#[tauri::command]
async fn github_checkout(workspace_id: String, number: u64, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubCheckoutResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub PR checkout", move || api::github_checkout(&core, &workspace_id, number)).await
}

#[tauri::command]
async fn github_connect(workspace_id: String, remote_url: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubConnectResult, BridgeError> {
    let core = state.inner().clone();
    blocking("GitHub repository connect", move || api::github_connect(&core, &workspace_id, &remote_url)).await
}

#[tauri::command]
async fn list_apps(state: State<'_, Arc<BridgeCore>>) -> Result<wire::ListAppsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("list apps", move || api::list_apps(&core)).await
}

#[tauri::command]
async fn set_app_pinned(id: String, pinned: bool, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ListAppsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("pin an app", move || api::set_app_pinned(&core, &wire::SetAppPinnedParams { id, pinned })).await
}

// Return owned futures: Tauri keeps these commands asynchronous without its
// generated unused-Result assertion for borrowed async arguments.
#[tauri::command(async)]
fn list_personal_apps(state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::ListPersonalAppsResult, BridgeError>> {
    let core = state.inner().clone();
    blocking("list personal apps", move || api::list_personal_apps(&core))
}

#[tauri::command(async)]
fn get_personal_app(id: String, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::PersonalApp, BridgeError>> {
    let core = state.inner().clone();
    blocking("read a personal app", move || api::get_personal_app(&core, &wire::GetPersonalAppParams { id }))
}

#[tauri::command(async)]
fn lock_personal_app(draft_id: String, content_hash: String, allow_wider: Option<bool>, review: Option<String>, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::LockPersonalAppResult, BridgeError>> {
    let core = state.inner().clone();
    blocking("lock a personal app", move || {
        api::lock_personal_app(&core, &wire::LockPersonalAppParams { draft_id, content_hash, allow_wider: allow_wider.unwrap_or(false), review })
    })
}

#[tauri::command(async)]
fn get_personal_app_draft(session_id: String, draft_id: String, content_hash: String, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::PersonalAppDraft, BridgeError>> {
    let core = state.inner().clone();
    blocking("read an app draft", move || api::get_personal_app_draft(&core, &wire::GetPersonalAppDraftParams { session_id, draft_id, content_hash }))
}

#[tauri::command(async)]
fn get_personal_app_open(session_id: Option<String>, open_id: String, content_hash: String, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::PersonalAppOpen, BridgeError>> {
    let core = state.inner().clone();
    blocking("read an opened app", move || api::get_personal_app_open(&core, &wire::GetPersonalAppOpenParams { session_id, open_id, content_hash }))
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn call_personal_app_tool(session_id: Option<String>, open_id: String, content_hash: String, tool: String, arguments: serde_json::Value, approval_token: Option<String>, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::PersonalAppCallResult, BridgeError>> {
    let core = state.inner().clone();
    blocking("call an app tool", move || api::call_personal_app_tool(&core, &wire::CallPersonalAppToolParams { session_id, open_id, content_hash, tool, arguments, approval_token }))
}

#[tauri::command(async)]
fn preview_personal_app_tool(session_id: String, draft_id: String, content_hash: String, tool: String, arguments: serde_json::Value, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<serde_json::Value, BridgeError>> {
    let core = state.inner().clone();
    blocking("preview an app tool", move || api::preview_personal_app_tool(&core, &wire::PreviewPersonalAppToolParams { session_id, draft_id, content_hash, tool, arguments }))
}

#[tauri::command(async)]
fn open_personal_app_surface(app_id: String, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::PersonalAppSurfaceOpen, BridgeError>> {
    let core = state.inner().clone();
    blocking("open a personal app", move || api::open_personal_app_surface(&core, &wire::OpenPersonalAppSurfaceParams { app_id }))
}

#[tauri::command(async)]
fn open_page_app_block(page_id: String, block_id: String, app_id: String, snapshot: bool, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::PersonalAppSurfaceOpen, BridgeError>> {
    let core = state.inner().clone();
    blocking("open an app block", move || api::open_page_app_block(&core, &wire::OpenPageAppBlockParams { page_id, block_id, app_id, snapshot }))
}

#[tauri::command(async)]
fn get_artifact_app_connection(artifact_id: String, block_id: String, block_content_hash: String, ask: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::ArtifactAppConnection, BridgeError>> {
    let core = state.inner().clone();
    blocking("check an app block's connection", move || api::get_artifact_app_connection(&core, &wire::GetArtifactAppConnectionParams { artifact_id, block_id, block_content_hash, ask }))
}

#[tauri::command(async)]
fn approve_artifact_app_connection(artifact_id: String, block_id: String, block_content_hash: String, connection: wire::PersonalAppConnection, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::ApproveArtifactAppConnectionResult, BridgeError>> {
    let core = state.inner().clone();
    blocking("approve an app block", move || api::approve_artifact_app_connection(&core, &wire::ApproveArtifactAppConnectionParams { artifact_id, block_id, block_content_hash, connection }))
}

#[tauri::command(async)]
fn call_artifact_app_tool(open_id: String, block_content_hash: String, tool: String, arguments: serde_json::Value, approval_token: Option<String>, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::PersonalAppCallResult, BridgeError>> {
    let core = state.inner().clone();
    blocking("call an app block tool", move || api::call_artifact_app_tool(&core, &wire::CallArtifactAppToolParams { open_id, block_content_hash, tool, arguments, approval_token }))
}

#[tauri::command(async)]
fn close_personal_app_surface(open_id: String, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::ClosePersonalAppSurfaceResult, BridgeError>> {
    let core = state.inner().clone();
    blocking("close a personal app", move || api::close_personal_app_surface(&core, &wire::ClosePersonalAppSurfaceParams { open_id }))
}

#[tauri::command(async)]
fn delete_personal_app(id: String, state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::ListPersonalAppsResult, BridgeError>> {
    let core = state.inner().clone();
    blocking("delete a personal app", move || api::delete_personal_app(&core, &wire::DeletePersonalAppParams { id }))
}

#[tauri::command]
async fn set_app_enabled(id: String, enabled: bool, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ListAppsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("turn an app on or off", move || api::set_app_enabled(&core, &wire::SetAppEnabledParams { id, enabled })).await
}

#[tauri::command]
async fn initiative_create(title: String, goal: String, budget_usd_cents: Option<i64>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::InitiativeCreateResult, BridgeError> {
    let core = state.inner().clone();
    blocking("create a factory initiative", move || api::factory_initiative_create(&core, &wire::InitiativeCreateParams { title, goal, budget_usd_cents }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn initiative_list(include_archived: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::InitiativeListResult, BridgeError> {
    let core = state.inner().clone();
    blocking("list factory initiatives", move || api::factory_initiative_list(&core, &wire::InitiativeListParams { include_archived: include_archived.unwrap_or_default() }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn initiative_get(initiative_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::InitiativeGetResult, BridgeError> {
    let core = state.inner().clone();
    blocking("read a factory initiative", move || api::factory_initiative_get(&core, &wire::InitiativeGetParams { initiative_id }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn run_start(initiative_id: String, autonomy_tier: wire::FactoryAutonomyTier, project_id: Option<String>, trail_id: Option<String>, workflow_ref: Option<String>, budget_usd_cents: Option<i64>, budget_tokens: Option<i64>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::FactoryRunResult, BridgeError> {
    let core = state.inner().clone();
    blocking("start a factory run", move || api::factory_run_start(&core, &wire::RunStartParams { initiative_id, autonomy_tier, project_id, trail_id, workflow_ref, budget_usd_cents, budget_tokens }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn run_get(run_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::RunGetResult, BridgeError> {
    let core = state.inner().clone();
    blocking("read a factory run", move || api::factory_run_get(&core, &wire::RunGetParams { run_id }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn run_list(initiative_id: Option<String>, include_finished: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::RunListResult, BridgeError> {
    let core = state.inner().clone();
    blocking("list factory runs", move || api::factory_run_list(&core, &wire::RunListParams { initiative_id, include_finished: include_finished.unwrap_or_default() }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn run_pause(run_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::FactoryRunResult, BridgeError> {
    let core = state.inner().clone();
    blocking("pause a factory run", move || api::factory_run_pause(&core, &wire::RunPauseParams { run_id }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn run_resume(run_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::FactoryRunResult, BridgeError> {
    let core = state.inner().clone();
    blocking("resume a factory run", move || api::factory_run_resume(&core, &wire::RunResumeParams { run_id }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn run_stop(run_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::FactoryRunResult, BridgeError> {
    let core = state.inner().clone();
    blocking("stop a factory run", move || api::factory_run_stop(&core, &wire::RunStopParams { run_id }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn blueprint_approve(run_id: String, revision_id: String, expected_sha256: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::BlueprintApproveResult, BridgeError> {
    let core = state.inner().clone();
    blocking("approve a factory blueprint", move || api::factory_blueprint_approve(&core, &wire::BlueprintApproveParams { run_id, revision_id, expected_sha256 }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn decision_resolve(decision_id: String, answer: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::DecisionResolveResult, BridgeError> {
    let core = state.inner().clone();
    blocking("resolve a factory decision", move || api::factory_decision_resolve(&core, &wire::DecisionResolveParams { decision_id, answer }).map_err(BridgeError::from)).await
}

#[tauri::command]
async fn sandbox_preflight(
    provider: Option<wire::FactorySandboxProvider>,
    run_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::SandboxPreflightResult, BridgeError> {
    let core = state.inner().clone();
    blocking("check the factory sandboxes", move || {
        api::factory_sandbox_preflight(&core, &wire::SandboxPreflightParams { provider, run_id }).map_err(BridgeError::from)
    })
    .await
}

#[tauri::command]
async fn list_trails(include_archived: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ListTrailsResult, BridgeError> {
    let include_archived = include_archived.unwrap_or_default();
    let core = state.inner().clone();
    blocking("list trails", move || api::list_trails(&core, include_archived)).await
}

#[tauri::command]
async fn read_trail(trail_id: String, refresh: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ReadTrailResult, BridgeError> {
    let refresh = refresh.unwrap_or_default();
    let core = state.inner().clone();
    blocking("read trail", move || api::read_trail(&core, &trail_id, refresh)).await
}

#[tauri::command]
async fn create_trail(title: String, workspace_id: Option<String>, session_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::CreateTrailResult, BridgeError> {
    let core = state.inner().clone();
    blocking("create trail", move || api::create_trail(&core, &wire::CreateTrailParams { title, workspace_id, session_id })).await
}

#[tauri::command]
async fn update_trail(trail_id: String, title: Option<String>, archived: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::UpdateTrailResult, BridgeError> {
    let core = state.inner().clone();
    blocking("update trail", move || api::update_trail(&core, &wire::UpdateTrailParams { trail_id, title, archived })).await
}

#[tauri::command]
async fn add_trail_member(trail_id: String, member: wire::TrailMemberRef, state: State<'_, Arc<BridgeCore>>) -> Result<wire::AddTrailMemberResult, BridgeError> {
    let core = state.inner().clone();
    blocking("add to trail", move || api::add_trail_member(&core, &trail_id, &member)).await
}

#[tauri::command]
async fn remove_trail_member(trail_id: String, member: wire::TrailMemberRef, state: State<'_, Arc<BridgeCore>>) -> Result<wire::RemoveTrailMemberResult, BridgeError> {
    let core = state.inner().clone();
    blocking("remove from trail", move || api::remove_trail_member(&core, &trail_id, &member)).await
}

#[tauri::command]
async fn preview_trail_brief(trail_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::PreviewTrailBriefResult, BridgeError> {
    let core = state.inner().clone();
    blocking("preview trail brief", move || api::preview_trail_brief(&core, &trail_id)).await
}

#[tauri::command]
async fn carry_trail_brief(trail_id: String, session_id: String, items: Vec<String>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::CarryTrailBriefResult, BridgeError> {
    let core = state.inner().clone();
    blocking("start chat on trail", move || api::carry_trail_brief(&core, &wire::CarryTrailBriefParams { trail_id, session_id, items })).await
}

#[tauri::command]
async fn list_trail_candidates(trail_id: String, kind: wire::TrailMemberKind, query: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ListTrailCandidatesResult, BridgeError> {
    let core = state.inner().clone();
    blocking("list trail candidates", move || api::list_trail_candidates(&core, &wire::ListTrailCandidatesParams { trail_id, kind, query })).await
}

#[tauri::command]
async fn get_trail_grouping(preview: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GetTrailGroupingResult, BridgeError> {
    let core = state.inner().clone();
    blocking("read trail grouping", move || api::get_trail_grouping(&core, preview.unwrap_or_default())).await
}

#[tauri::command]
async fn set_trail_grouping(enabled: bool, state: State<'_, Arc<BridgeCore>>) -> Result<wire::SetTrailGroupingResult, BridgeError> {
    let core = state.inner().clone();
    blocking("set trail grouping", move || api::set_trail_grouping(&core, enabled)).await
}

#[tauri::command]
async fn answer_trail_suggestion(session_id: String, accept: bool, state: State<'_, Arc<BridgeCore>>) -> Result<wire::AnswerTrailSuggestionResult, BridgeError> {
    let core = state.inner().clone();
    blocking("answer a trail question", move || api::answer_trail_suggestion(&core, &session_id, accept)).await
}

#[tauri::command]
async fn dissolve_trail(trail_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::DissolveTrailResult, BridgeError> {
    let core = state.inner().clone();
    blocking("ungroup a trail", move || api::dissolve_trail(&core, &trail_id)).await
}

#[tauri::command]
async fn list_outgoing(session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ListOutgoingResult, BridgeError> {
    let core = state.inner().clone();
    blocking("drafted messages", move || api::list_outgoing(&core, &session_id)).await
}

#[tauri::command]
async fn update_outgoing(id: String, revision: u32, body: Option<String>, apply_fixes: Option<bool>, attachments: Option<Vec<String>>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::UpdateOutgoingResult, BridgeError> {
    let apply_fixes = apply_fixes.unwrap_or_default();
    let core = state.inner().clone();
    blocking("edit drafted message", move || api::update_outgoing(&core, &id, revision, body.as_deref(), apply_fixes, attachments.as_deref())).await
}

#[tauri::command]
async fn send_outgoing(id: String, revision: u32, approved: Option<bool>, approval_token: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::SendOutgoingResult, BridgeError> {
    let core = state.inner().clone();
    blocking("send drafted message", move || api::send_outgoing(&core, &id, revision, approved, approval_token.as_deref())).await
}

#[tauri::command]
async fn copy_outgoing(id: String, revision: u32, state: State<'_, Arc<BridgeCore>>) -> Result<wire::CopyOutgoingResult, BridgeError> {
    let core = state.inner().clone();
    blocking("copy drafted message", move || api::copy_outgoing(&core, &id, revision)).await
}

#[tauri::command]
async fn read_outgoing_attachment(id: String, index: u32, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ReadOutgoingAttachmentResult, BridgeError> {
    let core = state.inner().clone();
    blocking("read drafted image", move || api::read_outgoing_attachment(&core, &id, index)).await
}

#[tauri::command]
async fn discard_outgoing(id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::DiscardOutgoingResult, BridgeError> {
    let core = state.inner().clone();
    blocking("discard drafted message", move || api::discard_outgoing(&core, &id)).await
}

#[tauri::command]
async fn github_session_prs(session_id: String, refresh: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubSessionPrsResult, BridgeError> {
    let refresh = refresh.unwrap_or_default();
    let core = state.inner().clone();
    blocking("chat pull requests", move || api::github_session_prs(&core, &session_id, refresh)).await
}

#[tauri::command]
async fn github_sidebar_prs(refresh: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubSidebarPrsResult, BridgeError> {
    let refresh = refresh.unwrap_or_default();
    let core = state.inner().clone();
    blocking("chat list pull requests", move || api::github_sidebar_prs(&core, refresh)).await
}

#[tauri::command]
async fn github_attach_pr(session_id: String, reference: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::GithubAttachPrResult, BridgeError> {
    let core = state.inner().clone();
    blocking("attach pull request", move || api::github_attach_pr(&core, &session_id, &reference)).await
}

#[tauri::command]
async fn browser_bridge_state(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<browser_bridge::BrowserBridgeSnapshot, BridgeError> {
    // Off the async runtime like every other core call: these take the
    // browser supervisor's lock and copy screenshot data while holding it.
    let core = state.inner().clone();
    blocking("Browser state", move || api::browser_bridge_state(&core)).await
}

#[tauri::command]
async fn browser_frame(
    state: State<'_, Arc<BridgeCore>>,
    after_revision: u64,
) -> Result<Option<browser_bridge::BrowserFrame>, BridgeError> {
    let core = state.inner().clone();
    blocking("Browser frame", move || api::browser_frame(&core, after_revision)).await
}

#[tauri::command]
async fn install_browser_native_host(state: State<'_, Arc<BridgeCore>>) -> Result<String, BridgeError> {
    let core = state.inner().clone();
    blocking("Native host registration", move || api::install_browser_native_host(&core)).await
}

#[tauri::command]
async fn browser_action(
    request: browser_bridge::BrowserActionRequest,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<String, BridgeError> {
    let core = state.inner().clone();
    blocking("Browser action", move || api::browser_action(&core, request)).await
}

#[tauri::command]
async fn set_browser_permission(
    permission: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Browser permission", move || api::set_browser_permission(&core, &permission)).await
}

#[tauri::command]
async fn resolve_browser_approval(
    approval_id: String,
    allow: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Browser approval", move || api::resolve_browser_approval(&core, &approval_id, allow)).await
}

#[tauri::command]
async fn takeover_browser(state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Browser takeover", move || api::takeover_browser(&core)).await
}

#[tauri::command]
async fn request_clone(
    session_id: String,
    domain: String,
    browser: bridge_protocol::messages::CloneBrowserKind,
    sign_in_path: bridge_protocol::messages::CloneSignInPath,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Option<bridge_protocol::messages::CloneSnapshot>, BridgeError> {
    let core = Arc::clone(state.inner());
    let params = bridge_protocol::messages::RequestCloneParams {
        session_id,
        domain,
        browser,
        sign_in_path,
    };
    blocking("request_clone", move || api::request_clone(&core, &params)).await
}

#[tauri::command]
async fn clone_state(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Option<bridge_protocol::messages::CloneSnapshot>, BridgeError> {
    let core = Arc::clone(state.inner());
    blocking("clone_state", move || api::clone_state(&core, &session_id)).await
}

#[tauri::command]
async fn takeover_clone(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    api::takeover_clone(state.inner(), &session_id)
}

#[tauri::command]
async fn hand_back_clone(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    api::hand_back_clone(state.inner(), &session_id)
}

#[tauri::command]
async fn destroy_clone(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = Arc::clone(state.inner());
    blocking("destroy_clone", move || api::destroy_clone(&core, &session_id)).await
}

#[tauri::command]
async fn clone_input(
    session_id: String,
    input: bridge_protocol::messages::CloneInputEvent,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = Arc::clone(state.inner());
    blocking("clone_input", move || api::clone_input(&core, &session_id, &input)).await
}

#[tauri::command]
async fn resolve_clone_request(
    session_id: String,
    allow: bool,
    request_id: String,
    sign_in_path: bridge_protocol::messages::CloneSignInPath,
    ttl_minutes: u64,
    agent_vision: Option<bool>,
    browser: Option<bridge_protocol::messages::CloneBrowserKind>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Option<bridge_protocol::messages::CloneSnapshot>, BridgeError> {
    let core = Arc::clone(state.inner());
    blocking("resolve_clone_request", move || api::resolve_clone_request(&core, &session_id, allow, &request_id, sign_in_path, ttl_minutes, agent_vision, browser)).await
}

#[tauri::command]
async fn read_clone_settings(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CloneSettingsSnapshot, BridgeError> {
    api::read_clone_settings(state.inner())
}

#[tauri::command]
async fn write_clone_settings(settings: bridge_protocol::messages::CloneSettings, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CloneSettingsSnapshot, BridgeError> {
    api::write_clone_settings(state.inner(), &settings)
}

#[tauri::command]
async fn list_api_keys(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ApiKeysSnapshot, BridgeError> {
    api::list_api_keys(state.inner())
}

/// Save an API key for every chat. The value goes to the macOS Keychain.
#[tauri::command]
async fn save_api_key(
    name: String,
    hosts: Vec<String>,
    value: Option<String>,
    from_reference: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ApiKeysSnapshot, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::SaveApiKeyParams { name, hosts, value, from_reference };
    blocking("Save key", move || api::save_api_key(&core, &params)).await
}

#[tauri::command]
async fn forget_api_key(reference: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ApiKeysSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Forget key", move || api::forget_api_key(&core, &reference)).await
}

#[tauri::command]
async fn clone_requests(state: State<'_, Arc<BridgeCore>>) -> Result<Vec<bridge_protocol::messages::CloneRequest>, BridgeError> {
    Ok(api::clone_requests(state.inner()))
}

#[tauri::command]
async fn detach_browser(state: State<'_, Arc<BridgeCore>>) -> Result<String, BridgeError> {
    let core = state.inner().clone();
    blocking("Browser detach", move || api::detach_browser(&core)).await
}

#[tauri::command]
async fn route_browser(
    request: browser_bridge::BrowserRouteRequest,
) -> browser_bridge::BrowserRouteDecision {
    api::route_browser(request)
}

#[tauri::command]
async fn browser_skills() -> Vec<browser_bridge::BrowserSkill> {
    api::browser_skills()
}

#[tauri::command]
async fn configure_remote_browser(
    config: Option<browser_bridge::RemoteBrowserConfig>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Remote browser configuration", move || {
        api::configure_remote_browser(&core, config)
    })
    .await
}

#[tauri::command]
async fn start_remote_browser(
    initial_url: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<serde_json::Value, BridgeError> {
    let core = state.inner().clone();
    blocking("Remote browser", move || api::start_remote_browser(&core, &initial_url)).await
}

#[tauri::command]
async fn marketplace_catalog() -> Result<marketplace::MarketplaceCatalog, BridgeError> {
    blocking("Marketplace catalog", || Ok(api::marketplace_catalog())).await
}

#[tauri::command]
async fn marketplace_app_auth_states(
) -> Result<Vec<marketplace::MarketplaceAppAuthState>, BridgeError> {
    blocking("Marketplace auth", api::marketplace_app_auth_states).await
}

#[tauri::command]
async fn skill_catalog(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<skill_marketplace::SkillCatalog, BridgeError> {
    let core = state.inner().clone();
    blocking("Skill discovery", move || api::skill_catalog(&core)).await
}

#[tauri::command]
async fn skill_suggestions(
    query: String,
    provider: skill_marketplace::SkillProvider,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<skill_marketplace::CapabilitySuggestion>, BridgeError> {
    let core = state.inner().clone();
    blocking("Skill suggestion", move || api::skill_suggestions(&core, &query, provider)).await
}

#[tauri::command]
async fn preview_skill_change(
    skill_id: String,
    action: skill_marketplace::SkillAction,
    targets: Vec<skill_marketplace::SkillProvider>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<skill_marketplace::SkillPreview, BridgeError> {
    let core = state.inner().clone();
    blocking("Skill preview", move || {
        api::preview_skill_change(&core, &skill_id, action, &targets)
    })
    .await
}

#[tauri::command]
async fn execute_skill_change(
    confirmation_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<skill_marketplace::SkillActionResult>, BridgeError> {
    let core = state.inner().clone();
    blocking("Skill installer", move || api::execute_skill_change(&core, &confirmation_id)).await
}

#[tauri::command]
async fn list_shared_skills(
    owner_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SharedSkillList, BridgeError> {
    let core = state.inner().clone();
    blocking("Shared skills", move || api::list_shared_skills(&core, &owner_id)).await
}

#[tauri::command]
async fn preview_shared_skill_publish(
    skill_id: String,
    owner_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SharedSkillPublishPreview, BridgeError> {
    let core = state.inner().clone();
    blocking("Shared skill preview", move || {
        api::preview_shared_skill_publish(&core, &bridge_protocol::messages::PreviewSharedSkillPublishParams { skill_id, owner_id })
    })
    .await
}

#[tauri::command]
async fn publish_shared_skill(
    confirmation_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SharedSkill, BridgeError> {
    let core = state.inner().clone();
    blocking("Shared skill publish", move || api::publish_shared_skill(&core, &confirmation_id)).await
}

#[tauri::command]
async fn remove_shared_skill(
    owner_id: String,
    record_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SharedSkillList, BridgeError> {
    let core = state.inner().clone();
    blocking("Shared skill removal", move || {
        api::remove_shared_skill(&core, &bridge_protocol::messages::RemoveSharedSkillParams { owner_id, record_id })
    })
    .await
}

#[tauri::command]
async fn automation_catalog(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<automations::AutomationCatalog, BridgeError> {
    let core = state.inner().clone();
    blocking("Automation discovery", move || api::automation_catalog(&core)).await
}

#[tauri::command]
async fn save_automation(
    provider: automations::AutomationProvider,
    id: Option<String>,
    prompt: String,
    schedule_expression: String,
    recurring: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<automations::AutomationSaveResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Automation update", move || {
        api::save_automation(&core, provider, id.as_deref(), &prompt, &schedule_expression, recurring)
    })
    .await
}

#[tauri::command]
async fn execute_automation_action(
    provider: automations::AutomationProvider,
    id: String,
    action: automations::AutomationAction,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<automations::AutomationActionResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Automation update", move || {
        api::execute_automation_action(&core, provider, &id, action)
    })
    .await
}

// --- workflows -----------------------------------------------------------------

#[tauri::command]
async fn list_workflows(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowList, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflows", move || api::list_workflows(&core)).await
}

#[tauri::command]
async fn get_workflow(
    workflow_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflows", move || {
        api::get_workflow(&core, &bridge_protocol::messages::GetWorkflowParams { workflow_id })
    })
    .await
}

#[tauri::command]
async fn save_workflow(
    workflow_id: Option<String>,
    definition: bridge_protocol::messages::WorkflowDefinition,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SaveWorkflowResult, BridgeError> {
    let core = state.inner().clone();
    // Validation may read Claude's connector configuration, a subprocess.
    blocking("Workflow update", move || {
        api::save_workflow(&core, &bridge_protocol::messages::SaveWorkflowParams { workflow_id, definition })
    })
    .await
}

#[tauri::command]
async fn approve_workflow(
    workflow_id: String,
    revision_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow update", move || {
        api::approve_workflow(&core, &bridge_protocol::messages::ApproveWorkflowParams { workflow_id, revision_id })
    })
    .await
}

#[tauri::command]
async fn share_workflow(
    workflow_id: String,
    team_owner_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ShareWorkflowResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Share workflow", move || {
        api::share_workflow(&core, &bridge_protocol::messages::ShareWorkflowParams { workflow_id, team_owner_id })
    })
    .await
}

#[tauri::command]
async fn copy_workflow_to_personal(
    workflow_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SaveWorkflowResult, BridgeError> {
    let core = state.inner().clone();
    // Validation may read Claude's connector configuration, a subprocess.
    blocking("Workflow update", move || {
        api::copy_workflow_to_personal(&core, &bridge_protocol::messages::CopyWorkflowToPersonalParams { workflow_id })
    })
    .await
}

#[tauri::command]
async fn revoke_always_allow(
    workflow_id: String,
    tool_identity: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow update", move || {
        api::revoke_always_allow(&core, &bridge_protocol::messages::RevokeAlwaysAllowParams { workflow_id, tool_identity })
    })
    .await
}

#[tauri::command]
async fn delete_workflow(
    workflow_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UnitResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow update", move || {
        api::delete_workflow(&core, &bridge_protocol::messages::DeleteWorkflowParams { workflow_id })
    })
    .await
}

#[tauri::command]
async fn set_workflow_enabled(
    workflow_id: String,
    enabled: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow update", move || {
        api::set_workflow_enabled(&core, &bridge_protocol::messages::SetWorkflowEnabledParams { workflow_id, enabled })
    })
    .await
}

#[tauri::command]
async fn workflow_options(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowOptions, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow options", move || Ok(api::workflow_options(&core))).await
}

#[tauri::command]
async fn run_workflow(
    workflow_id: String,
    request_id: String,
    dry_run: Option<bool>,
    event: Option<bridge_protocol::messages::WorkflowEventSample>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::RunWorkflowResult, BridgeError> {
    let dry_run = dry_run.unwrap_or_default();
    let core = state.inner().clone();
    blocking("Workflow run", move || {
        api::run_workflow(&core, &bridge_protocol::messages::RunWorkflowParams { workflow_id, request_id, dry_run, event })
    })
    .await
}

#[tauri::command]
async fn preview_workflow_trigger(
    trigger: bridge_protocol::messages::WorkflowTrigger,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowTriggerPreview, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow trigger preview", move || {
        api::preview_workflow_trigger(&core, &bridge_protocol::messages::PreviewWorkflowTriggerParams { trigger })
    })
    .await
}

#[tauri::command]
async fn list_workflow_templates(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowTemplateList, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow templates", move || api::list_workflow_templates(&core)).await
}

#[tauri::command]
async fn refresh_workflow_connectors(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowOptions, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow connectors", move || Ok(api::refresh_workflow_connectors(&core))).await
}

#[tauri::command]
async fn cancel_workflow_run(
    run_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowRunSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow run", move || {
        api::cancel_workflow_run(&core, &bridge_protocol::messages::CancelWorkflowRunParams { run_id })
    })
    .await
}

#[tauri::command]
async fn list_workflow_runs(
    workflow_id: Option<String>,
    unread_only: Option<bool>,
    limit: i64,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowRunList, BridgeError> {
    let unread_only = unread_only.unwrap_or_default();
    let core = state.inner().clone();
    blocking("Workflow runs", move || {
        api::list_workflow_runs(&core, &bridge_protocol::messages::ListWorkflowRunsParams { workflow_id, unread_only, limit })
    })
    .await
}

#[tauri::command]
async fn draft_workflow_from_text(
    text: String,
    project_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowDraftResult, BridgeError> {
    let core = state.inner().clone();
    // One model turn: a provider process, so off the async runtime.
    blocking("Workflow draft", move || {
        api::draft_workflow_from_text(&core, &bridge_protocol::messages::DraftWorkflowFromTextParams { text, project_id })
    })
    .await
}

#[tauri::command]
async fn draft_workflow_from_session(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowDraftResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow draft", move || {
        api::draft_workflow_from_session(&core, &bridge_protocol::messages::DraftWorkflowFromSessionParams { session_id })
    })
    .await
}

#[tauri::command]
async fn draft_workflow_from_import(
    content: String,
    project_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowImportResult, BridgeError> {
    let core = state.inner().clone();
    // Reads Claude's connector list, a subprocess on a cold cache.
    blocking("Workflow import", move || {
        api::draft_workflow_from_import(&core, &bridge_protocol::messages::DraftWorkflowFromImportParams { content, project_id })
    })
    .await
}

#[tauri::command]
async fn mark_workflow_runs_read(
    run_ids: Vec<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UnitResult, BridgeError> {
    api::mark_workflow_runs_read(state.inner(), &bridge_protocol::messages::MarkWorkflowRunsReadParams { run_ids })
}

#[tauri::command]
async fn start_review(
    workspace_id: String,
    number: u64,
    harnesses: Option<Vec<String>>,
    trigger: Option<bridge_protocol::messages::ReviewTrigger>,
    fresh: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewJobResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Review", move || {
        api::start_review(&core, &bridge_protocol::messages::StartReviewParams { workspace_id, number, harnesses, trigger, fresh })
    })
    .await
}

#[tauri::command]
async fn review_activity(job_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ReviewActivityList, BridgeError> {
    let core = state.inner().clone();
    blocking("Reviews", move || api::review_activity(&core, &bridge_protocol::messages::ReviewActivityParams { job_id })).await
}

#[tauri::command]
async fn review_overview(
    days: Option<u32>,
    repository: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewOverview, BridgeError> {
    let core = state.inner().clone();
    blocking("Reviews", move || api::review_overview(&core, &bridge_protocol::messages::ReviewOverviewParams { days, repository })).await
}

#[tauri::command]
async fn list_reviews(
    workspace_id: String,
    number: Option<u64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewJobList, BridgeError> {
    let core = state.inner().clone();
    blocking("Reviews", move || {
        api::list_reviews(&core, &bridge_protocol::messages::ListReviewsParams { workspace_id, number })
    })
    .await
}

#[tauri::command]
async fn get_review(
    job_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewJobDetail, BridgeError> {
    let core = state.inner().clone();
    blocking("Review", move || api::get_review(&core, &bridge_protocol::messages::GetReviewParams { job_id })).await
}

#[tauri::command]
async fn cancel_review(
    job_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewJobResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Review", move || api::cancel_review(&core, &bridge_protocol::messages::CancelReviewParams { job_id })).await
}

#[tauri::command]
async fn retry_review(
    job_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewJobResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Review", move || api::retry_review(&core, &bridge_protocol::messages::RetryReviewParams { job_id })).await
}

#[tauri::command]
async fn bench_candidates(
    workspace_id: Option<String>,
    session_ids: Option<Vec<String>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::BenchCandidates, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::BenchCandidatesParams { workspace_id, session_ids };
    blocking("Bridge Bench", move || api::bench_candidates(&core, &params)).await
}

#[tauri::command]
async fn bench_estimate(
    task_ids: Vec<String>,
    harness: String,
    model: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::BenchEstimate, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::BenchEstimateParams { task_ids, harness, model };
    blocking("Bridge Bench", move || api::bench_estimate(&core, &params)).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn start_bench(
    task_ids: Vec<String>,
    harness: String,
    model: String,
    effort: Option<String>,
    budget_cents: u32,
    tiers: Option<Vec<bridge_protocol::messages::BenchTier>>,
    judge: Option<bridge_protocol::messages::BenchModel>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::BenchRunResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::StartBenchParams { task_ids, harness, model, effort, budget_cents, tiers, judge };
    blocking("Bridge Bench", move || api::start_bench(&core, &params)).await
}

#[tauri::command]
async fn cancel_bench(
    run_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::BenchRunResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::CancelBenchParams { run_id };
    blocking("Bridge Bench", move || api::cancel_bench(&core, &params)).await
}

#[tauri::command]
async fn bench_run(
    run_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::BenchRunDetail, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::BenchRunParams { run_id };
    blocking("Bridge Bench", move || api::bench_run(&core, &params)).await
}

#[tauri::command]
async fn bench_result(
    run_id: String,
    task_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::BenchResultDetail, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::BenchResultParams { run_id, task_id };
    blocking("Bridge Bench", move || api::bench_result(&core, &params)).await
}

#[tauri::command]
async fn list_bench_runs(
    workspace_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::BenchRunList, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::ListBenchRunsParams { workspace_id };
    blocking("Bridge Bench", move || api::list_bench_runs(&core, &params)).await
}

#[tauri::command]
async fn list_devices(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DeviceList, BridgeError> {
    let core = state.inner().clone();
    blocking("Devices", move || api::list_devices(&core)).await
}

#[tauri::command]
async fn open_device(device: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DeviceStream, BridgeError> {
    let core = state.inner().clone();
    blocking("Devices", move || api::open_device(&core, &bridge_protocol::messages::OpenDeviceParams { device })).await
}

#[tauri::command]
async fn shut_down_device(device: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DeviceShutDown, BridgeError> {
    let core = state.inner().clone();
    blocking("Devices", move || api::shut_down_device(&core, &bridge_protocol::messages::ShutDownDeviceParams { device })).await
}

#[tauri::command]
async fn decide_review(
    job_id: String,
    decisions: Vec<bridge_protocol::messages::ReviewFindingDecisionInput>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewFindingList, BridgeError> {
    let core = state.inner().clone();
    blocking("Review", move || {
        api::decide_review(&core, &bridge_protocol::messages::DecideReviewParams { job_id, decisions })
    })
    .await
}

#[tauri::command]
async fn post_review(
    job_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewJobResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Review", move || api::post_review(&core, &bridge_protocol::messages::PostReviewParams { job_id })).await
}

#[tauri::command]
async fn get_review_job_settings(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewJobSettings, BridgeError> {
    api::get_review_job_settings(state.inner())
}

#[tauri::command]
async fn save_review_job_settings(
    settings: bridge_protocol::messages::ReviewJobSettings,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewJobSettings, BridgeError> {
    api::save_review_job_settings(state.inner(), &bridge_protocol::messages::SaveReviewJobSettingsParams { settings })
}

#[tauri::command]
async fn list_review_repositories(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewRepositoryList, BridgeError> {
    let core = state.inner().clone();
    blocking("Reviews", move || api::list_review_repositories(&core)).await
}

#[tauri::command]
async fn always_allow_tool(
    workflow_id: String,
    session_id: String,
    event_id: i64,
    tool_identity: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::AlwaysAllowToolResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Workflow approval", move || {
        api::always_allow_tool(
            &core,
            &bridge_protocol::messages::AlwaysAllowToolParams { workflow_id, session_id, event_id, tool_identity },
        )
    })
    .await
}

#[tauri::command]
async fn read_workflow_settings(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowSettingsSnapshot, BridgeError> {
    api::read_workflow_settings(state.inner())
}

#[tauri::command]
async fn write_workflow_settings(
    settings: bridge_protocol::messages::WorkflowSettings,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::WorkflowSettingsSnapshot, BridgeError> {
    api::write_workflow_settings(state.inner(), &bridge_protocol::messages::WriteWorkflowSettingsParams { settings })
}

#[tauri::command]
async fn list_managed_agents(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ManagedAgentList, managed_agents::ManagedAgentError> {
    api::list_managed_agents(&state)
}

#[tauri::command]
async fn inspect_managed_agent(
    agent_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ManagedAgentInspection, managed_agents::ManagedAgentError> {
    api::inspect_managed_agent(&state, &agent_id)
}

#[tauri::command]
async fn install_managed_agent(
    agent_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ManagedAgentOperationResult, managed_agents::ManagedAgentError>
{
    api::install_managed_agent(&state, &agent_id)
}

#[tauri::command]
async fn repair_managed_agent(
    agent_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ManagedAgentOperationResult, managed_agents::ManagedAgentError>
{
    api::repair_managed_agent(&state, &agent_id)
}

#[tauri::command]
async fn uninstall_managed_agent(
    agent_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ManagedAgentOperationResult, managed_agents::ManagedAgentError>
{
    api::uninstall_managed_agent(state.inner(), &agent_id)
}

#[tauri::command]
async fn acp_registry(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::AcpRegistrySnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("ACP Registry", move || Ok(api::acp_registry(&core))).await
}

#[tauri::command]
async fn refresh_acp_registry(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::AcpRegistrySnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("ACP Registry refresh", move || Ok(api::refresh_acp_registry(&core))).await
}

#[tauri::command]
async fn install_acp_agent(
    agent_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::AcpRegistrySnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("ACP agent install", move || api::install_acp_agent(&core, &agent_id)).await
}

#[tauri::command]
async fn uninstall_acp_agent(
    agent_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::AcpRegistrySnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("ACP agent removal", move || api::uninstall_acp_agent(&core, &agent_id)).await
}

#[tauri::command]
async fn authenticate_acp_agent(
    agent_id: String,
    method_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::AcpRegistrySnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("ACP agent sign-in", move || api::authenticate_acp_agent(&core, &agent_id, &method_id)).await
}

#[tauri::command]
async fn marketplace_action(
    provider: marketplace::MarketplaceProvider,
    plugin_id: String,
    marketplace: Option<String>,
    action: marketplace::MarketplaceAction,
) -> Result<marketplace::MarketplaceActionResult, BridgeError> {
    api::marketplace_action(provider, &plugin_id, marketplace.as_deref(), action)
}

#[tauri::command]
async fn get_state(state: State<'_, Arc<BridgeCore>>) -> Result<BridgeState, BridgeError> {
    // Waits on the database lock: keep that wait off the async runtime's
    // workers, which every other invoke shares.
    let core = state.inner().clone();
    blocking("State read", move || api::get_state(&core)).await
}

#[tauri::command]
async fn get_app_state(state: State<'_, Arc<BridgeCore>>) -> Result<BridgeState, BridgeError> {
    let core = state.inner().clone();
    blocking("State read", move || api::get_app_state(&core)).await
}

#[tauri::command]
async fn get_app_state_delta(
    since: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::app_state_delta::AppStateDelta, BridgeError> {
    let core = state.inner().clone();
    blocking("State read", move || api::get_app_state_delta(&core, since.as_deref(), None)).await
}

#[tauri::command]
async fn get_session(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::store::SessionLookup, BridgeError> {
    let core = state.inner().clone();
    blocking("Session read", move || api::get_session(&core, &session_id)).await
}

#[tauri::command]
async fn list_sessions(
    kind: Option<String>,
    cursor: Option<String>,
    limit: Option<u32>,
    include_archived: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::store::SessionPage, BridgeError> {
    let core = state.inner().clone();
    blocking("Session list", move || {
        api::list_sessions(
            &core,
            kind.as_deref(),
            cursor.as_deref(),
            limit,
            include_archived.unwrap_or(false),
        )
    })
    .await
}

#[tauri::command]
async fn get_session_forest(
    session_id: String,
    limit: Option<u32>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<SessionForestSnapshot, BridgeError> {
    // Git may be slow on large repositories or during index contention. Never
    // run it on the macOS event loop or while holding the global SQLite lock.
    let core = state.inner().clone();
    blocking("Repository refresh", move || api::get_session_forest(&core, &session_id, limit)).await
}

#[tauri::command]
async fn get_earlier_entries(
    session_id: String,
    before_entry_id: String,
    limit: Option<u32>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::model::EarlierSessionEntries, BridgeError> {
    let core = state.inner().clone();
    blocking("Earlier history", move || {
        api::get_earlier_entries(&core, &session_id, &before_entry_id, limit)
    })
    .await
}

#[tauri::command]
async fn get_session_history(
    session_id: String,
    cursor: Option<String>,
    max_entries: Option<u32>,
    max_bytes: Option<u32>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::model::SessionHistoryPage, BridgeError> {
    let core = state.inner().clone();
    blocking("Chat history", move || {
        api::get_session_history(&core, &session_id, cursor.as_deref(), max_entries, max_bytes)
    })
    .await
}

#[tauri::command]
async fn get_session_forest_digest(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<api::ForestDigest, BridgeError> {
    let core = state.inner().clone();
    blocking("Forest digest", move || {
        api::get_session_forest_digest(&core, &session_id)
    })
    .await
}

#[tauri::command]
async fn get_context_breakdown(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<api::ContextBreakdownResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Context breakdown", move || {
        api::get_context_breakdown(&core, &session_id)
    })
    .await
}

#[tauri::command]
async fn get_context_windows(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<api::ContextWindowsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Context windows", move || api::get_context_windows(&core, &session_id)).await
}

#[tauri::command]
async fn get_context_breakdown_digest(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<api::ContextBreakdownDigestResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Context breakdown digest", move || {
        api::get_context_breakdown_digest(&core, &session_id)
    })
    .await
}

#[tauri::command]
async fn create_completion_plan(
    session_id: String,
    acceptance_criteria: Vec<String>,
    changed_paths: Vec<String>,
    repository_commands: Vec<String>,
    markdown_projection: Option<String>,
    markdown_committed: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<completion::CompletionSummary, BridgeError> {
    let core = state.inner().clone();
    blocking("Completion planning", move || {
        api::create_completion_plan(
            &core,
            &session_id,
            acceptance_criteria,
            changed_paths,
            repository_commands,
            markdown_projection,
            markdown_committed,
        )
    })
    .await
}

#[tauri::command]
async fn reverify_superseded(
    attempt_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<completion::CompletionSummary, BridgeError> {
    let core = state.inner().clone();
    blocking("Reverify superseded completion", move || {
        api::reverify_superseded(&core, &attempt_id)
    })
    .await
}

#[tauri::command]
async fn record_completion_check(
    attempt_id: String,
    run: completion::CheckRun,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<completion::CompletionSummary, BridgeError> {
    api::record_completion_check(state.inner(), &attempt_id, &run)
}

#[tauri::command]
async fn waive_completion(
    attempt_id: String,
    check_ids: Vec<String>,
    reason: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<completion::CompletionSummary, BridgeError> {
    api::waive_completion(state.inner(), &attempt_id, &check_ids, &reason)
}

#[tauri::command]
async fn workspace_base_divergence(
    session_id: String,
    fetch: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::git::BaseBranchDivergence, BridgeError> {
    api::workspace_base_divergence(state.inner(), &session_id, fetch)
}

#[tauri::command]
async fn session_checkout_divergence(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::git::BaseBranchDivergence, BridgeError> {
    api::session_checkout_divergence(state.inner(), &session_id)
}

#[tauri::command]
async fn refresh_workspace_base(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::git::BaseBranchDivergence, BridgeError> {
    api::refresh_workspace_base(state.inner(), &session_id)
}

#[tauri::command]
async fn pending_worker_adoptions(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<bridge_core::worker_adoption::WorkerRepositoryBinding>, BridgeError> {
    api::pending_worker_adoptions(state.inner(), &session_id)
}

#[tauri::command]
async fn list_worktrees(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<bridge_core::worktree_registry::WorktreeInventoryEntry>, BridgeError> {
    api::list_worktrees(state.inner())
}

#[tauri::command]
async fn worktree_usage(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::worktree_registry::WorktreeUsage, BridgeError> {
    api::worktree_usage(state.inner())
}

#[tauri::command]
async fn archive_chat(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::worktree_registry::ArchiveChatResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Archive chat", move || api::archive_chat(&core, &session_id)).await
}

#[tauri::command]
async fn get_chat_layout(state: State<'_, Arc<BridgeCore>>) -> Result<wire::ChatLayout, BridgeError> {
    let core = state.inner().clone();
    blocking("read the chat layout", move || api::get_chat_layout(&core)).await
}

#[tauri::command]
async fn arrange_chats(
    pinned: Option<Vec<String>>,
    order: Option<Vec<String>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ChatLayout, BridgeError> {
    let core = state.inner().clone();
    blocking("arrange chats", move || api::arrange_chats(&core, &wire::ArrangeChatsParams { pinned, order })).await
}

#[tauri::command]
async fn get_project_layout(state: State<'_, Arc<BridgeCore>>) -> Result<wire::ProjectLayout, BridgeError> {
    let core = state.inner().clone();
    blocking("read the project layout", move || api::get_project_layout(&core)).await
}

#[tauri::command]
async fn create_project_group(
    name: String,
    parent_id: Option<String>,
    index: Option<u32>,
    color: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::CreateProjectGroupResult, BridgeError> {
    let core = state.inner().clone();
    blocking("create a project group", move || {
        api::create_project_group(&core, &wire::CreateProjectGroupParams { name, parent_id, index, color })
    })
    .await
}

#[tauri::command]
async fn update_project_group(
    id: String,
    name: Option<String>,
    color: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ProjectLayout, BridgeError> {
    let core = state.inner().clone();
    blocking("update a project group", move || api::update_project_group(&core, &wire::UpdateProjectGroupParams { id, name, color })).await
}

#[tauri::command]
async fn delete_project_group(id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ProjectLayout, BridgeError> {
    let core = state.inner().clone();
    blocking("delete a project group", move || api::delete_project_group(&core, &wire::DeleteProjectGroupParams { id })).await
}

#[tauri::command]
async fn arrange_projects(
    container: wire::ProjectContainer,
    children: Vec<wire::ProjectItem>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ProjectLayout, BridgeError> {
    let core = state.inner().clone();
    blocking("arrange projects", move || api::arrange_projects(&core, &wire::ArrangeProjectsParams { container, children })).await
}

#[tauri::command]
async fn set_project_collapsed(
    item: wire::ProjectItem,
    collapsed: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ProjectLayout, BridgeError> {
    let core = state.inner().clone();
    blocking("fold a project", move || api::set_project_collapsed(&core, &wire::SetProjectCollapsedParams { item, collapsed })).await
}

#[tauri::command]
async fn list_archived_chats(
    query: Option<String>,
    offset: Option<u32>,
    root_session_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ArchivedChatsResult, BridgeError> {
    let offset = offset.unwrap_or_default();
    let query = query.unwrap_or_default();
    api::list_archived_chats(state.inner(), &bridge_protocol::messages::ListArchivedChatsParams { query, offset, root_session_id })
}

#[tauri::command]
async fn unarchive_chat(session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    api::unarchive_chat(state.inner(), &session_id)
}

#[tauri::command]
async fn rename_chat(session_id: String, title: String, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    api::rename_chat(state.inner(), &session_id, &title)
}

#[tauri::command]
async fn get_worker_settings(workspace_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::WorkerSettings, BridgeError> {
    api::get_worker_settings(state.inner(), &workspace_id)
}

#[tauri::command]
async fn save_worker_settings(workspace_id: String, settings: bridge_protocol::messages::WorkerSettings, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::WorkerSettings, BridgeError> {
    api::save_worker_settings(state.inner(), &workspace_id, &settings)
}

#[tauri::command]
async fn get_chat_defaults(project_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ChatDefaultsView, BridgeError> { api::get_chat_defaults(state.inner(),project_id.as_deref()) }
#[tauri::command]
async fn save_chat_defaults(project_id: Option<String>, expected_revision:u32, defaults:bridge_protocol::messages::ChatDefaults, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ChatDefaultsView, BridgeError> { api::save_chat_defaults(state.inner(),&bridge_protocol::messages::SaveChatDefaultsParams {project_id,expected_revision,defaults}) }
#[tauri::command]
async fn account_status(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AccountStatus, BridgeError> { api::account_status(state.inner()) }
#[tauri::command]
async fn begin_account_sign_in(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::BeginAccountSignIn, BridgeError> { api::begin_account_sign_in(state.inner()) }
#[tauri::command]
async fn cancel_account_sign_in(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AccountStatus, BridgeError> { api::cancel_account_sign_in(state.inner()) }
#[tauri::command]
async fn sign_out_account(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AccountStatus, BridgeError> { api::sign_out_account(state.inner()) }
#[tauri::command]
async fn sync_status(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SyncStatus, BridgeError> { api::sync_status(state.inner()) }
#[tauri::command]
async fn set_sync_collection(collection: String, enabled: bool, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SyncStatus, BridgeError> { api::set_sync_collection(state.inner(), &bridge_protocol::messages::SetSyncCollectionParams { collection, enabled }) }
#[tauri::command]
async fn run_sync_now(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SyncStatus, BridgeError> { api::run_sync_now(state.inner()) }
#[tauri::command]
async fn acknowledge_managed_notice(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SyncStatus, BridgeError> { api::acknowledge_managed_notice(state.inner()) }
#[tauri::command]
async fn telemetry_status(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::TeamTelemetryStatus, BridgeError> { api::telemetry_status(state.inner()) }
#[tauri::command]
async fn acknowledge_telemetry_notice(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SyncStatus, BridgeError> { api::acknowledge_telemetry_notice(state.inner()) }
#[tauri::command]
async fn list_sync_devices(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SyncDevices, BridgeError> {
    let core = state.inner().clone();
    blocking("List sync devices", move || api::list_sync_devices(&core)).await
}
#[tauri::command]
async fn revoke_sync_device(device_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SyncDevices, BridgeError> {
    let core = state.inner().clone();
    blocking("Revoke sync device", move || api::revoke_sync_device(&core, &bridge_protocol::messages::RevokeSyncDeviceParams { device_id })).await
}
#[tauri::command]
async fn delete_cloud_data(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SyncStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Delete cloud data", move || api::delete_cloud_data(&core)).await
}
#[tauri::command]
async fn list_cloud_owners(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CloudOwners, BridgeError> {
    let core = state.inner().clone();
    blocking("List cloud owners", move || api::list_cloud_owners(&core)).await
}
#[tauri::command]
async fn leave_cloud_owner(owner_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CloudOwners, BridgeError> {
    let core = state.inner().clone();
    blocking("Leave cloud owner", move || api::leave_cloud_owner(&core, &bridge_protocol::messages::LeaveCloudOwnerParams { owner_id })).await
}
#[tauri::command]
async fn share_taste_rule(record_id: String, team_owner_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ShareTasteRuleResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Share taste rule", move || api::share_taste_rule(&core, &bridge_protocol::messages::ShareTasteRuleParams { record_id, team_owner_id })).await
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn propose_playbook(
    org_id: String,
    target_owner_id: String,
    title: String,
    text: String,
    rule_kind: Option<String>,
    path_globs: Option<Vec<String>>,
    reason: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::Playbook, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::ProposePlaybookParams { org_id, target_owner_id, title, text, rule_kind, path_globs: path_globs.unwrap_or_default(), reason };
    blocking("Propose playbook", move || api::propose_playbook(&core, &params)).await
}
#[tauri::command]
async fn list_my_playbooks(org_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::MyPlaybooks, BridgeError> {
    let core = state.inner().clone();
    blocking("List my playbooks", move || api::list_my_playbooks(&core, &bridge_protocol::messages::ListMyPlaybooksParams { org_id })).await
}
#[tauri::command]
async fn list_playbook_drafts(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PlaybookDrafts, BridgeError> {
    let core = state.inner().clone();
    blocking("List playbook drafts", move || api::list_playbook_drafts(&core)).await
}
#[tauri::command]
async fn resolve_playbook_draft(
    draft_id: String,
    action: bridge_protocol::messages::PlaybookDraftAction,
    target_owner_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ResolvePlaybookDraftResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Resolve playbook draft", move || api::resolve_playbook_draft(&core, &bridge_protocol::messages::ResolvePlaybookDraftParams { draft_id, action, target_owner_id })).await
}
#[tauri::command]
async fn list_companions(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CompanionList, BridgeError> {
    let core = state.inner().clone();
    blocking("List paired iPhones", move || api::list_companions(&core)).await
}
#[tauri::command]
async fn begin_companion_pairing(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CompanionPairing, BridgeError> {
    let core = state.inner().clone();
    blocking("Pair an iPhone", move || api::begin_companion_pairing(&core)).await
}
#[tauri::command]
async fn remove_companion(companion_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CompanionList, BridgeError> {
    let core = state.inner().clone();
    blocking("Remove a paired iPhone", move || api::remove_companion(&core, &bridge_protocol::messages::RemoveCompanionParams { companion_id })).await
}
#[tauri::command]
async fn save_companion_settings(settings: bridge_protocol::messages::CompanionSettings, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CompanionSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Save iPhone settings", move || api::save_companion_settings(&core, &bridge_protocol::messages::SaveCompanionSettingsParams { settings })).await
}
#[tauri::command]
async fn send_companion_test(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CompanionTestResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Send a test to iPhone", move || api::send_companion_test(&core)).await
}
#[tauri::command]
async fn slack_status(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SlackStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Read the Slack connection", move || api::slack_status(&core)).await
}
#[tauri::command]
async fn connect_slack(app_token: String, bot_token: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SlackStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Connect Slack", move || api::connect_slack(&core, &bridge_protocol::messages::ConnectSlackParams { app_token, bot_token })).await
}
#[tauri::command]
async fn disconnect_slack(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SlackStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Disconnect Slack", move || api::disconnect_slack(&core)).await
}
#[tauri::command]
async fn slack_directory(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SlackDirectory, BridgeError> {
    let core = state.inner().clone();
    blocking("Read the Slack channels and people", move || api::slack_directory(&core)).await
}
#[tauri::command]
async fn set_slack_channel(channel_id: String, project_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SlackStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Set the Slack channel's project", move || api::set_slack_channel(&core, &bridge_protocol::messages::SetSlackChannelParams { channel_id, project_id })).await
}
#[tauri::command]
async fn set_slack_person(person_id: String, allowed: bool, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SlackStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Set who may ask in Slack", move || api::set_slack_person(&core, &bridge_protocol::messages::SetSlackPersonParams { person_id, allowed })).await
}
#[tauri::command]
async fn set_slack_team_key(key: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SlackStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Save the Claude API key for Slack", move || api::set_slack_team_key(&core, &bridge_protocol::messages::SetSlackTeamKeyParams { key })).await
}
#[tauri::command]
async fn phone_link_status(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PhoneLinkStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Read the phone link", move || api::phone_link_status(&core)).await
}
#[tauri::command]
async fn save_phone_link_settings(settings: bridge_protocol::messages::PhoneLinkSettings, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PhoneLinkStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Save the phone link", move || api::save_phone_link_settings(&core, &bridge_protocol::messages::SavePhoneLinkSettingsParams { settings })).await
}
#[tauri::command]
async fn create_phone_offer(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PhoneOffer, BridgeError> {
    let core = state.inner().clone();
    blocking("Pair a phone", move || api::create_phone_offer(&core)).await
}
#[tauri::command]
async fn cancel_phone_offer(device_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PhoneLinkStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Cancel a pairing code", move || api::cancel_phone_offer(&core, &bridge_protocol::messages::CancelPhoneOfferParams { device_id })).await
}
#[tauri::command]
async fn rename_phone_device(device_id: String, name: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PhoneLinkStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Rename a phone", move || api::rename_phone_device(&core, &bridge_protocol::messages::RenamePhoneDeviceParams { device_id, name })).await
}
#[tauri::command]
async fn revoke_phone_device(device_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PhoneLinkStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Remove a phone", move || api::revoke_phone_device(&core, &bridge_protocol::messages::RevokePhoneDeviceParams { device_id })).await
}
#[tauri::command]
async fn reset_phone_link(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PhoneLinkStatus, BridgeError> {
    let core = state.inner().clone();
    blocking("Reset phone pairing", move || api::reset_phone_link(&core)).await
}
#[tauri::command]
async fn get_app_preferences(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AppPreferences, BridgeError> { api::get_app_preferences(state.inner()) }
#[tauri::command]
async fn save_app_preferences(values: bridge_protocol::messages::AppPreferenceValues, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AppPreferences, BridgeError> { api::save_app_preferences(state.inner(), &bridge_protocol::messages::SaveAppPreferencesParams { values }) }
#[tauri::command]
async fn get_folder_trust(workspace_id: String, account: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::FolderTrust, BridgeError> {
    let core = state.inner().clone();
    blocking("Folder trust", move || api::get_folder_trust(&core, &bridge_protocol::messages::GetFolderTrustParams { workspace_id, account })).await
}
#[tauri::command]
async fn list_themes(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeLibrary, BridgeError> {
    let core = state.inner().clone();
    blocking("Theme list", move || api::list_themes(&core)).await
}
#[tauri::command]
async fn save_theme(expected_revision: u64, theme: serde_json::Value, replace: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeWriteResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::SaveThemeParams { expected_revision, theme, replace: replace.unwrap_or_default() };
    blocking("Theme save", move || api::save_theme(&core, &params)).await
}
#[tauri::command]
async fn remove_theme(expected_revision: u64, theme_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeWriteResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Theme removal", move || api::remove_theme(&core, &bridge_protocol::messages::RemoveThemeParams { expected_revision, theme_id })).await
}
#[tauri::command]
async fn select_themes(expected_revision: u64, light: Option<String>, dark: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeWriteResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Theme choice", move || api::select_themes(&core, &bridge_protocol::messages::SelectThemesParams { expected_revision, light, dark })).await
}

#[tauri::command]
async fn save_theme_pack(expected_revision: u64, collection_id: String, themes: Vec<serde_json::Value>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeWriteResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Theme pack save", move || api::save_theme_pack(&core, &bridge_protocol::messages::SaveThemePackParams { expected_revision, collection_id, themes })).await
}

#[tauri::command]
async fn search_open_vsx(query: String, sort: Option<bridge_protocol::messages::OpenVsxSort>) -> Result<bridge_protocol::messages::OpenVsxSearchResult, BridgeError> {
    blocking("Theme search", move || api::search_open_vsx(&bridge_protocol::messages::SearchOpenVsxParams { query, sort: sort.unwrap_or_default() })).await
}

#[tauri::command]
async fn get_theme_draft(draft_id: String, content_hash: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeDraft, BridgeError> {
    let core = state.inner().clone();
    blocking("Theme draft", move || api::get_theme_draft(&core, &bridge_protocol::messages::GetThemeDraftParams { draft_id, content_hash })).await
}
#[tauri::command]
async fn share_theme(theme_id: String, update: Option<bool>, include_css: Option<bool>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SharedThemePage, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::share_theme(&core, &bridge_protocol::messages::ShareThemeParams { theme_id, update: update.unwrap_or_default(), include_css: include_css.unwrap_or_default() })).await
}
#[tauri::command]
async fn browse_theme_list(list_id: Option<String>, sort: Option<bridge_protocol::messages::ThemeListSort>, mode: Option<bridge_protocol::messages::ThemeAppearance>, query: Option<String>, after: Option<String>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeListPage, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::browse_theme_list(&core, &bridge_protocol::messages::BrowseThemeListParams { list_id, sort: sort.unwrap_or_default(), mode, query, after })).await
}
#[tauri::command]
async fn take_listed_theme(list_id: Option<String>, listing_id: String, hash: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeFile, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::take_listed_theme(&core, &bridge_protocol::messages::TakeListedThemeParams { list_id, listing_id, hash })).await
}
#[tauri::command]
async fn take_linked_theme(link: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeFile, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::take_linked_theme(&core, &bridge_protocol::messages::TakeLinkedThemeParams { link })).await
}
#[tauri::command]
async fn read_listed_picture(list_id: String, picture: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactImage, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::read_listed_picture(&core, &bridge_protocol::messages::ReadListedPictureParams { list_id, picture })).await
}
#[tauri::command]
async fn publish_theme(theme_id: String, list_id: Option<String>, mine: bool, named: Option<bool>, listing_id: Option<String>, include_css: Option<bool>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeListing, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::publish_theme(&core, &bridge_protocol::messages::PublishThemeParams { theme_id, list_id, mine, named: named.unwrap_or_default(), listing_id, include_css: include_css.unwrap_or_default() })).await
}
#[tauri::command]
async fn list_my_listed_themes(core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ThemeListings, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::list_my_listed_themes(&core)).await
}
#[tauri::command]
async fn list_waiting_themes(list_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::WaitingThemes, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::list_waiting_themes(&core, &bridge_protocol::messages::ListWaitingThemesParams { list_id })).await
}
#[tauri::command]
async fn act_on_listed_theme(listing_id: String, action: bridge_protocol::messages::ListedThemeAction, hash: Option<String>, reason: Option<String>, report: Option<bridge_protocol::messages::ThemeReportReason>, core: State<'_, Arc<BridgeCore>>) -> Result<(), bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::act_on_listed_theme(&core, &bridge_protocol::messages::ActOnListedThemeParams { listing_id, action, hash, reason, report })).await
}
#[tauri::command]
async fn download_open_vsx_pack(extension_id: String) -> Result<bridge_protocol::messages::OpenVsxPack, BridgeError> {
    blocking("Theme download", move || api::download_open_vsx_pack(&bridge_protocol::messages::DownloadOpenVsxPackParams { extension_id })).await
}
#[tauri::command]
async fn resolve_chat_settings(workspace_id: Option<String>, overrides:bridge_protocol::messages::ChatDefaults, expected_revision:Option<bridge_protocol::messages::ChatDefaultsRevision>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ResolvedChatSettings, BridgeError> { api::resolve_chat_settings(state.inner(),&bridge_protocol::messages::ResolveChatSettingsParams {workspace_id,overrides,expected_revision}) }
#[tauri::command]
async fn create_configured_chat(workspace_id: Option<String>, overrides:bridge_protocol::messages::ChatDefaults, expected_revision:bridge_protocol::messages::ChatDefaultsRevision, title:Option<String>, tool_selection:Option<bridge_protocol::messages::ChatToolSelection>, auto_mode:Option<bool>, incognito:Option<bool>, cloud:Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ConfiguredChatResult, BridgeError> {
    let core=state.inner().clone();
    tauri::async_runtime::spawn_blocking(move ||api::create_configured_chat(&core,&bridge_protocol::messages::CreateConfiguredChatParams {workspace_id,overrides,expected_revision,title,tool_selection,auto_mode,incognito,cloud})).await.map_err(|e|BridgeError::Invalid(e.to_string()))?
}
#[tauri::command]
async fn create_configured_chat_session(workspace_id: Option<String>, overrides:bridge_protocol::messages::ChatDefaults, expected_revision:bridge_protocol::messages::ChatDefaultsRevision, title:Option<String>, tool_selection:Option<bridge_protocol::messages::ChatToolSelection>, auto_mode:Option<bool>, reserved_id:Option<String>, incognito:Option<bool>, cloud:Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ConfiguredChatSessionResult, BridgeError> {
    let core=state.inner().clone();
    tauri::async_runtime::spawn_blocking(move ||api::create_configured_chat_session_reserved(&core,bridge_protocol::messages::CreateConfiguredChatSessionParams {workspace_id,overrides,expected_revision,title,tool_selection,auto_mode,reserved_id,incognito,cloud})).await.map_err(|e|BridgeError::Invalid(e.to_string()))?
}
/// Answers at once; the warm spawn runs on the core's prewarm worker. The
/// embedded host has one window, so it names no owner.
#[tauri::command]
async fn prewarm_chat(workspace_id: Option<String>, overrides:bridge_protocol::messages::ChatDefaults, expected_revision:bridge_protocol::messages::ChatDefaultsRevision, tool_selection:Option<bridge_protocol::messages::ChatToolSelection>, speed:Option<String>, reserved_id:Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PrewarmChatResult, BridgeError> {
    let core=state.inner().clone();
    tauri::async_runtime::spawn_blocking(move ||api::prewarm_chat(&core,&bridge_protocol::messages::PrewarmChatParams {workspace_id,overrides,expected_revision,tool_selection,speed,reserved_id},None)).await.map_err(|e|BridgeError::Invalid(e.to_string()))?
}
/// Answers at once; the agent starts on its own thread.
#[tauri::command]
async fn warm_chat(session_id:String, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core=state.inner().clone();
    tauri::async_runtime::spawn_blocking(move ||api::warm_chat(&core,&bridge_protocol::messages::WarmChatParams {session_id})).await.map_err(|e|BridgeError::Invalid(e.to_string()))?
}
/// Stops a process: off the async runtime.
#[tauri::command]
async fn cancel_chat_prewarm(reserved_id:String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CancelChatPrewarmResult, BridgeError> {
    let core=state.inner().clone();
    tauri::async_runtime::spawn_blocking(move ||api::cancel_chat_prewarm(&core,&bridge_protocol::messages::CancelChatPrewarmParams {reserved_id})).await.map_err(|e|BridgeError::Invalid(e.to_string()))?
}
#[tauri::command]
async fn get_chat_settings(session_id:String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ChatSessionSettings, BridgeError> { api::get_chat_settings(state.inner(),&session_id) }
#[tauri::command]
async fn update_chat_options(session_id:String,expected_revision:u32,access:bridge_protocol::messages::ChatAccess,active_turn_input:bridge_protocol::messages::ActiveTurnInput,state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ChatSessionSettings, BridgeError> {
    let core=state.inner().clone();
    tauri::async_runtime::spawn_blocking(move ||api::update_chat_options(&core,&bridge_protocol::messages::UpdateChatOptionsParams {session_id,expected_revision,access,active_turn_input})).await.map_err(|e|BridgeError::Invalid(e.to_string()))?
}
// A warm Codex read waits on its runtime, and a save waits on the input lease.
#[tauri::command]
async fn get_chat_tools(session_id:Option<String>,draft:Option<bridge_protocol::messages::ChatToolsDraft>,state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::GetChatToolsResult, BridgeError> {
    let core=state.inner().clone();
    tauri::async_runtime::spawn_blocking(move ||api::get_chat_tools(&core,&bridge_protocol::messages::GetChatToolsParams {session_id,draft})).await.map_err(|e|BridgeError::Invalid(e.to_string()))?
}
#[tauri::command]
async fn update_chat_tools(session_id:String,expected_revision:u32,selection:bridge_protocol::messages::ChatToolSelection,state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::UpdateChatToolsResult, BridgeError> {
    let core=state.inner().clone();
    tauri::async_runtime::spawn_blocking(move ||api::update_chat_tools(&core,&bridge_protocol::messages::UpdateChatToolsParams {session_id,expected_revision,selection})).await.map_err(|e|BridgeError::Invalid(e.to_string()))?
}

#[tauri::command]
async fn get_reviewer_settings(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ReviewerSettingsResult, BridgeError> {
    api::get_reviewer_settings(state.inner())
}

#[tauri::command]
async fn get_limit_recovery_settings(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::LimitRecoverySettings, BridgeError> {
    api::get_limit_recovery_settings(state.inner())
}

#[tauri::command]
async fn save_limit_recovery_settings(settings: bridge_protocol::messages::LimitRecoverySettings, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::LimitRecoverySettings, BridgeError> {
    api::save_limit_recovery_settings(state.inner(), &settings)
}

#[tauri::command]
async fn limit_recovery_status(session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::LimitRecoveryStatus, BridgeError> {
    api::limit_recovery_status(state.inner(), &session_id)
}

#[tauri::command]
async fn cancel_limit_recovery(session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::LimitRecoveryStatus, BridgeError> {
    api::cancel_limit_recovery(state.inner(), &session_id)
}

#[tauri::command]
async fn resume_limit_recovery(session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::LimitRecoveryStatus, BridgeError> {
    // Switching a model stops a provider and the continue turn may start one.
    let core = state.inner().clone();
    blocking("Usage limit recovery", move || api::resume_limit_recovery(&core, &session_id)).await
}

#[tauri::command]
async fn save_reviewer_settings(settings: bridge_protocol::messages::ReviewerSettings, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ReviewerSettingsResult, BridgeError> {
    api::save_reviewer_settings(state.inner(), &settings)
}

#[tauri::command]
async fn list_attention(after_sequence: Option<i64>, limit: Option<u32>, unseen_only: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ListAttentionResult, BridgeError> {
    let unseen_only = unseen_only.unwrap_or_default();
    api::list_attention(state.inner(), &bridge_protocol::messages::ListAttentionParams { after_sequence, limit, unseen_only })
}

/// Resuming an adapter spawns a provider process, so off the async runtime.
#[tauri::command]
async fn deliver_queued_input(session_id: String, queue_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DeliverQueuedInputResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Queued input delivery", move || api::deliver_queued_input(&core, &bridge_protocol::messages::DeliverQueuedInputParams { session_id, queue_id })).await
}

#[tauri::command]
async fn discard_queued_input(session_id: String, queue_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DiscardQueuedInputResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Queued input removal", move || api::discard_queued_input(&core, &bridge_protocol::messages::DiscardQueuedInputParams { session_id, queue_id })).await
}

#[tauri::command]
async fn wait(session_id: String, until: Vec<bridge_protocol::messages::WaitState>, timeout_ms: Option<u64>, after_sequence: Option<i64>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::WaitResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Session wait", move || api::wait_session(&core, &bridge_protocol::messages::WaitParams { session_id, until, timeout_ms, after_sequence })).await
}

#[tauri::command]
async fn post(session_id: String, title: String, body: Option<String>, severity: Option<bridge_protocol::messages::AttentionSeverity>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PostResult, BridgeError> {
    api::post_attention(state.inner(), &bridge_protocol::messages::PostParams { session_id, title, body, severity })
}

#[tauri::command]
async fn report_presence(client_id: String, client_kind: bridge_protocol::messages::PresenceClientKind, can_post_banners: Option<bool>, focused: bool, gone: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ReportPresenceResult, BridgeError> {
    let gone = gone.unwrap_or_default();
    api::report_presence(state.inner(), &bridge_protocol::messages::ReportPresenceParams { client_id, client_kind, can_post_banners, focused, gone })
}

#[tauri::command]
async fn unread_summary(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::UnreadSummary, BridgeError> {
    api::unread_summary(state.inner())
}

#[tauri::command]
async fn mark_attention_seen(session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::MarkAttentionSeenResult, BridgeError> {
    api::mark_attention_seen(state.inner(), &bridge_protocol::messages::MarkAttentionSeenParams { session_id })
}

#[tauri::command]
async fn mark_attention_unread(session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::MarkAttentionUnreadResult, BridgeError> {
    api::mark_attention_unread(state.inner(), &bridge_protocol::messages::MarkAttentionUnreadParams { session_id })
}

#[tauri::command]
async fn get_delegation_notify_settings(session_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DelegationNotifySettingsView, BridgeError> {
    api::get_delegation_notify_settings(state.inner(), &bridge_protocol::messages::GetDelegationNotifySettingsParams { session_id })
}

#[tauri::command]
async fn save_delegation_notify_settings(session_id: Option<String>, level: Option<bridge_protocol::messages::DelegationNotifyLevel>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DelegationNotifySettingsView, BridgeError> {
    api::save_delegation_notify_settings(state.inner(), &bridge_protocol::messages::SaveDelegationNotifySettingsParams { session_id, level })
}

#[tauri::command]
async fn get_early_compaction_settings(session_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::EarlyCompactionSettingsView, BridgeError> {
    api::get_early_compaction_settings(state.inner(), &bridge_protocol::messages::GetEarlyCompactionSettingsParams { session_id })
}

// A save waits on the input lease.
#[tauri::command]
async fn save_early_compaction_settings(session_id: Option<String>, enabled: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::EarlyCompactionSettingsView, BridgeError> {
    let core = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || api::save_early_compaction_settings(&core, &bridge_protocol::messages::SaveEarlyCompactionSettingsParams { session_id, enabled }))
        .await
        .map_err(|e| BridgeError::Invalid(e.to_string()))?
}

#[tauri::command]
async fn get_attribution_settings(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AttributionSettings, BridgeError> {
    api::get_attribution_settings(state.inner())
}

#[tauri::command]
async fn save_attribution_settings(settings: bridge_protocol::messages::AttributionSettings, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AttributionSettings, BridgeError> {
    api::save_attribution_settings(state.inner(), &bridge_protocol::messages::SaveAttributionSettingsParams { settings })
}

#[tauri::command]
async fn reclaim_worktree(
    worktree_id: String,
    force: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::worktree_registry::WorktreeReclaimResult, BridgeError> {
    let force = force.unwrap_or_default();
    api::reclaim_worktree(state.inner(), &worktree_id, force)
}

#[tauri::command]
async fn storage_overview(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DiskOverview, BridgeError> {
    let core = state.inner().clone();
    blocking("storage overview", move || api::storage_overview(&core)).await
}

#[tauri::command]
async fn scan_directory(path: Option<String>, refresh: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DiskListing, BridgeError> {
    let refresh = refresh.unwrap_or_default();
    let core = state.inner().clone();
    blocking("scan directory", move || api::scan_directory(&core, &bridge_protocol::messages::ScanDirectoryParams { path, refresh })).await
}

#[tauri::command]
async fn delete_paths(paths: Vec<String>, permanent: Option<bool>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DiskDeleteResult, BridgeError> {
    let permanent = permanent.unwrap_or_default();
    let core = state.inner().clone();
    blocking("delete paths", move || api::delete_paths(&core, &bridge_protocol::messages::DeletePathsParams { paths, permanent })).await
}

#[tauri::command]
async fn empty_trash(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::EmptyTrashResult, BridgeError> {
    let core = state.inner().clone();
    blocking("empty trash", move || api::empty_trash(&core)).await
}

#[tauri::command]
async fn list_notes(query: Option<String>, tags: Option<Vec<String>>, kind: Option<String>, state: Option<String>, parent_id: Option<String>, include_archived: Option<bool>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NotesList, BridgeError> {
    let core = core.inner().clone();
    blocking("list notes", move || api::list_notes(&core, &bridge_protocol::messages::ListNotesParams { query, tags, kind, state, parent_id, include_archived })).await
}

#[tauri::command]
async fn export_page(id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NotePageExport, BridgeError> {
    let core = core.inner().clone();
    blocking("export page", move || api::export_page(&core, &bridge_protocol::messages::ExportPageParams { id })).await
}

#[tauri::command]
async fn read_page(id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NotePage, BridgeError> {
    let core = core.inner().clone();
    blocking("read page", move || api::read_page(&core, &bridge_protocol::messages::ReadPageParams { id })).await
}

#[tauri::command]
async fn capture_note(body: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Note, BridgeError> {
    let core = core.inner().clone();
    blocking("capture note", move || api::capture_note(&core, &bridge_protocol::messages::CaptureNoteParams { body })).await
}

#[tauri::command]
async fn create_page(title: Option<String>, content: Option<String>, parent_id: Option<String>, kind: Option<String>, tags: Option<Vec<String>>, workspace_id: Option<String>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Note, BridgeError> {
    let core = core.inner().clone();
    blocking("create page", move || api::create_page(&core, &bridge_protocol::messages::CreatePageParams { title, content, parent_id, kind, tags, workspace_id })).await
}

#[tauri::command]
async fn edit_page(id: String, base_seq: Option<i64>, text: Option<String>, edits: Option<Vec<bridge_protocol::messages::NoteTextEdit>>, append: Option<bridge_protocol::messages::NoteAppend>, allow_deleting_children: Option<bool>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteEditResult, BridgeError> {
    let core = core.inner().clone();
    blocking("edit page", move || api::edit_page(&core, &bridge_protocol::messages::EditPageParams { id, base_seq, text, edits, append, allow_deleting_children })).await
}

#[tauri::command]
async fn update_note(id: String, parent_id: Option<String>, clear_parent: Option<bool>, title: Option<String>, kind: Option<String>, tags: Option<Vec<String>>, workspace_id: Option<String>, clear_workspace: Option<bool>, state: Option<String>, add_session_id: Option<String>, values: Option<std::collections::BTreeMap<String, serde_json::Value>>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Note, BridgeError> {
    let core = core.inner().clone();
    blocking("update note", move || api::update_note(&core, &bridge_protocol::messages::UpdateNoteParams { id, parent_id, clear_parent: clear_parent.unwrap_or(false), title, kind, tags, workspace_id, clear_workspace, state, add_session_id, values })).await
}

#[tauri::command]
async fn create_database(title: Option<String>, parent_id: Option<String>, workspace_id: Option<String>, properties: Option<Vec<bridge_protocol::messages::NotePropertyInput>>, views: Option<Vec<bridge_protocol::messages::NoteViewInput>>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NotePage, BridgeError> {
    let core = core.inner().clone();
    blocking("create database", move || api::create_database(&core, &bridge_protocol::messages::CreateDatabaseParams { title, parent_id, workspace_id, properties, views })).await
}

#[tauri::command]
async fn update_schema(id: String, changes: Vec<bridge_protocol::messages::NoteSchemaChange>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteDatabase, BridgeError> {
    let core = core.inner().clone();
    blocking("update schema", move || api::update_schema(&core, &bridge_protocol::messages::UpdateSchemaParams { id, changes })).await
}

#[tauri::command]
async fn save_view(database_id: String, view: bridge_protocol::messages::NoteViewInput, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteDatabaseView, BridgeError> {
    let core = core.inner().clone();
    blocking("save view", move || api::save_view(&core, &bridge_protocol::messages::SaveViewParams { database_id, view })).await
}

#[tauri::command]
async fn delete_view(database_id: String, view_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::UnitResult, BridgeError> {
    let core = core.inner().clone();
    blocking("delete view", move || api::delete_view(&core, &bridge_protocol::messages::DeleteViewParams { database_id, view_id })).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn query_database(database_id: String, view_id: Option<String>, filter: Option<serde_json::Value>, sorts: Option<Vec<bridge_protocol::messages::NoteSort>>, group_by: Option<bridge_protocol::messages::NoteGroupBy>, group_limit: Option<u32>, query: Option<String>, today: Option<String>, limit: Option<u32>, cursor: Option<String>, notes_only: Option<bool>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DatabaseQueryResult, BridgeError> {
    let core = core.inner().clone();
    blocking("query database", move || api::query_database(&core, &bridge_protocol::messages::QueryDatabaseParams { database_id, view_id, filter, sorts, group_by, group_limit, query, today, limit, cursor, notes_only: notes_only.unwrap_or(false) })).await
}

// Live pages and comments (artifacts A7, A8). Each may call Bridge Cloud, so
// all run off the async runtime.
#[tauri::command]
async fn set_active_page(page_id: Option<String>, cursor: Option<bridge_protocol::messages::PageCursor>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ActivePage, BridgeError> {
    let core = core.inner().clone();
    blocking("set the active page", move || api::set_active_page(&core, &bridge_protocol::messages::SetActivePageParams { page_id, cursor })).await
}

#[tauri::command]
async fn list_page_comments(page_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PageComments, BridgeError> {
    let core = core.inner().clone();
    blocking("list page comments", move || api::list_page_comments(&core, &bridge_protocol::messages::ListPageCommentsParams { page_id })).await
}

#[tauri::command]
async fn add_page_comment(page_id: String, thread_id: Option<String>, parent_id: Option<String>, anchor: Option<bridge_protocol::messages::CommentAnchor>, body: String, send_to_agent: Option<bool>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PageComments, BridgeError> {
    let core = core.inner().clone();
    blocking("add a page comment", move || api::add_page_comment(&core, &bridge_protocol::messages::AddPageCommentParams { page_id, thread_id, parent_id, anchor, body, send_to_agent })).await
}

#[tauri::command]
async fn resolve_page_comment(page_id: String, thread_id: String, resolved: bool, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PageComments, BridgeError> {
    let core = core.inner().clone();
    blocking("resolve a page comment", move || api::resolve_page_comment(&core, &bridge_protocol::messages::ResolvePageCommentParams { page_id, thread_id, resolved })).await
}

#[tauri::command]
async fn dispatch_comment_to_agent(page_id: String, comment_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PageComments, BridgeError> {
    let core = core.inner().clone();
    blocking("send a comment to the agent", move || api::dispatch_comment_to_agent(&core, &bridge_protocol::messages::DispatchCommentToAgentParams { page_id, comment_id })).await
}

#[tauri::command]
async fn decide_comment_dispatch(page_id: String, dispatch_id: String, decision: bridge_protocol::messages::CommentDispatchDecision, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PageComments, BridgeError> {
    let core = core.inner().clone();
    blocking("decide a comment request", move || api::decide_comment_dispatch(&core, &bridge_protocol::messages::DecideCommentDispatchParams { page_id, dispatch_id, decision })).await
}

// Artifacts: shared pages. Publishing and versions call Bridge Cloud, so
// they run off the async runtime; the rest answer `artifact_not_available`
// until their slice of the epic lands.
async fn artifact_blocking<T, F>(work: F) -> Result<T, bridge_core::artifacts::ArtifactError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, bridge_core::artifacts::ArtifactError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| bridge_core::artifacts::ArtifactError::Runtime(BridgeError::Invalid(format!("Shared page task failed: {error}"))))?
}

#[tauri::command]
async fn publish_artifact(page_id: String, name: Option<String>, base_room_seq: Option<u64>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::PublishArtifactResult, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::publish_artifact(&core, &bridge_protocol::messages::PublishArtifactParams { page_id, name, base_room_seq })).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn share_artifact(artifact_id: String, grants: Option<Vec<bridge_protocol::messages::ArtifactGrantChange>>, remove_grants: Option<Vec<bridge_protocol::messages::ArtifactPrincipalRef>>, public_link: Option<bridge_protocol::messages::ArtifactPublicLinkSetting>, invites: Option<Vec<bridge_protocol::messages::ArtifactInviteChange>>, revoke_invites: Option<Vec<String>>, share_latest: Option<bool>, allow_viewer_history: Option<bool>, allow_viewer_shared_storage: Option<bool>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Artifact, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::share_artifact(&core, &bridge_protocol::messages::ShareArtifactParams { artifact_id, grants, remove_grants, public_link, invites, revoke_invites, share_latest, allow_viewer_history, allow_viewer_shared_storage })).await
}

#[tauri::command]
async fn unpublish_artifact(artifact_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Artifact, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::unpublish_artifact(&core, &bridge_protocol::messages::UnpublishArtifactParams { artifact_id })).await
}

#[tauri::command]
async fn delete_artifact(artifact_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::UnitResult, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::delete_artifact(&core, &bridge_protocol::messages::DeleteArtifactParams { artifact_id })).await
}

#[tauri::command]
async fn get_artifact(artifact_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Artifact, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::get_artifact(&core, &bridge_protocol::messages::GetArtifactParams { artifact_id })).await
}

#[tauri::command]
async fn list_artifacts(filter: bridge_protocol::messages::ArtifactListFilter, page_id: Option<String>, cursor: Option<String>, limit: Option<u32>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactList, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::list_artifacts(&core, &bridge_protocol::messages::ListArtifactsParams { filter, page_id, cursor, limit })).await
}

#[tauri::command]
async fn list_artifact_versions(artifact_id: String, cursor: Option<String>, limit: Option<u32>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactVersionList, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::list_artifact_versions(&core, &bridge_protocol::messages::ListArtifactVersionsParams { artifact_id, cursor, limit })).await
}

#[tauri::command]
async fn name_artifact_version(artifact_id: String, hash: String, name: Option<String>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactVersion, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::name_artifact_version(&core, &bridge_protocol::messages::NameArtifactVersionParams { artifact_id, hash, name })).await
}

#[tauri::command]
async fn delete_artifact_version(artifact_id: String, hash: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::UnitResult, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::delete_artifact_version(&core, &bridge_protocol::messages::DeleteArtifactVersionParams { artifact_id, hash })).await
}

#[tauri::command]
async fn restore_artifact_version(artifact_id: String, hash: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Artifact, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::restore_artifact_version(&core, &bridge_protocol::messages::RestoreArtifactVersionParams { artifact_id, hash })).await
}

#[tauri::command]
async fn put_artifact_og_image(artifact_id: String, png: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Artifact, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::put_artifact_og_image(&core, &bridge_protocol::messages::PutArtifactOgImageParams { artifact_id, png })).await
}

#[tauri::command]
async fn reset_artifact_link(artifact_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Artifact, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::reset_artifact_link(&core, &bridge_protocol::messages::ResetArtifactLinkParams { artifact_id })).await
}

#[tauri::command]
async fn revoke_artifact_invite(artifact_id: String, invite_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Artifact, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::revoke_artifact_invite(&core, &bridge_protocol::messages::RevokeArtifactInviteParams { artifact_id, invite_id })).await
}

#[tauri::command]
async fn decide_artifact_access_request(artifact_id: String, request_id: String, decision: bridge_protocol::messages::ArtifactAccessDecision, role: Option<bridge_protocol::messages::ArtifactGrantRole>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Artifact, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::decide_artifact_access_request(&core, &bridge_protocol::messages::DecideArtifactAccessRequestParams { artifact_id, request_id, decision, role })).await
}

#[tauri::command]
async fn open_artifact_link(url: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::OpenArtifactLinkResult, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::open_artifact_link(&core, &bridge_protocol::messages::OpenArtifactLinkParams { url })).await
}

#[tauri::command]
async fn duplicate_artifact(artifact_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::DuplicateArtifactResult, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::duplicate_artifact(&core, &bridge_protocol::messages::DuplicateArtifactParams { artifact_id })).await
}

#[tauri::command]
async fn read_artifact(artifact_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactReading, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::read_artifact(&core, &bridge_protocol::messages::ReadArtifactParams { artifact_id })).await
}

#[tauri::command]
async fn read_artifact_image(artifact_id: String, sha256: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactImage, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::read_artifact_image(&core, &bridge_protocol::messages::ReadArtifactImageParams { artifact_id, sha256 })).await
}

#[tauri::command]
async fn sync_shared_page(artifact_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SharedPage, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::sync_shared_page(&core, &bridge_protocol::messages::SyncSharedPageParams { artifact_id })).await
}

#[tauri::command]
async fn pin_shared_page(page_id: String, pinned: bool, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::SharedPage, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::pin_shared_page(&core, &bridge_protocol::messages::PinSharedPageParams { page_id, pinned })).await
}

#[tauri::command]
async fn get_artifact_storage(page_id: String, block_id: String, scope: bridge_protocol::messages::BlockStorageScope, key: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactStorageValue, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::get_artifact_storage(&core, &bridge_protocol::messages::GetArtifactStorageParams { page_id, block_id, scope, key })).await
}

#[tauri::command]
async fn set_artifact_storage(page_id: String, block_id: String, scope: bridge_protocol::messages::BlockStorageScope, key: String, value: String, if_rev: Option<u64>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactStorageWritten, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::set_artifact_storage(&core, &bridge_protocol::messages::SetArtifactStorageParams { page_id, block_id, scope, key, value, if_rev })).await
}

#[tauri::command]
async fn delete_artifact_storage(page_id: String, block_id: String, scope: bridge_protocol::messages::BlockStorageScope, key: String, if_rev: Option<u64>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactStorageDeleted, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::delete_artifact_storage(&core, &bridge_protocol::messages::DeleteArtifactStorageParams { page_id, block_id, scope, key, if_rev })).await
}

#[tauri::command]
async fn list_artifact_storage(page_id: String, block_id: String, scope: bridge_protocol::messages::BlockStorageScope, prefix: Option<String>, cursor: Option<String>, limit: Option<u32>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ArtifactStorageList, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::list_artifact_storage(&core, &bridge_protocol::messages::ListArtifactStorageParams { page_id, block_id, scope, prefix, cursor, limit })).await
}

#[tauri::command]
async fn remove_shared_page(page_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::RemoveSharedPageResult, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::remove_shared_page(&core, &bridge_protocol::messages::RemoveSharedPageParams { page_id })).await
}

#[tauri::command]
async fn get_org_change(id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::OrgChange, BridgeError> {
    let core = core.inner().clone();
    blocking("read an agent's organization change", move || api::get_org_change(&core, &bridge_protocol::messages::GetOrgChangeParams { id })).await
}

#[tauri::command]
async fn decide_org_change(id: String, decision: bridge_protocol::messages::ArtifactAccessDecision, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::OrgChange, BridgeError> {
    let core = core.inner().clone();
    blocking("decide an agent's organization change", move || api::decide_org_change(&core, &bridge_protocol::messages::DecideOrgChangeParams { id, decision })).await
}

#[tauri::command]
async fn call_cloud_projects(
    verb: bridge_protocol::messages::CloudProjectsVerb,
    path: String,
    body: Option<serde_json::Value>,
    core: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::CloudProjectsAnswer, BridgeError> {
    let core = core.inner().clone();
    blocking("call cloud projects", move || api::call_cloud_projects(&core, &bridge_protocol::messages::CallCloudProjectsParams { verb, path, body })).await
}

#[tauri::command]
async fn sign_in_cloud_agent(agent: String, start: bool, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CloudAgentSignIn, BridgeError> {
    let core = core.inner().clone();
    blocking("sign an agent in for the cloud", move || api::sign_in_cloud_agent(&core, &bridge_protocol::messages::SignInCloudAgentParams { agent, start })).await
}

#[tauri::command]
async fn get_agent_artifact_change(id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AgentArtifactChange, BridgeError> {
    let core = core.inner().clone();
    blocking("read an agent's share request", move || api::get_agent_artifact_change(&core, &bridge_protocol::messages::GetAgentArtifactChangeParams { id })).await
}

#[tauri::command]
async fn decide_agent_artifact_change(id: String, decision: bridge_protocol::messages::ArtifactAccessDecision, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::AgentArtifactChange, BridgeError> {
    let core = core.inner().clone();
    blocking("decide an agent's share request", move || api::decide_agent_artifact_change(&core, &bridge_protocol::messages::DecideAgentArtifactChangeParams { id, decision })).await
}

#[tauri::command]
async fn copy_shared_page(page_id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::CopySharedPageResult, bridge_core::artifacts::ArtifactError> {
    let core = core.inner().clone();
    artifact_blocking(move || api::copy_shared_page(&core, &bridge_protocol::messages::CopySharedPageParams { page_id })).await
}

#[tauri::command]
async fn delete_note(id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::UnitResult, BridgeError> {
    let core = core.inner().clone();
    blocking("delete note", move || api::delete_note(&core, &bridge_protocol::messages::DeleteNoteParams { id })).await
}

#[tauri::command]
async fn structure_note(id: String, harness: Option<String>, model: Option<String>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteJobQueued, BridgeError> {
    let core = core.inner().clone();
    blocking("structure note", move || api::structure_note(&core, &bridge_protocol::messages::StructureNoteParams { id, harness, model })).await
}

#[tauri::command]
async fn extract_tasks(id: String, harness: Option<String>, model: Option<String>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteJobQueued, BridgeError> {
    let core = core.inner().clone();
    blocking("extract tasks", move || api::extract_tasks(&core, &bridge_protocol::messages::ExtractTasksParams { id, harness, model })).await
}

#[tauri::command]
async fn split_item(id: String, item_index: u32, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::Note, BridgeError> {
    let core = core.inner().clone();
    blocking("split item", move || api::split_item(&core, &bridge_protocol::messages::SplitItemParams { id, item_index })).await
}

#[tauri::command]
async fn page_history(id: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteHistory, BridgeError> {
    let core = core.inner().clone();
    blocking("page history", move || api::page_history(&core, &bridge_protocol::messages::PageHistoryParams { id })).await
}

#[tauri::command]
async fn read_version(id: String, seq: i64, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteVersionPage, BridgeError> {
    let core = core.inner().clone();
    blocking("read version", move || api::read_version(&core, &bridge_protocol::messages::ReadVersionParams { id, seq })).await
}

#[tauri::command]
async fn restore_version(id: String, seq: i64, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteEditResult, BridgeError> {
    let core = core.inner().clone();
    blocking("restore version", move || api::restore_version(&core, &bridge_protocol::messages::RestoreVersionParams { id, seq })).await
}

#[tauri::command]
async fn put_asset_part(upload_id: Option<String>, data: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteAssetPart, BridgeError> {
    let core = core.inner().clone();
    blocking("put asset part", move || api::put_asset_part(&core, &bridge_protocol::messages::PutAssetPartParams { upload_id, data })).await
}

#[tauri::command]
async fn finish_asset(upload_id: String, mime: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteAsset, BridgeError> {
    let core = core.inner().clone();
    blocking("finish asset", move || api::finish_asset(&core, &bridge_protocol::messages::FinishAssetParams { upload_id, mime })).await
}

#[tauri::command]
async fn read_asset(path: String, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NoteAssetData, BridgeError> {
    let core = core.inner().clone();
    blocking("read asset", move || api::read_asset(&core, &bridge_protocol::messages::ReadAssetParams { path })).await
}

#[tauri::command]
async fn get_notes_settings(core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NotesSettings, BridgeError> {
    let core = core.inner().clone();
    blocking("notes settings", move || api::get_notes_settings(&core)).await
}

#[tauri::command]
async fn save_notes_settings(auto_structure: Option<bool>, root: Option<String>, core: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::NotesSettings, BridgeError> {
    let core = core.inner().clone();
    blocking("save notes settings", move || api::save_notes_settings(&core, &bridge_protocol::messages::SaveNotesSettingsParams { auto_structure, root })).await
}

#[tauri::command]
async fn sweep_worktrees(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::worktree_registry::SweepOutcome, BridgeError> {
    api::sweep_worktrees(state.inner())
}

#[tauri::command]
async fn adopt_worker_worktree(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::worker_adoption::WorkerRepositoryBinding, BridgeError> {
    api::adopt_worker_worktree(state.inner(), &session_id)
}

#[tauri::command]
async fn discard_worker_worktree(
    session_id: String,
    reason: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::worker_adoption::WorkerRepositoryBinding, BridgeError> {
    api::discard_worker_worktree(state.inner(), &session_id, &reason)
}

#[tauri::command]
async fn summary(
    since_day: String,
    until_day: String,
    resolution: bridge_core::usage_summary::UsageResolution,
    time_zone: Option<String>,
    workspace_id: Option<String>,
    include_imported: bool,
    include_dashboard: Option<bool>,
    since_time: Option<String>,
    until_time: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::usage_summary::UsageSummary, BridgeError> {
    let core = state.inner().clone();
    let request = bridge_core::usage_summary::UsageSummaryRequest {
        since_day,
        until_day,
        resolution,
        time_zone,
        workspace_id,
        include_imported,
        include_dashboard: include_dashboard.unwrap_or(false),
        since_time,
        until_time,
    };
    tauri::async_runtime::spawn_blocking(move || api::usage_summary(&core, &request))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn insights(
    window_days: i64,
    refresh: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UsageInsightsResult, BridgeError> {
    let refresh = refresh.unwrap_or_default();
    let core = state.inner().clone();
    let params = bridge_protocol::messages::InsightsParams {
        window_days,
        refresh,
    };
    // Runs a harness turn: minutes of blocking work, so off the async runtime.
    tauri::async_runtime::spawn_blocking(move || api::usage_insights(&core, &params))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn run_org_insight(
    org_id: String,
    scope: bridge_protocol::messages::OrgInsightScope,
    from: Option<String>,
    to: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UsageRunOrgInsightResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::RunOrgInsightParams { org_id, scope, from, to };
    // One or two harness turns and Bridge Cloud calls: off the async runtime.
    tauri::async_runtime::spawn_blocking(move || api::usage_run_org_insight(&core, &params))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn draft_org_playbook(
    org_id: String,
    target_owner_id: String,
    finding_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UsageDraftOrgPlaybookResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::DraftOrgPlaybookParams { org_id, target_owner_id, finding_id };
    // One or two harness turns and Bridge Cloud calls: off the async runtime.
    tauri::async_runtime::spawn_blocking(move || api::usage_draft_org_playbook(&core, &params))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn list_org_insights(
    org_id: String,
    scope: Option<bridge_protocol::messages::OrgInsightScope>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UsageListOrgInsightsResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::ListOrgInsightsParams { org_id, scope };
    tauri::async_runtime::spawn_blocking(move || api::usage_list_org_insights(&core, &params))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn record_presence(
    minutes: Vec<i64>,
    chats: Option<Vec<bridge_protocol::messages::PresenceChat>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UsageRecordPresenceResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::RecordPresenceParams { minutes, chats };
    tauri::async_runtime::spawn_blocking(move || api::usage_record_presence(&core, &params))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn screen_time(
    since_day: String,
    until_day: String,
    time_zone: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UsageScreenTimeResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::ScreenTimeParams { since_day, until_day, time_zone };
    // Reads every agent minute ever recorded: off the async runtime.
    tauri::async_runtime::spawn_blocking(move || api::usage_screen_time(&core, &params))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn list_price_overrides(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<bridge_core::usage_pricing::PriceOverride>, BridgeError> {
    api::list_usage_price_overrides(state.inner())
}

#[tauri::command]
async fn set_price_override(
    model: String,
    input_microusd_per_mtok: i64,
    output_microusd_per_mtok: i64,
    cache_read_microusd_per_mtok: Option<i64>,
    cache_write_microusd_per_mtok: Option<i64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<bridge_core::usage_pricing::PriceOverride>, BridgeError> {
    api::set_usage_price_override(
        state.inner(),
        &model,
        input_microusd_per_mtok,
        output_microusd_per_mtok,
        cache_read_microusd_per_mtok,
        cache_write_microusd_per_mtok,
    )
}

#[tauri::command]
async fn clear_price_override(
    model: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<bridge_core::usage_pricing::PriceOverride>, BridgeError> {
    api::clear_usage_price_override(state.inner(), &model)
}

#[tauri::command]
async fn refresh_rates(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::usage_pricing::PricingStatus, BridgeError> {
    let core = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || api::refresh_usage_rates(&core))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn list_history_sources(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<bridge_core::usage_history::UsageHistorySource>, BridgeError> {
    let core = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || api::list_usage_history_sources(&core))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn scan_history(
    max_records: Option<u64>,
    source_ids: Option<Vec<String>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::usage_import::ScanReport, BridgeError> {
    let core = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        api::scan_usage_history(
            &core,
            max_records.map(|max| usize::try_from(max).unwrap_or(usize::MAX)),
            source_ids.as_deref(),
        )
    })
    .await
    .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn get_meter_snapshot() -> bridge_core::meter::MeterRegistry {
    api::meter_snapshot()
}

#[tauri::command]
async fn save_opencode_usage_session(cookie: String, workspace: String, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Connect OpenCode usage", move || api::save_opencode_usage_session(&core, &cookie, &workspace)).await
}

#[tauri::command]
async fn get_provider_usage_overviews(state: State<'_, Arc<BridgeCore>>) -> Result<wire::ProviderUsageOverviews, BridgeError> {
    let core = state.inner().clone();
    blocking("Provider usage", move || api::get_provider_usage_overviews(&core)).await
}

#[tauri::command]
async fn refresh_provider_usage_overviews(state: State<'_, Arc<BridgeCore>>) -> Result<wire::ProviderUsageOverviews, BridgeError> {
    let core = state.inner().clone();
    blocking("Refresh provider usage", move || api::refresh_provider_usage_overviews(&core)).await
}

#[tauri::command]
async fn refresh_provider_usage_overviews_interactive(state: State<'_, Arc<BridgeCore>>) -> Result<wire::ProviderUsageOverviews, BridgeError> {
    let core = state.inner().clone();
    blocking("Refresh provider usage interactively", move || api::refresh_provider_usage_overviews_interactive(&core)).await
}

#[tauri::command]
async fn redeem_provider_usage_reset(state: State<'_, Arc<BridgeCore>>, provider: String, credit_id: Option<String>, idempotency_key: String) -> Result<wire::RedeemProviderUsageResetResult, BridgeError> {
    let core = state.inner().clone();
    let params = wire::RedeemProviderUsageResetParams { provider, credit_id, idempotency_key };
    blocking("Redeem provider usage reset", move || api::redeem_provider_usage_reset(&core, &params)).await
}

#[tauri::command]
async fn get_usage_overview(state: State<'_, Arc<BridgeCore>>) -> Result<wire::UsageOverviewSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Usage overview", move || api::get_usage_overview(&core)).await
}

#[tauri::command]
async fn refresh_usage_overview(state: State<'_, Arc<BridgeCore>>) -> Result<wire::UsageOverviewSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Refresh usage overview", move || api::refresh_usage_overview(&core)).await
}

#[tauri::command]
async fn get_menu_bar_settings(state: State<'_, Arc<BridgeCore>>) -> Result<wire::MenuBarSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Menu Bar settings", move || api::get_menu_bar_settings(&core)).await
}

#[tauri::command]
async fn save_menu_bar_settings(settings: wire::MenuBarSettings, state: State<'_, Arc<BridgeCore>>) -> Result<wire::MenuBarSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Save Menu Bar settings", move || api::save_menu_bar_settings(&core, &settings)).await
}

#[tauri::command]
async fn refresh_meter(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || api::refresh_meter(&core))
        .await
        .map_err(|error| BridgeError::Invalid(error.to_string()))?
}

#[tauri::command]
async fn register_verifier_manifest(
    source: String,
    manifest: completion::VerifierManifest,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    api::register_verifier_manifest(state.inner(), &source, &manifest)
}

#[tauri::command]
async fn verifier_candidates(
    change_labels: Vec<String>,
    available_capabilities: Vec<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<completion::VerifierCandidate>, BridgeError> {
    api::verifier_candidates(state.inner(), &change_labels, available_capabilities)
}

#[tauri::command]
async fn get_router_preferences(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<learning_router::RouterPreferences, BridgeError> {
    api::get_router_preferences(state.inner(), &workspace_id)
}

#[tauri::command]
async fn update_router_preferences(
    workspace_id: String,
    preferences: learning_router::RouterPreferences,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<learning_router::RouterPreferences, BridgeError> {
    api::update_router_preferences(state.inner(), &workspace_id, &preferences)
}

#[tauri::command]
async fn get_routing_evaluations(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::RoutingEvaluationsResult, BridgeError> {
    api::get_routing_evaluations(state.inner(), &workspace_id)
}

#[tauri::command]
async fn get_evaluation_settings(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::RoutingEvaluationSettings, BridgeError> {
    api::get_evaluation_settings(state.inner(), &workspace_id)
}

#[tauri::command]
async fn update_evaluation_settings(
    workspace_id: String,
    mode: String,
    harness: Option<String>,
    model: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::RoutingEvaluationSettings, BridgeError> {
    api::update_evaluation_settings(
        state.inner(),
        &workspace_id,
        &mode,
        harness.as_deref(),
        model.as_deref(),
    )
}

#[tauri::command]
async fn get_model_setup(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<model_profiles::ModelSetupState, BridgeError> {
    api::get_model_setup(state.inner())
}

#[tauri::command]
async fn recommended_model_profiles(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<model_profiles::ModelProfileDraft>, BridgeError> {
    api::recommended_model_profiles(state.inner())
}

#[tauri::command]
async fn save_model_profiles(
    profiles: Vec<model_profiles::ModelProfileDraft>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<model_profiles::ModelSetupState, BridgeError> {
    api::save_model_profiles(state.inner(), &profiles)
}

#[tauri::command]
async fn reset_model_profiles(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<model_profiles::ModelSetupState, BridgeError> {
    api::reset_model_profiles(state.inner())
}

#[tauri::command]
async fn get_suggestion_settings(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SuggestionSettingsSnapshot, BridgeError> {
    api::get_suggestion_settings(state.inner())
}

#[tauri::command]
async fn save_suggestion_settings(
    state: State<'_, Arc<BridgeCore>>,
    settings: bridge_protocol::messages::SuggestionSettings,
) -> Result<bridge_protocol::messages::SuggestionSettingsSnapshot, BridgeError> {
    api::save_suggestion_settings(
        state.inner(),
        &bridge_protocol::messages::SaveSuggestionSettingsParams { settings },
    )
}

#[tauri::command]
async fn suggest_completion(
    state: State<'_, Arc<BridgeCore>>,
    text: String,
) -> Result<bridge_protocol::messages::SuggestCompletionResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Inline suggestion", move || {
        api::suggest_completion(&core, &bridge_protocol::messages::SuggestCompletionParams { text })
    })
    .await
}

#[tauri::command]
async fn get_everywhere_settings(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::EverywhereSettingsSnapshot, BridgeError> {
    api::get_everywhere_settings(state.inner())
}

#[tauri::command]
async fn save_everywhere_settings(
    state: State<'_, Arc<BridgeCore>>,
    settings: bridge_protocol::messages::EverywhereSettings,
) -> Result<bridge_protocol::messages::EverywhereSettingsSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Everywhere settings", move || {
        api::save_everywhere_settings(&core, &bridge_protocol::messages::SaveEverywhereSettingsParams { settings })
    })
    .await
}

#[tauri::command]
async fn everywhere_complete(
    state: State<'_, Arc<BridgeCore>>,
    mode: bridge_protocol::messages::EverywhereMode,
    field: bridge_protocol::messages::EverywhereFieldSnapshot,
) -> Result<bridge_protocol::messages::EverywhereCompleteResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Everywhere suggestion", move || {
        api::everywhere_complete(&core, &bridge_protocol::messages::EverywhereCompleteParams { mode, field })
    })
    .await
}

#[tauri::command]
async fn everywhere_ask(
    state: State<'_, Arc<BridgeCore>>,
    question: String,
    include_front_app: bool,
    front_app: Option<bridge_protocol::messages::EverywhereFieldSnapshot>,
) -> Result<bridge_protocol::messages::EverywhereAskResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Everywhere Ask", move || {
        api::everywhere_ask(&core, &bridge_protocol::messages::EverywhereAskParams { question, include_front_app, front_app })
    })
    .await
}

#[tauri::command]
async fn record_everywhere_activity(
    state: State<'_, Arc<BridgeCore>>,
    events: Vec<bridge_protocol::messages::EverywhereActivityEvent>,
) -> Result<bridge_protocol::messages::RecordEverywhereActivityResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Everywhere activity", move || {
        api::record_everywhere_activity(&core, &bridge_protocol::messages::RecordEverywhereActivityParams { events })
    })
    .await
}

#[tauri::command]
async fn record_everywhere_assist(
    state: State<'_, Arc<BridgeCore>>,
    assist_id: String,
    outcome: bridge_protocol::messages::EverywhereAssistOutcome,
    accepted_text: String,
    final_text: Option<String>,
) -> Result<bridge_protocol::messages::UnitResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Everywhere outcome", move || {
        api::record_everywhere_assist(
            &core,
            &bridge_protocol::messages::RecordEverywhereAssistParams { assist_id, outcome, accepted_text, final_text },
        )
    })
    .await
}

#[tauri::command]
async fn list_everywhere_sessions(
    state: State<'_, Arc<BridgeCore>>,
    query: Option<String>,
    limit: Option<u32>,
) -> Result<bridge_protocol::messages::ListEverywhereSessionsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Work sessions", move || {
        api::list_everywhere_sessions(&core, &bridge_protocol::messages::ListEverywhereSessionsParams { query, limit })
    })
    .await
}

#[tauri::command]
async fn delete_everywhere_history(
    state: State<'_, Arc<BridgeCore>>,
    scope: bridge_protocol::messages::EverywhereHistoryScope,
) -> Result<bridge_protocol::messages::DeleteEverywhereHistoryResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Everywhere history", move || {
        api::delete_everywhere_history(&core, &bridge_protocol::messages::DeleteEverywhereHistoryParams { scope })
    })
    .await
}

#[tauri::command]
async fn get_everywhere_overview(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::EverywhereOverview, BridgeError> {
    let core = state.inner().clone();
    blocking("Everywhere overview", move || api::get_everywhere_overview(&core)).await
}

#[tauri::command]
async fn list_everywhere_connectors(
    state: State<'_, Arc<BridgeCore>>,
    refresh: Option<bool>,
) -> Result<bridge_protocol::messages::ListEverywhereConnectorsResult, BridgeError> {
    let core = state.inner().clone();
    let refresh = refresh.unwrap_or_default();
    blocking("Everywhere connectors", move || {
        api::list_everywhere_connectors(&core, &bridge_protocol::messages::ListEverywhereConnectorsParams { refresh })
    })
    .await
}

#[tauri::command]
async fn list_chat_agents(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ChatAgentsResult, BridgeError> {
    api::list_chat_agents(state.inner())
}

#[tauri::command]
async fn get_config_state(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    api::get_config_state(state.inner())
}

#[tauri::command]
async fn save_harness_config(
    config: agent_config::HarnessConfig,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    let core = state.inner().clone();
    blocking("Harness configuration", move || api::save_harness_config(&core, config)).await
}

#[tauri::command]
async fn reset_harness_config(
    id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    let core = state.inner().clone();
    blocking("Harness reset", move || api::reset_harness_config(&core, &id)).await
}

#[tauri::command]
async fn refresh_opencode_catalog(
    directory: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
    let core = state.inner().clone();
    blocking("OpenCode discovery", move || api::refresh_opencode_catalog(&core, directory)).await
}

#[tauri::command]
async fn set_opencode_provider_api_key(
    provider_id: String,
    api_key: String,
    directory: Option<String>,
    account: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
    let core = state.inner().clone();
    blocking("OpenCode authentication", move || {
        api::set_opencode_provider_api_key(&core, &provider_id, &api_key, directory, account)
    })
    .await
}

/// Save an extra account's API key in the macOS Keychain (Cursor accounts).
#[tauri::command]
async fn set_account_api_key(
    harness: String,
    account: String,
    api_key: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    let core = state.inner().clone();
    blocking("Account key", move || api::set_account_api_key(&core, &harness, &account, &api_key)).await
}

/// What every account of an agent shares, and what each has on its own.
#[tauri::command]
async fn get_shared_capabilities(
    harness: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SharedCapabilities, BridgeError> {
    let core = state.inner().clone();
    blocking("Shared capabilities", move || api::get_shared_capabilities(&core, &harness)).await
}

/// Add an item only one account has to the set every account shares.
#[tauri::command]
async fn adopt_shared_capability(
    harness: String,
    account: String,
    kind: bridge_protocol::messages::SharedCapabilityKind,
    name: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SharedCapabilities, BridgeError> {
    let core = state.inner().clone();
    blocking("Share with every account", move || api::adopt_shared_capability(&core, &harness, &account, kind, &name)).await
}

#[tauri::command]
async fn remove_opencode_provider_auth(
    provider_id: String,
    directory: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<opencode_adapter::OpenCodeCatalog, BridgeError> {
    let core = state.inner().clone();
    blocking("OpenCode authentication", move || {
        api::remove_opencode_provider_auth(&core, &provider_id, directory)
    })
    .await
}

#[tauri::command]
async fn save_agent_config(
    agent: agent_config::AgentDefinition,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    api::save_agent_config(state.inner(), agent)
}

#[tauri::command]
async fn delete_agent_config(
    id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    api::delete_agent_config(state.inner(), &id)
}

#[tauri::command]
async fn set_default_agent(
    id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    api::set_default_agent(state.inner(), &id)
}

#[tauri::command]
async fn save_permission_policy(
    policy: agent_config::PermissionPolicy,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    let core = state.inner().clone();
    blocking("Permission policy save", move || {
        api::save_permission_policy(&core, policy)
    })
    .await
}

#[tauri::command]
async fn reset_all_config(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<agent_config::ConfigState, BridgeError> {
    let core = state.inner().clone();
    blocking("Configuration reset", move || api::reset_all_config(&core)).await
}

#[tauri::command]
async fn get_prompt_stack(
    target: PromptTargetChoice,
    depth: Option<i64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<prompt_studio::PromptStackView, BridgeError> {
    let core = state.inner().clone();
    let target = api::prompt_target(target);
    blocking("Prompt stack read", move || {
        api::get_prompt_stack(&core, target, depth)
    })
    .await
}

#[tauri::command]
async fn save_prompt_section(
    target: PromptTargetChoice,
    section_id: String,
    text: String,
    depth: Option<i64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<prompt_studio::PromptSectionMutation, BridgeError> {
    let core = state.inner().clone();
    let target = api::prompt_target(target);
    blocking("Prompt section save", move || {
        api::save_prompt_section(&core, target, &section_id, &text, depth)
    })
    .await
}

#[tauri::command]
async fn reset_prompt_section(
    target: PromptTargetChoice,
    section_id: String,
    depth: Option<i64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<prompt_studio::PromptSectionMutation, BridgeError> {
    let core = state.inner().clone();
    let target = api::prompt_target(target);
    blocking("Prompt section reset", move || {
        api::reset_prompt_section(&core, target, &section_id, depth)
    })
    .await
}

#[tauri::command]
async fn restore_prompt_revision(
    target: PromptTargetChoice,
    section_id: String,
    revision_id: i64,
    depth: Option<i64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<prompt_studio::PromptSectionMutation, BridgeError> {
    let core = state.inner().clone();
    let target = api::prompt_target(target);
    blocking("Prompt revision restore", move || {
        api::restore_prompt_revision(&core, target, &section_id, revision_id, depth)
    })
    .await
}

#[tauri::command]
async fn preview_compiled_prompt(
    target: PromptTargetChoice,
    depth: Option<i64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<prompt_studio::CompiledPromptPreview, BridgeError> {
    let core = state.inner().clone();
    let target = api::prompt_target(target);
    blocking("Compiled prompt preview", move || {
        api::preview_compiled_prompt(&core, target, depth)
    })
    .await
}

#[tauri::command]
async fn get_learning_state(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<learning_job::LearningState, BridgeError> {
    api::get_learning_state(state.inner(), &workspace_id)
}

#[tauri::command]
async fn run_learning(
    trigger_kind: learning_job::LearningTriggerKind,
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<learning_job::LearningRun, BridgeError> {
    let core = state.inner().clone();
    blocking("Learning", move || {
        api::run_learning(&core, trigger_kind, &workspace_id)
    })
    .await
}

#[tauri::command]
async fn cancel_learning_run(
    run_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<learning_job::LearningRun, BridgeError> {
    api::cancel_learning_run(state.inner(), &run_id)
}

#[tauri::command]
async fn update_learning_schedule(
    schedule: learning_job::LearningSchedule,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<learning_job::LearningSchedule, BridgeError> {
    api::update_learning_schedule(state.inner(), &schedule)
}

#[tauri::command]
async fn register_learning_trigger(
    kind: learning_job::LearningTriggerKind,
    registration_id: String,
    credential_ref: Option<String>,
    expires_at: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    api::register_learning_trigger(
        state.inner(),
        kind,
        &registration_id,
        credential_ref.as_deref(),
        expires_at.as_deref(),
    )
}

#[tauri::command]
async fn get_learning_trigger_instructions(
    kind: learning_job::LearningTriggerKind,
    database_path: String,
    registration_id: String,
) -> Result<String, BridgeError> {
    api::get_learning_trigger_instructions(kind, &database_path, &registration_id)
}

#[tauri::command]
async fn enable_learning_trigger(
    kind: learning_job::LearningTriggerKind,
    registration_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    api::enable_learning_trigger(state.inner(), kind, &registration_id)
}

#[tauri::command]
async fn approve_learning_run(
    run_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<learning_job::LearningRun, BridgeError> {
    api::approve_learning_run(state.inner(), &run_id)
}

#[tauri::command]
async fn rollback_routing_policy(
    workspace_id: String,
    target_version: i64,
    explanation: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<learning_job::LearningState, BridgeError> {
    api::rollback_routing_policy(state.inner(), &workspace_id, target_version, &explanation)
}

#[tauri::command]
async fn activate_session_entry(
    session_id: String,
    entry_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<SessionForestSnapshot, BridgeError> {
    api::activate_session_entry(state.inner(), &session_id, &entry_id)
}

#[tauri::command]
async fn add_project(path: String, state: State<'_, Arc<BridgeCore>>) -> Result<BridgeState, BridgeError> {
    api::add_project(state.inner(), &path)
}

/// Create a repo-less workspace. A folder/git repo can be connected later.
#[tauri::command]
async fn create_workspace(
    title: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    api::create_workspace(state.inner(), &title)
}

/// Create a standalone direct chat (no workspace). Runs in a private scratch dir.
#[tauri::command]
async fn create_chat(
    harness: Harness,
    model: Option<String>,
    title: Option<String>,
    purpose: Option<String>,
    auto_mode: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    api::create_chat_with_auto(
        state.inner(),
        &harness,
        model.as_deref(),
        title.as_deref(),
        purpose.as_deref(),
        auto_mode.unwrap_or(false),
    )
}

#[tauri::command]
async fn approve_auto_plan(
    session_id: String,
    plan_id: String,
    sandbox: Option<wire::AutoSandboxSetup>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::AutoRunActionResult, BridgeError> {
    // Approval starts the provider, which can take a while: keep it on the
    // blocking pool, as a chat start is.
    let core = state.inner().clone();
    blocking("Auto plan approval", move || api::approve_auto_plan(&core, &session_id, &plan_id, sandbox)).await
}

#[tauri::command]
async fn get_auto_sandbox(session_id: String, plan_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::AutoSandboxOffer, BridgeError> {
    let core = state.inner().clone();
    blocking("Auto sandbox proposal", move || api::get_auto_sandbox(&core, &session_id, &plan_id)).await
}

#[tauri::command]
async fn revise_auto_plan(
    session_id: String,
    plan_id: String,
    feedback: String,
    goal_spec: Option<wire::AutoGoalSpec>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::AutoRunActionResult, BridgeError> {
    api::revise_auto_plan_with_spec(state.inner(), &session_id, &plan_id, &feedback, goal_spec)
}

#[tauri::command]
async fn cancel_auto_run(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::AutoRunActionResult, BridgeError> {
    api::cancel_auto_run(state.inner(), &session_id)
}

/// Create a direct chat and return the exact identity committed by this call.
#[tauri::command]
async fn create_chat_id(
    harness: Harness,
    model: Option<String>,
    title: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::CreateChatIdResult, BridgeError> {
    api::create_chat_id(state.inner(), &harness, model.as_deref(), title.as_deref())
}

/// Create a source-scoped aside and return the exact session id that was
/// committed with its handoff, so the caller never has to infer it from state.
#[tauri::command]
async fn create_aside_chat(
    source_session_id: String,
    harness: Harness,
    model: Option<String>,
    title: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::CreateAsideChatResult, BridgeError> {
    api::create_aside_chat(
        state.inner(),
        &source_session_id,
        &harness,
        model.as_deref(),
        title.as_deref(),
    )
}

/// Resolve a copied session/entry id or `brio_…` alias into a typed
/// descriptor the composer renders as a chip.
#[tauri::command]
async fn resolve_reference(
    id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ResolveReferenceResult, BridgeError> {
    api::resolve_reference(state.inner(), &id)
}

/// Create an orchestrator session inside a workspace (the classic Bridge agent
/// that plans and delegates to workers). Multiple are allowed per workspace.
#[tauri::command]
async fn create_workspace_session(
    workspace_id: String,
    create_worktree: Option<bool>,
    kind: Option<bridge_core::sessions::WorkspaceSessionKind>,
    harness: Option<Harness>,
    model: Option<String>,
    auto_mode: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    // Worktree creation shells out to Git; keep it on the blocking pool.
    let core = state.inner().clone();
    blocking("Worktree creation", move || {
        api::create_workspace_session_with_options(
            &core, &workspace_id, create_worktree.unwrap_or(false),
            kind.unwrap_or(bridge_core::sessions::WorkspaceSessionKind::Orchestrator),
            harness.as_ref(), model.as_deref(), auto_mode.unwrap_or(false),
        )
    })
    .await
}

/// Fork a session's conversation branch at an entry into a new, independent
/// session whose forest begins with the parent's history up to the fork
/// point. The parent is never modified. Worktree creation shells out to Git,
/// so the whole operation runs on the blocking pool.
#[tauri::command]
async fn fork_session(
    session_id: String,
    entry_id: String,
    title: Option<String>,
    harness: Option<Harness>,
    model: Option<String>,
    worktree_policy: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ForkSessionResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Session fork", move || {
        api::fork_session(
            &core,
            &session_id,
            &entry_id,
            title.as_deref(),
            harness.as_ref(),
            model.as_deref(),
            &worktree_policy,
        )
    })
    .await
}

/// Change a root chat's provider/model. Stops any running adapter so the next
/// message starts a fresh provider session with the explicit user selection.
#[tauri::command]
async fn update_chat_model(
    session_id: String,
    harness: Harness,
    model: Option<String>,
    effort: Option<String>,
    account: Option<String>,
    speed: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    // Stopping the old adapter can block on process teardown; run the whole
    // claim -> teardown -> commit window on the blocking pool.
    let core = state.inner().clone();
    blocking("Adapter shutdown", move || {
        api::update_chat_selection(&core, &session_id, &harness, model.as_deref(), effort.as_deref(), account.as_deref(), speed.as_deref())
    })
    .await
}

#[tauri::command]
async fn refresh_model_catalogs(state: State<'_, Arc<BridgeCore>>) -> Result<api::Health, BridgeError> {
    let core = state.inner().clone();
    blocking("Model catalogue refresh", move || api::refresh_model_catalogs(&core)).await
}

#[tauri::command]
async fn prepare_agent_setup(
    state: State<'_, Arc<BridgeCore>>,
    agent_id: String,
) -> Result<AdapterDescriptor, BridgeError> {
    let core = state.inner().clone();
    blocking("Agent setup check", move || {
        api::prepare_agent_setup(&core, &agent_id)
    })
    .await
}

#[tauri::command]
async fn install_codex_update() -> Result<(), BridgeError> {
    blocking("Codex update", api::install_codex_update).await
}

/// Carry a source chat's projected context into another chat as a durable
/// handoff brief (`$harness` shortcut). Best-effort; reports what happened.
#[tauri::command]
async fn carry_session_handoff(
    target_session_id: String,
    source_session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<CarrySessionHandoffResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Handoff carry", move || {
        api::carry_session_handoff(&core, &target_session_id, &source_session_id)
    })
    .await
}

/// Enumerate slash commands + skills from every signed-in provider, so the UI
/// can offer a labeled `/` menu.
#[tauri::command]
async fn list_slash_commands(
    session_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<slash::SlashCommand>, BridgeError> {
    api::list_slash_commands(state.inner(), session_id.as_deref())
}

/// Resolve a composer `/command` against the catalog so the UI can auto-switch
/// harness before sending.
#[tauri::command]
async fn resolve_slash_command(
    text: String,
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Option<api::SlashCommandResolve>, BridgeError> {
    api::resolve_slash_command(state.inner(), &text, &session_id)
}

/// Attach a folder (optionally a git repo) to a workspace as its working directory.
#[tauri::command]
async fn connect_workspace_folder(
    workspace_id: String,
    path: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    api::connect_workspace_folder(state.inner(), &workspace_id, &path)
}

#[tauri::command]
async fn clone_workspace_repo(url: String, destination: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<BridgeState, BridgeError> {
    let core = state.inner().clone();
    blocking("Repository clone", move || api::clone_workspace_repo(&core, &url, destination.as_deref())).await
}

#[tauri::command]
async fn search_github_repos(query: String) -> Result<bridge_protocol::messages::SearchGithubReposResult, BridgeError> {
    blocking("GitHub repository search", move || api::search_github_repos(&query)).await
}

#[tauri::command]
async fn locate_workspace_folders(query: String, search_roots: Vec<String>) -> Result<bridge_protocol::messages::LocateWorkspaceFoldersResult, BridgeError> {
    blocking("Project folder search", move || api::locate_workspace_folders(&query, &search_roots)).await
}

#[tauri::command]
async fn start_session(
    workspace_id: String,
    harness: Option<Harness>,
    model: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    let core = state.inner().clone();
    blocking("Session start", move || api::start_session(&core, workspace_id, harness, model))
        .await
}

/// Start (or hot-return) a session by id. A `direct` chat runs the stored
/// harness/model with no briefing; an `orchestrator` session runs codex with the
/// routing briefing + delegation protocol (workers enabled via the reader gate).
#[tauri::command]
async fn start_chat(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    let core = state.inner().clone();
    blocking("Chat start", move || api::start_chat(&core, session_id)).await
}

#[tauri::command]
async fn start_chat_session(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::StartChatSessionResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Chat start", move || api::start_chat_session(&core, session_id)).await
}

#[tauri::command]
async fn start_provider_login(
    provider: String,
    account: Option<String>,
    method: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<api::ProviderLogin, BridgeError> {
    let core = state.inner().clone();
    blocking("Provider login", move || {
        api::start_provider_login(&core, &provider, account.as_deref(), method.as_deref())
    })
    .await
}

#[tauri::command]
async fn cancel_provider_login(
    provider: String,
    account: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Provider login cancel", move || {
        api::cancel_provider_login(&core, &provider, account.as_deref())
    })
    .await
}

#[tauri::command]
async fn create_terminal(workspace_id: String, terminal_id: String, agent_id: Option<String>, cwd: Option<String>, restart: Option<bool>, chat_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::TerminalRecord, BridgeError> {
    let restart = restart.unwrap_or_default();
    let core = state.inner().clone();
    blocking("Create terminal", move || api::create_terminal(&core, &wire::CreateTerminalParams { workspace_id, terminal_id, agent_id, cwd, restart, chat_id })).await
}

#[tauri::command]
async fn list_terminal_history(workspace_ids: Option<Vec<String>>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::ListTerminalHistoryResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Terminal history", move || api::list_terminal_history(&core, workspace_ids.as_deref())).await
}

#[tauri::command]
async fn reopen_terminal(workspace_id: String, terminal_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::TerminalRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Reopen terminal", move || api::reopen_terminal(&core, &workspace_id, &terminal_id)).await
}

#[tauri::command]
async fn delete_terminal_history(workspace_id: String, terminal_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Delete terminal history", move || api::delete_terminal_history(&core, &workspace_id, &terminal_id)).await
}

#[tauri::command]
async fn search_terminal_history(query: String, workspace_ids: Option<Vec<String>>, limit: Option<u32>, state: State<'_, Arc<BridgeCore>>) -> Result<wire::SearchTerminalHistoryResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Search terminal history", move || api::search_terminal_history(&core, &query, workspace_ids.as_deref(), limit)).await
}

#[tauri::command]
async fn get_terminal_snapshot(workspace_id: String, terminal_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::TerminalSnapshot, BridgeError> {
    let core = state.inner().clone();
    blocking("Terminal snapshot", move || api::get_terminal_snapshot(&core, &workspace_id, &terminal_id)).await
}

#[tauri::command]
async fn get_terminal_workspace(workspace_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::TerminalWorkspace, BridgeError> {
    let core = state.inner().clone();
    blocking("Terminal workspace", move || api::get_terminal_workspace(&core, &workspace_id)).await
}

#[tauri::command]
async fn save_terminal_workspace(workspace_id: String, layout: serde_json::Value, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Save terminal workspace", move || api::save_terminal_workspace(&core, &workspace_id, layout)).await
}

#[tauri::command]
async fn rename_terminal(workspace_id: String, terminal_id: String, title: String, state: State<'_, Arc<BridgeCore>>) -> Result<wire::TerminalRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Rename terminal", move || api::rename_terminal(&core, &workspace_id, &terminal_id, &title)).await
}

#[tauri::command]
async fn open_terminal(
    workspace_id: String,
    terminal_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Terminal open", move || {
        api::open_terminal(&core, &workspace_id, &terminal_id)
    })
    .await
}

#[tauri::command]
async fn write_terminal(
    workspace_id: String,
    terminal_id: String,
    data: String,
    binary: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let binary = binary.unwrap_or_default();
    // Enqueue only: the PTY write itself happens on the terminal's own thread.
    if binary {
        api::write_terminal_binary(state.inner(), &workspace_id, &terminal_id, &data)
    } else {
        api::write_terminal(state.inner(), &workspace_id, &terminal_id, &data)
    }
}

#[tauri::command]
async fn close_terminal(
    workspace_id: String,
    terminal_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Terminal close", move || {
        api::close_terminal(&core, &workspace_id, &terminal_id)
    })
    .await
}

#[tauri::command]
async fn list_terminals(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::ListTerminalsResult, BridgeError> {
    // The contracted object, as bridged replies. A bare array here made the
    // dock terminal unable to take a chat's Run in the embedded host.
    Ok(wire::ListTerminalsResult { terminal_ids: api::list_terminals(state.inner(), &workspace_id) })
}

// An owned future, like the personal-app commands: Tauri's expansion of an
// `async fn` with a borrowed `State` adds an unused-Result assertion.
#[tauri::command(async)]
fn record_client_latency(
    session_id: String,
    flow: String,
    steps: Vec<wire::ClientLatencyStep>,
    state: State<'_, Arc<BridgeCore>>,
) -> impl std::future::Future<Output = Result<(), BridgeError>> {
    let core = state.inner().clone();
    blocking("Record send latency", move || {
        api::record_client_latency(&core, &wire::RecordClientLatencyParams { session_id, flow, steps })
    })
}

#[tauri::command]
async fn prepare_turn(
    session_id: String,
    text: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<secret_interception::SanitizedTurn, BridgeError> {
    let core = state.inner().clone();
    blocking("Turn preparation", move || api::prepare_turn(&core, session_id, text)).await
}

#[tauri::command]
async fn send_turn(
    session_id: String,
    text: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Turn delivery", move || api::send_turn(&core, session_id, text)).await
}

/// The active-turn input contract. Unlike `send_turn`, this one is safe to call
/// while the agent is working: Bridge decides between starting a turn, steering
/// the live one, and durably queueing, and reports which it did.
#[tauri::command]
async fn submit_input(
    session_id: String,
    text: String,
    attachments: Option<Vec<bridge_protocol::messages::TurnImage>>,
    windows: Option<Vec<bridge_protocol::messages::TurnWindow>>,
    active_turn_input: Option<bridge_protocol::messages::ActiveTurnInput>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SubmitInputResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Input submission", move || {
        api::submit_input_with_windows(
            &core,
            session_id,
            text,
            attachments.unwrap_or_default(),
            windows.unwrap_or_default(),
            active_turn_input,
        )
    })
    .await
}

#[tauri::command]
async fn voice_capabilities(session_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::VoiceCapabilitiesResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Voice capabilities", move || api::voice_capabilities(&core, bridge_protocol::messages::VoiceCapabilitiesParams { session_id })).await
}
#[tauri::command]
async fn voice_start(owner_key: String, session_id: Option<String>, provider: bridge_protocol::messages::VoiceProviderId, language: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::VoiceStartResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Voice startup", move || api::voice_start(&core, bridge_protocol::messages::VoiceStartParams { owner_key, session_id, provider, language })).await
}
#[tauri::command]
async fn voice_append(voice_session_id: String, sequence: u32, data: String, samples_per_channel: u32, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Voice delivery", move || api::voice_append(&core, bridge_protocol::messages::VoiceAppendParams { voice_session_id, sequence, data, samples_per_channel })).await
}
#[tauri::command]
async fn voice_stop(voice_session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Voice finalization", move || api::voice_stop(&core, bridge_protocol::messages::VoiceStopParams { voice_session_id })).await
}
#[tauri::command]
async fn voice_cancel(voice_session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Voice cancellation", move || api::voice_cancel(&core, bridge_protocol::messages::VoiceCancelParams { voice_session_id })).await
}
#[tauri::command]
async fn voice_local_status(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::VoiceLocalStatusResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Local voice status", move || api::voice_local_status(&core)).await
}
#[tauri::command]
async fn voice_local_setup(confirm_download: bool, model_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::VoiceLocalStatusResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Local voice setup", move || api::voice_local_setup(&core, bridge_protocol::messages::VoiceLocalSetupParams { confirm_download, model_id })).await
}
#[tauri::command]
async fn voice_local_remove(confirm_removal: bool, model_id: Option<String>, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::VoiceLocalStatusResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Local voice removal", move || api::voice_local_remove(&core, bridge_protocol::messages::VoiceLocalRemoveParams { confirm_removal, model_id })).await
}
#[allow(clippy::let_underscore_must_use)]
mod voice_commands {
    use super::{blocking, Arc, BridgeCore, BridgeError, State};
    use bridge_core::api;

    #[tauri::command]
    pub async fn voice_config_get(
        state: State<'_, Arc<BridgeCore>>,
    ) -> Result<bridge_protocol::messages::VoiceConfigResult, BridgeError> {
        let core = state.inner().clone();
        blocking("Voice config", move || api::voice_config_get(&core)).await
    }

    #[tauri::command]
    pub async fn voice_config_set(
        provider: Option<bridge_protocol::messages::VoiceProviderId>,
        local_model_id: Option<String>,
        cloud_provider: Option<bridge_protocol::messages::VoiceCloudProviderId>,
        cloud_model_id: Option<String>,
        language: Option<String>,
        state: State<'_, Arc<BridgeCore>>,
    ) -> Result<bridge_protocol::messages::VoiceConfigResult, BridgeError> {
        let core = state.inner().clone();
        blocking("Voice config update", move || {
            api::voice_config_update(
                &core,
                bridge_protocol::messages::VoiceConfigSetParams {
                    provider,
                    local_model_id,
                    cloud_provider,
                    cloud_model_id,
                    language,
                },
            )
        })
        .await
    }

    #[tauri::command]
    pub async fn voice_cloud_key_set(
        provider: bridge_protocol::messages::VoiceCloudProviderId,
        api_key: Option<String>,
        state: State<'_, Arc<BridgeCore>>,
    ) -> Result<bridge_protocol::messages::VoiceConfigResult, BridgeError> {
        let core = state.inner().clone();
        blocking("Voice cloud key", move || {
            api::voice_cloud_key_set(
                &core,
                bridge_protocol::messages::VoiceCloudKeySetParams { provider, api_key },
            )
        })
        .await
    }

    #[tauri::command]
    pub async fn voice_local_prewarm(state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
        let core = state.inner().clone();
        blocking("Local voice prewarm", move || api::voice_local_prewarm(&core)).await
    }
}
use voice_commands::{
    voice_cloud_key_set, voice_config_get, voice_config_set, voice_local_prewarm,
};

/// Directly reserve a configured specialist worker. The browser supplies only
/// the token and objective; every execution characteristic is host-resolved.
#[tauri::command]
async fn dispatch_agent_shortcut(
    session_id: String,
    token: String,
    objective: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::DispatchAgentShortcutResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Agent shortcut dispatch", move || {
        api::dispatch_agent_shortcut(&core, session_id, token, objective)
    })
    .await
}

/// List the current chat's workspace files for the composer's `@file`
/// autocomplete. Returns an empty list for chats with no connected folder.
#[tauri::command]
async fn list_workspace_files(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<String>, BridgeError> {
    // Listing is pure filesystem work; keep it off the async runtime.
    let core = state.inner().clone();
    blocking("Workspace file listing", move || api::list_workspace_files(&core, &session_id))
        .await
}

/// List a workspace's files for the editor's tree and file palette.
#[tauri::command]
async fn list_workspace_tree(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<Vec<String>, BridgeError> {
    let core = state.inner().clone();
    blocking("Workspace tree listing", move || {
        api::list_workspace_tree(&core, &workspace_id)
    })
    .await
}

/// Read one workspace file for the editor.
#[tauri::command]
async fn read_workspace_file(
    workspace_id: String,
    path: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::workspace_files::FileContents, BridgeError> {
    let core = state.inner().clone();
    blocking("Workspace file read", move || {
        api::read_workspace_file(&core, &workspace_id, &path)
    })
    .await
}

/// Read a picked file as an image attachment, if it is an image.
#[tauri::command]
async fn read_image_file(path: String) -> Result<wire::ReadImageFileResult, BridgeError> {
    blocking("Picked file read", move || api::read_image_file(&path)).await
}

/// Write one workspace file. Fails rather than clobbering when the bytes on
/// disk are no longer the ones the editor read — an agent may share this tree.
#[tauri::command]
async fn write_workspace_file(
    workspace_id: String,
    path: String,
    content: String,
    base_sha256: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::workspace_files::WriteOutcome, BridgeError> {
    let core = state.inner().clone();
    blocking("Workspace file write", move || {
        api::write_workspace_file(&core, &workspace_id, &path, &content, base_sha256.as_deref())
    })
    .await
}

#[tauri::command]
async fn compact_session(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    api::compact_session(state.inner(), &session_id)
}

#[tauri::command]
async fn search_session_entries(
    session_id: String,
    query: String,
    limit: Option<u32>,
    offset: Option<u32>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SearchSessionEntriesResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Session recall", move || {
        api::search_session_entries(&core, &session_id, &query, limit, offset)
    })
    .await
}

#[tauri::command]
async fn search_chats(
    query: String,
    limit: Option<u32>,
    deep: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::SearchChatsResult, BridgeError> {
    let deep = deep.unwrap_or_default();
    let core = state.inner().clone();
    let params = bridge_protocol::messages::SearchChatsParams { query, limit, deep };
    // A deep search runs a provider turn, so it stays off the async runtime.
    blocking("Chat search", move || api::search_chats(&core, &params)).await
}

#[tauri::command]
async fn get_chat_search_settings(state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ChatSearchSettings, BridgeError> {
    api::get_chat_search_settings(state.inner())
}

#[tauri::command]
async fn save_chat_search_settings(settings: bridge_protocol::messages::ChatSearchSettings, state: State<'_, Arc<BridgeCore>>) -> Result<bridge_protocol::messages::ChatSearchSettings, BridgeError> {
    api::save_chat_search_settings(state.inner(), &bridge_protocol::messages::SaveChatSearchSettingsParams { settings })
}

#[tauri::command]
async fn export_session_transcript(
    session_id: String,
    scope: Option<bridge_protocol::messages::TranscriptExportScope>,
    include_hidden: Option<bool>,
    destination_path: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ExportSessionTranscriptResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Transcript export", move || {
        api::export_session_transcript(
            &core,
            &session_id,
            scope,
            include_hidden,
            destination_path.as_deref(),
        )
    })
    .await
}

#[tauri::command]
async fn save_memory_record(
    body: String,
    kind: Option<String>,
    session_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Save memory record", move || {
        api::save_memory_record(&core, &body, kind.as_deref(), session_id.as_deref())
    })
    .await
}

#[tauri::command]
async fn list_memory_records(
    scope_key: String,
    layer: Option<String>,
    status: Option<String>,
    cursor: Option<String>,
    limit: Option<u32>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ListMemoryRecordsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("List memory records", move || {
        api::list_memory_records(
            &core,
            &scope_key,
            layer.as_deref(),
            status.as_deref(),
            cursor.as_deref(),
            limit,
        )
    })
    .await
}

#[tauri::command]
async fn delete_memory_record(
    record_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Delete memory record", move || {
        api::delete_memory_record(&core, &record_id)
    })
    .await
}

#[tauri::command]
async fn get_memory_injection(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryInjectionSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory injection", move || api::get_memory_injection(&core)).await
}

#[tauri::command]
async fn set_memory_injection(
    enabled: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryInjectionSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Set memory injection", move || {
        api::set_memory_injection(&core, enabled)
    })
    .await
}

#[tauri::command]
async fn get_packet_audit(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryPacketAudit, BridgeError> {
    let core = state.inner().clone();
    blocking("Get packet audit", move || {
        api::get_packet_audit(&core, &session_id)
    })
    .await
}

#[tauri::command]
async fn get_memory_capabilities(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryCapabilities, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory capabilities", move || {
        api::get_memory_capabilities(&core)
    })
    .await
}

#[tauri::command]
async fn supersede_memory_record(
    record_id: String,
    body: String,
    kind: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Supersede memory record", move || {
        api::supersede_memory_record(&core, &record_id, &body, kind.as_deref())
    })
    .await
}

#[tauri::command]
async fn approve_memory_record(
    record_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Approve memory record", move || {
        api::approve_memory_record(&core, &record_id)
    })
    .await
}

#[tauri::command]
async fn reject_memory_record(
    record_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Reject memory record", move || {
        api::reject_memory_record(&core, &record_id)
    })
    .await
}

#[tauri::command]
async fn review_memory_records(
    scope_key: String,
    approve: Option<Vec<String>>,
    reject: Option<Vec<String>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ReviewMemoryRecordsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Review memory records", move || {
        api::review_memory_records(
            &core,
            &scope_key,
            &approve.unwrap_or_default(),
            &reject.unwrap_or_default(),
        )
    })
    .await
}

#[tauri::command]
async fn get_extraction_settings(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryExtractionSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Get extraction settings", move || {
        api::get_extraction_settings(&core)
    })
    .await
}

#[tauri::command]
async fn update_extraction_settings(
    mode: String,
    harness: Option<String>,
    model: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryExtractionSettings, BridgeError> {
    // Deprecated and ignored: extraction runs on the memory model. Kept so the
    // command matches its wire contract for one release.
    drop((harness, model));
    let core = state.inner().clone();
    blocking("Update extraction settings", move || {
        api::update_extraction_settings(&core, &mode)
    })
    .await
}

#[tauri::command]
async fn get_retention_settings(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRetentionSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory retention", move || api::get_retention_settings(&core)).await
}

#[tauri::command]
async fn set_retention_settings(
    proposal_ttl_days: i64,
    retire_unused_after_days: Option<i64>,
    max_proposals: Option<i64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRetentionSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Set memory retention", move || {
        api::set_retention_settings(&core, proposal_ttl_days, retire_unused_after_days, max_proposals)
    })
    .await
}

#[tauri::command]
async fn restore_memory_record(
    record_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Restore memory record", move || api::restore_memory_record(&core, &record_id)).await
}

#[tauri::command]
async fn list_taste_rules(
    status: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ListTasteRulesResult, BridgeError> {
    let core = state.inner().clone();
    blocking("List taste rules", move || api::list_taste_rules(&core, status.as_deref())).await
}

#[tauri::command]
async fn get_taste_evidence(
    record_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::TasteEvidence, BridgeError> {
    let core = state.inner().clone();
    blocking("Read taste evidence", move || api::get_taste_evidence(&core, &record_id)).await
}

#[tauri::command]
async fn add_taste_rule(
    scope_key: String,
    kind: String,
    body: String,
    path_globs: Option<Vec<String>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::AddTasteRuleParams { scope_key, kind, body, path_globs };
    blocking("Add a taste rule", move || api::add_taste_rule(&core, &params)).await
}

#[tauri::command]
async fn set_taste_rule_state(
    record_id: String,
    state: Option<String>,
    pinned: Option<bool>,
    state_handle: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state_handle.inner().clone();
    let params = bridge_protocol::messages::SetTasteRuleStateParams { record_id, state, pinned };
    blocking("Change a taste rule", move || api::set_taste_rule_state(&core, &params)).await
}

#[tauri::command]
async fn export_taste_rules(
    scope_key: String,
    workspace_id: Option<String>,
    targets: Option<Vec<String>>,
    write: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ExportTasteRulesResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::ExportTasteRulesParams { scope_key, workspace_id, targets, write };
    blocking("Export taste rules", move || api::export_taste_rules(&core, &params)).await
}

#[tauri::command]
async fn import_taste_rules(
    scope_key: String,
    workspace_id: Option<String>,
    apply: bool,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ImportTasteRulesResult, BridgeError> {
    let core = state.inner().clone();
    let params = bridge_protocol::messages::ImportTasteRulesParams { scope_key, workspace_id, apply };
    blocking("Import taste rules", move || api::import_taste_rules(&core, &params)).await
}

#[tauri::command]
async fn list_permission_suggestions(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::PermissionSuggestionList, BridgeError> {
    let core = state.inner().clone();
    blocking("List permission suggestions", move || api::list_permission_suggestions(&core)).await
}

#[tauri::command]
async fn dismiss_permission_suggestion(
    key: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::PermissionSuggestionList, BridgeError> {
    let core = state.inner().clone();
    blocking("Dismiss a permission suggestion", move || api::dismiss_permission_suggestion(&core, &key)).await
}

#[tauri::command]
async fn start_dream(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryDreamStarted, BridgeError> {
    let core = state.inner().clone();
    blocking("Start dream", move || api::start_dream(&core)).await
}

#[tauri::command]
async fn get_dream_report(
    run_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryDreamReport, BridgeError> {
    let core = state.inner().clone();
    blocking("Get dream report", move || api::get_dream_report(&core, &run_id)).await
}

#[tauri::command]
async fn undo_dream_operation(
    run_id: String,
    op_index: i64,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryDreamUndoResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Undo dream change", move || api::undo_dream_operation(&core, &run_id, op_index)).await
}

#[tauri::command]
async fn undo_dream(
    run_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryDreamUndoResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Undo dream", move || api::undo_dream(&core, &run_id)).await
}

#[tauri::command]
async fn get_cleanup_suggestions(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryCleanupSuggestions, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory clean-up suggestions", move || api::get_cleanup_suggestions(&core)).await
}

#[tauri::command]
async fn clean_up(
    retire: Option<Vec<String>>,
    keep: Option<Vec<String>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryCleanUpResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Clean up memory", move || {
        api::clean_up(&core, &retire.unwrap_or_default(), &keep.unwrap_or_default())
    })
    .await
}

#[tauri::command]
async fn get_topics(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryTopics, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory topics", move || api::get_topics(&core)).await
}

#[tauri::command]
async fn get_memory_sources(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemorySources, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory sources", move || api::get_memory_sources(&core)).await
}

#[tauri::command]
async fn get_memory_story(
    record_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryStory, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory story", move || api::get_memory_story(&core, &record_id)).await
}

#[tauri::command]
async fn get_new_chat_memories(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::NewChatMemories, BridgeError> {
    let core = state.inner().clone();
    blocking("Get new chat memories", move || api::get_new_chat_memories(&core)).await
}

#[tauri::command]
async fn list_memory_projects(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ListMemoryProjectsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("List memory projects", move || api::list_memory_projects(&core)).await
}

#[tauri::command]
async fn move_memory_record(
    record_id: String,
    scope_key: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecord, BridgeError> {
    let core = state.inner().clone();
    blocking("Move memory record", move || api::move_memory_record(&core, &record_id, &scope_key)).await
}

#[tauri::command]
async fn learn_from_chat(
    session_id: String,
    rest_of: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ChatLearning, BridgeError> {
    let core = state.inner().clone();
    blocking("Learn from chat", move || api::learn_from_chat(&core, &session_id, rest_of.as_deref())).await
}

#[tauri::command]
async fn get_chat_learning(
    run_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ChatLearning, BridgeError> {
    let core = state.inner().clone();
    blocking("Get chat learning", move || api::get_chat_learning(&core, &run_id)).await
}

#[tauri::command]
async fn get_memory_model(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryModelSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory model", move || api::get_memory_model(&core)).await
}

#[tauri::command]
async fn set_memory_model(
    harness: Option<String>,
    model: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryModelSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Set memory model", move || {
        api::set_memory_model(&core, harness.as_deref(), model.as_deref())
    })
    .await
}

#[tauri::command]
async fn get_recall_stats(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryRecallStats, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory recall stats", move || api::get_recall_stats(&core)).await
}

#[tauri::command]
async fn get_activity_log(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryActivityLog, BridgeError> {
    let core = state.inner().clone();
    blocking("Get memory activity log", move || api::get_activity_log(&core)).await
}

#[tauri::command]
async fn get_insights(
    refresh: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryInsightsResult, BridgeError> {
    let refresh = refresh.unwrap_or_default();
    let core = state.inner().clone();
    let params = bridge_protocol::messages::GetInsightsParams { refresh };
    // Runs a harness turn: minutes of blocking work, so off the async runtime.
    blocking("Get memory insights", move || api::get_memory_insights(&core, &params)).await
}

#[tauri::command]
async fn get_consolidation_settings(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryConsolidationSettings, BridgeError> {
    let core = state.inner().clone();
    blocking("Get consolidation settings", move || {
        api::get_consolidation_settings(&core)
    })
    .await
}

#[tauri::command]
async fn update_consolidation_settings(
    mode: String,
    harness: Option<String>,
    model: Option<String>,
    max_records: Option<i64>,
    allow_removal: Option<bool>,
    debounce_seconds: Option<i64>,
    dream_hour: Option<i64>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::MemoryConsolidationSettings, BridgeError> {
    // Deprecated and ignored: consolidation runs on the memory model. Kept so
    // the command matches its wire contract for one release.
    drop((harness, model));
    let core = state.inner().clone();
    blocking("Update consolidation settings", move || {
        api::update_consolidation_settings(
            &core,
            &mode,
            max_records,
            allow_removal,
            debounce_seconds,
            dream_hour,
        )
    })
    .await
}

#[tauri::command]
async fn list_memory_records_as_of(
    scope_key: String,
    at: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ListMemoryRecordsResult, BridgeError> {
    let core = state.inner().clone();
    blocking("List memory records as of", move || {
        api::list_memory_records_as_of(&core, &scope_key, &at)
    })
    .await
}

/// Replay durable session events after a cursor — the recovery half of the
/// notify-then-replay event contract.
#[tauri::command]
async fn replay_session_events(
    session_id: String,
    after_sequence: i64,
    limit: Option<u32>,
    tail: Option<bool>,
    app: AppHandle,
) -> Result<Vec<AgentEvent>, BridgeError> {
    blocking("Session replay", move || {
        api::replay_session_events(
            &app.state::<Arc<BridgeCore>>(),
            &session_id,
            after_sequence,
            limit,
            tail,
        )
    })
    .await
}

/// Re-dispatch a finished worker's objective at the user's request. Bridge no
/// longer takes this turn on its own for a cause it cannot show has changed, so
/// the decision belongs to whoever can see why the worker failed.
#[tauri::command]
async fn retry_worker_task(
    child_session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Worker retry", move || {
        api::retry_worker_task(&core, &child_session_id)
    })
    .await
}

#[tauri::command]
async fn interrupt_turn(session_id: String, state: State<'_, Arc<BridgeCore>>) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Interrupt turn", move || api::interrupt_turn(&core, &session_id)).await
}

/// A person's `!` command from the chat composer: spawns a process, so off
/// the async runtime.
#[tauri::command]
async fn run_shell_command(
    session_id: String,
    command: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::RunShellCommandResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Run shell command", move || {
        api::run_shell_command(&core, &wire::RunShellCommandParams { session_id, command })
    })
    .await
}

/// Writes a file into the data dir, so off the async runtime.
#[tauri::command]
async fn save_chat_upload(
    session_id: String,
    name: String,
    data: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::SaveChatUploadResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Save chat upload", move || {
        api::save_chat_upload(&core, &wire::SaveChatUploadParams { session_id, name, data })
    })
    .await
}

#[tauri::command]
async fn stop_shell_command(
    session_id: String,
    item_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::StopShellCommandResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Stop shell command", move || {
        api::stop_shell_command(&core, &wire::StopShellCommandParams { session_id, item_id })
    })
    .await
}

/// Stop one process an agent left running, through the provider's own call.
/// Writes to the provider's pipe, so off the async runtime.
#[tauri::command]
async fn stop_background_task(
    session_id: String,
    item_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::StopBackgroundTaskResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Stop background task", move || {
        api::stop_background_task(&core, &wire::StopBackgroundTaskParams { session_id, item_id })
    })
    .await
}

/// Refresh subscription usage for every provider, independent of which session
/// is on screen. Claude is queried out-of-band via its headless `/usage`
/// command; Codex is asked on a live session and answers on its event stream.
/// Both results are broadcast on the `account-usage` channel.
#[tauri::command]
async fn refresh_account_usage(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    api::refresh_account_usage(state.inner())
}

#[tauri::command]
async fn resolve_approval(
    session_id: String,
    event_id: i64,
    decision: String,
    option_id: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::InteractionResolutionResult, BridgeError> {
    api::resolve_approval(
        state.inner(),
        &session_id,
        event_id,
        &decision,
        option_id.as_deref(),
    )
}

#[tauri::command]
async fn resolve_question(
    session_id: String,
    event_id: i64,
    action: wire::QuestionAction,
    answers: Option<std::collections::BTreeMap<String, Vec<String>>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::InteractionResolutionResult, BridgeError> {
    let answers = answers.unwrap_or_default();
    let action = match action {
        wire::QuestionAction::Answer => "answer",
        wire::QuestionAction::Decline => "decline",
        wire::QuestionAction::Cancel => "cancel",
    };
    api::resolve_question(state.inner(), &session_id, event_id, action, answers)
}

#[tauri::command]
async fn resize_terminal(
    workspace_id: String,
    terminal_id: String,
    rows: u16,
    cols: u16,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<(), BridgeError> {
    let core = state.inner().clone();
    blocking("Terminal resize", move || api::resize_terminal(&core, &workspace_id, &terminal_id, rows, cols)).await
}

#[tauri::command]
async fn stop_session(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    let core = state.inner().clone();
    blocking("Session stop", move || api::stop_session(&core, session_id)).await
}

#[tauri::command]
async fn refresh_workspace(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    // Git status scans run entirely off the async runtime so a slow scan
    // cannot delay message submission or streaming writes.
    let core = state.inner().clone();
    blocking("Workspace refresh", move || api::refresh_workspace(&core, &workspace_id)).await
}

#[tauri::command]
async fn refresh_workspace_stats(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::workspaces::RefreshedWorkspace, BridgeError> {
    let core = state.inner().clone();
    blocking("Workspace refresh", move || {
        api::refresh_workspace_stats(&core, &workspace_id)
    })
    .await
}

#[tauri::command]
async fn list_workspace_branches(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::git::WorkspaceBranches, BridgeError> {
    let core = state.inner().clone();
    blocking("Workspace branch list", move || {
        api::list_workspace_branches(&core, &workspace_id)
    })
    .await
}

#[tauri::command]
async fn checkout_workspace_branch(
    workspace_id: String,
    branch: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    let core = state.inner().clone();
    blocking("Workspace branch checkout", move || {
        api::checkout_workspace_branch(&core, &workspace_id, &branch)
    })
    .await
}

#[tauri::command]
async fn archive_workspace(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<BridgeState, BridgeError> {
    api::archive_workspace(state.inner(), &workspace_id)
}

#[tauri::command]
async fn archive_project(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ArchiveProjectResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Archive project", move || api::archive_project(&core, &workspace_id)).await
}

#[tauri::command]
async fn unarchive_project(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::UnarchiveProjectResult, BridgeError> {
    api::unarchive_project(state.inner(), &workspace_id)
}

#[tauri::command]
async fn list_archived_projects(
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_protocol::messages::ArchivedProjectsResult, BridgeError> {
    api::list_archived_projects(state.inner())
}

#[tauri::command]
async fn workspace_changes(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::git::WorkspaceChangeset, BridgeError> {
    // Diffing runs entirely off the async runtime, same as refresh_workspace:
    // a slow scan on a large repository must not delay message submission or
    // streaming writes.
    let core = state.inner().clone();
    blocking("Workspace changes", move || {
        api::workspace_changes(&core, &workspace_id)
    })
    .await
}

#[tauri::command]
async fn workspace_source_control(
    workspace_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::source_control::WorkspaceSourceControl, BridgeError> {
    let core = state.inner().clone();
    blocking("Workspace source control", move || {
        api::workspace_source_control(&core, &workspace_id)
    })
    .await
}

#[tauri::command]
async fn workspace_file_diff(
    workspace_id: String,
    path: String,
    previous_path: Option<String>,
    area: bridge_protocol::messages::SourceControlArea,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::source_control::SourceControlFileDiff, BridgeError> {
    let core = state.inner().clone();
    blocking("Workspace file diff", move || {
        api::workspace_file_diff(&core, &workspace_id, &path, previous_path.as_deref(), area)
    })
    .await
}

#[tauri::command]
async fn session_changes(
    session_id: String,
    include_patches: Option<bool>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<bridge_core::chat_changes::SessionChanges, BridgeError> {
    // A live snapshot walks the folder; keep it off the async runtime, same
    // as workspace_changes.
    let core = state.inner().clone();
    blocking("Chat changes", move || {
        api::session_changes(&core, &session_id, include_patches.unwrap_or(false))
    })
    .await
}

#[tauri::command]
async fn commit_session_changes(
    session_id: String,
    message: String,
    paths: Option<Vec<String>>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::CommitSessionChangesResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Commit chat changes", move || {
        api::commit_session_changes(&core, &session_id, &message, paths.as_deref())
    })
    .await
}

#[tauri::command]
async fn prepare_push_session_branch(
    session_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::PreparePushSessionBranchResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Prepare chat branch push", move || api::prepare_push_session_branch(&core, &session_id)).await
}

#[tauri::command]
async fn push_session_branch(
    session_id: String,
    approval_id: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::PushSessionBranchResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Push chat branch", move || api::push_session_branch(&core, &session_id, &approval_id)).await
}

#[tauri::command]
async fn github_prepare_open_pull_request(
    session_id: String,
    title: String,
    body: String,
    draft: Option<bool>,
    base: Option<String>,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::GithubPrepareOpenPullRequestResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Prepare pull request", move || {
        api::prepare_open_pull_request(&core, &session_id, &title, &body, draft.unwrap_or(false), base.as_deref())
    })
    .await
}

#[tauri::command]
async fn github_open_pull_request(
    session_id: String,
    approval_id: String,
    title: String,
    body: String,
    draft: Option<bool>,
    base: String,
    state: State<'_, Arc<BridgeCore>>,
) -> Result<wire::GithubOpenPullRequestResult, BridgeError> {
    let core = state.inner().clone();
    blocking("Open pull request", move || {
        let request = api::OpenPullRequestRequest { title: &title, body: &body, draft: draft.unwrap_or(false), base: &base };
        api::open_pull_request(&core, &session_id, &approval_id, &request)
    })
    .await
}

/// Which runtime host this app process runs behind, decided once in setup.
/// The invoke handler reads it on every command: embedded commands run the
/// `bridge_core::api` bodies in-process; daemon mode proxies the same wire
/// contract to `bridged` and the webview cannot tell the difference.
pub enum HostMode {
    Embedded,
    Daemon(Arc<DaemonHostRuntime>),
    Failed(String),
}

const PACKAGED_SMOKE_ENV: &str = "BRIDGE_PACKAGED_SMOKE";
const PACKAGED_SMOKE_LINK_WAIT: std::time::Duration = std::time::Duration::from_secs(5);
/// How long the smoke run keeps the window open once the daemon answers. A bad
/// AppKit reference crashes only when the run loop drains its pool, seconds
/// after launch, so an immediate exit would miss it.
const PACKAGED_SMOKE_SETTLE: std::time::Duration = std::time::Duration::from_secs(30);
const PACKAGED_SMOKE_PASS_MARKER: &str = "bridge: packaged smoke health check passed";
const PACKAGED_SMOKE_FAIL_MARKER: &str = "bridge: packaged smoke health check failed:";

fn packaged_smoke_requested(value: Option<&std::ffi::OsStr>) -> bool {
    value == Some(std::ffi::OsStr::new("1"))
}

fn packaged_smoke_database_path(data_dir: Option<&std::ffi::OsStr>) -> Result<PathBuf, String> {
    let data_dir = data_dir
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| "BRIDGE_DATA_DIR must be set for the packaged smoke test".to_owned())?;
    if !data_dir.is_absolute() {
        return Err("BRIDGE_DATA_DIR must be an absolute path for the packaged smoke test".into());
    }
    Ok(data_dir.join("bridge.db"))
}

fn validate_packaged_smoke_health(
    health: &serde_json::Value,
    expected_database: &std::path::Path,
) -> Result<(), String> {
    if health.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return Err("health/health did not report ok=true".into());
    }
    let database = health
        .get("database")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "health/health did not report a database path".to_owned())?;
    if std::path::Path::new(database) != expected_database {
        return Err(format!(
            "health/health reported database {}, expected {}",
            database,
            expected_database.display()
        ));
    }
    Ok(())
}

fn fail_packaged_smoke(app: &AppHandle, message: impl std::fmt::Display) {
    eprintln!("{PACKAGED_SMOKE_FAIL_MARKER} {message}");
    app.exit(1);
}

fn start_packaged_smoke(app: &AppHandle, host: Option<&HostMode>) {
    let runtime = match host {
        Some(HostMode::Daemon(runtime)) => runtime,
        Some(HostMode::Embedded) => {
            fail_packaged_smoke(app, "desktop selected the embedded host");
            return;
        }
        Some(HostMode::Failed(message)) => {
            fail_packaged_smoke(app, message);
            return;
        }
        None => {
            fail_packaged_smoke(app, "desktop host was not initialized");
            return;
        }
    };
    let data_dir = std::env::var_os("BRIDGE_DATA_DIR");
    let expected_database = match packaged_smoke_database_path(data_dir.as_deref()) {
        Ok(path) => path,
        Err(error) => {
            fail_packaged_smoke(app, error);
            return;
        }
    };
    let proxy = runtime.proxy.clone();
    let app_for_probe = app.clone();
    let spawn = std::thread::Builder::new()
        .name("packaged-smoke-health".into())
        .spawn(move || {
            let result = proxy
                .call_within(
                    bridge_protocol::MethodName::Health,
                    None,
                    PACKAGED_SMOKE_LINK_WAIT,
                )
                .and_then(|health| validate_packaged_smoke_health(&health, &expected_database));
            match result {
                Ok(()) => {
                    std::thread::sleep(PACKAGED_SMOKE_SETTLE);
                    eprintln!(
                        "{PACKAGED_SMOKE_PASS_MARKER}: {}",
                        expected_database.display()
                    );
                    app_for_probe.exit(0);
                }
                Err(error) => fail_packaged_smoke(&app_for_probe, error),
            }
        });
    if let Err(error) = spawn {
        fail_packaged_smoke(app, format!("could not start health probe: {error}"));
    }
}

pub struct DaemonHostRuntime {
    proxy: Arc<daemon_host::DaemonProxy>,
    stop: Arc<std::sync::atomic::AtomicBool>,
    supervisor: std::sync::Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl DaemonHostRuntime {
    /// One without a connection.
    #[cfg(test)]
    fn idle() -> Self {
        Self { proxy: Arc::default(), stop: Arc::default(), supervisor: std::sync::Mutex::new(None) }
    }

    fn shutdown(&self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
        self.proxy.disconnect();
        if let Some(supervisor) = self.supervisor.lock().unwrap().take() {
            let _ = supervisor.join();
        }
    }
}

impl Drop for DaemonHostRuntime {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Route a launch request: the quick prompt is a window of its own, the rest
/// are views the webview opens.
fn deliver_launch<R: tauri::Runtime>(app: &tauri::AppHandle<R>, launch: launch::Launch) {
    if matches!(launch, launch::Launch::Quick) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || quick_prompt::toggle(&handle));
        return;
    }
    if let Err(error) = app.emit(launch::LAUNCH_EVENT, launch) {
        eprintln!("bridge: could not deliver a launch request ({error})");
    }
}

/// Where Tauri keeps app data (`app_data_dir`), computed before Tauri exists
/// for the flags that never open a window.
fn default_data_dir() -> Option<PathBuf> {
    let folder = |name| std::env::var_os(name).map(PathBuf::from);
    if let Some(dir) = folder("BRIDGE_DATA_DIR") {
        return Some(dir).filter(|dir| dir.is_absolute());
    }
    let home = folder("HOME");
    let base = if cfg!(target_os = "macos") {
        home?.join("Library/Application Support")
    } else {
        folder("XDG_DATA_HOME").filter(|dir| dir.is_absolute()).or_else(|| home.map(|home| home.join(".local/share")))?
    };
    Some(base.join("dev.bridge.deck"))
}

/// The start of this process's host, and the webview calls waiting for it.
type DesktopHostStart = host_start::HostStart<Result<HostMode, FailedHostStart>, tauri::ipc::Invoke<tauri::Wry>>;

/// Open the window and begin starting the host behind it. `ended` runs on the
/// main thread once that start has ended.
fn select_host(
    app: &tauri::App,
    start: &Arc<DesktopHostStart>,
    ended: impl FnOnce(&AppHandle) + Send + 'static,
) -> Result<(), Box<dyn std::error::Error>> {
    let data = daemon_host::desktop_data_dir(
        app.path().app_data_dir()?,
        std::env::var_os("BRIDGE_DATA_DIR"),
    )?;
    // The single-instance plugin focuses an existing window. This OS lease
    // also closes simultaneous-launch races before either copy starts a backend.
    app.manage(daemon_host::DesktopLease::acquire(&data)?);
    app.manage(machines::Machines::new(&data));
    continue_command::start(data.clone());
    // Config windows normally build before our setup hook, where a failure
    // becomes a Tauri panic in did_finish_launching. Build explicitly so the
    // same startup-error handling covers the window and the runtime host.
    let config = app
        .config()
        .app
        .windows
        .first()
        .ok_or("main window config is missing")?;
    let create_window = || -> Result<(), Box<dyn std::error::Error>> {
        let mut builder = tauri::WebviewWindowBuilder::from_config(app, config)?;
        // Hyprland draws borders, gaps and rounding itself.
        if linux_desktop::hyprland_owns_chrome() {
            builder = builder.decorations(false).transparent(false);
        }
        builder.build()?;
        Ok(())
    };
    create_window()?;
    if let Some(window) = app.get_webview_window("main") {
        let window = window.as_ref().window();
        window_chrome::install_titlebar_toolbar(&window);
        window_chrome::apply_wallpaper_tint(&window);
        window_chrome::sync_fullscreen_chrome(&window);
    }
    // Opening and closing the meter panel from a webview. Positioning is the
    // tray's job, so a request from the app opens it at the default anchor.
    let panel_handle = app.handle().clone();
    let _ = app.listen("bridge-meter-panel", move |event| {
        let hide = event.payload().contains("hide");
        let handle = panel_handle.clone();
        let _ = panel_handle.run_on_main_thread(move || {
            if hide {
                meter_tray::hide_panel(&handle);
            } else if !menu_bar::show() {
                meter_tray::toggle_panel(&handle, None);
            }
        });
    });
    // Raising the main window natively. The webview cannot do this itself: the
    // window APIs are ACL-gated, and from the meter panel `getCurrentWindow()`
    // is the panel rather than `main`. Rust holds the real handle.
    let reveal_handle = app.handle().clone();
    let _ = app.listen("bridge-reveal-main", move |_event| {
        let handle = reveal_handle.clone();
        let _ = reveal_handle.run_on_main_thread(move || {
            main_window::reveal(&handle);
        });
    });
    let handle = app.handle().clone();
    let _ = app.listen("bridge-layout-fullscreen", move |event| {
        let fullscreen = window_chrome::parse_layout_fullscreen_payload(event.payload());
        let main_handle = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            window_chrome::set_layout_fullscreen(fullscreen);
            if let Some(window) = main_handle.get_webview_window("main") {
                window_chrome::sync_fullscreen_chrome(&window.as_ref().window());
            }
        });
    });
    let handle = app.handle().clone();
    let _ = app.listen(menu::MENU_ACCELERATORS_EVENT, move |event| {
        let payload = event.payload().to_owned();
        let menu_handle = handle.clone();
        let _ = handle.run_on_main_thread(move || menu::set_accelerators(&menu_handle, &payload));
    });
    // Omarchy theme sync. Linux-only and inert unless Omarchy is detected.
    omarchy::install(app.handle());
    // OS banners with Allow once / Decline / Open: notify-rust on Linux, the
    // native center on macOS (installed here, on the main thread, during launch).
    notifications::install(app.handle());
    // The unread count on the app icon, sent by the webview.
    dock_badge::install(app.handle());
    quick_prompt::install(app.handle());
    let bundled_extension = app.path().resource_dir()?.join("browser-extension");
    let extension_path = if bundled_extension.exists() {
        bundled_extension
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../browser-extension")
    };
    let (handle, ending) = (app.handle().clone(), app.handle().clone());
    start.begin(
        move |cancelled| {
            diagnostics::native_boundary(|| start_host(&handle, &data, &extension_path, cancelled))
                .unwrap_or_else(|panic| Err(HostStartError::Other(panic.into())))
                .map_err(|error| match error {
                    HostStartError::Damaged { detail, recover_with } => {
                        FailedHostStart::Damaged(recovery_prompt::DamagedStart { data, extension_path, detail, recover_with })
                    }
                    HostStartError::Other(error) => FailedHostStart::Other(error.to_string()),
                })
        },
        move || {
            let app = ending.clone();
            if let Err(error) = ending.run_on_main_thread(move || ended(&app)) {
                diagnostics::record(&format!("Bridge could not finish starting on the main thread: {error}"));
            }
        },
    )?;
    Ok(())
}

/// Why the host did not start, as the main thread acts on it.
enum FailedHostStart {
    /// The recovery prompt starts the host once a person has chosen, or quits.
    Damaged(recovery_prompt::DamagedStart),
    /// Today's "Bridge could not start".
    Other(String),
}

/// The menu-bar meter and Everywhere. Both are best-effort: neither may fail
/// startup. Both read their settings from the host as they start, so they
/// start once it is up. The panel is built hidden and up front so the first
/// click shows a rendered window rather than booting one.
fn install_native_surfaces(app: &AppHandle, host: &Arc<std::sync::OnceLock<HostMode>>, started: bool) {
    let native_menu = if started {
        diagnostics::native_boundary(|| menu_bar::install(app, host.clone())).and_then(|r| r)
    } else { Ok(false) };
    if !matches!(native_menu, Ok(true)) {
        if let Err(error) = native_menu { diagnostics::record(&format!("Native Menu Bar unavailable: {error}")); }
        if let Err(error) = meter_tray::build_panel(app) {
            eprintln!("bridge: could not create the usage panel ({error})");
        }
        if let Err(error) = meter_tray::build(app) {
            eprintln!("bridge: could not create the usage tray ({error})");
        }
    }
    if started {
        let everywhere = diagnostics::native_boundary(|| everywhere_native::install(app, host.clone())).and_then(|r| r);
        if let Err(error) = everywhere {
            diagnostics::record(&format!("Bridge Everywhere unavailable: {error}"));
        }
    }
}

/// Start the host `BRIDGE_DESKTOP_HOST` selects.
///
/// `cancelled` is set when the app quits meanwhile. The daemon launch then
/// gives up, and the in-app host never takes its place.
fn start_host(
    app: &AppHandle,
    data: &std::path::Path,
    extension_path: &std::path::Path,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<HostMode, HostStartError> {
    let preference = daemon_host::host_preference().map_err(|error| HostStartError::Other(error.into()))?;
    let (data, extension_path) = (data.to_path_buf(), extension_path.to_path_buf());
    match preference {
        daemon_host::HostPreference::EmbeddedOnly => {
            setup_embedded(app, data.clone(), extension_path.clone()).map(|()| HostMode::Embedded)
        }
        preference => match start_daemon_host(app.clone(), data.clone(), extension_path.clone(), None, cancelled) {
            Ok(proxy) => Ok(HostMode::Daemon(proxy)),
            Err(error) if cancelled.load(std::sync::atomic::Ordering::SeqCst) => Err(HostStartError::Other(error.into())),
            Err(error) => match after_daemon_failure(preference, &error) {
                AfterDaemonFailure::PromptRecovery => Err(HostStartError::Damaged {
                    detail: error.to_string(),
                    recover_with: recovery_prompt::RecoveryHost::Daemon,
                }),
                AfterDaemonFailure::RunEmbedded => {
                    eprintln!("bridge: daemon host unavailable ({error}); running embedded");
                    setup_embedded(app, data.clone(), extension_path.clone()).map(|()| HostMode::Embedded)
                }
                AfterDaemonFailure::Fail => {
                    eprintln!("bridge: {error}");
                    Err(HostStartError::Other(error.into()))
                }
            },
        },
    }
}

/// What setup does after the daemon host failed to start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AfterDaemonFailure {
    /// Ask a person how to recover the damaged database; the daemon then
    /// recovers it.
    PromptRecovery,
    /// Run the embedded host instead.
    RunEmbedded,
    /// Show today's "Bridge could not start".
    Fail,
}

fn after_daemon_failure(preference: daemon_host::HostPreference, error: &daemon_host::LaunchError) -> AfterDaemonFailure {
    match (error, preference) {
        // A damaged database is not a reason to try the other host: it would
        // open the same file. In every preference the daemon recovers it,
        // once a person has chosen how.
        (daemon_host::LaunchError::DatabaseDamaged(_), _) => AfterDaemonFailure::PromptRecovery,
        // Auto keeps the migration promise: a machine where the daemon cannot
        // run still gets a working app on the embedded runtime.
        (daemon_host::LaunchError::Other(_), daemon_host::HostPreference::Auto) => AfterDaemonFailure::RunEmbedded,
        (daemon_host::LaunchError::Other(_), _) => AfterDaemonFailure::Fail,
    }
}

/// Why a host did not start.
pub(crate) enum HostStartError {
    /// `bridge.db` is damaged. `recover_with` is the host that found it, and
    /// the one that recovers it.
    Damaged { detail: String, recover_with: recovery_prompt::RecoveryHost },
    /// Everything else: today's "Bridge could not start".
    Other(Box<dyn std::error::Error>),
}

/// Attach to (or start) a `bridged` serving the app's data directory, then
/// hand the connection to a supervisor thread that keeps it alive for the
/// process lifetime and forwards every daemon notification to the webview
/// with unchanged names and payloads.
fn start_daemon_host(
    app: AppHandle,
    data_dir: PathBuf,
    browser_extension: PathBuf,
    recovery: Option<bridge_core::database_recovery::RecoveryChoice>,
    cancelled: &std::sync::atomic::AtomicBool,
) -> Result<Arc<DaemonHostRuntime>, daemon_host::LaunchError> {
    let mut launcher = daemon_host::Launcher::new(
        data_dir,
        browser_extension,
        daemon_host::find_bridged_binary(),
    );
    if let Some(choice) = recovery {
        launcher = launcher.with_recovery(choice);
    }
    let clients = launcher.ensure_unless(cancelled)?;
    eprintln!("bridge: attached to bridged (desktop runs as a daemon client)");
    run_daemon_client(app, launcher, clients, EventSource::ThisComputer)
}

/// Whose events a daemon connection carries. Only the main window can show
/// another machine: the meter, the quick prompt and the menu bar are always
/// about this computer.
pub(crate) enum EventSource {
    ThisComputer,
    /// Another machine, and whether the main window shows it now.
    Machine(Arc<std::sync::atomic::AtomicBool>),
}

impl EventSource {
    /// Whether a listener hears an event from here. `away` is whether the
    /// main window shows another machine.
    fn reaches(&self, listener: &tauri::EventTarget, away: bool) -> bool {
        use tauri::EventTarget::{AnyLabel, Webview, WebviewWindow, Window};
        let main = matches!(listener, AnyLabel { label } | Webview { label } | WebviewWindow { label } | Window { label } if label == main_window::LABEL);
        match self {
            EventSource::ThisComputer => !(main && away),
            EventSource::Machine(shown) => main && shown.load(std::sync::atomic::Ordering::SeqCst),
        }
    }
}

/// Hand a connection to a supervisor thread that keeps it alive and forwards
/// its notifications to the windows that are about its machine.
fn run_daemon_client(
    app: AppHandle,
    connector: impl daemon_host::Connector + Send + 'static,
    clients: Vec<Arc<bridge_client::DaemonClient>>,
    source: EventSource,
) -> Result<Arc<DaemonHostRuntime>, daemon_host::LaunchError> {
    let proxy = Arc::new(daemon_host::DaemonProxy::default());
    let supervisor_proxy = proxy.clone();
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let supervisor_stop = stop.clone();
    // One IPC message per flush window rather than one per frame. A hundred-
    // step turn is roughly four hundred frames, and the webview woke for each.
    let batcher = agent_batch::AgentEventBatcher::spawn(
        agent_batch::FLUSH_WINDOW,
        agent_batch::MAX_BATCH,
        move |kind, payload| {
            let away = machines::elsewhere(&app);
            let _ = app.emit_filter(kind, payload, |listener| source.reaches(listener, away));
        },
    );
    let supervisor = std::thread::Builder::new()
        .name("daemon-host-supervisor".into())
        .spawn(move || {
            daemon_host::supervise(
                &supervisor_proxy,
                connector,
                Some(clients),
                &supervisor_stop,
                |kind, payload| batcher.emit(kind, payload),
            );
            batcher.stop();
        })
        .map_err(|error| daemon_host::LaunchError::Other(format!("could not start the daemon supervisor: {error}")))?;
    Ok(Arc::new(DaemonHostRuntime {
        proxy,
        stop,
        supervisor: std::sync::Mutex::new(Some(supervisor)),
    }))
}

/// The in-process runtime, unchanged from before the daemon existed. Still
/// the fallback while the migration is in flight; never runs concurrently
/// with a daemon on the same data directory (the lease enforces that).
fn setup_embedded(
    app: &AppHandle,
    data: PathBuf,
    extension_path: PathBuf,
) -> Result<(), HostStartError> {
    // Embedded mode is one of the two allowed owners of a data
    // directory (the other is the bridged daemon), never both at
    // once. Acquire the exclusive lease before touching any store;
    // the lease lives as managed state until the process exits.
    let lease = bridge_core::ownership::DataDirLease::acquire(
        &data,
        bridge_core::ownership::OwnerKind::Embedded,
    )
    .map_err(|error| {
        eprintln!("bridge: {error}");
        HostStartError::Other(error.to_string().into())
    })?;
    start_embedded(app, data, extension_path, lease)
}

/// Boot the in-process runtime under a lease this process already holds.
/// A damaged database hands the lease back inside the error, so recovery
/// runs under it and the next attempt boots under it too.
fn start_embedded(
    app: &AppHandle,
    data: PathBuf,
    extension_path: PathBuf,
    lease: bridge_core::ownership::DataDirLease,
) -> Result<(), HostStartError> {
    // The Tauri compatibility adapter: subscribe BEFORE boot so
    // boot-time events (adapter discovery) cannot be missed, then
    // forward every core event to the webview with unchanged names
    // and payloads.
    let events = bridge_core::events::EventBus::new();
    let mut receiver = events.subscribe();
    let forwarder = app.clone();
    // Same coalescing as the daemon path: the batcher is the only thing
    // between the bus and the webview, so both hosts deliver a turn the same
    // way.
    let batcher = agent_batch::AgentEventBatcher::spawn(
        agent_batch::FLUSH_WINDOW,
        agent_batch::MAX_BATCH,
        move |kind, payload| {
            let _ = forwarder.emit(kind, payload);
        },
    );
    std::thread::Builder::new()
        .name("core-event-forwarder".into())
        .spawn(move || loop {
            match receiver.blocking_recv() {
                Ok(event) => batcher.emit(event.kind().as_str(), event.payload()),
                // The compatibility UI already reconciles durable
                // history from the session forest. Skip stale live
                // frames here; daemon clients use cursor replay.
                Err(bridge_core::events::ReceiveError::Lagged(_)) => {
                    for event in receiver.reconciliation_events() {
                        batcher.emit(event.kind().as_str(), event.payload());
                    }
                    batcher.emit(bridge_protocol::notifications::NotificationName::StreamLagged.as_str(), serde_json::Value::Null);
                    continue;
                }
                Err(bridge_core::events::ReceiveError::Closed) => break,
            }
        })
        .map_err(|error| HostStartError::Other(error.into()))?;
    let core = match BridgeCore::boot(BootConfig {
        data_dir: data,
        browser_extension_path: extension_path,
        events: Some(events),
    }) {
        Ok(core) => core,
        Err(error @ BridgeError::DatabaseDamaged(_)) => {
            return Err(HostStartError::Damaged {
                detail: error.to_string(),
                recover_with: recovery_prompt::RecoveryHost::Embedded(lease),
            });
        }
        Err(error) => {
            // As before: the lease stays held while the failure is shown.
            app.manage(lease);
            return Err(HostStartError::Other(error.into()));
        }
    };
    app.manage(lease);
    start_health_server(
        core.database_path.clone(),
        core.adapter_registry.descriptors(),
        core.credential_broker.clone(),
    );
    let core = Arc::new(core);
    app.manage(core.clone());
    live_turn::start_worker_maintenance(core.clone());
    live_turn::start_completion_check_maintenance(core.clone());
    live_turn::start_learning_maintenance(core.clone());
    bridge_core::github_poll::start_github_poll_maintenance(core.clone());
    bridge_core::agent_updates::start_agent_update_maintenance(core.clone());
    bridge_core::connector_runs_live::start_connector_poll_maintenance(core.clone());
    bridge_core::everywhere::start_everywhere_maintenance(core.clone());
    bridge_core::workflow_trigger::start_workflow_maintenance(core.clone());
    bridge_core::import_job::start_import_maintenance(core.clone());
    bridge_core::trails::live::start_trail_maintenance(core.clone());
    bridge_core::factory::start_outbox_maintenance(core.clone());
    bridge_core::memory_extraction_live::start_extraction_maintenance(core.clone());
    bridge_core::routing_evaluation_live::start_evaluation_maintenance(core.clone());
    bridge_core::memory_consolidation_live::start_consolidation_maintenance(core.clone());
    bridge_core::title_jobs_live::start_title_maintenance(core.clone());
    bridge_core::reviews::start_review_maintenance(core.clone());
    bridge_core::bench::runner::recover(&core);
    bridge_core::limit_recovery::start_limit_recovery_maintenance(core.clone());
    bridge_core::bridge_account::start_account_refresh(core.clone());
    bridge_core::cloud_sync::start_cloud_sync(core.clone());
    bridge_core::team_telemetry::start_team_telemetry(core.clone());
    bridge_core::companion::start_companion_relay(core.clone());
    bridge_core::slack_bot::start_slack_bot(core.clone());
    bridge_core::notes::live::start_note_maintenance(core.clone());
    live_turn::start_queued_input_maintenance(core.clone());
    bridge_core::cloud_chat::start_maintenance(core.clone());
    live_turn::start_worktree_maintenance(core.clone());
    live_turn::start_history_snapshot_maintenance(core);
    Ok(())
}

pub fn run() -> i32 {
    let launch_args: Vec<String> = std::env::args().skip(1).collect();
    match launch_args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["--continue-hook", harness] => return continue_hook::run(harness),
        ["--continue-hook", harness, id] => return continue_hook::run_for(harness, id),
        ["--bridge-command", action] => return continue_command::run_cli(action),
        _ => {}
    }
    // Before Tauri touches GTK or WebKit: app id and the NVIDIA workaround.
    linux_desktop::prepare_process();
    let initial_launch = launch::parse(&launch_args);
    if let Some(launch::Launch::Omarchy { action, hyprland }) = &initial_launch {
        match action {
            // File edits only: never start a window for these.
            launch::OmarchyAction::Setup | launch::OmarchyAction::Remove => {
                return omarchy_setup::run_cli(*action, *hyprland);
            }
            // The theme hook fires whether or not Bridge is open; only a
            // running copy has anything to retint.
            launch::OmarchyAction::Retint => {
                if !default_data_dir().is_some_and(|dir| launch::desktop_running(&dir)) {
                    return 0;
                }
            }
        }
    }
    // A launch the webview has not collected yet (a first start with flags).
    let launches = Arc::new(launch::Inbox::new(initial_launch.filter(|launch| !matches!(launch, launch::Launch::Omarchy { .. }))));
    let (setup_launches, second_launch) = (launches.clone(), launches.clone());
    let packaged_smoke = packaged_smoke_requested(std::env::var_os(PACKAGED_SMOKE_ENV).as_deref());
    let host: Arc<std::sync::OnceLock<HostMode>> = Arc::new(std::sync::OnceLock::new());
    let setup_slot = host.clone();
    let exit_host = host.clone();
    let host_start = DesktopHostStart::new();
    let (setup_start, exit_start) = (host_start.clone(), host_start.clone());
    let embedded_commands: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
            health,
            discover_external_import,
            preview_external_import,
            commit_external_import,
            detect_import_sources,
            start_import,
            import_status,
            import_continuation,
            continue_imported_chat,
            continue_native_session,
            github_status,
            connector_list,
            connector_inbox,
            connector_act,
            connector_dismiss,
            connector_set_settings,
            connector_refresh,
            github_prs,
            github_pr,
            github_checks,
            github_issues,
            github_issue,
            github_repository,
            github_merge_config,
            github_media,
            github_prepare_act,
            github_act,
            github_review,
            github_checkout,
            github_connect,
            github_session_prs,
            github_sidebar_prs,
            github_attach_pr,
            list_apps,
            set_app_pinned,
            set_app_enabled,
            list_personal_apps,
            get_personal_app,
            get_personal_app_draft,
            get_personal_app_open,
            call_personal_app_tool,
            preview_personal_app_tool,
            lock_personal_app,
            delete_personal_app,
            open_personal_app_surface,
            open_page_app_block,
            close_personal_app_surface,
            initiative_create,
            initiative_list,
            initiative_get,
            run_start,
            run_get,
            run_list,
            run_pause,
            run_resume,
            run_stop,
            blueprint_approve,
            decision_resolve,
            sandbox_preflight,
            list_trails,
            read_trail,
            create_trail,
            update_trail,
            add_trail_member,
            remove_trail_member,
            preview_trail_brief,
            carry_trail_brief,
            list_trail_candidates,
            get_trail_grouping,
            set_trail_grouping,
            answer_trail_suggestion,
            dissolve_trail,
            list_outgoing,
            update_outgoing,
            copy_outgoing,
            send_outgoing,
            discard_outgoing,
            read_outgoing_attachment,
            browser_bridge_state,
            browser_frame,
            install_browser_native_host,
            browser_action,
            set_browser_permission,
            resolve_browser_approval,
            takeover_browser,
            request_clone,
            clone_state,
            takeover_clone,
            hand_back_clone,
            destroy_clone,
            resolve_clone_request,
            clone_input,
            read_clone_settings,
            write_clone_settings,
            list_api_keys,
            save_api_key,
            forget_api_key,
            clone_requests,
            detach_browser,
            route_browser,
            browser_skills,
            configure_remote_browser,
            start_remote_browser,
            marketplace_catalog,
            marketplace_app_auth_states,
            list_managed_agents,
            inspect_managed_agent,
            install_managed_agent,
            repair_managed_agent,
            uninstall_managed_agent,
            acp_registry,
            refresh_acp_registry,
            install_acp_agent,
            uninstall_acp_agent,
            authenticate_acp_agent,
            marketplace_action,
            skill_catalog,
            skill_suggestions,
            preview_skill_change,
            execute_skill_change,
            list_shared_skills,
            preview_shared_skill_publish,
            publish_shared_skill,
            remove_shared_skill,
            automation_catalog,
            save_automation,
            execute_automation_action,
            list_workflows,
            get_workflow,
            save_workflow,
            approve_workflow,
            delete_workflow,
            set_workflow_enabled,
            share_workflow,
            copy_workflow_to_personal,
            revoke_always_allow,
            workflow_options,
            run_workflow,
            cancel_workflow_run,
            list_workflow_runs,
            read_workflow_settings,
            write_workflow_settings,
            always_allow_tool,
            draft_workflow_from_text,
            draft_workflow_from_session,
            draft_workflow_from_import,
            preview_workflow_trigger,
            list_workflow_templates,
            refresh_workflow_connectors,
            mark_workflow_runs_read,
            start_review,
            list_reviews,
            review_overview,
            review_activity,
            get_review,
            cancel_review,
            retry_review,
            decide_review,
            post_review,
            get_review_job_settings,
            save_review_job_settings,
            list_review_repositories,
            bench_candidates,
            bench_estimate,
            start_bench,
            cancel_bench,
            bench_run,
            bench_result,
            list_bench_runs,
            list_devices,
            open_device,
            shut_down_device,
            get_state,
            get_app_state,
            get_app_state_delta,
            get_session,
            list_sessions,
            get_session_forest,
            get_session_forest_digest,
            get_earlier_entries,
            get_session_history,
            get_context_breakdown,
            get_context_breakdown_digest,
            get_context_windows,
            replay_session_events,
            create_completion_plan,
            record_completion_check,
            reverify_superseded,
            waive_completion,
            workspace_base_divergence,
            session_checkout_divergence,
            refresh_workspace_base,
            pending_worker_adoptions,
            list_worktrees,
            worktree_usage,
            archive_chat,
            get_chat_layout,
            arrange_chats,
            run_shell_command,
            save_chat_upload,
            stop_shell_command,
            get_project_layout,
            create_project_group,
            update_project_group,
            delete_project_group,
            arrange_projects,
            set_project_collapsed,
            stop_background_task,
            list_archived_chats,
            unarchive_chat,
            rename_chat,
            get_worker_settings,
            save_worker_settings,
            get_chat_defaults,
            save_chat_defaults,
            account_status,
            begin_account_sign_in,
            cancel_account_sign_in,
            sign_out_account,
            sync_status,
            set_sync_collection,
            run_sync_now,
            acknowledge_managed_notice,
            acknowledge_telemetry_notice,
            telemetry_status,
            list_sync_devices,
            revoke_sync_device,
            delete_cloud_data,
            list_cloud_owners,
            leave_cloud_owner,
            share_taste_rule,
            propose_playbook,
            list_my_playbooks,
            list_playbook_drafts,
            resolve_playbook_draft,
            list_companions,
            begin_companion_pairing,
            remove_companion,
            save_companion_settings,
            slack_status,
            connect_slack,
            disconnect_slack,
            slack_directory,
            set_slack_channel,
            set_slack_person,
            set_slack_team_key,
            send_companion_test,
            phone_link_status,
            save_phone_link_settings,
            create_phone_offer,
            cancel_phone_offer,
            rename_phone_device,
            revoke_phone_device,
            reset_phone_link,
            get_app_preferences,
            get_folder_trust,
            save_app_preferences,
            list_themes,
            save_theme,
            remove_theme,
            select_themes,
            save_theme_pack,
            get_theme_draft,
            share_theme,
            browse_theme_list,
            take_listed_theme,
            take_linked_theme,
            read_listed_picture,
            publish_theme,
            list_my_listed_themes,
            list_waiting_themes,
            act_on_listed_theme,
            search_open_vsx,
            download_open_vsx_pack,
            resolve_chat_settings,
            create_configured_chat,
            create_configured_chat_session,
            get_chat_settings,
            update_chat_options,
            get_chat_tools,
            update_chat_tools,
            get_reviewer_settings,
            save_reviewer_settings,
            get_limit_recovery_settings,
            save_limit_recovery_settings,
            limit_recovery_status,
            cancel_limit_recovery,
            resume_limit_recovery,
            get_delegation_notify_settings,
            save_delegation_notify_settings,
            get_early_compaction_settings,
            save_early_compaction_settings,
            list_attention,
            mark_attention_seen,
            mark_attention_unread,
            unread_summary,
            report_presence,
            post,
            wait,
            deliver_queued_input,
            discard_queued_input,
            get_attribution_settings,
            save_attribution_settings,
            get_chat_search_settings,
            save_chat_search_settings,
            reclaim_worktree,
            storage_overview,
            scan_directory,
            delete_paths,
            empty_trash,
            list_notes,
            read_page,
            export_page,
            capture_note,
            create_page,
            edit_page,
            update_note,
            delete_note,
            publish_artifact,
            share_artifact,
            unpublish_artifact,
            delete_artifact,
            get_artifact,
            list_artifacts,
            list_artifact_versions,
            name_artifact_version,
            delete_artifact_version,
            restore_artifact_version,
            reset_artifact_link,
            put_artifact_og_image,
            revoke_artifact_invite,
            decide_artifact_access_request,
            open_artifact_link,
            duplicate_artifact,
            read_artifact,
            read_artifact_image,
            sync_shared_page,
            pin_shared_page,
            get_artifact_storage,
            set_artifact_storage,
            delete_artifact_storage,
            list_artifact_storage,
            get_artifact_app_connection,
            approve_artifact_app_connection,
            call_artifact_app_tool,
            remove_shared_page,
            copy_shared_page,
            get_agent_artifact_change,
            decide_agent_artifact_change,
            get_org_change,
            decide_org_change,
            call_cloud_projects,
            sign_in_cloud_agent,
            create_database,
            update_schema,
            save_view,
            delete_view,
            query_database,
            set_active_page,
            list_page_comments,
            add_page_comment,
            resolve_page_comment,
            dispatch_comment_to_agent,
            decide_comment_dispatch,
            structure_note,
            extract_tasks,
            split_item,
            page_history,
            read_version,
            restore_version,
            put_asset_part,
            finish_asset,
            read_asset,
            get_notes_settings,
            save_notes_settings,
            sweep_worktrees,
            adopt_worker_worktree,
            discard_worker_worktree,
            summary,
            list_price_overrides,
            set_price_override,
            clear_price_override,
            refresh_rates,
            list_history_sources,
            scan_history,
            insights,
            run_org_insight,
            draft_org_playbook,
            list_org_insights,
            record_presence,
            screen_time,
            get_meter_snapshot,
            save_opencode_usage_session,
            get_provider_usage_overviews,
            refresh_provider_usage_overviews,
            refresh_provider_usage_overviews_interactive,
            redeem_provider_usage_reset,
            get_usage_overview,
            refresh_usage_overview,
            get_menu_bar_settings,
            save_menu_bar_settings,
            refresh_meter,
            register_verifier_manifest,
            verifier_candidates,
            get_router_preferences,
            update_router_preferences,
            get_model_setup,
            recommended_model_profiles,
            save_model_profiles,
            reset_model_profiles,
            get_suggestion_settings,
            save_suggestion_settings,
            suggest_completion,
            get_everywhere_settings,
            save_everywhere_settings,
            everywhere_complete,
            everywhere_ask,
            record_everywhere_activity,
            record_everywhere_assist,
            list_everywhere_sessions,
            delete_everywhere_history,
            get_everywhere_overview,
            list_everywhere_connectors,
            get_config_state,
            list_chat_agents,
            save_harness_config,
            reset_harness_config,
            refresh_opencode_catalog,
            set_opencode_provider_api_key,
            set_account_api_key,
            get_shared_capabilities,
            adopt_shared_capability,
            remove_opencode_provider_auth,
            save_agent_config,
            delete_agent_config,
            set_default_agent,
            reset_all_config,
            save_permission_policy,
            get_prompt_stack,
            save_prompt_section,
            reset_prompt_section,
            restore_prompt_revision,
            preview_compiled_prompt,
            get_learning_state,
            run_learning,
            cancel_learning_run,
            update_learning_schedule,
            register_learning_trigger,
            get_learning_trigger_instructions,
            enable_learning_trigger,
            approve_learning_run,
            rollback_routing_policy,
            get_routing_evaluations,
            get_evaluation_settings,
            update_evaluation_settings,
            activate_session_entry,
            add_project,
            create_workspace,
            create_chat,
            create_chat_id,
            create_aside_chat,
            fork_session,
            resolve_reference,
            create_workspace_session,
            connect_workspace_folder,
            clone_workspace_repo,
            search_github_repos,
            locate_workspace_folders,
            update_chat_model,
            refresh_model_catalogs,
            prepare_agent_setup,
            install_codex_update,
            carry_session_handoff,
            list_slash_commands,
            resolve_slash_command,
            start_session,
            start_chat,
            start_chat_session,
            open_terminal,
            create_terminal,
            get_terminal_snapshot,
            get_terminal_workspace,
            save_terminal_workspace,
            rename_terminal,
            list_terminal_history,
            reopen_terminal,
            delete_terminal_history,
            search_terminal_history,
            write_terminal,
            resize_terminal,
            close_terminal,
            list_terminals,
            prepare_turn,
            record_client_latency,
            send_turn,
            submit_input,
            approve_auto_plan,
            get_auto_sandbox,
            revise_auto_plan,
            cancel_auto_run,
            prewarm_chat,
            cancel_chat_prewarm,
            warm_chat,
            voice_capabilities,
            voice_start,
            voice_append,
            voice_stop,
            voice_cancel,
            voice_local_status,
            voice_local_setup,
            voice_local_remove,
            voice_local_prewarm,
            voice_config_get,
            voice_config_set,
            voice_cloud_key_set,
            dispatch_agent_shortcut,
            list_workspace_files,
            list_workspace_tree,
            read_workspace_file,
            read_image_file,
            write_workspace_file,
            compact_session,
            search_session_entries,
            search_chats,
            export_session_transcript,
            save_memory_record,
            list_memory_records,
            delete_memory_record,
            get_memory_capabilities,
            supersede_memory_record,
            approve_memory_record,
            reject_memory_record,
            review_memory_records,
            get_extraction_settings,
            update_extraction_settings,
            get_memory_injection,
            set_memory_injection,
            get_packet_audit,
            list_memory_records_as_of,
            get_recall_stats,
            get_activity_log,
            get_insights,
            get_consolidation_settings,
            update_consolidation_settings,
            get_memory_model,
            set_memory_model,
            get_retention_settings,
            set_retention_settings,
            restore_memory_record,
            start_dream,
            list_taste_rules,
            get_taste_evidence,
            add_taste_rule,
            set_taste_rule_state,
            export_taste_rules,
            import_taste_rules,
            list_permission_suggestions,
            dismiss_permission_suggestion,
            get_dream_report,
            undo_dream_operation,
            undo_dream,
            get_cleanup_suggestions,
            clean_up,
            get_topics,
            get_memory_sources,
            get_memory_story,
            get_new_chat_memories,
            list_memory_projects,
            move_memory_record,
            learn_from_chat,
            get_chat_learning,
            interrupt_turn,
            retry_worker_task,
            refresh_account_usage,
            resolve_approval,
            resolve_question,
            start_provider_login,
            cancel_provider_login,
            stop_session,
            refresh_workspace,
            refresh_workspace_stats,
            list_workspace_branches,
            checkout_workspace_branch,
            archive_workspace,
            archive_project,
            unarchive_project,
            list_archived_projects,
            workspace_changes,
            workspace_source_control,
            workspace_file_diff,
            session_changes,
            commit_session_changes,
            prepare_push_session_branch,
            push_session_branch,
            github_prepare_open_pull_request,
            github_open_pull_request
        ]);
    // One webview call through whichever host runs.
    let call_host = host.clone();
    let host_calls: Arc<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
        Arc::new(move |invoke| match call_host.get() {
            Some(HostMode::Daemon(_)) if machines::COMMANDS.contains(&invoke.message.command()) => machines::commands(invoke),
            Some(HostMode::Daemon(runtime)) => {
                // The menu bar meter is about this computer's accounts.
                let away = (invoke.message.webview_ref().label() != meter_tray::PANEL_LABEL)
                    .then(|| invoke.message.webview_ref().try_state::<machines::Machines>()?.proxy())
                    .flatten();
                daemon_host::proxy_invoke(away.unwrap_or_else(|| runtime.proxy.clone()), invoke)
            }
            Some(HostMode::Embedded) => embedded_commands(invoke),
            Some(HostMode::Failed(message)) => {
                invoke.resolver.reject(message.clone());
                true
            }
            // A damaged database is waiting for a person's choice.
            None => {
                invoke.resolver.reject(recovery_prompt::not_ready_message());
                true
            }
        });
    let setup_calls = host_calls.clone();
    let application = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(move |app, args, _cwd| {
            // A second launch hands its argv over here and exits.
            let launch = launch::parse(args.get(1..).unwrap_or_default());
            if let Some(launch::Launch::Omarchy { action: launch::OmarchyAction::Retint, .. }) = launch {
                omarchy::retint(app);
                return;
            }
            // The quick prompt floats over your work; it must not raise Bridge.
            if let Some(launch::Launch::Quick) = launch {
                deliver_launch(app, launch::Launch::Quick);
                return;
            }
            main_window::reveal(app);
            if let Some(launch) = launch.and_then(|launch| second_launch.arrive(launch)) {
                deliver_launch(app, launch);
            }
        }))
        .plugin(embedded_browser::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .menu(|handle| menu::build(handle))
        .on_menu_event(menu::dispatch)
        .setup(move |app| {
            // The webview asks once it is listening; hand over a launch
            // request this copy was started with.
            let request_handle = app.handle().clone();
            let waiting = setup_launches.clone();
            let _ = app.listen(launch::LAUNCH_REQUEST_EVENT, move |_| {
                for launch in waiting.collect() {
                    deliver_launch(&request_handle, launch);
                }
            });
            // Tauri panics on a setup Err inside tao's non-unwinding Cocoa
            // did_finish_launching callback. Preserve the actual error and
            // show it once Ready arrives, outside the setup callback.
            let (started_slot, start, calls) = (setup_slot.clone(), setup_start.clone(), setup_calls.clone());
            let ended = move |app: &AppHandle| {
                let Some(outcome) = start.take_outcome() else {
                    return;
                };
                let mut damaged = None;
                let mut failure = None;
                match outcome {
                    Ok(mode) => {
                        let _ = started_slot.set(mode);
                    }
                    Err(FailedHostStart::Damaged(start)) => {
                        diagnostics::record(&format!("Bridge's database is damaged: {}", start.detail));
                        damaged = Some(start);
                    }
                    Err(FailedHostStart::Other(error)) => {
                        let message = format!("Bridge could not start: {error}");
                        diagnostics::record(&message);
                        let _ = started_slot.set(HostMode::Failed(message.clone()));
                        failure = Some(message);
                    }
                }
                for call in start.release() {
                    calls(call);
                }
                install_native_surfaces(app, &started_slot, failure.is_none());
                if packaged_smoke {
                    start_packaged_smoke(app, started_slot.get());
                } else if let Some(start) = damaged {
                    recovery_prompt::show(app.clone(), started_slot, start);
                } else if let Some(message) = failure {
                    show_startup_failure(app, &message);
                }
            };
            let result = diagnostics::native_boundary(|| select_host(app, &setup_start, ended))
                .and_then(|result| result.map_err(|error| error.to_string()));
            if let Err(error) = result {
                let message = format!("Bridge could not start: {error}");
                diagnostics::record(&message);
                let _ = setup_slot.set(HostMode::Failed(message));
                install_native_surfaces(app.handle(), &setup_slot, false);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Native materials follow focus/theme themselves. Only geometry
            // changes need a deferred, idempotent layer-radius update.
            if matches!(event, tauri::WindowEvent::Resized(_)) {
                window_chrome::sync_fullscreen_chrome(window);
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window_chrome::release_window_material(window.label());
            }
            // Menu-bar dismissal. A dropdown should not outlive your attention:
            // the panel goes away when it loses focus, and when you go back to
            // the app. It is shown unfocused (see `meter_tray`), so the second
            // rule is the one that usually fires — clicking into Bridge is the
            // common way of being done with the meter.
            if let tauri::WindowEvent::Focused(focused) = event {
                let app = window.app_handle();
                match (window.label(), focused) {
                    (meter_tray::PANEL_LABEL, false) => meter_tray::hide_panel(app),
                    ("main", true) => meter_tray::hide_panel(app),
                    _ => {}
                }
            }
            // Closing the panel is dismissal, not teardown: it is created once
            // at startup, so let it hide and stay available for the next click.
            if window.label() == meter_tray::PANEL_LABEL {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            // On macOS closing the main window hides it: the app, the meter and
            // an owned daemon keep running, so schedules still fire. Quit ends it.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                main_window::handle_close_requested(window, api);
            }
        })
        .invoke_handler(move |invoke| {
            // Child browser pages are untrusted even when their address matches
            // the development origin. Local-origin app commands bypass ACL by
            // default, so enforce this boundary independently of capabilities.
            if !embedded_browser::trusted_shell(invoke.message.webview_ref().label()) {
                invoke.resolver.reject("Browser pages cannot invoke Bridge commands");
                return true;
            }
            if matches!(invoke.message.command(), "check_nightly_update" | "install_nightly_update" | "ensure_update_installable") {
                return nightly_updater::commands(invoke);
            }
            if export_file::COMMANDS.contains(&invoke.message.command()) {
                return export_file::commands(invoke);
            }
            if invoke.message.command() == "isolate_app_previews" {
                return preview_isolation::commands(invoke);
            }
            if continue_command::COMMANDS.contains(&invoke.message.command()) {
                return continue_command::commands(invoke);
            }
            if everywhere_native::COMMANDS.contains(&invoke.message.command()) {
                return everywhere_native::commands(invoke);
            }
            if dev_capture::COMMANDS.contains(&invoke.message.command()) {
                return dev_capture::commands(invoke);
            }
            // The page loads while the host starts; what it asks for waits.
            let invoke = if host.get().is_none() {
                match host_start.hold(invoke) {
                    Some(invoke) => invoke,
                    None => return true,
                }
            } else {
                invoke
            };
            host_calls(invoke)
        })
        .build(tauri::generate_context!());
    let app = match application {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Bridge could not initialize its desktop shell: {error}");
            return 1;
        }
    };
    diagnostics::install(app.path().app_log_dir().ok());
    app.run_return(move |app, event| {
        if matches!(event, tauri::RunEvent::Ready) {
            // Only setup itself can have failed by now; the host start ends on
            // this thread after it.
            if let Some(HostMode::Failed(message)) = exit_host.get() {
                if packaged_smoke {
                    start_packaged_smoke(app, exit_host.get());
                } else {
                    show_startup_failure(app, message);
                }
            }
        }
        // A Dock-icon click brings back a main window that close hid.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { has_visible_windows, .. } = &event {
            main_window::handle_reopen(app, *has_visible_windows);
        }
        // A `bridge://` link opened in a browser or another app. It can come
        // before the window is there, when it is what started Bridge.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &event {
            for launch in urls.iter().filter_map(|url| launch::from_link(url.as_str())) {
                main_window::reveal(app);
                if let Some(launch) = launches.arrive(launch) {
                    deliver_launch(app, launch);
                }
            }
        }
        // An in-process database recovery is never cut off by a quit: the
        // quit is held off and carried out once the recovery has ended.
        if let tauri::RunEvent::ExitRequested { api, .. } = &event {
            if recovery_prompt::EMBEDDED_RECOVERY.should_prevent_exit() {
                api.prevent_exit();
            }
        }
        if matches!(event, tauri::RunEvent::Exit) {
            // Quit from the app menu, Cmd-Q or the Dock reaches here with no
            // ExitRequested before it, and the process ends once this returns.
            recovery_prompt::EMBEDDED_RECOVERY.wait_for_recovery();
            menu_bar::shutdown();
            everywhere_native::shutdown();
            bridge_core::provider_usage::shutdown();
            // A quit during the start: stop it, and take over a host that came
            // up in the meantime so it is shut down like any other.
            exit_start.cancel();
            if let Some(Ok(mode)) = exit_start.take_outcome() {
                let _ = exit_host.set(mode);
            }
            if let Some(machines) = app.try_state::<machines::Machines>() {
                machines.shutdown();
            }
            match exit_host.get() {
                Some(HostMode::Daemon(runtime)) => runtime.shutdown(),
                Some(HostMode::Embedded) => {
                    // Agent telemetry still waiting goes now, within a
                    // bounded wait; the rest goes at the next launch.
                    if let Some(core) = app.try_state::<Arc<BridgeCore>>() {
                        bridge_core::team_telemetry::flush_on_quit(&core, bridge_core::team_telemetry::QUIT_FLUSH_BUDGET);
                        // Quitting ends every incognito chat.
                        bridge_core::incognito::end_all(core.inner());
                    }
                }
                _ => {}
            }
            // The embedded host's core is retired with the process: a warm
            // chat process belongs to no chat yet, so nothing else stops it.
            if let Some(HostMode::Embedded) = exit_host.get() {
                if let Some(core) = app.try_state::<Arc<BridgeCore>>() {
                    core.chat_prewarm.shutdown(core.inner());
                    core.auto_runs.cancel_all();
                }
            }
        }
    })
}

/// Today's startup failure: the error, the log path, and Quit.
fn show_startup_failure(app: &AppHandle, message: &str) {
    use tauri_plugin_dialog::DialogExt;
    let mut detail = message.to_owned();
    if let Some(path) = diagnostics::path() {
        detail.push_str(&format!("\n\nDetails: {}", path.display()));
    }
    let handle = app.clone();
    app.dialog()
        .message(detail)
        .title("Bridge could not start")
        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
        .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCustom(
            "Quit".into(),
        ))
        .show(move |_| handle.exit(1));
}

#[cfg(test)]
mod tests {
    use super::*;

    use bridge_core::live_turn::{
        agent_event_changes_bridge_state, begin_pressure_compaction, cross_harness_reuse_marker,
        deliver_sanitized_turn, deliver_worker_objective, persist_prompt_compilation,
        persist_submitted_user_turn, prepare_worker_failure_settlement,
        process_worker_result_output, record_actual_execution_best_effort,
        record_model_resolution_warning, reserve_worker_launch, reserve_worker_launch_outcome,
        resolve_policy_delegation_approval, WorkerReservationOutcome, HISTORY_SNAPSHOT_INTERVAL,
    };
    use bridge_core::workspaces;
    use bridge_core::{
        adapters, agent, compaction_controller, delegation, git, policy, prompt_compiler,
        session_forest, session_supervisor, sessions, store, worker_lifecycle,
    };
    use rusqlite::{params, Connection};
    use std::collections::HashMap;
    use std::path::Path;
    use std::process::Command;
    use std::sync::Mutex;
    use std::time::Duration;

    /// A damaged database never sends the app to the embedded host, which
    /// would open the same file; other daemon failures fall back in auto
    /// mode only.
    #[test]
    fn host_after_a_damaged_database_is_recovery_never_the_embedded_host() {
        use daemon_host::{HostPreference, LaunchError};
        let damaged = LaunchError::DatabaseDamaged("bridged exited during startup (exit status: 65)".into());
        let other = LaunchError::Other("no daemon binary is available to start".into());
        for preference in [HostPreference::Auto, HostPreference::DaemonOnly] {
            assert_eq!(after_daemon_failure(preference, &damaged), AfterDaemonFailure::PromptRecovery, "{preference:?}");
        }
        assert_eq!(after_daemon_failure(HostPreference::Auto, &other), AfterDaemonFailure::RunEmbedded);
        assert_eq!(after_daemon_failure(HostPreference::DaemonOnly, &other), AfterDaemonFailure::Fail);
    }

    #[test]
    fn packaged_smoke_requires_exact_opt_in() {
        assert!(packaged_smoke_requested(Some(std::ffi::OsStr::new("1"))));
        for value in [None, Some(""), Some("0"), Some("true"), Some("01")] {
            assert!(!packaged_smoke_requested(value.map(std::ffi::OsStr::new)));
        }
    }

    #[test]
    fn packaged_smoke_database_path_requires_an_absolute_override() {
        assert_eq!(
            packaged_smoke_database_path(Some(std::ffi::OsStr::new("/tmp/bridge-smoke"))).unwrap(),
            PathBuf::from("/tmp/bridge-smoke/bridge.db")
        );
        for value in [None, Some(""), Some("relative/data")] {
            assert!(packaged_smoke_database_path(value.map(std::ffi::OsStr::new)).is_err());
        }
    }

    #[test]
    fn packaged_smoke_health_requires_ok_and_the_isolated_database() {
        let expected = Path::new("/tmp/bridge-smoke/bridge.db");
        assert!(validate_packaged_smoke_health(
            &serde_json::json!({
                "ok": true,
                "database": "/tmp/bridge-smoke/bridge.db",
            }),
            expected,
        )
        .is_ok());

        for health in [
            serde_json::json!({
                "ok": false,
                "database": "/tmp/bridge-smoke/bridge.db",
            }),
            serde_json::json!({ "ok": true }),
            serde_json::json!({
                "ok": true,
                "database": "/tmp/another-bridge/bridge.db",
            }),
        ] {
            assert!(validate_packaged_smoke_health(&health, expected).is_err());
        }
    }

    #[test]
    fn daemon_runtime_shutdown_stops_and_joins_its_supervisor() {
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let worker_stop = stop.clone();
        let supervisor = std::thread::spawn(move || {
            while !worker_stop.load(std::sync::atomic::Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        let runtime = DaemonHostRuntime {
            proxy: Arc::new(daemon_host::DaemonProxy::default()),
            stop,
            supervisor: std::sync::Mutex::new(Some(supervisor)),
        };
        runtime.shutdown();
        assert!(runtime.stop.load(std::sync::atomic::Ordering::SeqCst));
        assert!(runtime.supervisor.lock().unwrap().is_none());
    }

    #[test]
    fn orchestrator_start_uses_the_persisted_standard_profile() {
        struct CatalogSnapshot(AdapterDescriptor);
        impl adapters::HarnessAdapter for CatalogSnapshot {
            fn as_any(&self) -> &dyn std::any::Any { self }
            fn descriptor(&self) -> AdapterDescriptor { self.0.clone() }
            fn start(&self, _: adapters::StartRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
                unreachable!("profile selection must not start an adapter")
            }
            fn resume(&self, _: adapters::ResumeRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
                unreachable!("profile selection must not resume an adapter")
            }
            fn supports_native_resume(&self) -> bool { false }
            fn normalize(&self, _: &serde_json::Value) -> Vec<agent::NormalizedEvent> { Vec::new() }
        }

        // Discovery can replace fallback aliases while profiles are being saved.
        // This test exercises persistence against one consistent catalogue.
        let descriptors = adapters::AdapterRegistry::built_in().unwrap().descriptors();
        let mut registry = adapters::AdapterRegistry::empty();
        for descriptor in &descriptors {
            registry.register(Box::new(CatalogSnapshot(descriptor.clone()))).unwrap();
        }
        let Ok(mut profiles) = model_profiles::recommended_profiles(&descriptors) else {
            // Provider-binary availability is environment-owned. Catalog/profile
            // resolution itself is covered with a deterministic fake catalog.
            return;
        };
        let expected = profiles
            .iter_mut()
            .find(|profile| profile.purpose == model_profiles::ProfilePurpose::StandardOrchestrator)
            .unwrap();
        expected.effort = delegation::Effort::High;
        let expected_provider = expected.provider.clone();
        let expected_model = expected.model.clone();
        let db = store::open(Path::new(":memory:")).unwrap();
        model_profiles::save_profiles(&db, &descriptors, &profiles).unwrap();
        let selected = sessions::resolve_orchestrator_selection(&db, &registry).unwrap();
        assert_eq!(selected.adapter_id, expected_provider);
        assert_eq!(selected.model, Some(expected_model));
        assert_eq!(selected.effort, Some(delegation::Effort::High));
        assert_eq!(selected.tier, CapabilityTier::Standard);
    }

    #[test]
    fn checkpoint_prompt_records_cross_harness_compatibility_without_prompt_contents() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/cache-test','now')", []).unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','Cache','bridge/cache','/tmp/cache-test','idle','now')", []).unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('parent','w','codex','Parent','working','reported')", []).unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,parent_session_id) VALUES('child','w','claude','Child','working','reported','parent')", []).unwrap();
        assert_eq!(
            cross_harness_reuse_marker(&db, "parent", "codex"),
            "same_harness"
        );
        assert_eq!(
            cross_harness_reuse_marker(&db, "parent", "claude"),
            "incompatible"
        );
        assert_eq!(
            cross_harness_reuse_marker(&db, "missing", "claude"),
            "not_applicable"
        );

        let prompt = prompt_compiler::PromptCompiler::new("worker:verification")
            .stable_section("contract", "Verify the task")
            .variable_section("restoration_context", "checkpoint evidence")
            .compile()
            .unwrap();
        persist_prompt_compilation(
            &db,
            "child",
            "claude",
            Some("sonnet"),
            "worker:verification",
            "verification",
            RestorationMode::CheckpointRestored,
            cross_harness_reuse_marker(&db, "parent", "claude"),
            &prompt,
        )
        .unwrap();
        let stored = store::latest_prompt_compilation(&db, "child")
            .unwrap()
            .unwrap();
        assert_eq!(stored.restoration_mode, "checkpoint_restored");
        assert_eq!(stored.cross_harness_reuse, "incompatible");
        assert_eq!(stored.prefix_hash, prompt.metadata.prefix_hash);
        assert!(!serde_json::to_string(&stored)
            .unwrap()
            .contains("Verify the task"));
        assert!(!serde_json::to_string(&stored)
            .unwrap()
            .contains("checkpoint evidence"));
    }

    #[test]
    fn orchestrator_worktree_is_created_from_the_connected_repository_head() {
        let fixture = tempfile::tempdir().unwrap();
        let repo = fixture.path().join("repository");
        std::fs::create_dir(&repo).unwrap();
        let run_git = |args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .current_dir(&repo)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run_git(&["init", "-q"]);
        run_git(&["config", "user.email", "bridge-test@example.invalid"]);
        run_git(&["config", "user.name", "Bridge Test"]);
        run_git(&["config", "commit.gpgsign", "false"]);
        std::fs::write(repo.join("README.md"), "base\n").unwrap();
        run_git(&["add", "."]);
        run_git(&["commit", "-m", "fixture", "-q"]);

        let created = sessions::prepare_orchestrator_worktree(
            &fixture.path().join("managed-worktrees"),
            "Payments / API",
            &repo,
            "12345678-abcd",
        )
        .unwrap();

        assert_eq!(created.branch, "bridge/payments-api-12345678");
        assert_eq!(
            std::fs::read_to_string(created.path.join("README.md")).unwrap(),
            "base\n"
        );
        assert_eq!(
            git::current_branch(&created.path).as_deref(),
            Some(created.branch.as_str())
        );
    }

    #[test]
    fn tauri_commands_never_block_the_ui_thread() {
        let source = include_str!("lib.rs");
        assert!(
            !source.contains("#[tauri::command]\nfn "),
            "Tauri commands must be async so native work never runs on the macOS UI thread"
        );
        // Method bodies live in bridge_core::api (shared with the daemon);
        // the shell adds transport wiring only. A command that does not call
        // through the api seam means logic leaked back into the shell.
        let command_region = source
            .split("#[cfg(test)]")
            .next()
            .expect("lib.rs has a test module");
        let attribute = format!("#[tauri::{}", "command"); // includes command(async) too
        let stray: Vec<&str> = command_region
            .split(&attribute)
            .skip(1)
            .filter(|body| !body.contains("api::"))
            .map(|body| body.trim_start().lines().next().unwrap_or_default())
            .collect();
        assert!(stray.is_empty(), "commands not delegating to bridge_core::api: {stray:?}");
    }

    #[test]
    fn the_shell_never_emits_a_literal_event_name() {
        // Every notification flows through the core event bus; the setup
        // forwarder (which emits `event.kind().as_str()`) is the only code
        // that touches Tauri's event system. A literal event name in an
        // emit call means someone bypassed the bus — and broke the durable
        // replay contract for that event.
        let source = include_str!("lib.rs");
        assert_eq!(
            source.matches(".emit(\"").count(),
            0,
            "publish CoreEvent on state.events instead of emitting directly"
        );
    }

    #[test]
    fn the_protocol_contract_matches_the_registered_command_surface() {
        let source = include_str!("lib.rs");
        let start = source.find("generate_handler![").expect("command registry")
            + "generate_handler![".len();
        let end = start + source[start..].find(']').expect("registry end");
        let commands: Vec<&str> = source[start..end]
            .split(',')
            .map(str::trim)
            .filter(|entry| !entry.is_empty())
            .collect();
        assert!(!commands.is_empty());
        let command_set: std::collections::HashSet<&str> = commands.iter().copied().collect();
        assert_eq!(
            command_set.len(),
            commands.len(),
            "generate_handler![...] contains duplicate commands"
        );
        for command in &commands {
            assert!(
                bridge_protocol::MethodName::from_command(command).is_some(),
                "command {command} is registered with Tauri but missing from the \
                 bridge-protocol method registry"
            );
        }
        assert_eq!(
            command_set,
            bridge_protocol::MethodName::ALL
                .iter()
                .map(|method| method.command_name())
                .collect(),
            "bridge-protocol declares methods for commands that are not registered; \
             the registry and generate_handler![...] must stay 1:1"
        );
    }

    #[test]
    fn each_window_hears_its_own_machine() {
        let shown = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let machine = EventSource::Machine(shown.clone());
        let main = tauri::EventTarget::webview_window(main_window::LABEL);
        let meter = tauri::EventTarget::webview_window("meter");
        let menu_bar = tauri::EventTarget::app();
        for (listener, away, local, remote) in [
            (&main, false, true, true),
            (&main, true, false, true),
            (&meter, true, true, false),
            (&menu_bar, true, true, false),
        ] {
            assert_eq!(EventSource::ThisComputer.reaches(listener, away), local, "{listener:?} away={away}");
            assert_eq!(machine.reaches(listener, away), remote, "{listener:?} away={away}");
        }
        shown.store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(!machine.reaches(&main, true), "a machine that was left stays quiet");
    }

    #[test]
    fn every_command_signature_matches_its_contracted_params() {
        // The contract's params structs are hand-written mirrors of these
        // signatures. Compare both wire names and JSON-relevant Rust types so
        // a rename or retype fails here rather than in daemon dispatch.
        let source = include_str!("lib.rs");
        for method in bridge_protocol::MethodName::ALL.iter().copied() {
            let command = command_arguments(source, method.command_name());
            let contract = bridge_protocol::TypedMethod::params_schema_fields(method);
            match (command, contract) {
                (None, None) => {}
                (Some(command), Some(contract)) => {
                    let command_names: Vec<&str> = command
                        .iter()
                        .map(|argument| argument.name.as_str())
                        .collect();
                    let contract_names: Vec<&str> =
                        contract.iter().map(|(name, _)| name.as_str()).collect();
                    assert_eq!(
                        command_names,
                        contract_names,
                        "{} takes different arguments than its contract names",
                        method.as_str()
                    );
                    let required = bridge_protocol::TypedMethod::params_required_fields(method).unwrap_or_default();
                    for (argument, (_, schema)) in command.iter().zip(contract.iter()) {
                        assert!(
                            command_parameter_shape_matches(
                                rust_parameter_shape(method, &argument.name, &argument.kind),
                                schema,
                                required.contains(&argument.name),
                            ),
                            "{} parameter {} has a different type from its contract",
                            method.as_str(),
                            argument.name
                        );
                    }
                }
                (command, contract) => panic!(
                    "{} parameterlessness drifted: command={command:?}, contract={contract:?}",
                    method.as_str()
                ),
            }
        }
    }

    #[test]
    fn every_command_returns_its_contracted_result_shape() {
        // The embedded host hands the webview whatever a command returns,
        // while bridged replies with the contract's result type. A command
        // returning a bare list where the contract has an object worked over
        // the daemon and broke only the embedded app: list_terminals answered
        // `["t1"]` instead of `{ terminalIds: ["t1"] }`, the dock terminal
        // threw reading it, and no Run from the chat ever reached a shell.
        let source = include_str!("lib.rs");
        let schemas = bridge_protocol::messages::payload_schemas();
        let mut checked = 0;
        let mut drifted = Vec::new();
        for method in bridge_protocol::MethodName::ALL.iter().copied() {
            let Some(result) = bridge_protocol::TypedMethod::for_method(method).result else { continue };
            let Some(native) = command_result_type(source, method.command_name()) else { continue };
            let (_, schema) = schemas
                .iter()
                .find(|(name, _)| *name == result)
                .unwrap_or_else(|| panic!("{result} has no schema"));
            checked += 1;
            let native = rust_result_kind(&native);
            let contract = schema_result_kind(schema, schema);
            if !result_kinds_agree(&native, &contract) {
                drifted.push(format!("{} returns {native:?}, its contract {result} is {contract:?}", method.as_str()));
            }
        }
        assert!(checked > 100, "the commands have contracted results to check");
        assert!(drifted.is_empty(), "these commands answer the embedded app in a different shape than bridged: {drifted:#?}");
    }

    #[test]
    fn result_shape_comparison_tells_a_list_from_an_object() {
        let object = serde_json::json!({
            "type": "object",
            "properties": { "terminalIds": { "type": "array", "items": { "type": "string" } } },
        });
        assert!(!result_kinds_agree(&rust_result_kind("Vec<String>"), &schema_result_kind(&object, &object)));
        assert!(result_kinds_agree(&rust_result_kind("wire::ListTerminalsResult"), &schema_result_kind(&object, &object)));
        let list = serde_json::json!({ "type": "array", "items": { "type": "string" } });
        assert!(result_kinds_agree(&rust_result_kind("Vec<String>"), &schema_result_kind(&list, &list)));
        let nullable = serde_json::json!({
            "anyOf": [{ "$ref": "#/definitions/Frame" }, { "type": "null" }],
            "definitions": { "Frame": { "type": "object", "properties": {} } },
        });
        assert!(result_kinds_agree(&rust_result_kind("Option<browser_bridge::BrowserFrame>"), &schema_result_kind(&nullable, &nullable)));
        assert!(!result_kinds_agree(&rust_result_kind("browser_bridge::BrowserFrame"), &schema_result_kind(&nullable, &nullable)));
        let unit = serde_json::json!({ "type": "null" });
        assert!(result_kinds_agree(&rust_result_kind("()"), &schema_result_kind(&unit, &unit)));
        assert!(result_kinds_agree(&rust_result_kind("bridge_protocol::messages::UnitResult"), &schema_result_kind(&unit, &unit)));
        let source = "async fn sample(\n    id: String,\n    state: State<'_, Arc<BridgeCore>>,\n) -> Result<Vec<String>, BridgeError> {\n";
        assert_eq!(command_result_type(source, "sample").as_deref(), Some("Vec<String>"));
        let future = "fn sample(state: State<'_, Arc<BridgeCore>>) -> impl std::future::Future<Output = Result<wire::Thing, BridgeError>> {\n";
        assert_eq!(command_result_type(source, "missing"), None);
        assert_eq!(command_result_type(future, "sample").as_deref(), Some("wire::Thing"));
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum ResultKind {
        Any,
        Null,
        Boolean,
        Number,
        String,
        Array,
        Object,
        Nullable(Box<ResultKind>),
    }

    /// The success type a command returns, whitespace removed, or `None` when
    /// the shell has no such command.
    fn command_result_type(source: &str, command: &str) -> Option<String> {
        let needle = format!("fn {command}(");
        let start = source.find(&needle)? + needle.len();
        let mut depth = 0usize;
        let mut end = start;
        for (offset, character) in source[start..].char_indices() {
            match character {
                '(' | '<' => depth += 1,
                ')' if depth == 0 => { end = start + offset + 1; break; }
                ')' | '>' => depth -= 1,
                _ => {}
            }
        }
        let signature = &source[end..];
        let body = signature.find('{').unwrap_or(signature.len());
        let returned: String = signature[..body]
            .trim()
            .strip_prefix("->")?
            .chars()
            .filter(|character| !character.is_whitespace())
            .collect();
        let returned = returned
            .strip_prefix("implstd::future::Future<Output=")
            .and_then(|inner| inner.strip_suffix('>'))
            .unwrap_or(&returned)
            .to_owned();
        let Some(inner) = generic_inner(&returned, "Result") else { return Some(returned) };
        Some(top_level_split(inner).0.to_owned())
    }

    /// `A,B` split on the first comma outside angle brackets.
    fn top_level_split(text: &str) -> (&str, &str) {
        let mut depth = 0usize;
        for (index, character) in text.char_indices() {
            match character {
                '<' | '(' => depth += 1,
                '>' | ')' => depth -= 1,
                ',' if depth == 0 => return (&text[..index], &text[index + 1..]),
                _ => {}
            }
        }
        (text, "")
    }

    fn rust_result_kind(kind: &str) -> ResultKind {
        let kind: String = kind.chars().filter(|character| !character.is_whitespace()).collect();
        if let Some(inner) = generic_inner(&kind, "Option") {
            return ResultKind::Nullable(Box::new(rust_result_kind(inner)));
        }
        if generic_inner(&kind, "Vec").is_some() {
            return ResultKind::Array;
        }
        // The contract's own unit result serializes as `null`, like `()`.
        match kind.rsplit("::").next().unwrap_or_default() {
            "()" | "UnitResult" => ResultKind::Null,
            "bool" => ResultKind::Boolean,
            "String" => ResultKind::String,
            "Value" => ResultKind::Any,
            "u8" | "u16" | "u32" | "u64" | "usize" | "i8" | "i16" | "i32" | "i64" | "isize" | "f32" | "f64" => ResultKind::Number,
            _ => ResultKind::Object,
        }
    }

    fn schema_result_kind(schema: &serde_json::Value, root: &serde_json::Value) -> ResultKind {
        if schema == &serde_json::Value::Bool(true) {
            return ResultKind::Any;
        }
        if let Some(reference) = schema.get("$ref").and_then(serde_json::Value::as_str) {
            let name = reference.rsplit('/').next().unwrap_or_default();
            let target = root
                .get("definitions")
                .or_else(|| root.get("$defs"))
                .and_then(|definitions| definitions.get(name))
                .unwrap_or_else(|| panic!("unresolved schema reference {reference}"));
            return schema_result_kind(target, root);
        }
        let primitive = |name: &str| match name {
            "null" => ResultKind::Null,
            "boolean" => ResultKind::Boolean,
            "integer" | "number" => ResultKind::Number,
            "string" => ResultKind::String,
            "array" => ResultKind::Array,
            "object" => ResultKind::Object,
            _ => ResultKind::Any,
        };
        match schema.get("type") {
            Some(serde_json::Value::String(name)) => return primitive(name),
            Some(serde_json::Value::Array(names)) => {
                let names: Vec<&str> = names.iter().filter_map(serde_json::Value::as_str).collect();
                return match names.as_slice() {
                    [only] => primitive(only),
                    [a, b] if *a == "null" => ResultKind::Nullable(Box::new(primitive(b))),
                    [a, b] if *b == "null" => ResultKind::Nullable(Box::new(primitive(a))),
                    _ => ResultKind::Any,
                };
            }
            _ => {}
        }
        for combinator in ["anyOf", "oneOf", "allOf"] {
            let Some(variants) = schema.get(combinator).and_then(serde_json::Value::as_array) else { continue };
            let kinds: Vec<ResultKind> = variants.iter().map(|variant| schema_result_kind(variant, root)).collect();
            let (nulls, rest): (Vec<&ResultKind>, Vec<&ResultKind>) = kinds.iter().partition(|kind| **kind == ResultKind::Null);
            let Some(first) = rest.first() else { return ResultKind::Null };
            let joined = if rest.iter().all(|kind| kind == first) { (*first).clone() } else { ResultKind::Any };
            return if nulls.is_empty() { joined } else { ResultKind::Nullable(Box::new(joined)) };
        }
        if schema.get("enum").is_some() || schema.get("const").is_some_and(serde_json::Value::is_string) {
            return ResultKind::String;
        }
        if schema.get("properties").is_some() {
            return ResultKind::Object;
        }
        ResultKind::Any
    }

    fn result_kinds_agree(native: &ResultKind, contract: &ResultKind) -> bool {
        match (native, contract) {
            (ResultKind::Any, _) | (_, ResultKind::Any) => true,
            (ResultKind::Nullable(native), ResultKind::Nullable(contract)) => result_kinds_agree(native, contract),
            // A Rust type the source names (struct or enum) may serialize as
            // a string enum; only its schema knows, and either is an object
            // or a string, never a list.
            (ResultKind::Object, ResultKind::String) => true,
            (native, contract) => native == contract,
        }
    }

    // Serde defaults make a non-nullable scalar omittable on the wire. Tauri
    // decodes each argument independently, so its native signature still needs
    // Option<T>; the command then supplies the protocol's default. `required`
    // is the signal, not `default`: schemars drops the default from a field
    // that also has `skip_serializing_if`, yet the field stays omittable.
    fn command_parameter_shape_matches(native: ParameterShape, schema: &serde_json::Value, required: bool) -> bool {
        let shape = schema_parameter_shape(schema);
        native == shape || (!required && !matches!(shape, ParameterShape::Optional(_)) && native == ParameterShape::Optional(Box::new(shape)))
    }

    #[test]
    fn signature_comparison_preserves_defaults_requiredness_and_boolean_types() {
        let schema = serde_json::json!({"type": "boolean", "default": false});
        let optional_bool = ParameterShape::Optional(Box::new(ParameterShape::Boolean));
        assert!(command_parameter_shape_matches(optional_bool.clone(), &schema, false));
        assert!(command_parameter_shape_matches(ParameterShape::Boolean, &schema, false));
        assert!(!command_parameter_shape_matches(optional_bool.clone(), &schema, true));
        assert!(command_parameter_shape_matches(optional_bool.clone(), &serde_json::json!({"type": "boolean"}), false));
        assert!(!command_parameter_shape_matches(optional_bool, &serde_json::json!({"type": "boolean"}), true));
        assert!(!command_parameter_shape_matches(ParameterShape::Optional(Box::new(ParameterShape::String)), &schema, false));
        let any_json = serde_json::json!({"default": null});
        assert!(command_parameter_shape_matches(ParameterShape::Optional(Box::new(ParameterShape::Json)), &any_json, false));
        assert!(!command_parameter_shape_matches(ParameterShape::Optional(Box::new(ParameterShape::String)), &any_json, false));
        let method = bridge_protocol::MethodName::UpdateNote;
        assert!(!bridge_protocol::TypedMethod::params_required_fields(method).unwrap().contains(&"clearParent".to_owned()));
        let fields = bridge_protocol::TypedMethod::params_schema_fields(method).unwrap();
        let clear_parent = &fields.iter().find(|(name, _)| name == "clearParent").unwrap().1;
        assert_eq!(clear_parent["default"], false);
    }

    #[test]
    fn every_command_takes_every_optional_field_as_option() {
        // A field the wire lets a client omit must be an `Option` in the
        // Tauri command too: its argument decoder rejects a missing key for
        // any other type, and the params struct's serde defaults never run.
        let source = include_str!("lib.rs");
        let mut checked = 0;
        let mut violations = Vec::new();
        for method in bridge_protocol::MethodName::ALL.iter().copied() {
            let Some(arguments) = command_arguments(source, method.command_name()) else { continue };
            let required = bridge_protocol::TypedMethod::params_required_fields(method).unwrap_or_default();
            for argument in arguments.iter().filter(|argument| !required.contains(&argument.name)) {
                checked += 1;
                if !argument.kind.starts_with("Option<") {
                    violations.push(format!("{} {} ({})", method.as_str(), argument.name, argument.kind));
                }
            }
        }
        assert!(checked > 10, "the commands have optional fields to check");
        assert!(
            violations.is_empty(),
            "these fields may be omitted on the wire but the command requires them: {violations:#?}"
        );
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct CommandArgument {
        name: String,
        kind: String,
    }

    /// The non-injected arguments a Tauri command accepts, sorted by their
    /// camelCase wire names. Whitespace is removed from Rust types so multiline
    /// signatures compare consistently.
    fn command_arguments(source: &str, command: &str) -> Option<Vec<CommandArgument>> {
        let needle = format!("fn {command}(");
        let start = source
            .find(&needle)
            .unwrap_or_else(|| panic!("no fn named {command} in the shell"))
            + needle.len();
        // Split the parameter list on top-level commas: generic arguments
        // (`State<'_, Arc<BridgeCore>>`) carry commas of their own.
        let mut depth = 0usize;
        let mut parameters: Vec<String> = Vec::new();
        let mut current = String::new();
        for character in source[start..].chars() {
            match character {
                ')' if depth == 0 => break,
                ',' if depth == 0 => parameters.push(std::mem::take(&mut current)),
                _ => {
                    match character {
                        '(' | '<' => depth += 1,
                        ')' | '>' => depth -= 1,
                        _ => {}
                    }
                    current.push(character);
                }
            }
        }
        parameters.push(current);

        let mut arguments: Vec<CommandArgument> = parameters
            .iter()
            .filter_map(|parameter| {
                let (name, kind) = parameter.split_once(':')?;
                let kind: String = kind
                    .chars()
                    .filter(|character| !character.is_whitespace())
                    .collect();
                // Tauri injects these; a client never sends them.
                if kind.contains("State<") || kind.contains("AppHandle") {
                    return None;
                }
                Some(CommandArgument {
                    name: camel_case(name.trim()),
                    kind,
                })
            })
            .collect();
        arguments.sort_by(|left, right| left.name.cmp(&right.name));
        (!arguments.is_empty()).then_some(arguments)
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum ParameterShape {
        Json,
        String,
        Boolean,
        Integer(String),
        Number,
        Reference(String),
        Array(Box<ParameterShape>),
        Map(Box<ParameterShape>),
        Optional(Box<ParameterShape>),
    }

    fn rust_parameter_shape(
        method: bridge_protocol::MethodName,
        field: &str,
        kind: &str,
    ) -> ParameterShape {
        if let Some(inner) = generic_inner(kind, "Option") {
            return ParameterShape::Optional(Box::new(rust_parameter_shape(method, field, inner)));
        }
        if let Some(inner) = generic_inner(kind, "Vec") {
            return ParameterShape::Array(Box::new(rust_parameter_shape(method, field, inner)));
        }
        if let Some((key, value)) = generic_pair(kind, "std::collections::BTreeMap") {
            assert_eq!(key.trim(), "String", "JSON map keys must be strings");
            return ParameterShape::Map(Box::new(rust_parameter_shape(
                method,
                field,
                value.trim(),
            )));
        }

        let leaf = kind.rsplit("::").next().unwrap_or(kind);
        match leaf {
            "Value" if kind == "serde_json::Value" => ParameterShape::Json,
            "String" => match (method, field) {
                (bridge_protocol::MethodName::ResolveApproval, "decision") => {
                    ParameterShape::Reference("ApprovalDecision".into())
                }
                (bridge_protocol::MethodName::SetBrowserPermission, "permission") => {
                    ParameterShape::Reference("BrowserPermission".into())
                }
                _ => ParameterShape::String,
            },
            "bool" => ParameterShape::Boolean,
            "i64" | "u16" | "u32" | "u64" => ParameterShape::Integer(
                match leaf {
                    "i64" => "int64",
                    "u16" => "uint16",
                    "u32" => "uint32",
                    "u64" => "uint64",
                    _ => unreachable!(),
                }
                .into(),
            ),
            "f64" => ParameterShape::Number,
            "Harness" => ParameterShape::Reference("HarnessId".into()),
            "LearningTriggerKind"
                if field == "kind"
                    && matches!(
                        method,
                        bridge_protocol::MethodName::RegisterLearningTrigger
                            | bridge_protocol::MethodName::GetLearningTriggerInstructions
                            | bridge_protocol::MethodName::EnableLearningTrigger
                    ) =>
            {
                ParameterShape::Reference("ExternalLearningTriggerKind".into())
            }
            "LearningTriggerKind" if method == bridge_protocol::MethodName::RunLearning => {
                ParameterShape::Reference("LocalLearningTriggerKind".into())
            }
            reference => ParameterShape::Reference(reference.into()),
        }
    }

    fn generic_inner<'a>(kind: &'a str, container: &str) -> Option<&'a str> {
        kind.strip_prefix(container)?
            .strip_prefix('<')?
            .strip_suffix('>')
    }

    fn generic_pair<'a>(kind: &'a str, container: &str) -> Option<(&'a str, &'a str)> {
        generic_inner(kind, container)?.split_once(',')
    }

    fn schema_parameter_shape(schema: &serde_json::Value) -> ParameterShape {
        // JSON Schema's `true` accepts any JSON value, matching serde_json::Value.
        if schema == &serde_json::Value::Bool(true) {
            return ParameterShape::Json;
        }
        if let Some(reference) = schema.get("$ref").and_then(serde_json::Value::as_str) {
            return ParameterShape::Reference(reference.rsplit('/').next().unwrap().into());
        }
        if let Some(parts) = schema.get("allOf").and_then(serde_json::Value::as_array) {
            assert_eq!(parts.len(), 1, "unsupported allOf params schema: {schema}");
            return schema_parameter_shape(&parts[0]);
        }
        if let Some(options) = schema.get("anyOf").and_then(serde_json::Value::as_array) {
            let non_null: Vec<&serde_json::Value> = options
                .iter()
                .filter(|option| {
                    option.get("type").and_then(serde_json::Value::as_str) != Some("null")
                })
                .collect();
            assert_eq!(
                non_null.len(),
                1,
                "unsupported anyOf params schema: {schema}"
            );
            return ParameterShape::Optional(Box::new(schema_parameter_shape(non_null[0])));
        }

        match schema.get("type") {
            Some(serde_json::Value::String(kind)) => schema_type_shape(kind, schema),
            Some(serde_json::Value::Array(kinds)) => {
                let non_null: Vec<&str> = kinds
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .filter(|kind| *kind != "null")
                    .collect();
                assert_eq!(
                    non_null.len(),
                    1,
                    "unsupported union params schema: {schema}"
                );
                ParameterShape::Optional(Box::new(schema_type_shape(non_null[0], schema)))
            }
            // No type constraint at all (an optional `serde_json::Value`,
            // which schemars writes as `{"default": null}`): any JSON value.
            None if schema.as_object().is_some_and(|object| object.keys().all(|key| matches!(key.as_str(), "default" | "description"))) => ParameterShape::Json,
            _ => panic!("unsupported params schema: {schema}"),
        }
    }

    fn schema_type_shape(kind: &str, schema: &serde_json::Value) -> ParameterShape {
        match kind {
            "string" => ParameterShape::String,
            "boolean" => ParameterShape::Boolean,
            "integer" => ParameterShape::Integer(
                schema
                    .get("format")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("integer")
                    .into(),
            ),
            "number" => ParameterShape::Number,
            "array" => ParameterShape::Array(Box::new(schema_parameter_shape(
                schema
                    .get("items")
                    .expect("array params schemas declare items"),
            ))),
            "object" => ParameterShape::Map(Box::new(schema_parameter_shape(
                schema
                    .get("additionalProperties")
                    .expect("map params schemas declare additionalProperties"),
            ))),
            _ => panic!("unsupported params type {kind}: {schema}"),
        }
    }

    #[test]
    fn signature_type_comparison_covers_scalars_collections_and_narrowed_enums() {
        use bridge_protocol::MethodName;

        assert_eq!(
            rust_parameter_shape(MethodName::ReplaySessionEvents, "limit", "Option<u32>"),
            ParameterShape::Optional(Box::new(ParameterShape::Integer("uint32".into())))
        );
        assert_eq!(
            rust_parameter_shape(MethodName::ResizeTerminal, "rows", "u16"),
            ParameterShape::Integer("uint16".into())
        );
        assert_eq!(
            rust_parameter_shape(MethodName::ReplaySessionEvents, "after", "i64"),
            ParameterShape::Integer("int64".into())
        );
        assert_eq!(
            rust_parameter_shape(MethodName::SaveAgentConfig, "args", "Vec<String>"),
            ParameterShape::Array(Box::new(ParameterShape::String))
        );
        assert_eq!(
            rust_parameter_shape(
                MethodName::ResolveQuestion,
                "answers",
                "std::collections::BTreeMap<String, Vec<String>>"
            ),
            ParameterShape::Map(Box::new(ParameterShape::Array(Box::new(
                ParameterShape::String
            ))))
        );
        assert_eq!(
            rust_parameter_shape(
                MethodName::SaveModelProfiles,
                "profiles",
                "Vec<model_profiles::ModelProfileDraft>"
            ),
            ParameterShape::Array(Box::new(ParameterShape::Reference(
                "ModelProfileDraft".into()
            )))
        );
        assert_eq!(
            rust_parameter_shape(MethodName::ResolveApproval, "decision", "String"),
            ParameterShape::Reference("ApprovalDecision".into())
        );
        assert_eq!(
            rust_parameter_shape(
                MethodName::RegisterLearningTrigger,
                "kind",
                "learning_job::LearningTriggerKind"
            ),
            ParameterShape::Reference("ExternalLearningTriggerKind".into())
        );
        assert_eq!(
            rust_parameter_shape(
                MethodName::RunLearning,
                "triggerKind",
                "learning_job::LearningTriggerKind"
            ),
            ParameterShape::Reference("LocalLearningTriggerKind".into())
        );
    }

    fn camel_case(snake: &str) -> String {
        let mut out = String::with_capacity(snake.len());
        let mut capitalize = false;
        for character in snake.chars() {
            if character == '_' {
                capitalize = true;
            } else if capitalize {
                out.push(character.to_ascii_uppercase());
                capitalize = false;
            } else {
                out.push(character);
            }
        }
        out
    }

    #[test]
    fn evidence_recording_failure_is_not_load_bearing_for_worker_launch() {
        let db = Connection::open_in_memory().unwrap();
        record_actual_execution_best_effort(
            &db,
            "missing-decision",
            "codex",
            "model",
            delegation::Effort::Medium,
            "missing-parent",
        );
    }

    struct RecordingRuntime {
        sent: Arc<Mutex<Vec<String>>>,
    }

    impl adapters::AdapterRuntime for RecordingRuntime {
        fn process_id(&self) -> u32 {
            0
        }
        fn provider_session_id(&self) -> &str {
            "recording"
        }
        fn current_turn(&self) -> Arc<Mutex<Option<String>>> {
            Arc::new(Mutex::new(None))
        }
        fn send_turn(&self, text: &str) -> Result<(), BridgeError> {
            self.sent.lock().unwrap().push(text.into());
            Ok(())
        }
        fn interrupt(&self) -> Result<(), BridgeError> {
            Ok(())
        }
        fn respond(
            &self,
            _request_id: serde_json::Value,
            _decision: &str,
        ) -> Result<(), BridgeError> {
            Ok(())
        }
        fn stop(&mut self, _reason: adapters::ShutdownReason) {}
    }

    struct RejectingRuntime;

    impl adapters::AdapterRuntime for RejectingRuntime {
        fn process_id(&self) -> u32 {
            0
        }
        fn provider_session_id(&self) -> &str {
            "rejecting"
        }
        fn current_turn(&self) -> Arc<Mutex<Option<String>>> {
            Arc::new(Mutex::new(None))
        }
        fn send_turn(&self, _text: &str) -> Result<(), BridgeError> {
            Err(BridgeError::Invalid("delivery rejected".into()))
        }
        fn interrupt(&self) -> Result<(), BridgeError> {
            Ok(())
        }
        fn respond(
            &self,
            _request_id: serde_json::Value,
            _decision: &str,
        ) -> Result<(), BridgeError> {
            Ok(())
        }
        fn stop(&mut self, _reason: adapters::ShutdownReason) {}
    }

    fn policy_request(paths: &[&str]) -> delegation::DelegationRequest {
        delegation::DelegationRequest {
            schema_version: 1,
            role: delegation::WorkerRole::Implementation,
            objective: "Implement auth".into(),
            acceptance_criteria: vec!["Tests pass".into()],
            known_facts: Vec::new(),
            decisions: Vec::new(),
            evidence_ids: Vec::new(),
            relevant_files: Vec::new(),
            owned_paths: paths.iter().map(|path| (*path).into()).collect(),
            write_mode: delegation::WriteMode::Isolated,
            capability_tier: delegation::CapabilityTier::Standard,
            effort: delegation::Effort::Medium,
            network_access: false,
            writable_output_paths: vec![],
            verification: vec!["cargo test".into()],
            output_contract: delegation::OutputContract::ImplementationResult,
            harness: Some("codex".into()),
            model: None,
        }
    }

    #[test]
    fn worker_objective_delivery_failure_is_not_reported_as_launched() {
        test_agents::allow_only(&[]);
        let scratch = tempfile::tempdir().unwrap();
        let core = Arc::new(
            BridgeCore::boot(BootConfig {
                data_dir: scratch.path().to_path_buf(),
                browser_extension_path: scratch.path().join("no-extension"),
                events: None,
            })
            .unwrap(),
        );
        core.adapters.lock().unwrap().insert(
            "worker".into(),
            Box::new(RejectingRuntime) as Box<dyn adapters::AdapterRuntime>,
        );
        assert!(deliver_worker_objective(&core, "worker", "do work").is_err());
        assert!(deliver_worker_objective(&core, "missing", "do work").is_err());
    }

    #[test]
    fn chat_secret_is_sanitized_before_harness_delivery() {
        let canary = "ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ";
        let prepared = secret_interception::sanitize(&format!("review issue 42 with {canary}"));
        let sent = Arc::new(Mutex::new(Vec::new()));
        let runtime = RecordingRuntime { sent: sent.clone() };

        deliver_sanitized_turn(&runtime, &prepared.text, adapters::TurnContext::default()).unwrap();

        let delivered = sent.lock().unwrap().first().cloned().unwrap();
        assert!(!delivered.contains(canary));
        assert!(delivered.contains("[secret:sec_"));
    }

    #[test]
    fn only_global_state_mutations_request_a_full_state_reload() {
        let event = |kind: &str, status: Option<&str>| agent::NormalizedEvent {
            kind: kind.into(),
            item_id: None,
            role: None,
            status: status.map(str::to_owned),
            title: None,
            text: None,
            data: serde_json::json!({}),
        };
        for kind in [
            "turn.started",
            "turn.completed",
            "approval.requested",
            "usage.updated",
        ] {
            assert!(agent_event_changes_bridge_state(&event(kind, None)));
        }
        assert!(agent_event_changes_bridge_state(&event(
            "error",
            Some("failed")
        )));
        assert!(!agent_event_changes_bridge_state(&event(
            "message.delta",
            Some("streaming")
        )));
        assert!(!agent_event_changes_bridge_state(&event(
            "tool.completed",
            Some("completed")
        )));
        assert!(!agent_event_changes_bridge_state(&event(
            "provider.unknown",
            None
        )));
    }

    #[test]
    fn claude_history_persists_only_the_sanitized_user_turn() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('secret-chat',NULL,'claude','Secret chat','working','reported','direct')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_heads(session_id,restoration_mode,updated_at) VALUES('secret-chat','fresh','now')",
            [],
        )
        .unwrap();
        let canary = "xoxb-123456789012-abcdefghijklmnop";
        let prepared = secret_interception::sanitize(&format!("post using {canary}"));

        persist_submitted_user_turn(&db, "secret-chat", "claude", &prepared.text)
            .unwrap()
            .unwrap();

        let serialized =
            serde_json::to_string(&store::session_entries(&db, "secret-chat").unwrap()).unwrap();
        assert!(!serialized.contains(canary));
        assert!(serialized.contains("[secret:sec_"));
    }

    #[test]
    fn post_start_delivery_failure_settles_and_releases_its_lease() {
        let db = policy_fixture();
        let request = policy_request(&["src/auth/**"]);
        let reservation = reserve_worker_launch(
            &db,
            "parent",
            "turn-delivery-failure",
            &request,
            "gpt-5.6-terra",
            true,
        )
        .unwrap()
        .unwrap();
        prepare_worker_failure_settlement(&db, &reservation.session_id).unwrap();
        prepare_worker_failure_settlement(&db, &reservation.session_id).unwrap();
        session_supervisor::SessionSupervisor::transition(
            &db,
            &reservation.session_id,
            worker_lifecycle::WorkerLifecycleState::Failed,
            Some("objective_delivery_failed"),
        )
        .unwrap();
        session_supervisor::SessionSupervisor::transition(
            &db,
            &reservation.session_id,
            worker_lifecycle::WorkerLifecycleState::Completed,
            Some("terminal_failure_reported"),
        )
        .unwrap();
        let result = delegation::WorkerResult {
            schema_version: delegation::SCHEMA_VERSION,
            status: delegation::WorkerResultStatus::Failed,
            summary: "Objective delivery failed".into(),
            files_changed: vec![],
            tests: vec![],
            decisions: vec![],
            risks: vec!["Worker received no objective".into()],
            remaining_work: vec!["Retry the delegation".into()],
            suggested_next_action: delegation::SuggestedNextAction::Finish,
            suggested_role: None,
            suggested_task: None,
        };
        session_supervisor::SessionSupervisor::record_result(&db, &reservation.session_id, &result)
            .unwrap();
        assert_eq!(
            db.query_row(
                "SELECT lease_status FROM worker_leases WHERE session_id=?1",
                params![reservation.session_id],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "released"
        );
    }

    fn policy_fixture() -> Connection {
        let db = store::open(Path::new(":memory:")).unwrap();
        let workspace_path = Path::new(env!("CARGO_MANIFEST_DIR"));
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
            params![workspace_path.to_string_lossy()],
        )
        .unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','Task','bridge/task',?1,'idle','now')", params![workspace_path.to_string_lossy()]).unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,depth) VALUES('parent','w','codex','Parent','working','reported',0)", []).unwrap();
        db.execute("INSERT INTO session_heads(session_id,restoration_mode,updated_at) VALUES('parent','fresh','now')", []).unwrap();
        session_forest::SessionForest::new(&db)
            .append(
                "parent",
                session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"Write scope: src/**"}),
            )
            .unwrap();
        db
    }

    fn archive_fixture() -> Connection {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/archive-demo','now')",
            [],
        )
        .unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','Task','bridge/task','/tmp/archive-workspace','stopped','now')", []).unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('s','w','codex','Codex','stopped','reported')", []).unwrap();
        db.execute("INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at) VALUES('e1','s',NULL,1,'user.message','{\"text\":\"one\"}','now'),('e2','s','e1',2,'assistant.message','{\"text\":\"two\"}','now')", []).unwrap();
        db.execute("INSERT INTO session_heads(session_id,active_entry_id,restoration_mode,latest_checkpoint_entry_id,updated_at) VALUES('s','e2','fresh','e1','now')", []).unwrap();
        db.execute("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,write_mode,lease_status,created_at,updated_at) VALUES('s','w','implementation','standard','shared','expired','now','now')", []).unwrap();
        db.execute("INSERT INTO usage_ledger(workspace_id,session_id,turn_id,capability_units,source,created_at) VALUES('w','s','turn',3,'test','now')", []).unwrap();
        db
    }

    fn count(db: &Connection, table: &str) -> i64 {
        db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    }

    #[test]
    fn session_status_round_trip() {
        for (value, expected) in [
            ("starting", SessionStatus::Starting),
            ("working", SessionStatus::Working),
            ("waiting", SessionStatus::Waiting),
            ("warm", SessionStatus::Warm),
            ("checkpointing", SessionStatus::Checkpointing),
            ("stopped", SessionStatus::Stopped),
            ("resuming", SessionStatus::Resuming),
            ("restored", SessionStatus::Restored),
            ("failed", SessionStatus::Failed),
            ("completed", SessionStatus::Completed),
            ("cancelled", SessionStatus::Cancelled),
        ] {
            assert_eq!(store::status(value), expected);
        }
    }

    #[test]
    fn history_snapshots_space_out_as_the_database_grows() {
        use bridge_core::live_turn::{history_snapshot_interval, HISTORY_SNAPSHOT_MAX_INTERVAL};
        const GIB: u64 = 1 << 30;
        // Small databases keep the 15-minute cadence.
        assert_eq!(history_snapshot_interval(0), HISTORY_SNAPSHOT_INTERVAL);
        assert_eq!(history_snapshot_interval(200 << 20), HISTORY_SNAPSHOT_INTERVAL);
        assert_eq!(history_snapshot_interval(GIB), HISTORY_SNAPSHOT_INTERVAL);
        // The measured 7.9 GB database: every two hours, not every fifteen minutes.
        assert_eq!(history_snapshot_interval(7_899_316_224), Duration::from_secs(2 * 60 * 60));
        // Never longer than the ceiling.
        assert_eq!(history_snapshot_interval(500 * GIB), HISTORY_SNAPSHOT_MAX_INTERVAL);
    }

    #[test]
    fn pressure_compaction_starts_only_at_seventy_five_percent_with_new_work() {
        let db = policy_fixture();
        session_forest::SessionForest::new(&db)
            .append(
                "parent",
                session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"meaningful work"}),
            )
            .unwrap();
        db.execute("INSERT INTO usage_ledger(workspace_id,session_id,context_percent,capability_units,source,created_at) VALUES('w','parent',74,0,'test','now')", []).unwrap();
        assert!(begin_pressure_compaction(&db, "parent").unwrap().is_none());
        db.execute("INSERT INTO usage_ledger(workspace_id,session_id,context_percent,capability_units,source,created_at) VALUES('w','parent',75,0,'test','later')", []).unwrap();
        assert!(begin_pressure_compaction(&db, "parent").unwrap().is_some());
        assert_eq!(
            compaction_controller::CompactionController::pending(&db, "parent")
                .unwrap()
                .unwrap()
                .reason,
            compaction_controller::CompactionReason::ContextPressure
        );
    }

    #[test]
    fn archive_workspace_records_cleans_every_dependent_table() {
        let db = archive_fixture();
        workspaces::archive_workspace_records(&db, "w", 0, || Ok(())).unwrap();
        for table in [
            "worker_leases",
            "session_heads",
            "session_entries",
            "usage_ledger",
            "sessions",
            "workspaces",
        ] {
            assert_eq!(count(&db, table), 0, "{table} retained archive rows");
        }
        assert_eq!(count(&db, "projects"), 1);
        assert_eq!(
            db.query_row("PRAGMA foreign_keys", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn sqlite_snapshot_replays_forest_and_rewind_changes_only_active_head() {
        let db = archive_fixture();
        let before_entries = store::session_entries(&db, "s").unwrap();
        let before_workspace_path: String = db
            .query_row("SELECT path FROM workspaces WHERE id='w'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let initial = sessions::session_forest_snapshot(&db, "s").unwrap();
        assert_eq!(initial.repository_divergence.status, "unknown");
        assert_eq!(initial.head.unwrap().active_entry_id.as_deref(), Some("e2"));
        assert_eq!(initial.entries.len(), 2);
        assert_eq!(
            initial
                .leaves
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["e2"]
        );
        assert_eq!(initial.worker_leases.len(), 1);
        assert_eq!(initial.usage.len(), 1);

        let rewound = sessions::activate_session_entry_records(&db, "s", "e1").unwrap();
        assert_eq!(rewound.head.unwrap().active_entry_id.as_deref(), Some("e1"));
        assert_eq!(store::session_entries(&db, "s").unwrap(), before_entries);
        assert_eq!(
            db.query_row("SELECT path FROM workspaces WHERE id='w'", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            before_workspace_path
        );
        assert!(rewound.reasons.iter().any(|event| {
            event.kind == "session.head_moved" && event.body.contains("files were not changed")
        }));
        assert_eq!(rewound.repository_divergence.status, "unknown");
    }

    #[test]
    fn repository_stamps_detect_clean_dirty_and_conversation_rewind_divergence() {
        let directory = tempfile::tempdir().unwrap();
        let repository = directory.path();
        let git = |arguments: &[&str]| {
            let output = std::process::Command::new("git")
                .args(arguments)
                .current_dir(repository)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {arguments:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "--quiet"]);
        git(&["config", "user.email", "bridge@example.invalid"]);
        git(&["config", "user.name", "Bridge Test"]);
        git(&["config", "commit.gpgsign", "false"]);
        std::fs::write(repository.join("tracked.txt"), "first\n").unwrap();
        git(&["add", "tracked.txt"]);
        git(&["commit", "--quiet", "-m", "initial"]);

        let db = store::open(Path::new(":memory:")).unwrap();
        let path = repository.to_string_lossy();
        db.execute(
            "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
            params![path.as_ref()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','Kyoto','Task','bridge/task',?1,'idle','now')",
            params![path.as_ref()],
        )
        .unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('s','w','codex','Codex','working','reported')", []).unwrap();

        let clean_sample = store::repository_state_for_path(repository);
        let clean = session_forest::SessionForest::with_repository_state(&db, &clean_sample)
            .append(
                "s",
                session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"clean"}),
            )
            .unwrap();
        assert_eq!(clean.payload["_bridgeRepoState"]["status"], "clean");
        assert_eq!(
            sessions::session_forest_snapshot(&db, "s")
                .unwrap()
                .repository_divergence
                .status,
            "aligned"
        );

        // An external edit has no tool event to invalidate a cached sample.
        std::fs::write(repository.join("tracked.txt"), "changed\n").unwrap();
        let dirty_sample = store::repository_state_for_path(repository);
        let dirty = session_forest::SessionForest::with_repository_state(&db, &dirty_sample)
            .append(
                "s",
                session_forest::EntryKind::AssistantMessage,
                serde_json::json!({"text":"dirty"}),
            )
            .unwrap();
        assert_eq!(dirty.payload["_bridgeRepoState"]["status"], "dirty");
        assert_ne!(
            clean.payload["_bridgeRepoState"],
            dirty.payload["_bridgeRepoState"]
        );
        assert_eq!(
            sessions::session_forest_snapshot(&db, "s")
                .unwrap()
                .repository_divergence
                .status,
            "aligned"
        );

        let rewound = sessions::activate_session_entry_records(&db, "s", &clean.id).unwrap();
        assert_eq!(rewound.repository_divergence.status, "diverged");
        assert_eq!(
            std::fs::read_to_string(repository.join("tracked.txt")).unwrap(),
            "changed\n"
        );
    }

    #[test]
    fn archive_workspace_records_rolls_back_when_worktree_removal_fails() {
        let db = archive_fixture();
        let result = workspaces::archive_workspace_records(&db, "w", 0, || {
            Err(BridgeError::Git("injected removal failure".into()))
        });
        assert!(matches!(result, Err(BridgeError::Git(_))));
        for table in [
            "worker_leases",
            "session_heads",
            "session_entries",
            "usage_ledger",
            "sessions",
            "workspaces",
        ] {
            assert!(count(&db, table) > 0, "{table} was not rolled back");
        }
    }

    #[test]
    fn repair_and_fallback_store_audit_events() {
        let db = policy_fixture();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,parent_session_id,depth) VALUES('worker','w','codex','Worker','working','parent',1)", []).unwrap();
        db.execute("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,updated_at) VALUES('worker','parent','working','implementation','key','now')", []).unwrap();
        let mut tracker = delegation::ResultRepairTracker::default();
        let first = process_worker_result_output(
            &db,
            &mut tracker,
            "worker",
            "invalid first output",
            |prompt| {
                assert!(prompt.contains("one repair turn"));
                true
            },
        )
        .unwrap();
        assert_eq!(first, None);
        // Two rows, in order: the audit fact, and the recovery turn it cost.
        // The second is what makes a repair turn visible as a repair turn
        // rather than as anonymous agent activity.
        assert_eq!(
            event_kinds(&db),
            vec![
                "worker.result.repair_requested".to_owned(),
                bridge_core::worker_retry::RECOVERY_REPAIR.to_owned(),
            ]
        );

        let fallback = process_worker_result_output(
            &db,
            &mut tracker,
            "worker",
            "invalid repair output",
            |_| panic!("a second repair must not be sent"),
        )
        .unwrap()
        .unwrap();
        // Transport, not task outcome — and the worker's own words survive.
        // Reporting this as `failed` with the prose stripped is what turned a
        // bad fence into a failed task and then into another paid retry.
        assert_eq!(
            fallback.status,
            bridge_core::delegation::WorkerResultStatus::ProtocolInvalid
        );
        assert!(!fallback.is_retryable());
        assert!(fallback.summary.contains("could not be read"));
        assert!(fallback.summary.contains("invalid first output"));
        assert!(fallback.summary.contains("invalid repair output"));
        // The fallback is a classification, not another paid turn, so nothing
        // new is charged to the recovery ledger.
        assert_eq!(
            event_kinds(&db),
            vec![
                "worker.result.repair_requested".to_owned(),
                bridge_core::worker_retry::RECOVERY_REPAIR.to_owned(),
                "worker.result.unstructured".to_owned(),
            ]
        );
    }

    fn event_kinds(db: &rusqlite::Connection) -> Vec<String> {
        let mut statement = db
            .prepare("SELECT kind FROM events ORDER BY id")
            .unwrap();
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        rows
    }

    #[test]
    fn policy_reservation_precedes_spawn_and_queues_overlapping_writer() {
        let db = policy_fixture();
        let request = policy_request(&["src/auth/**"]);
        let first = reserve_worker_launch(&db, "parent", "turn-1", &request, "gpt-5.6-terra", true)
            .unwrap()
            .expect("first writer should reserve");
        assert!(matches!(
            first.outcome.decision,
            policy::RouteDecision::SpawnWorker(_)
        ));
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM worker_leases WHERE workspace_id='w' AND lease_status='active'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT turn_id FROM usage_ledger WHERE session_id=?1",
                params![first.session_id],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "turn-1"
        );
        assert_eq!(
            db.query_row(
                "SELECT requested_tier || ':' || model FROM sessions WHERE id=?1",
                params![first.session_id],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "standard:gpt-5.6-terra"
        );

        let second = reserve_worker_launch_outcome(
            &db,
            "parent",
            "turn-1",
            &request,
            "gpt-5.6-terra",
            true,
            None,
        )
        .unwrap();
        assert!(matches!(second, WorkerReservationOutcome::Queued(_)));
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM sessions WHERE workspace_id='w'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            2
        );
        let entries = store::session_entries(&db, "parent").unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[2].kind, "delegation.requested");
        assert_eq!(entries[2].payload["decision"], "queue");
        assert_eq!(entries[2].payload["reason"], "writer_conflict");
    }

    #[test]
    fn policy_reserves_cross_harness_children_without_waiting_for_parent_boundary() {
        let db = policy_fixture();
        db.execute(
            "UPDATE sessions SET active_turn_id='turn-cross' WHERE id='parent'",
            [],
        )
        .unwrap();
        let mut request = policy_request(&["src/auth/**"]);
        request.harness = Some("claude".into());
        let outcome = reserve_worker_launch_outcome(
            &db,
            "parent",
            "turn-cross",
            &request,
            "fable",
            true,
            None,
        )
        .unwrap();
        assert!(matches!(outcome, WorkerReservationOutcome::Reserved(_)));
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM sessions WHERE parent_session_id='parent'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM worker_queue", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn policy_approval_blocks_launch_side_effects_until_accepted() {
        let db = policy_fixture();
        session_forest::SessionForest::new(&db)
            .append(
                "parent",
                session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"Please implement the auth change"}),
            )
            .unwrap();
        let request = policy_request(&["src/auth/**"]);
        assert!(reserve_worker_launch(
            &db,
            "parent",
            "turn-approval",
            &request,
            "gpt-5.6-terra",
            true,
        )
        .unwrap()
        .is_none());
        assert_eq!(
            db.query_row("SELECT status FROM sessions WHERE id='parent'", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            "waiting"
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM sessions", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM worker_leases", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM usage_ledger WHERE source LIKE 'policy.spawn.%'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            0
        );
        let approval = store::session_entries(&db, "parent")
            .unwrap()
            .into_iter()
            .last()
            .unwrap();
        assert_eq!(approval.kind, "approval.requested");
        let resolved = resolve_policy_delegation_approval(
            &db,
            "parent",
            approval.sequence,
            "accept",
            &approval.payload,
        )
        .unwrap();
        assert!(resolved.accepted);
        assert_eq!(resolved.approval_id, approval.payload["approvalId"]);
        assert_eq!(
            db.query_row("SELECT status FROM sessions WHERE id='parent'", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            "working"
        );
        assert_eq!(resolved.turn_id, "turn-approval");
        assert!(reserve_worker_launch(
            &db,
            "parent",
            &resolved.turn_id,
            &resolved.request,
            "gpt-5.6-terra",
            true,
        )
        .unwrap()
        .is_some());
        assert!(resolve_policy_delegation_approval(
            &db,
            "parent",
            approval.sequence,
            "accept",
            &approval.payload,
        )
        .is_err());
    }

    /// Cold start, no-approval variant: an ordinary "implement X" request where
    /// the user *did* declare a write scope goes straight through, with no
    /// approval card and no rejection entry.
    #[test]
    fn cold_start_write_delegation_with_a_declared_scope_launches_without_approval() {
        let db = policy_fixture();
        let outcome = reserve_worker_launch_outcome(
            &db,
            "parent",
            "turn-cold-declared",
            &policy_request(&["src/**"]),
            "gpt-5.6-terra",
            true,
            None,
        )
        .unwrap();

        let WorkerReservationOutcome::Reserved(reservation) = outcome else {
            panic!("a declared write scope must authorize the launch outright");
        };
        assert_eq!(reservation.depth, 1);
        // `isolated` always needs its own worktree, even as the only writer.
        assert!(matches!(
            &reservation.outcome.decision,
            policy::RouteDecision::SpawnWorker(spec) if spec.requires_child_worktree
        ));
        let kinds = store::session_entries(&db, "parent")
            .unwrap()
            .into_iter()
            .map(|entry| entry.kind)
            .collect::<Vec<_>>();
        assert!(kinds.contains(&"delegation.approved".to_owned()));
        assert!(!kinds.contains(&"approval.requested".to_owned()));
        assert!(!kinds.contains(&"delegation.rejected".to_owned()));
    }

    /// Cold start, approval-required variant: the ordinary product flow, where the
    /// user never learned the `Write scope:` syntax. The launch must be reported as
    /// approval-pending — never as a failure — and must complete after acceptance.
    #[test]
    fn cold_start_write_delegation_without_a_declared_scope_awaits_approval_then_launches() {
        let db = policy_fixture();
        // Provenance trusts only the *latest* durable user message, so a later
        // ordinary request supersedes the fixture's declaration — exactly the
        // normal product flow, where the user never learned the syntax.
        session_forest::SessionForest::new(&db)
            .append(
                "parent",
                session_forest::EntryKind::UserMessage,
                serde_json::json!({
                    "text": "Please render Mermaid, math, and sandboxed HTML inline in chat and open a PR"
                }),
            )
            .unwrap();
        let request = policy_request(&["src/**"]);

        let outcome = reserve_worker_launch_outcome(
            &db,
            "parent",
            "turn-cold",
            &request,
            "gpt-5.6-terra",
            true,
            None,
        )
        .unwrap();

        let WorkerReservationOutcome::AwaitingApproval(pending) = outcome else {
            panic!("an agent-authored write scope must raise an approval, not launch or fail");
        };
        assert_eq!(
            pending.reason,
            policy::RouteReason::OwnedPathProvenanceRequired
        );
        // Nothing terminal was recorded and nothing was consumed.
        let entries = store::session_entries(&db, "parent").unwrap();
        assert!(entries.iter().all(|entry| entry.kind != "delegation.rejected"));
        let approval = entries.into_iter().last().unwrap();
        assert_eq!(approval.kind, "approval.requested");
        assert_eq!(approval.payload["approvalId"], pending.approval_id);
        // The card carries the machine-readable reason and its remediation, so
        // neither the user nor the orchestrator has to guess the cause.
        assert_eq!(approval.payload["reason"], "owned_path_provenance_required");
        assert!(approval.payload["remediation"]
            .as_str()
            .unwrap()
            .contains("Write scope:"));
        assert!(approval.payload["text"]
            .as_str()
            .unwrap()
            .contains("owned_path_provenance_required"));
        assert_eq!(approval.payload["requestedOwnedPaths"][0], "src/**");
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM worker_leases", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );

        // A repeat of the same delegation re-reports the pending approval rather
        // than stacking cards or failing — this is what stopped the orchestrator
        // from producing duplicate implementation workers.
        let repeated = reserve_worker_launch_outcome(
            &db,
            "parent",
            "turn-cold",
            &request,
            "gpt-5.6-terra",
            true,
            None,
        )
        .unwrap();
        let WorkerReservationOutcome::AwaitingApproval(repeat_pending) = repeated else {
            panic!("a repeated approval-pending launch stays approval-pending");
        };
        assert_eq!(repeat_pending.approval_id, pending.approval_id);
        assert_eq!(
            store::session_entries(&db, "parent")
                .unwrap()
                .iter()
                .filter(|entry| entry.kind == "approval.requested")
                .count(),
            1
        );

        let resolved = resolve_policy_delegation_approval(
            &db,
            "parent",
            approval.sequence,
            "accept",
            &approval.payload,
        )
        .unwrap();
        assert!(resolved.accepted);
        assert_eq!(resolved.turn_id, "turn-cold");

        let launched = reserve_worker_launch_outcome(
            &db,
            "parent",
            &resolved.turn_id,
            &resolved.request,
            "gpt-5.6-terra",
            true,
            None,
        )
        .unwrap();
        assert!(matches!(launched, WorkerReservationOutcome::Reserved(_)));
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM worker_leases", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn declined_policy_approval_never_launches() {
        let db = policy_fixture();
        session_forest::SessionForest::new(&db)
            .append(
                "parent",
                session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"Explain the auth module only"}),
            )
            .unwrap();
        let request = policy_request(&["src/auth/**"]);
        reserve_worker_launch(
            &db,
            "parent",
            "turn-decline",
            &request,
            "gpt-5.6-terra",
            true,
        )
        .unwrap();
        let approval = store::session_entries(&db, "parent")
            .unwrap()
            .into_iter()
            .last()
            .unwrap();
        assert!(!resolve_policy_delegation_approval(
            &db,
            "parent",
            approval.sequence,
            "decline",
            &approval.payload,
        )
        .unwrap()
        .accepted);
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM sessions", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM worker_leases", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        let retry = reserve_worker_launch(
            &db,
            "parent",
            "turn-decline",
            &request,
            "gpt-5.6-terra",
            true,
        );
        assert!(retry.err().unwrap().to_string().contains("already resolved"));
        assert_eq!(
            store::session_entries(&db, "parent")
                .unwrap()
                .iter()
                .filter(|entry| entry.kind == "approval.requested")
                .count(),
            1,
            "a declined turn/scope must not create a dead follow-up card"
        );
    }

    #[test]
    fn policy_approval_is_idempotent_and_stale_branches_cannot_resolve() {
        let db = policy_fixture();
        let forest = session_forest::SessionForest::new(&db);
        let branch_point = forest
            .append(
                "parent",
                session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"Explain the auth module only"}),
            )
            .unwrap();
        let request = policy_request(&["src/auth/**"]);
        reserve_worker_launch(&db, "parent", "turn-stale", &request, "gpt-5.6-terra", true)
            .unwrap();
        reserve_worker_launch(&db, "parent", "turn-stale", &request, "gpt-5.6-terra", true)
            .unwrap();
        let entries = store::session_entries(&db, "parent").unwrap();
        let approvals = entries
            .iter()
            .filter(|entry| entry.kind == "approval.requested")
            .collect::<Vec<_>>();
        assert_eq!(approvals.len(), 1);
        let approval = approvals[0];
        forest.move_head("parent", Some(&branch_point.id)).unwrap();
        forest
            .append(
                "parent",
                session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"Do not make any changes"}),
            )
            .unwrap();
        assert!(resolve_policy_delegation_approval(
            &db,
            "parent",
            approval.sequence,
            "accept",
            &approval.payload,
        )
        .is_err());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM worker_leases", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn approved_launch_failure_is_durable_and_retryable_for_the_turn() {
        let db = policy_fixture();
        let request = policy_request(&["src/auth/**"]);
        live_turn::record_approved_launch_failure(&db, "parent", "turn-retry", &request).unwrap();
        let entries = session_forest::SessionForest::new(&db)
            .active_branch("parent")
            .unwrap();
        let failure = entries.last().unwrap();
        assert_eq!(failure.kind, "delegation.rejected");
        assert_eq!(failure.payload["reason"], "approved_launch_failed");
        assert_eq!(failure.payload["turnId"], "turn-retry");
        assert!(failure.payload["text"]
            .as_str()
            .unwrap()
            .contains("retried"));
    }

    #[test]
    fn unknown_model_hint_falls_back_and_records_warning_event() {
        let db = policy_fixture();
        let registry = adapters::AdapterRegistry::built_in().unwrap();
        let resolution = registry
            .resolve_model(
                "codex",
                CapabilityTier::Standard,
                Some("not-an-advertised-model"),
            )
            .unwrap();
        // The exact id is not asserted: with the Codex CLI present, live
        // discovery can promote the provider's own default over the curated one.
        // What must hold is that an unknown hint falls back to *some* Standard
        // model and records a warning naming both the hint and that fallback.
        assert!(resolution.warning.is_some());
        record_model_resolution_warning(&db, "parent", &resolution).unwrap();
        let (kind, body): (String, String) = db
            .query_row(
                "SELECT kind,body FROM events ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(kind, "capability.model_fallback");
        assert!(body.contains("not-an-advertised-model"));
        assert!(body.contains(&resolution.actual_model));
    }

    #[test]
    fn policy_budget_is_scoped_to_parent_turn() {
        let db = policy_fixture();
        let request = policy_request(&["src/auth/**"]);
        let outcome = policy::PolicyEngine::default().decide(&policy::PolicyInput {
            workspace_id: "w".into(),
            worktree_id: "w".into(),
            parent_session_id: "parent".into(),
            turn_id: "turn-1".into(),
            parent_depth: 0,
            request: request.clone(),
            owned_path_provenance: policy::OwnedPathProvenance {
                trusted_paths: request.owned_paths.clone(),
                source_entry_ids: vec!["test-user-entry".into()],
                ..Default::default()
            },
            requested_harness: "codex".into(),
            task_family: "implementation".into(),
            active_workers: Vec::new(),
            warm_workers: Vec::new(),
            budget: policy::RequestBudget::default(),
            retry_count: 0,
            parent_can_execute: false,
            requires_user_approval: false,
            child_worktrees_available: false,
        });
        // Counts are uncapped by default; this checks that a workspace cap is
        // scoped to the parent turn, so it sets one.
        let mut settings = bridge_core::worker_settings::load(&db, "w").unwrap();
        settings.max_workers_per_turn = 3;
        bridge_core::worker_settings::save(&db, "w", &settings).unwrap();
        for index in 0..3 {
            policy::record_spawn_usage(
                &db,
                "w",
                "parent",
                "turn-1",
                &outcome,
                delegation::CapabilityTier::Standard,
            )
            .unwrap();
            assert!(index < 3);
        }
        assert!(
            reserve_worker_launch(&db, "parent", "turn-1", &request, "gpt-5.6-terra", true)
                .unwrap()
                .is_none()
        );
        let next_turn =
            reserve_worker_launch(&db, "parent", "turn-2", &request, "gpt-5.6-terra", true)
                .unwrap()
                .expect("new turn should reset request counters");
        assert!(matches!(
            next_turn.outcome.decision,
            policy::RouteDecision::SpawnWorker(_)
        ));
    }
}
