export const PROTOCOL_VERSION = { major: 1, minor: 123 } as const;
export const JSONRPC_VERSION = "2.0" as const;
export const HANDSHAKE_METHOD = "protocol/handshake" as const;
export const CANCEL_METHOD = "$/cancel" as const;

export type BridgeMethod =
  | "health/health"
  | "health/refresh_model_catalogs"
  | "health/prepare_agent_setup"
  | "health/install_codex_update"
  | "state/get_state"
  | "state/get_app_state"
  | "state/get_app_state_delta"
  | "projects/add_project"
  | "imports/discover_external_import"
  | "imports/preview_external_import"
  | "imports/commit_external_import"
  | "imports/detect_import_sources"
  | "imports/start_import"
  | "imports/import_status"
  | "imports/import_continuation"
  | "imports/continue_imported_chat"
  | "github/github_status"
  | "github/github_prs"
  | "github/github_pr"
  | "github/github_checks"
  | "github/github_issues"
  | "github/github_issue"
  | "github/github_repository"
  | "github/github_merge_config"
  | "github/github_media"
  | "github/github_prepare_act"
  | "github/github_act"
  | "github/github_prepare_open_pull_request"
  | "github/github_open_pull_request"
  | "github/github_review"
  | "github/github_checkout"
  | "github/github_connect"
  | "github/github_session_prs"
  | "github/github_sidebar_prs"
  | "github/github_attach_pr"
  | "connectors/connector_list"
  | "connectors/connector_inbox"
  | "connectors/connector_act"
  | "connectors/connector_dismiss"
  | "connectors/connector_refresh"
  | "connectors/connector_set_settings"
  | "workspaces/create_workspace"
  | "workspaces/connect_workspace_folder"
  | "workspaces/clone_workspace_repo"
  | "workspaces/search_github_repos"
  | "workspaces/locate_workspace_folders"
  | "workspaces/list_workspace_files"
  | "workspaces/list_workspace_tree"
  | "workspaces/read_workspace_file"
  | "workspaces/write_workspace_file"
  | "workspaces/refresh_workspace"
  | "workspaces/refresh_workspace_stats"
  | "workspaces/list_workspace_branches"
  | "workspaces/checkout_workspace_branch"
  | "workspaces/archive_workspace"
  | "workspaces/archive_project"
  | "workspaces/unarchive_project"
  | "workspaces/list_archived_projects"
  | "workspaces/get_project_layout"
  | "workspaces/create_project_group"
  | "workspaces/update_project_group"
  | "workspaces/delete_project_group"
  | "workspaces/arrange_projects"
  | "workspaces/set_project_collapsed"
  | "workspaces/workspace_changes"
  | "workspaces/workspace_source_control"
  | "workspaces/workspace_file_diff"
  | "workspaces/session_changes"
  | "workspaces/commit_session_changes"
  | "workspaces/prepare_push_session_branch"
  | "workspaces/push_session_branch"
  | "sessions/get_session"
  | "sessions/list_sessions"
  | "sessions/get_session_forest"
  | "sessions/get_session_forest_digest"
  | "sessions/get_earlier_entries"
  | "sessions/get_context_breakdown"
  | "sessions/get_context_breakdown_digest"
  | "sessions/get_context_windows"
  | "sessions/replay_session_events"
  | "sessions/activate_session_entry"
  | "sessions/create_chat"
  | "sessions/create_chat_id"
  | "sessions/create_aside_chat"
  | "sessions/fork_session"
  | "sessions/resolve_reference"
  | "sessions/create_workspace_session"
  | "sessions/start_session"
  | "sessions/start_chat"
  | "sessions/start_chat_session"
  | "sessions/update_chat_model"
  | "sessions/carry_session_handoff"
  | "sessions/prepare_turn"
  | "sessions/record_client_latency"
  | "sessions/send_turn"
  | "sessions/submit_input"
  | "sessions/approve_auto_plan"
  | "sessions/revise_auto_plan"
  | "sessions/cancel_auto_run"
  | "sessions/dispatch_agent_shortcut"
  | "sessions/compact_session"
  | "sessions/search_session_entries"
  | "sessions/search_chats"
  | "sessions/export_session_transcript"
  | "sessions/interrupt_turn"
  | "sessions/retry_worker_task"
  | "sessions/refresh_account_usage"
  | "sessions/stop_session"
  | "voice/voice_capabilities"
  | "voice/voice_start"
  | "voice/voice_append"
  | "voice/voice_stop"
  | "voice/voice_cancel"
  | "voice/voice_local_status"
  | "voice/voice_local_setup"
  | "voice/voice_local_remove"
  | "voice/voice_local_prewarm"
  | "voice/voice_config_get"
  | "voice/voice_config_set"
  | "voice/voice_cloud_key_set"
  | "sessions/archive_chat"
  | "sessions/get_chat_layout"
  | "sessions/arrange_chats"
  | "sessions/run_shell_command"
  | "sessions/stop_shell_command"
  | "sessions/stop_background_task"
  | "config/get_worker_settings"
  | "config/save_worker_settings"
  | "config/get_chat_defaults"
  | "config/save_chat_defaults"
  | "config/get_app_preferences"
  | "config/save_app_preferences"
  | "sessions/resolve_chat_settings"
  | "sessions/create_configured_chat"
  | "sessions/create_configured_chat_session"
  | "sessions/get_chat_settings"
  | "sessions/update_chat_options"
  | "sessions/get_chat_tools"
  | "sessions/prewarm_chat"
  | "sessions/cancel_chat_prewarm"
  | "sessions/update_chat_tools"
  | "config/get_reviewer_settings"
  | "config/save_reviewer_settings"
  | "config/get_attribution_settings"
  | "config/save_attribution_settings"
  | "config/get_delegation_notify_settings"
  | "config/save_delegation_notify_settings"
  | "config/get_early_compaction_settings"
  | "config/save_early_compaction_settings"
  | "config/get_chat_search_settings"
  | "config/save_chat_search_settings"
  | "config/get_limit_recovery_settings"
  | "config/save_limit_recovery_settings"
  | "sessions/limit_recovery_status"
  | "sessions/cancel_limit_recovery"
  | "sessions/resume_limit_recovery"
  | "sessions/list_archived_chats"
  | "sessions/unarchive_chat"
  | "memory/save_memory_record"
  | "memory/list_memory_records"
  | "memory/delete_memory_record"
  | "memory/get_memory_capabilities"
  | "memory/supersede_memory_record"
  | "memory/approve_memory_record"
  | "memory/reject_memory_record"
  | "memory/review_memory_records"
  | "memory/get_extraction_settings"
  | "memory/update_extraction_settings"
  | "memory/get_memory_injection"
  | "memory/set_memory_injection"
  | "memory/get_packet_audit"
  | "memory/get_recall_stats"
  | "memory/get_activity_log"
  | "memory/get_insights"
  | "memory/list_memory_records_as_of"
  | "memory/get_consolidation_settings"
  | "memory/update_consolidation_settings"
  | "memory/get_memory_model"
  | "memory/set_memory_model"
  | "memory/get_retention_settings"
  | "memory/set_retention_settings"
  | "memory/restore_memory_record"
  | "memory/start_dream"
  | "memory/get_dream_report"
  | "memory/undo_dream_operation"
  | "memory/undo_dream"
  | "memory/get_cleanup_suggestions"
  | "memory/clean_up"
  | "memory/get_topics"
  | "taste/list_taste_rules"
  | "taste/get_taste_evidence"
  | "taste/add_taste_rule"
  | "taste/set_taste_rule_state"
  | "taste/export_taste_rules"
  | "taste/import_taste_rules"
  | "taste/list_permission_suggestions"
  | "taste/dismiss_permission_suggestion"
  | "approvals/resolve_approval"
  | "approvals/resolve_question"
  | "attention/list_attention"
  | "attention/mark_attention_seen"
  | "attention/mark_attention_unread"
  | "attention/unread_summary"
  | "attention/report_presence"
  | "attention/post"
  | "sessions/wait"
  | "sessions/deliver_queued_input"
  | "auth/start_provider_login"
  | "auth/cancel_provider_login"
  | "terminal/open_terminal"
  | "terminal/write_terminal"
  | "terminal/resize_terminal"
  | "terminal/close_terminal"
  | "terminal/list_terminals"
  | "terminal/create_terminal"
  | "terminal/get_terminal_snapshot"
  | "terminal/get_terminal_workspace"
  | "terminal/save_terminal_workspace"
  | "terminal/rename_terminal"
  | "terminal/list_terminal_history"
  | "terminal/reopen_terminal"
  | "terminal/delete_terminal_history"
  | "terminal/search_terminal_history"
  | "slash/list_slash_commands"
  | "slash/resolve_slash_command"
  | "completion/create_completion_plan"
  | "completion/record_completion_check"
  | "completion/reverify_superseded"
  | "completion/waive_completion"
  | "completion/register_verifier_manifest"
  | "completion/verifier_candidates"
  | "worktrees/workspace_base_divergence"
  | "worktrees/session_checkout_divergence"
  | "worktrees/refresh_workspace_base"
  | "worktrees/pending_worker_adoptions"
  | "worktrees/adopt_worker_worktree"
  | "worktrees/discard_worker_worktree"
  | "worktrees/list_worktrees"
  | "worktrees/worktree_usage"
  | "worktrees/reclaim_worktree"
  | "worktrees/sweep_worktrees"
  | "storage/storage_overview"
  | "storage/scan_directory"
  | "storage/delete_paths"
  | "storage/empty_trash"
  | "apps/list_apps"
  | "apps/set_app_pinned"
  | "apps/set_app_enabled"
  | "apps/list_personal_apps"
  | "apps/get_personal_app"
  | "apps/get_personal_app_draft"
  | "apps/preview_personal_app_tool"
  | "apps/get_personal_app_open"
  | "apps/call_personal_app_tool"
  | "apps/lock_personal_app"
  | "apps/delete_personal_app"
  | "apps/open_personal_app_surface"
  | "apps/open_page_app_block"
  | "apps/close_personal_app_surface"
  | "trails/list_trails"
  | "trails/read_trail"
  | "trails/create_trail"
  | "trails/update_trail"
  | "trails/add_trail_member"
  | "trails/remove_trail_member"
  | "trails/preview_trail_brief"
  | "trails/carry_trail_brief"
  | "trails/list_trail_candidates"
  | "factory/initiative_create"
  | "factory/initiative_list"
  | "factory/initiative_get"
  | "factory/run_start"
  | "factory/run_get"
  | "factory/run_list"
  | "factory/run_pause"
  | "factory/run_resume"
  | "factory/run_stop"
  | "factory/blueprint_approve"
  | "factory/decision_resolve"
  | "factory/sandbox_preflight"
  | "outgoing/list_outgoing"
  | "outgoing/update_outgoing"
  | "outgoing/copy_outgoing"
  | "outgoing/send_outgoing"
  | "outgoing/discard_outgoing"
  | "outgoing/read_outgoing_attachment"
  | "notes/list_notes"
  | "notes/read_page"
  | "notes/export_page"
  | "notes/capture_note"
  | "notes/create_page"
  | "notes/edit_page"
  | "notes/update_note"
  | "notes/delete_note"
  | "notes/structure_note"
  | "notes/extract_tasks"
  | "notes/split_item"
  | "notes/page_history"
  | "notes/read_version"
  | "notes/restore_version"
  | "notes/put_asset_part"
  | "notes/finish_asset"
  | "notes/read_asset"
  | "notes/get_notes_settings"
  | "notes/save_notes_settings"
  | "notes/create_database"
  | "notes/update_schema"
  | "notes/save_view"
  | "notes/delete_view"
  | "notes/query_database"
  | "notes/set_active_page"
  | "notes/list_page_comments"
  | "notes/add_page_comment"
  | "notes/resolve_page_comment"
  | "notes/dispatch_comment_to_agent"
  | "notes/decide_comment_dispatch"
  | "artifacts/publish_artifact"
  | "artifacts/share_artifact"
  | "artifacts/unpublish_artifact"
  | "artifacts/delete_artifact"
  | "artifacts/get_artifact"
  | "artifacts/list_artifacts"
  | "artifacts/list_artifact_versions"
  | "artifacts/name_artifact_version"
  | "artifacts/delete_artifact_version"
  | "artifacts/restore_artifact_version"
  | "artifacts/reset_artifact_link"
  | "artifacts/put_artifact_og_image"
  | "artifacts/revoke_artifact_invite"
  | "artifacts/decide_artifact_access_request"
  | "artifacts/open_artifact_link"
  | "artifacts/duplicate_artifact"
  | "artifacts/read_artifact"
  | "artifacts/read_artifact_image"
  | "artifacts/sync_shared_page"
  | "artifacts/pin_shared_page"
  | "artifacts/remove_shared_page"
  | "artifacts/copy_shared_page"
  | "artifacts/get_agent_artifact_change"
  | "artifacts/decide_agent_artifact_change"
  | "artifacts/get_artifact_storage"
  | "artifacts/set_artifact_storage"
  | "artifacts/delete_artifact_storage"
  | "artifacts/list_artifact_storage"
  | "artifacts/get_artifact_app_connection"
  | "artifacts/approve_artifact_app_connection"
  | "artifacts/call_artifact_app_tool"
  | "usage/summary"
  | "usage/list_price_overrides"
  | "usage/set_price_override"
  | "usage/clear_price_override"
  | "usage/refresh_rates"
  | "usage/list_history_sources"
  | "usage/scan_history"
  | "usage/insights"
  | "usage/run_org_insight"
  | "usage/list_org_insights"
  | "usage/draft_org_playbook"
  | "usage/record_presence"
  | "usage/screen_time"
  | "meter/get_meter_snapshot"
  | "meter/refresh_meter"
  | "usage/save_opencode_usage_session"
  | "usage/get_provider_usage_overviews"
  | "usage/refresh_provider_usage_overviews"
  | "usage/refresh_provider_usage_overviews_interactive"
  | "usage/redeem_provider_usage_reset"
  | "usage/get_usage_overview"
  | "usage/refresh_usage_overview"
  | "menu_bar/get_menu_bar_settings"
  | "menu_bar/save_menu_bar_settings"
  | "routing/get_router_preferences"
  | "routing/update_router_preferences"
  | "routing/rollback_routing_policy"
  | "routing/get_routing_evaluations"
  | "routing/get_evaluation_settings"
  | "routing/update_evaluation_settings"
  | "models/get_model_setup"
  | "models/recommended_model_profiles"
  | "models/save_model_profiles"
  | "models/reset_model_profiles"
  | "models/get_suggestion_settings"
  | "models/save_suggestion_settings"
  | "models/suggest_completion"
  | "everywhere/get_everywhere_settings"
  | "everywhere/save_everywhere_settings"
  | "everywhere/everywhere_complete"
  | "everywhere/everywhere_ask"
  | "everywhere/record_everywhere_activity"
  | "everywhere/record_everywhere_assist"
  | "everywhere/list_everywhere_sessions"
  | "everywhere/delete_everywhere_history"
  | "everywhere/get_everywhere_overview"
  | "everywhere/list_everywhere_connectors"
  | "account/account_status"
  | "account/begin_account_sign_in"
  | "account/cancel_account_sign_in"
  | "account/sign_out_account"
  | "account/telemetry_status"
  | "sync/sync_status"
  | "sync/set_sync_collection"
  | "sync/run_sync_now"
  | "sync/acknowledge_managed_notice"
  | "sync/acknowledge_telemetry_notice"
  | "sync/list_sync_devices"
  | "sync/revoke_sync_device"
  | "sync/delete_cloud_data"
  | "sync/list_cloud_owners"
  | "sync/leave_cloud_owner"
  | "sync/share_taste_rule"
  | "sync/propose_playbook"
  | "sync/list_my_playbooks"
  | "sync/list_playbook_drafts"
  | "sync/resolve_playbook_draft"
  | "companion/list_companions"
  | "companion/begin_companion_pairing"
  | "companion/remove_companion"
  | "companion/save_companion_settings"
  | "companion/send_companion_test"
  | "phone/phone_link_status"
  | "phone/save_phone_link_settings"
  | "phone/create_phone_offer"
  | "phone/cancel_phone_offer"
  | "phone/rename_phone_device"
  | "phone/revoke_phone_device"
  | "phone/reset_phone_link"
  | "config/get_config_state"
  | "config/save_harness_config"
  | "config/reset_harness_config"
  | "config/refresh_opencode_catalog"
  | "config/set_opencode_provider_api_key"
  | "config/remove_opencode_provider_auth"
  | "config/set_account_api_key"
  | "config/get_shared_capabilities"
  | "config/adopt_shared_capability"
  | "config/save_agent_config"
  | "config/delete_agent_config"
  | "config/set_default_agent"
  | "config/reset_all_config"
  | "config/save_permission_policy"
  | "config/get_prompt_stack"
  | "config/save_prompt_section"
  | "config/reset_prompt_section"
  | "config/restore_prompt_revision"
  | "config/preview_compiled_prompt"
  | "learning/get_learning_state"
  | "learning/run_learning"
  | "learning/cancel_learning_run"
  | "learning/update_learning_schedule"
  | "learning/register_learning_trigger"
  | "learning/get_learning_trigger_instructions"
  | "learning/enable_learning_trigger"
  | "learning/approve_learning_run"
  | "browser/browser_bridge_state"
  | "browser/browser_frame"
  | "browser/install_browser_native_host"
  | "browser/browser_action"
  | "browser/set_browser_permission"
  | "browser/resolve_browser_approval"
  | "browser/takeover_browser"
  | "browser/detach_browser"
  | "browser/route_browser"
  | "browser/browser_skills"
  | "browser/configure_remote_browser"
  | "browser/start_remote_browser"
  | "clones/request_clone"
  | "clones/clone_state"
  | "clones/takeover_clone"
  | "clones/hand_back_clone"
  | "clones/destroy_clone"
  | "clones/resolve_clone_request"
  | "clones/clone_input"
  | "clones/read_clone_settings"
  | "clones/write_clone_settings"
  | "clones/clone_requests"
  | "keys/list_api_keys"
  | "keys/save_api_key"
  | "keys/forget_api_key"
  | "agents/list_managed_agents"
  | "agents/inspect_managed_agent"
  | "agents/install_managed_agent"
  | "agents/repair_managed_agent"
  | "agents/uninstall_managed_agent"
  | "agents/acp_registry"
  | "agents/refresh_acp_registry"
  | "agents/install_acp_agent"
  | "agents/uninstall_acp_agent"
  | "agents/authenticate_acp_agent"
  | "marketplace/marketplace_catalog"
  | "marketplace/marketplace_app_auth_states"
  | "marketplace/marketplace_action"
  | "work/get_work_board"
  | "work/task_action"
  | "work/task_pin"
  | "work/task_prepare_session"
  | "work/task_open_evidence"
  | "work/read_settings"
  | "work/write_settings"
  | "work/briefing_options"
  | "work/run_briefing"
  | "work/cancel_briefing"
  | "skills/skill_catalog"
  | "skills/skill_suggestions"
  | "skills/preview_skill_change"
  | "skills/execute_skill_change"
  | "automations/automation_catalog"
  | "automations/save_automation"
  | "automations/execute_automation_action"
  | "workflows/list_workflows"
  | "workflows/get_workflow"
  | "workflows/save_workflow"
  | "workflows/approve_workflow"
  | "workflows/delete_workflow"
  | "workflows/set_workflow_enabled"
  | "workflows/share_workflow"
  | "workflows/copy_workflow_to_personal"
  | "workflows/revoke_always_allow"
  | "workflows/workflow_options"
  | "workflows/run_workflow"
  | "workflows/cancel_workflow_run"
  | "workflows/list_workflow_runs"
  | "workflows/read_workflow_settings"
  | "workflows/write_workflow_settings"
  | "workflows/always_allow_tool"
  | "workflows/draft_workflow_from_text"
  | "workflows/draft_workflow_from_session"
  | "workflows/draft_workflow_from_import"
  | "workflows/mark_workflow_runs_read"
  | "workflows/preview_workflow_trigger"
  | "workflows/list_workflow_templates"
  | "workflows/refresh_workflow_connectors"
  | "reviews/start_review"
  | "reviews/list_reviews"
  | "reviews/review_overview"
  | "reviews/review_activity"
  | "reviews/get_review"
  | "reviews/cancel_review"
  | "reviews/retry_review"
  | "reviews/decide_review"
  | "reviews/post_review"
  | "reviews/get_review_job_settings"
  | "reviews/save_review_job_settings"
  | "bench/bench_candidates"
  | "bench/bench_estimate"
  | "bench/start_bench"
  | "bench/cancel_bench"
  | "bench/bench_run"
  | "bench/bench_result"
  | "bench/list_bench_runs"
  | "devices/list_devices"
  | "devices/open_device"
  | "devices/shut_down_device";

export const BRIDGE_METHODS = [
  { method: "health/health", domain: "health", command: "health" },
  { method: "health/refresh_model_catalogs", domain: "health", command: "refresh_model_catalogs" },
  { method: "health/prepare_agent_setup", domain: "health", command: "prepare_agent_setup" },
  { method: "health/install_codex_update", domain: "health", command: "install_codex_update" },
  { method: "state/get_state", domain: "state", command: "get_state" },
  { method: "state/get_app_state", domain: "state", command: "get_app_state" },
  { method: "state/get_app_state_delta", domain: "state", command: "get_app_state_delta" },
  { method: "projects/add_project", domain: "projects", command: "add_project" },
  { method: "imports/discover_external_import", domain: "imports", command: "discover_external_import" },
  { method: "imports/preview_external_import", domain: "imports", command: "preview_external_import" },
  { method: "imports/commit_external_import", domain: "imports", command: "commit_external_import" },
  { method: "imports/detect_import_sources", domain: "imports", command: "detect_import_sources" },
  { method: "imports/start_import", domain: "imports", command: "start_import" },
  { method: "imports/import_status", domain: "imports", command: "import_status" },
  { method: "imports/import_continuation", domain: "imports", command: "import_continuation" },
  { method: "imports/continue_imported_chat", domain: "imports", command: "continue_imported_chat" },
  { method: "github/github_status", domain: "github", command: "github_status" },
  { method: "github/github_prs", domain: "github", command: "github_prs" },
  { method: "github/github_pr", domain: "github", command: "github_pr" },
  { method: "github/github_checks", domain: "github", command: "github_checks" },
  { method: "github/github_issues", domain: "github", command: "github_issues" },
  { method: "github/github_issue", domain: "github", command: "github_issue" },
  { method: "github/github_repository", domain: "github", command: "github_repository" },
  { method: "github/github_merge_config", domain: "github", command: "github_merge_config" },
  { method: "github/github_media", domain: "github", command: "github_media" },
  { method: "github/github_prepare_act", domain: "github", command: "github_prepare_act" },
  { method: "github/github_act", domain: "github", command: "github_act" },
  { method: "github/github_prepare_open_pull_request", domain: "github", command: "github_prepare_open_pull_request" },
  { method: "github/github_open_pull_request", domain: "github", command: "github_open_pull_request" },
  { method: "github/github_review", domain: "github", command: "github_review" },
  { method: "github/github_checkout", domain: "github", command: "github_checkout" },
  { method: "github/github_connect", domain: "github", command: "github_connect" },
  { method: "github/github_session_prs", domain: "github", command: "github_session_prs" },
  { method: "github/github_sidebar_prs", domain: "github", command: "github_sidebar_prs" },
  { method: "github/github_attach_pr", domain: "github", command: "github_attach_pr" },
  { method: "connectors/connector_list", domain: "connectors", command: "connector_list" },
  { method: "connectors/connector_inbox", domain: "connectors", command: "connector_inbox" },
  { method: "connectors/connector_act", domain: "connectors", command: "connector_act" },
  { method: "connectors/connector_dismiss", domain: "connectors", command: "connector_dismiss" },
  { method: "connectors/connector_refresh", domain: "connectors", command: "connector_refresh" },
  { method: "connectors/connector_set_settings", domain: "connectors", command: "connector_set_settings" },
  { method: "workspaces/create_workspace", domain: "workspaces", command: "create_workspace" },
  { method: "workspaces/connect_workspace_folder", domain: "workspaces", command: "connect_workspace_folder" },
  { method: "workspaces/clone_workspace_repo", domain: "workspaces", command: "clone_workspace_repo" },
  { method: "workspaces/search_github_repos", domain: "workspaces", command: "search_github_repos" },
  { method: "workspaces/locate_workspace_folders", domain: "workspaces", command: "locate_workspace_folders" },
  { method: "workspaces/list_workspace_files", domain: "workspaces", command: "list_workspace_files" },
  { method: "workspaces/list_workspace_tree", domain: "workspaces", command: "list_workspace_tree" },
  { method: "workspaces/read_workspace_file", domain: "workspaces", command: "read_workspace_file" },
  { method: "workspaces/write_workspace_file", domain: "workspaces", command: "write_workspace_file" },
  { method: "workspaces/refresh_workspace", domain: "workspaces", command: "refresh_workspace" },
  { method: "workspaces/refresh_workspace_stats", domain: "workspaces", command: "refresh_workspace_stats" },
  { method: "workspaces/list_workspace_branches", domain: "workspaces", command: "list_workspace_branches" },
  { method: "workspaces/checkout_workspace_branch", domain: "workspaces", command: "checkout_workspace_branch" },
  { method: "workspaces/archive_workspace", domain: "workspaces", command: "archive_workspace" },
  { method: "workspaces/archive_project", domain: "workspaces", command: "archive_project" },
  { method: "workspaces/unarchive_project", domain: "workspaces", command: "unarchive_project" },
  { method: "workspaces/list_archived_projects", domain: "workspaces", command: "list_archived_projects" },
  { method: "workspaces/get_project_layout", domain: "workspaces", command: "get_project_layout" },
  { method: "workspaces/create_project_group", domain: "workspaces", command: "create_project_group" },
  { method: "workspaces/update_project_group", domain: "workspaces", command: "update_project_group" },
  { method: "workspaces/delete_project_group", domain: "workspaces", command: "delete_project_group" },
  { method: "workspaces/arrange_projects", domain: "workspaces", command: "arrange_projects" },
  { method: "workspaces/set_project_collapsed", domain: "workspaces", command: "set_project_collapsed" },
  { method: "workspaces/workspace_changes", domain: "workspaces", command: "workspace_changes" },
  { method: "workspaces/workspace_source_control", domain: "workspaces", command: "workspace_source_control" },
  { method: "workspaces/workspace_file_diff", domain: "workspaces", command: "workspace_file_diff" },
  { method: "workspaces/session_changes", domain: "workspaces", command: "session_changes" },
  { method: "workspaces/commit_session_changes", domain: "workspaces", command: "commit_session_changes" },
  { method: "workspaces/prepare_push_session_branch", domain: "workspaces", command: "prepare_push_session_branch" },
  { method: "workspaces/push_session_branch", domain: "workspaces", command: "push_session_branch" },
  { method: "sessions/get_session", domain: "sessions", command: "get_session" },
  { method: "sessions/list_sessions", domain: "sessions", command: "list_sessions" },
  { method: "sessions/get_session_forest", domain: "sessions", command: "get_session_forest" },
  { method: "sessions/get_session_forest_digest", domain: "sessions", command: "get_session_forest_digest" },
  { method: "sessions/get_earlier_entries", domain: "sessions", command: "get_earlier_entries" },
  { method: "sessions/get_context_breakdown", domain: "sessions", command: "get_context_breakdown" },
  { method: "sessions/get_context_breakdown_digest", domain: "sessions", command: "get_context_breakdown_digest" },
  { method: "sessions/get_context_windows", domain: "sessions", command: "get_context_windows" },
  { method: "sessions/replay_session_events", domain: "sessions", command: "replay_session_events" },
  { method: "sessions/activate_session_entry", domain: "sessions", command: "activate_session_entry" },
  { method: "sessions/create_chat", domain: "sessions", command: "create_chat" },
  { method: "sessions/create_chat_id", domain: "sessions", command: "create_chat_id" },
  { method: "sessions/create_aside_chat", domain: "sessions", command: "create_aside_chat" },
  { method: "sessions/fork_session", domain: "sessions", command: "fork_session" },
  { method: "sessions/resolve_reference", domain: "sessions", command: "resolve_reference" },
  { method: "sessions/create_workspace_session", domain: "sessions", command: "create_workspace_session" },
  { method: "sessions/start_session", domain: "sessions", command: "start_session" },
  { method: "sessions/start_chat", domain: "sessions", command: "start_chat" },
  { method: "sessions/start_chat_session", domain: "sessions", command: "start_chat_session" },
  { method: "sessions/update_chat_model", domain: "sessions", command: "update_chat_model" },
  { method: "sessions/carry_session_handoff", domain: "sessions", command: "carry_session_handoff" },
  { method: "sessions/prepare_turn", domain: "sessions", command: "prepare_turn" },
  { method: "sessions/record_client_latency", domain: "sessions", command: "record_client_latency" },
  { method: "sessions/send_turn", domain: "sessions", command: "send_turn" },
  { method: "sessions/submit_input", domain: "sessions", command: "submit_input" },
  { method: "sessions/approve_auto_plan", domain: "sessions", command: "approve_auto_plan" },
  { method: "sessions/revise_auto_plan", domain: "sessions", command: "revise_auto_plan" },
  { method: "sessions/cancel_auto_run", domain: "sessions", command: "cancel_auto_run" },
  { method: "sessions/dispatch_agent_shortcut", domain: "sessions", command: "dispatch_agent_shortcut" },
  { method: "sessions/compact_session", domain: "sessions", command: "compact_session" },
  { method: "sessions/search_session_entries", domain: "sessions", command: "search_session_entries" },
  { method: "sessions/search_chats", domain: "sessions", command: "search_chats" },
  { method: "sessions/export_session_transcript", domain: "sessions", command: "export_session_transcript" },
  { method: "sessions/interrupt_turn", domain: "sessions", command: "interrupt_turn" },
  { method: "sessions/retry_worker_task", domain: "sessions", command: "retry_worker_task" },
  { method: "sessions/refresh_account_usage", domain: "sessions", command: "refresh_account_usage" },
  { method: "sessions/stop_session", domain: "sessions", command: "stop_session" },
  { method: "voice/voice_capabilities", domain: "voice", command: "voice_capabilities" },
  { method: "voice/voice_start", domain: "voice", command: "voice_start" },
  { method: "voice/voice_append", domain: "voice", command: "voice_append" },
  { method: "voice/voice_stop", domain: "voice", command: "voice_stop" },
  { method: "voice/voice_cancel", domain: "voice", command: "voice_cancel" },
  { method: "voice/voice_local_status", domain: "voice", command: "voice_local_status" },
  { method: "voice/voice_local_setup", domain: "voice", command: "voice_local_setup" },
  { method: "voice/voice_local_remove", domain: "voice", command: "voice_local_remove" },
  { method: "voice/voice_local_prewarm", domain: "voice", command: "voice_local_prewarm" },
  { method: "voice/voice_config_get", domain: "voice", command: "voice_config_get" },
  { method: "voice/voice_config_set", domain: "voice", command: "voice_config_set" },
  { method: "voice/voice_cloud_key_set", domain: "voice", command: "voice_cloud_key_set" },
  { method: "sessions/archive_chat", domain: "sessions", command: "archive_chat" },
  { method: "sessions/get_chat_layout", domain: "sessions", command: "get_chat_layout" },
  { method: "sessions/arrange_chats", domain: "sessions", command: "arrange_chats" },
  { method: "sessions/run_shell_command", domain: "sessions", command: "run_shell_command" },
  { method: "sessions/stop_shell_command", domain: "sessions", command: "stop_shell_command" },
  { method: "sessions/stop_background_task", domain: "sessions", command: "stop_background_task" },
  { method: "config/get_worker_settings", domain: "config", command: "get_worker_settings" },
  { method: "config/save_worker_settings", domain: "config", command: "save_worker_settings" },
  { method: "config/get_chat_defaults", domain: "config", command: "get_chat_defaults" },
  { method: "config/save_chat_defaults", domain: "config", command: "save_chat_defaults" },
  { method: "config/get_app_preferences", domain: "config", command: "get_app_preferences" },
  { method: "config/save_app_preferences", domain: "config", command: "save_app_preferences" },
  { method: "sessions/resolve_chat_settings", domain: "sessions", command: "resolve_chat_settings" },
  { method: "sessions/create_configured_chat", domain: "sessions", command: "create_configured_chat" },
  { method: "sessions/create_configured_chat_session", domain: "sessions", command: "create_configured_chat_session" },
  { method: "sessions/get_chat_settings", domain: "sessions", command: "get_chat_settings" },
  { method: "sessions/update_chat_options", domain: "sessions", command: "update_chat_options" },
  { method: "sessions/get_chat_tools", domain: "sessions", command: "get_chat_tools" },
  { method: "sessions/prewarm_chat", domain: "sessions", command: "prewarm_chat" },
  { method: "sessions/cancel_chat_prewarm", domain: "sessions", command: "cancel_chat_prewarm" },
  { method: "sessions/update_chat_tools", domain: "sessions", command: "update_chat_tools" },
  { method: "config/get_reviewer_settings", domain: "config", command: "get_reviewer_settings" },
  { method: "config/save_reviewer_settings", domain: "config", command: "save_reviewer_settings" },
  { method: "config/get_attribution_settings", domain: "config", command: "get_attribution_settings" },
  { method: "config/save_attribution_settings", domain: "config", command: "save_attribution_settings" },
  { method: "config/get_delegation_notify_settings", domain: "config", command: "get_delegation_notify_settings" },
  { method: "config/save_delegation_notify_settings", domain: "config", command: "save_delegation_notify_settings" },
  { method: "config/get_early_compaction_settings", domain: "config", command: "get_early_compaction_settings" },
  { method: "config/save_early_compaction_settings", domain: "config", command: "save_early_compaction_settings" },
  { method: "config/get_chat_search_settings", domain: "config", command: "get_chat_search_settings" },
  { method: "config/save_chat_search_settings", domain: "config", command: "save_chat_search_settings" },
  { method: "config/get_limit_recovery_settings", domain: "config", command: "get_limit_recovery_settings" },
  { method: "config/save_limit_recovery_settings", domain: "config", command: "save_limit_recovery_settings" },
  { method: "sessions/limit_recovery_status", domain: "sessions", command: "limit_recovery_status" },
  { method: "sessions/cancel_limit_recovery", domain: "sessions", command: "cancel_limit_recovery" },
  { method: "sessions/resume_limit_recovery", domain: "sessions", command: "resume_limit_recovery" },
  { method: "sessions/list_archived_chats", domain: "sessions", command: "list_archived_chats" },
  { method: "sessions/unarchive_chat", domain: "sessions", command: "unarchive_chat" },
  { method: "memory/save_memory_record", domain: "memory", command: "save_memory_record" },
  { method: "memory/list_memory_records", domain: "memory", command: "list_memory_records" },
  { method: "memory/delete_memory_record", domain: "memory", command: "delete_memory_record" },
  { method: "memory/get_memory_capabilities", domain: "memory", command: "get_memory_capabilities" },
  { method: "memory/supersede_memory_record", domain: "memory", command: "supersede_memory_record" },
  { method: "memory/approve_memory_record", domain: "memory", command: "approve_memory_record" },
  { method: "memory/reject_memory_record", domain: "memory", command: "reject_memory_record" },
  { method: "memory/review_memory_records", domain: "memory", command: "review_memory_records" },
  { method: "memory/get_extraction_settings", domain: "memory", command: "get_extraction_settings" },
  { method: "memory/update_extraction_settings", domain: "memory", command: "update_extraction_settings" },
  { method: "memory/get_memory_injection", domain: "memory", command: "get_memory_injection" },
  { method: "memory/set_memory_injection", domain: "memory", command: "set_memory_injection" },
  { method: "memory/get_packet_audit", domain: "memory", command: "get_packet_audit" },
  { method: "memory/get_recall_stats", domain: "memory", command: "get_recall_stats" },
  { method: "memory/get_activity_log", domain: "memory", command: "get_activity_log" },
  { method: "memory/get_insights", domain: "memory", command: "get_insights" },
  { method: "memory/list_memory_records_as_of", domain: "memory", command: "list_memory_records_as_of" },
  { method: "memory/get_consolidation_settings", domain: "memory", command: "get_consolidation_settings" },
  { method: "memory/update_consolidation_settings", domain: "memory", command: "update_consolidation_settings" },
  { method: "memory/get_memory_model", domain: "memory", command: "get_memory_model" },
  { method: "memory/set_memory_model", domain: "memory", command: "set_memory_model" },
  { method: "memory/get_retention_settings", domain: "memory", command: "get_retention_settings" },
  { method: "memory/set_retention_settings", domain: "memory", command: "set_retention_settings" },
  { method: "memory/restore_memory_record", domain: "memory", command: "restore_memory_record" },
  { method: "memory/start_dream", domain: "memory", command: "start_dream" },
  { method: "memory/get_dream_report", domain: "memory", command: "get_dream_report" },
  { method: "memory/undo_dream_operation", domain: "memory", command: "undo_dream_operation" },
  { method: "memory/undo_dream", domain: "memory", command: "undo_dream" },
  { method: "memory/get_cleanup_suggestions", domain: "memory", command: "get_cleanup_suggestions" },
  { method: "memory/clean_up", domain: "memory", command: "clean_up" },
  { method: "memory/get_topics", domain: "memory", command: "get_topics" },
  { method: "taste/list_taste_rules", domain: "taste", command: "list_taste_rules" },
  { method: "taste/get_taste_evidence", domain: "taste", command: "get_taste_evidence" },
  { method: "taste/add_taste_rule", domain: "taste", command: "add_taste_rule" },
  { method: "taste/set_taste_rule_state", domain: "taste", command: "set_taste_rule_state" },
  { method: "taste/export_taste_rules", domain: "taste", command: "export_taste_rules" },
  { method: "taste/import_taste_rules", domain: "taste", command: "import_taste_rules" },
  { method: "taste/list_permission_suggestions", domain: "taste", command: "list_permission_suggestions" },
  { method: "taste/dismiss_permission_suggestion", domain: "taste", command: "dismiss_permission_suggestion" },
  { method: "approvals/resolve_approval", domain: "approvals", command: "resolve_approval" },
  { method: "approvals/resolve_question", domain: "approvals", command: "resolve_question" },
  { method: "attention/list_attention", domain: "attention", command: "list_attention" },
  { method: "attention/mark_attention_seen", domain: "attention", command: "mark_attention_seen" },
  { method: "attention/mark_attention_unread", domain: "attention", command: "mark_attention_unread" },
  { method: "attention/unread_summary", domain: "attention", command: "unread_summary" },
  { method: "attention/report_presence", domain: "attention", command: "report_presence" },
  { method: "attention/post", domain: "attention", command: "post" },
  { method: "sessions/wait", domain: "sessions", command: "wait" },
  { method: "sessions/deliver_queued_input", domain: "sessions", command: "deliver_queued_input" },
  { method: "auth/start_provider_login", domain: "auth", command: "start_provider_login" },
  { method: "auth/cancel_provider_login", domain: "auth", command: "cancel_provider_login" },
  { method: "terminal/open_terminal", domain: "terminal", command: "open_terminal" },
  { method: "terminal/write_terminal", domain: "terminal", command: "write_terminal" },
  { method: "terminal/resize_terminal", domain: "terminal", command: "resize_terminal" },
  { method: "terminal/close_terminal", domain: "terminal", command: "close_terminal" },
  { method: "terminal/list_terminals", domain: "terminal", command: "list_terminals" },
  { method: "terminal/create_terminal", domain: "terminal", command: "create_terminal" },
  { method: "terminal/get_terminal_snapshot", domain: "terminal", command: "get_terminal_snapshot" },
  { method: "terminal/get_terminal_workspace", domain: "terminal", command: "get_terminal_workspace" },
  { method: "terminal/save_terminal_workspace", domain: "terminal", command: "save_terminal_workspace" },
  { method: "terminal/rename_terminal", domain: "terminal", command: "rename_terminal" },
  { method: "terminal/list_terminal_history", domain: "terminal", command: "list_terminal_history" },
  { method: "terminal/reopen_terminal", domain: "terminal", command: "reopen_terminal" },
  { method: "terminal/delete_terminal_history", domain: "terminal", command: "delete_terminal_history" },
  { method: "terminal/search_terminal_history", domain: "terminal", command: "search_terminal_history" },
  { method: "slash/list_slash_commands", domain: "slash", command: "list_slash_commands" },
  { method: "slash/resolve_slash_command", domain: "slash", command: "resolve_slash_command" },
  { method: "completion/create_completion_plan", domain: "completion", command: "create_completion_plan" },
  { method: "completion/record_completion_check", domain: "completion", command: "record_completion_check" },
  { method: "completion/reverify_superseded", domain: "completion", command: "reverify_superseded" },
  { method: "completion/waive_completion", domain: "completion", command: "waive_completion" },
  { method: "completion/register_verifier_manifest", domain: "completion", command: "register_verifier_manifest" },
  { method: "completion/verifier_candidates", domain: "completion", command: "verifier_candidates" },
  { method: "worktrees/workspace_base_divergence", domain: "worktrees", command: "workspace_base_divergence" },
  { method: "worktrees/session_checkout_divergence", domain: "worktrees", command: "session_checkout_divergence" },
  { method: "worktrees/refresh_workspace_base", domain: "worktrees", command: "refresh_workspace_base" },
  { method: "worktrees/pending_worker_adoptions", domain: "worktrees", command: "pending_worker_adoptions" },
  { method: "worktrees/adopt_worker_worktree", domain: "worktrees", command: "adopt_worker_worktree" },
  { method: "worktrees/discard_worker_worktree", domain: "worktrees", command: "discard_worker_worktree" },
  { method: "worktrees/list_worktrees", domain: "worktrees", command: "list_worktrees" },
  { method: "worktrees/worktree_usage", domain: "worktrees", command: "worktree_usage" },
  { method: "worktrees/reclaim_worktree", domain: "worktrees", command: "reclaim_worktree" },
  { method: "worktrees/sweep_worktrees", domain: "worktrees", command: "sweep_worktrees" },
  { method: "storage/storage_overview", domain: "storage", command: "storage_overview" },
  { method: "storage/scan_directory", domain: "storage", command: "scan_directory" },
  { method: "storage/delete_paths", domain: "storage", command: "delete_paths" },
  { method: "storage/empty_trash", domain: "storage", command: "empty_trash" },
  { method: "apps/list_apps", domain: "apps", command: "list_apps" },
  { method: "apps/set_app_pinned", domain: "apps", command: "set_app_pinned" },
  { method: "apps/set_app_enabled", domain: "apps", command: "set_app_enabled" },
  { method: "apps/list_personal_apps", domain: "apps", command: "list_personal_apps" },
  { method: "apps/get_personal_app", domain: "apps", command: "get_personal_app" },
  { method: "apps/get_personal_app_draft", domain: "apps", command: "get_personal_app_draft" },
  { method: "apps/preview_personal_app_tool", domain: "apps", command: "preview_personal_app_tool" },
  { method: "apps/get_personal_app_open", domain: "apps", command: "get_personal_app_open" },
  { method: "apps/call_personal_app_tool", domain: "apps", command: "call_personal_app_tool" },
  { method: "apps/lock_personal_app", domain: "apps", command: "lock_personal_app" },
  { method: "apps/delete_personal_app", domain: "apps", command: "delete_personal_app" },
  { method: "apps/open_personal_app_surface", domain: "apps", command: "open_personal_app_surface" },
  { method: "apps/open_page_app_block", domain: "apps", command: "open_page_app_block" },
  { method: "apps/close_personal_app_surface", domain: "apps", command: "close_personal_app_surface" },
  { method: "trails/list_trails", domain: "trails", command: "list_trails" },
  { method: "trails/read_trail", domain: "trails", command: "read_trail" },
  { method: "trails/create_trail", domain: "trails", command: "create_trail" },
  { method: "trails/update_trail", domain: "trails", command: "update_trail" },
  { method: "trails/add_trail_member", domain: "trails", command: "add_trail_member" },
  { method: "trails/remove_trail_member", domain: "trails", command: "remove_trail_member" },
  { method: "trails/preview_trail_brief", domain: "trails", command: "preview_trail_brief" },
  { method: "trails/carry_trail_brief", domain: "trails", command: "carry_trail_brief" },
  { method: "trails/list_trail_candidates", domain: "trails", command: "list_trail_candidates" },
  { method: "factory/initiative_create", domain: "factory", command: "initiative_create" },
  { method: "factory/initiative_list", domain: "factory", command: "initiative_list" },
  { method: "factory/initiative_get", domain: "factory", command: "initiative_get" },
  { method: "factory/run_start", domain: "factory", command: "run_start" },
  { method: "factory/run_get", domain: "factory", command: "run_get" },
  { method: "factory/run_list", domain: "factory", command: "run_list" },
  { method: "factory/run_pause", domain: "factory", command: "run_pause" },
  { method: "factory/run_resume", domain: "factory", command: "run_resume" },
  { method: "factory/run_stop", domain: "factory", command: "run_stop" },
  { method: "factory/blueprint_approve", domain: "factory", command: "blueprint_approve" },
  { method: "factory/decision_resolve", domain: "factory", command: "decision_resolve" },
  { method: "factory/sandbox_preflight", domain: "factory", command: "sandbox_preflight" },
  { method: "outgoing/list_outgoing", domain: "outgoing", command: "list_outgoing" },
  { method: "outgoing/update_outgoing", domain: "outgoing", command: "update_outgoing" },
  { method: "outgoing/copy_outgoing", domain: "outgoing", command: "copy_outgoing" },
  { method: "outgoing/send_outgoing", domain: "outgoing", command: "send_outgoing" },
  { method: "outgoing/discard_outgoing", domain: "outgoing", command: "discard_outgoing" },
  { method: "outgoing/read_outgoing_attachment", domain: "outgoing", command: "read_outgoing_attachment" },
  { method: "notes/list_notes", domain: "notes", command: "list_notes" },
  { method: "notes/read_page", domain: "notes", command: "read_page" },
  { method: "notes/export_page", domain: "notes", command: "export_page" },
  { method: "notes/capture_note", domain: "notes", command: "capture_note" },
  { method: "notes/create_page", domain: "notes", command: "create_page" },
  { method: "notes/edit_page", domain: "notes", command: "edit_page" },
  { method: "notes/update_note", domain: "notes", command: "update_note" },
  { method: "notes/delete_note", domain: "notes", command: "delete_note" },
  { method: "notes/structure_note", domain: "notes", command: "structure_note" },
  { method: "notes/extract_tasks", domain: "notes", command: "extract_tasks" },
  { method: "notes/split_item", domain: "notes", command: "split_item" },
  { method: "notes/page_history", domain: "notes", command: "page_history" },
  { method: "notes/read_version", domain: "notes", command: "read_version" },
  { method: "notes/restore_version", domain: "notes", command: "restore_version" },
  { method: "notes/put_asset_part", domain: "notes", command: "put_asset_part" },
  { method: "notes/finish_asset", domain: "notes", command: "finish_asset" },
  { method: "notes/read_asset", domain: "notes", command: "read_asset" },
  { method: "notes/get_notes_settings", domain: "notes", command: "get_notes_settings" },
  { method: "notes/save_notes_settings", domain: "notes", command: "save_notes_settings" },
  { method: "notes/create_database", domain: "notes", command: "create_database" },
  { method: "notes/update_schema", domain: "notes", command: "update_schema" },
  { method: "notes/save_view", domain: "notes", command: "save_view" },
  { method: "notes/delete_view", domain: "notes", command: "delete_view" },
  { method: "notes/query_database", domain: "notes", command: "query_database" },
  { method: "notes/set_active_page", domain: "notes", command: "set_active_page" },
  { method: "notes/list_page_comments", domain: "notes", command: "list_page_comments" },
  { method: "notes/add_page_comment", domain: "notes", command: "add_page_comment" },
  { method: "notes/resolve_page_comment", domain: "notes", command: "resolve_page_comment" },
  { method: "notes/dispatch_comment_to_agent", domain: "notes", command: "dispatch_comment_to_agent" },
  { method: "notes/decide_comment_dispatch", domain: "notes", command: "decide_comment_dispatch" },
  { method: "artifacts/publish_artifact", domain: "artifacts", command: "publish_artifact" },
  { method: "artifacts/share_artifact", domain: "artifacts", command: "share_artifact" },
  { method: "artifacts/unpublish_artifact", domain: "artifacts", command: "unpublish_artifact" },
  { method: "artifacts/delete_artifact", domain: "artifacts", command: "delete_artifact" },
  { method: "artifacts/get_artifact", domain: "artifacts", command: "get_artifact" },
  { method: "artifacts/list_artifacts", domain: "artifacts", command: "list_artifacts" },
  { method: "artifacts/list_artifact_versions", domain: "artifacts", command: "list_artifact_versions" },
  { method: "artifacts/name_artifact_version", domain: "artifacts", command: "name_artifact_version" },
  { method: "artifacts/delete_artifact_version", domain: "artifacts", command: "delete_artifact_version" },
  { method: "artifacts/restore_artifact_version", domain: "artifacts", command: "restore_artifact_version" },
  { method: "artifacts/reset_artifact_link", domain: "artifacts", command: "reset_artifact_link" },
  { method: "artifacts/put_artifact_og_image", domain: "artifacts", command: "put_artifact_og_image" },
  { method: "artifacts/revoke_artifact_invite", domain: "artifacts", command: "revoke_artifact_invite" },
  { method: "artifacts/decide_artifact_access_request", domain: "artifacts", command: "decide_artifact_access_request" },
  { method: "artifacts/open_artifact_link", domain: "artifacts", command: "open_artifact_link" },
  { method: "artifacts/duplicate_artifact", domain: "artifacts", command: "duplicate_artifact" },
  { method: "artifacts/read_artifact", domain: "artifacts", command: "read_artifact" },
  { method: "artifacts/read_artifact_image", domain: "artifacts", command: "read_artifact_image" },
  { method: "artifacts/sync_shared_page", domain: "artifacts", command: "sync_shared_page" },
  { method: "artifacts/pin_shared_page", domain: "artifacts", command: "pin_shared_page" },
  { method: "artifacts/remove_shared_page", domain: "artifacts", command: "remove_shared_page" },
  { method: "artifacts/copy_shared_page", domain: "artifacts", command: "copy_shared_page" },
  { method: "artifacts/get_agent_artifact_change", domain: "artifacts", command: "get_agent_artifact_change" },
  { method: "artifacts/decide_agent_artifact_change", domain: "artifacts", command: "decide_agent_artifact_change" },
  { method: "artifacts/get_artifact_storage", domain: "artifacts", command: "get_artifact_storage" },
  { method: "artifacts/set_artifact_storage", domain: "artifacts", command: "set_artifact_storage" },
  { method: "artifacts/delete_artifact_storage", domain: "artifacts", command: "delete_artifact_storage" },
  { method: "artifacts/list_artifact_storage", domain: "artifacts", command: "list_artifact_storage" },
  { method: "artifacts/get_artifact_app_connection", domain: "artifacts", command: "get_artifact_app_connection" },
  { method: "artifacts/approve_artifact_app_connection", domain: "artifacts", command: "approve_artifact_app_connection" },
  { method: "artifacts/call_artifact_app_tool", domain: "artifacts", command: "call_artifact_app_tool" },
  { method: "usage/summary", domain: "usage", command: "summary" },
  { method: "usage/list_price_overrides", domain: "usage", command: "list_price_overrides" },
  { method: "usage/set_price_override", domain: "usage", command: "set_price_override" },
  { method: "usage/clear_price_override", domain: "usage", command: "clear_price_override" },
  { method: "usage/refresh_rates", domain: "usage", command: "refresh_rates" },
  { method: "usage/list_history_sources", domain: "usage", command: "list_history_sources" },
  { method: "usage/scan_history", domain: "usage", command: "scan_history" },
  { method: "usage/insights", domain: "usage", command: "insights" },
  { method: "usage/run_org_insight", domain: "usage", command: "run_org_insight" },
  { method: "usage/list_org_insights", domain: "usage", command: "list_org_insights" },
  { method: "usage/draft_org_playbook", domain: "usage", command: "draft_org_playbook" },
  { method: "usage/record_presence", domain: "usage", command: "record_presence" },
  { method: "usage/screen_time", domain: "usage", command: "screen_time" },
  { method: "meter/get_meter_snapshot", domain: "meter", command: "get_meter_snapshot" },
  { method: "meter/refresh_meter", domain: "meter", command: "refresh_meter" },
  { method: "usage/save_opencode_usage_session", domain: "usage", command: "save_opencode_usage_session" },
  { method: "usage/get_provider_usage_overviews", domain: "usage", command: "get_provider_usage_overviews" },
  { method: "usage/refresh_provider_usage_overviews", domain: "usage", command: "refresh_provider_usage_overviews" },
  { method: "usage/refresh_provider_usage_overviews_interactive", domain: "usage", command: "refresh_provider_usage_overviews_interactive" },
  { method: "usage/redeem_provider_usage_reset", domain: "usage", command: "redeem_provider_usage_reset" },
  { method: "usage/get_usage_overview", domain: "usage", command: "get_usage_overview" },
  { method: "usage/refresh_usage_overview", domain: "usage", command: "refresh_usage_overview" },
  { method: "menu_bar/get_menu_bar_settings", domain: "menu_bar", command: "get_menu_bar_settings" },
  { method: "menu_bar/save_menu_bar_settings", domain: "menu_bar", command: "save_menu_bar_settings" },
  { method: "routing/get_router_preferences", domain: "routing", command: "get_router_preferences" },
  { method: "routing/update_router_preferences", domain: "routing", command: "update_router_preferences" },
  { method: "routing/rollback_routing_policy", domain: "routing", command: "rollback_routing_policy" },
  { method: "routing/get_routing_evaluations", domain: "routing", command: "get_routing_evaluations" },
  { method: "routing/get_evaluation_settings", domain: "routing", command: "get_evaluation_settings" },
  { method: "routing/update_evaluation_settings", domain: "routing", command: "update_evaluation_settings" },
  { method: "models/get_model_setup", domain: "models", command: "get_model_setup" },
  { method: "models/recommended_model_profiles", domain: "models", command: "recommended_model_profiles" },
  { method: "models/save_model_profiles", domain: "models", command: "save_model_profiles" },
  { method: "models/reset_model_profiles", domain: "models", command: "reset_model_profiles" },
  { method: "models/get_suggestion_settings", domain: "models", command: "get_suggestion_settings" },
  { method: "models/save_suggestion_settings", domain: "models", command: "save_suggestion_settings" },
  { method: "models/suggest_completion", domain: "models", command: "suggest_completion" },
  { method: "everywhere/get_everywhere_settings", domain: "everywhere", command: "get_everywhere_settings" },
  { method: "everywhere/save_everywhere_settings", domain: "everywhere", command: "save_everywhere_settings" },
  { method: "everywhere/everywhere_complete", domain: "everywhere", command: "everywhere_complete" },
  { method: "everywhere/everywhere_ask", domain: "everywhere", command: "everywhere_ask" },
  { method: "everywhere/record_everywhere_activity", domain: "everywhere", command: "record_everywhere_activity" },
  { method: "everywhere/record_everywhere_assist", domain: "everywhere", command: "record_everywhere_assist" },
  { method: "everywhere/list_everywhere_sessions", domain: "everywhere", command: "list_everywhere_sessions" },
  { method: "everywhere/delete_everywhere_history", domain: "everywhere", command: "delete_everywhere_history" },
  { method: "everywhere/get_everywhere_overview", domain: "everywhere", command: "get_everywhere_overview" },
  { method: "everywhere/list_everywhere_connectors", domain: "everywhere", command: "list_everywhere_connectors" },
  { method: "account/account_status", domain: "account", command: "account_status" },
  { method: "account/begin_account_sign_in", domain: "account", command: "begin_account_sign_in" },
  { method: "account/cancel_account_sign_in", domain: "account", command: "cancel_account_sign_in" },
  { method: "account/sign_out_account", domain: "account", command: "sign_out_account" },
  { method: "account/telemetry_status", domain: "account", command: "telemetry_status" },
  { method: "sync/sync_status", domain: "sync", command: "sync_status" },
  { method: "sync/set_sync_collection", domain: "sync", command: "set_sync_collection" },
  { method: "sync/run_sync_now", domain: "sync", command: "run_sync_now" },
  { method: "sync/acknowledge_managed_notice", domain: "sync", command: "acknowledge_managed_notice" },
  { method: "sync/acknowledge_telemetry_notice", domain: "sync", command: "acknowledge_telemetry_notice" },
  { method: "sync/list_sync_devices", domain: "sync", command: "list_sync_devices" },
  { method: "sync/revoke_sync_device", domain: "sync", command: "revoke_sync_device" },
  { method: "sync/delete_cloud_data", domain: "sync", command: "delete_cloud_data" },
  { method: "sync/list_cloud_owners", domain: "sync", command: "list_cloud_owners" },
  { method: "sync/leave_cloud_owner", domain: "sync", command: "leave_cloud_owner" },
  { method: "sync/share_taste_rule", domain: "sync", command: "share_taste_rule" },
  { method: "sync/propose_playbook", domain: "sync", command: "propose_playbook" },
  { method: "sync/list_my_playbooks", domain: "sync", command: "list_my_playbooks" },
  { method: "sync/list_playbook_drafts", domain: "sync", command: "list_playbook_drafts" },
  { method: "sync/resolve_playbook_draft", domain: "sync", command: "resolve_playbook_draft" },
  { method: "companion/list_companions", domain: "companion", command: "list_companions" },
  { method: "companion/begin_companion_pairing", domain: "companion", command: "begin_companion_pairing" },
  { method: "companion/remove_companion", domain: "companion", command: "remove_companion" },
  { method: "companion/save_companion_settings", domain: "companion", command: "save_companion_settings" },
  { method: "companion/send_companion_test", domain: "companion", command: "send_companion_test" },
  { method: "phone/phone_link_status", domain: "phone", command: "phone_link_status" },
  { method: "phone/save_phone_link_settings", domain: "phone", command: "save_phone_link_settings" },
  { method: "phone/create_phone_offer", domain: "phone", command: "create_phone_offer" },
  { method: "phone/cancel_phone_offer", domain: "phone", command: "cancel_phone_offer" },
  { method: "phone/rename_phone_device", domain: "phone", command: "rename_phone_device" },
  { method: "phone/revoke_phone_device", domain: "phone", command: "revoke_phone_device" },
  { method: "phone/reset_phone_link", domain: "phone", command: "reset_phone_link" },
  { method: "config/get_config_state", domain: "config", command: "get_config_state" },
  { method: "config/save_harness_config", domain: "config", command: "save_harness_config" },
  { method: "config/reset_harness_config", domain: "config", command: "reset_harness_config" },
  { method: "config/refresh_opencode_catalog", domain: "config", command: "refresh_opencode_catalog" },
  { method: "config/set_opencode_provider_api_key", domain: "config", command: "set_opencode_provider_api_key" },
  { method: "config/remove_opencode_provider_auth", domain: "config", command: "remove_opencode_provider_auth" },
  { method: "config/set_account_api_key", domain: "config", command: "set_account_api_key" },
  { method: "config/get_shared_capabilities", domain: "config", command: "get_shared_capabilities" },
  { method: "config/adopt_shared_capability", domain: "config", command: "adopt_shared_capability" },
  { method: "config/save_agent_config", domain: "config", command: "save_agent_config" },
  { method: "config/delete_agent_config", domain: "config", command: "delete_agent_config" },
  { method: "config/set_default_agent", domain: "config", command: "set_default_agent" },
  { method: "config/reset_all_config", domain: "config", command: "reset_all_config" },
  { method: "config/save_permission_policy", domain: "config", command: "save_permission_policy" },
  { method: "config/get_prompt_stack", domain: "config", command: "get_prompt_stack" },
  { method: "config/save_prompt_section", domain: "config", command: "save_prompt_section" },
  { method: "config/reset_prompt_section", domain: "config", command: "reset_prompt_section" },
  { method: "config/restore_prompt_revision", domain: "config", command: "restore_prompt_revision" },
  { method: "config/preview_compiled_prompt", domain: "config", command: "preview_compiled_prompt" },
  { method: "learning/get_learning_state", domain: "learning", command: "get_learning_state" },
  { method: "learning/run_learning", domain: "learning", command: "run_learning" },
  { method: "learning/cancel_learning_run", domain: "learning", command: "cancel_learning_run" },
  { method: "learning/update_learning_schedule", domain: "learning", command: "update_learning_schedule" },
  { method: "learning/register_learning_trigger", domain: "learning", command: "register_learning_trigger" },
  { method: "learning/get_learning_trigger_instructions", domain: "learning", command: "get_learning_trigger_instructions" },
  { method: "learning/enable_learning_trigger", domain: "learning", command: "enable_learning_trigger" },
  { method: "learning/approve_learning_run", domain: "learning", command: "approve_learning_run" },
  { method: "browser/browser_bridge_state", domain: "browser", command: "browser_bridge_state" },
  { method: "browser/browser_frame", domain: "browser", command: "browser_frame" },
  { method: "browser/install_browser_native_host", domain: "browser", command: "install_browser_native_host" },
  { method: "browser/browser_action", domain: "browser", command: "browser_action" },
  { method: "browser/set_browser_permission", domain: "browser", command: "set_browser_permission" },
  { method: "browser/resolve_browser_approval", domain: "browser", command: "resolve_browser_approval" },
  { method: "browser/takeover_browser", domain: "browser", command: "takeover_browser" },
  { method: "browser/detach_browser", domain: "browser", command: "detach_browser" },
  { method: "browser/route_browser", domain: "browser", command: "route_browser" },
  { method: "browser/browser_skills", domain: "browser", command: "browser_skills" },
  { method: "browser/configure_remote_browser", domain: "browser", command: "configure_remote_browser" },
  { method: "browser/start_remote_browser", domain: "browser", command: "start_remote_browser" },
  { method: "clones/request_clone", domain: "clones", command: "request_clone" },
  { method: "clones/clone_state", domain: "clones", command: "clone_state" },
  { method: "clones/takeover_clone", domain: "clones", command: "takeover_clone" },
  { method: "clones/hand_back_clone", domain: "clones", command: "hand_back_clone" },
  { method: "clones/destroy_clone", domain: "clones", command: "destroy_clone" },
  { method: "clones/resolve_clone_request", domain: "clones", command: "resolve_clone_request" },
  { method: "clones/clone_input", domain: "clones", command: "clone_input" },
  { method: "clones/read_clone_settings", domain: "clones", command: "read_clone_settings" },
  { method: "clones/write_clone_settings", domain: "clones", command: "write_clone_settings" },
  { method: "clones/clone_requests", domain: "clones", command: "clone_requests" },
  { method: "keys/list_api_keys", domain: "keys", command: "list_api_keys" },
  { method: "keys/save_api_key", domain: "keys", command: "save_api_key" },
  { method: "keys/forget_api_key", domain: "keys", command: "forget_api_key" },
  { method: "agents/list_managed_agents", domain: "agents", command: "list_managed_agents" },
  { method: "agents/inspect_managed_agent", domain: "agents", command: "inspect_managed_agent" },
  { method: "agents/install_managed_agent", domain: "agents", command: "install_managed_agent" },
  { method: "agents/repair_managed_agent", domain: "agents", command: "repair_managed_agent" },
  { method: "agents/uninstall_managed_agent", domain: "agents", command: "uninstall_managed_agent" },
  { method: "agents/acp_registry", domain: "agents", command: "acp_registry" },
  { method: "agents/refresh_acp_registry", domain: "agents", command: "refresh_acp_registry" },
  { method: "agents/install_acp_agent", domain: "agents", command: "install_acp_agent" },
  { method: "agents/uninstall_acp_agent", domain: "agents", command: "uninstall_acp_agent" },
  { method: "agents/authenticate_acp_agent", domain: "agents", command: "authenticate_acp_agent" },
  { method: "marketplace/marketplace_catalog", domain: "marketplace", command: "marketplace_catalog" },
  { method: "marketplace/marketplace_app_auth_states", domain: "marketplace", command: "marketplace_app_auth_states" },
  { method: "marketplace/marketplace_action", domain: "marketplace", command: "marketplace_action" },
  { method: "work/get_work_board", domain: "work", command: "get_work_board" },
  { method: "work/task_action", domain: "work", command: "task_action" },
  { method: "work/task_pin", domain: "work", command: "task_pin" },
  { method: "work/task_prepare_session", domain: "work", command: "task_prepare_session" },
  { method: "work/task_open_evidence", domain: "work", command: "task_open_evidence" },
  { method: "work/read_settings", domain: "work", command: "read_settings" },
  { method: "work/write_settings", domain: "work", command: "write_settings" },
  { method: "work/briefing_options", domain: "work", command: "briefing_options" },
  { method: "work/run_briefing", domain: "work", command: "run_briefing" },
  { method: "work/cancel_briefing", domain: "work", command: "cancel_briefing" },
  { method: "skills/skill_catalog", domain: "skills", command: "skill_catalog" },
  { method: "skills/skill_suggestions", domain: "skills", command: "skill_suggestions" },
  { method: "skills/preview_skill_change", domain: "skills", command: "preview_skill_change" },
  { method: "skills/execute_skill_change", domain: "skills", command: "execute_skill_change" },
  { method: "automations/automation_catalog", domain: "automations", command: "automation_catalog" },
  { method: "automations/save_automation", domain: "automations", command: "save_automation" },
  { method: "automations/execute_automation_action", domain: "automations", command: "execute_automation_action" },
  { method: "workflows/list_workflows", domain: "workflows", command: "list_workflows" },
  { method: "workflows/get_workflow", domain: "workflows", command: "get_workflow" },
  { method: "workflows/save_workflow", domain: "workflows", command: "save_workflow" },
  { method: "workflows/approve_workflow", domain: "workflows", command: "approve_workflow" },
  { method: "workflows/delete_workflow", domain: "workflows", command: "delete_workflow" },
  { method: "workflows/set_workflow_enabled", domain: "workflows", command: "set_workflow_enabled" },
  { method: "workflows/share_workflow", domain: "workflows", command: "share_workflow" },
  { method: "workflows/copy_workflow_to_personal", domain: "workflows", command: "copy_workflow_to_personal" },
  { method: "workflows/revoke_always_allow", domain: "workflows", command: "revoke_always_allow" },
  { method: "workflows/workflow_options", domain: "workflows", command: "workflow_options" },
  { method: "workflows/run_workflow", domain: "workflows", command: "run_workflow" },
  { method: "workflows/cancel_workflow_run", domain: "workflows", command: "cancel_workflow_run" },
  { method: "workflows/list_workflow_runs", domain: "workflows", command: "list_workflow_runs" },
  { method: "workflows/read_workflow_settings", domain: "workflows", command: "read_workflow_settings" },
  { method: "workflows/write_workflow_settings", domain: "workflows", command: "write_workflow_settings" },
  { method: "workflows/always_allow_tool", domain: "workflows", command: "always_allow_tool" },
  { method: "workflows/draft_workflow_from_text", domain: "workflows", command: "draft_workflow_from_text" },
  { method: "workflows/draft_workflow_from_session", domain: "workflows", command: "draft_workflow_from_session" },
  { method: "workflows/draft_workflow_from_import", domain: "workflows", command: "draft_workflow_from_import" },
  { method: "workflows/mark_workflow_runs_read", domain: "workflows", command: "mark_workflow_runs_read" },
  { method: "workflows/preview_workflow_trigger", domain: "workflows", command: "preview_workflow_trigger" },
  { method: "workflows/list_workflow_templates", domain: "workflows", command: "list_workflow_templates" },
  { method: "workflows/refresh_workflow_connectors", domain: "workflows", command: "refresh_workflow_connectors" },
  { method: "reviews/start_review", domain: "reviews", command: "start_review" },
  { method: "reviews/list_reviews", domain: "reviews", command: "list_reviews" },
  { method: "reviews/review_overview", domain: "reviews", command: "review_overview" },
  { method: "reviews/review_activity", domain: "reviews", command: "review_activity" },
  { method: "reviews/get_review", domain: "reviews", command: "get_review" },
  { method: "reviews/cancel_review", domain: "reviews", command: "cancel_review" },
  { method: "reviews/retry_review", domain: "reviews", command: "retry_review" },
  { method: "reviews/decide_review", domain: "reviews", command: "decide_review" },
  { method: "reviews/post_review", domain: "reviews", command: "post_review" },
  { method: "reviews/get_review_job_settings", domain: "reviews", command: "get_review_job_settings" },
  { method: "reviews/save_review_job_settings", domain: "reviews", command: "save_review_job_settings" },
  { method: "bench/bench_candidates", domain: "bench", command: "bench_candidates" },
  { method: "bench/bench_estimate", domain: "bench", command: "bench_estimate" },
  { method: "bench/start_bench", domain: "bench", command: "start_bench" },
  { method: "bench/cancel_bench", domain: "bench", command: "cancel_bench" },
  { method: "bench/bench_run", domain: "bench", command: "bench_run" },
  { method: "bench/bench_result", domain: "bench", command: "bench_result" },
  { method: "bench/list_bench_runs", domain: "bench", command: "list_bench_runs" },
  { method: "devices/list_devices", domain: "devices", command: "list_devices" },
  { method: "devices/open_device", domain: "devices", command: "open_device" },
  { method: "devices/shut_down_device", domain: "devices", command: "shut_down_device" },
] as const;

export type BridgeNotification =
  | "agent-event"
  | "state-changed"
  | "adapters-changed"
  | "managed-agent-changed"
  | "learning-job-changed"
  | "memory-changed"
  | "session-output"
  | "terminal-frame"
  | "terminal-exited"
  | "terminal-changed"
  | "account-usage"
  | "imports/progress"
  | "voice-transcript"
  | "session-startup"
  | "github/checks_changed"
  | "github/ci_finished"
  | "github/session_prs_changed"
  | "connectors/item_arrived"
  | "connectors/card_ready"
  | "connectors/item_resolved"
  | "connectors/inbox_changed"
  | "notes/page_changed"
  | "notes/pass_progress"
  | "notes/presence_changed"
  | "notes/comments_changed"
  | "artifacts/changed"
  | "attention/changed"
  | "outgoing/changed"
  | "trails/changed"
  | "factory/run_changed"
  | "factory/decision_created"
  | "apps/changed"
  | "sessions/chat_layout_changed"
  | "workspaces/project_layout_changed"
  | "config/app_preferences_changed"
  | "account/changed"
  | "sync/changed"
  | "workflows/changed"
  | "workflows/run_changed"
  | "reviews/job_updated"
  | "reviews/activity"
  | "bench/progress"
  | "stream-lagged";

export const BRIDGE_NOTIFICATIONS = [
  { notification: "agent-event", delivery: "mixed" },
  { notification: "state-changed", delivery: "transient" },
  { notification: "adapters-changed", delivery: "transient" },
  { notification: "managed-agent-changed", delivery: "transient" },
  { notification: "learning-job-changed", delivery: "transient" },
  { notification: "memory-changed", delivery: "transient" },
  { notification: "session-output", delivery: "transient" },
  { notification: "terminal-frame", delivery: "transient" },
  { notification: "terminal-exited", delivery: "transient" },
  { notification: "terminal-changed", delivery: "transient" },
  { notification: "account-usage", delivery: "transient" },
  { notification: "imports/progress", delivery: "transient" },
  { notification: "voice-transcript", delivery: "transient" },
  { notification: "session-startup", delivery: "transient" },
  { notification: "github/checks_changed", delivery: "transient" },
  { notification: "github/ci_finished", delivery: "transient" },
  { notification: "github/session_prs_changed", delivery: "transient" },
  { notification: "connectors/item_arrived", delivery: "transient" },
  { notification: "connectors/card_ready", delivery: "transient" },
  { notification: "connectors/item_resolved", delivery: "transient" },
  { notification: "connectors/inbox_changed", delivery: "transient" },
  { notification: "notes/page_changed", delivery: "transient" },
  { notification: "notes/pass_progress", delivery: "transient" },
  { notification: "notes/presence_changed", delivery: "transient" },
  { notification: "notes/comments_changed", delivery: "transient" },
  { notification: "artifacts/changed", delivery: "transient" },
  { notification: "attention/changed", delivery: "transient" },
  { notification: "outgoing/changed", delivery: "transient" },
  { notification: "trails/changed", delivery: "transient" },
  { notification: "factory/run_changed", delivery: "transient" },
  { notification: "factory/decision_created", delivery: "transient" },
  { notification: "apps/changed", delivery: "transient" },
  { notification: "sessions/chat_layout_changed", delivery: "transient" },
  { notification: "workspaces/project_layout_changed", delivery: "transient" },
  { notification: "config/app_preferences_changed", delivery: "transient" },
  { notification: "account/changed", delivery: "transient" },
  { notification: "sync/changed", delivery: "transient" },
  { notification: "workflows/changed", delivery: "transient" },
  { notification: "workflows/run_changed", delivery: "transient" },
  { notification: "reviews/job_updated", delivery: "transient" },
  { notification: "reviews/activity", delivery: "transient" },
  { notification: "bench/progress", delivery: "transient" },
  { notification: "stream-lagged", delivery: "transient" },
] as const;

export const ERROR_CODES = {
  parse_error: -32700,
  invalid_request: -32600,
  method_not_found: -32601,
  invalid_params: -32602,
  internal_error: -32603,
  invalid: 1000,
  git: 1001,
  database: 1002,
  io: 1003,
  adapter: 1004,
  pty: 1005,
  credential_policy_violation: 1006,
  worktree_missing: 1007,
  incompatible_protocol: 2000,
  unauthorized: 2001,
  cancelled: 2002,
  shutting_down: 2003,
  overloaded: 2004,
  unsupported_platform: 3000,
  integrity_failure: 3001,
  external_not_managed: 3002,
  agent_busy: 3003,
  corrupt_receipt: 3004,
  vendor_prerequisite_missing: 3005,
  uninstall_not_permitted: 3006,
  unknown_agent: 3007,
  artifact_not_available: 3100,
  artifact_stale: 3101,
  artifact_quota_exceeded: 3102,
  artifact_policy_refused: 3103,
  artifact_takedown_active: 3104,
} as const;

export const HIDDEN_SESSION_KINDS = [
  "briefing",
  "suggestion",
  "extraction",
  "outcome_evaluation",
  "consolidation",
  "connector",
  "chat_search",
  "workflow",
  "workflow_draft",
] as const;

export interface BridgeMethodParams {
  "health/health": undefined;
  "health/refresh_model_catalogs": undefined;
  "health/prepare_agent_setup": PrepareAgentSetupParams;
  "health/install_codex_update": undefined;
  "state/get_state": undefined;
  "state/get_app_state": undefined;
  "state/get_app_state_delta": GetAppStateDeltaParams;
  "projects/add_project": AddProjectParams;
  "imports/discover_external_import": DiscoverExternalImportParams;
  "imports/preview_external_import": PreviewExternalImportParams;
  "imports/commit_external_import": CommitExternalImportParams;
  "imports/detect_import_sources": undefined;
  "imports/start_import": StartImportParams;
  "imports/import_status": undefined;
  "imports/import_continuation": ImportContinuationParams;
  "imports/continue_imported_chat": ContinueImportedChatParams;
  "github/github_status": GithubStatusParams;
  "github/github_prs": GithubPrsParams;
  "github/github_pr": GithubPrParams;
  "github/github_checks": GithubChecksParams;
  "github/github_issues": GithubIssuesParams;
  "github/github_issue": GithubIssueParams;
  "github/github_repository": GithubRepositoryParams;
  "github/github_merge_config": GithubMergeConfigParams;
  "github/github_media": GithubMediaParams;
  "github/github_prepare_act": GithubPrepareActParams;
  "github/github_act": GithubActParams;
  "github/github_prepare_open_pull_request": GithubPrepareOpenPullRequestParams;
  "github/github_open_pull_request": GithubOpenPullRequestParams;
  "github/github_review": GithubReviewParams;
  "github/github_checkout": GithubCheckoutParams;
  "github/github_connect": GithubConnectParams;
  "github/github_session_prs": GithubSessionPrsParams;
  "github/github_sidebar_prs": GithubSidebarPrsParams;
  "github/github_attach_pr": GithubAttachPrParams;
  "connectors/connector_list": ConnectorListParams;
  "connectors/connector_inbox": ConnectorInboxParams;
  "connectors/connector_act": ConnectorActParams;
  "connectors/connector_dismiss": ConnectorDismissParams;
  "connectors/connector_set_settings": ConnectorSetSettingsParams;
  "connectors/connector_refresh": ConnectorRefreshParams;
  "workspaces/create_workspace": CreateWorkspaceParams;
  "workspaces/connect_workspace_folder": ConnectWorkspaceFolderParams;
  "workspaces/clone_workspace_repo": CloneWorkspaceRepoParams;
  "workspaces/search_github_repos": SearchGithubReposParams;
  "workspaces/locate_workspace_folders": LocateWorkspaceFoldersParams;
  "workspaces/list_workspace_files": ListWorkspaceFilesParams;
  "workspaces/list_workspace_tree": ListWorkspaceTreeParams;
  "workspaces/read_workspace_file": ReadWorkspaceFileParams;
  "workspaces/write_workspace_file": WriteWorkspaceFileParams;
  "workspaces/refresh_workspace": RefreshWorkspaceParams;
  "workspaces/refresh_workspace_stats": RefreshWorkspaceStatsParams;
  "workspaces/list_workspace_branches": ListWorkspaceBranchesParams;
  "workspaces/checkout_workspace_branch": CheckoutWorkspaceBranchParams;
  "workspaces/archive_workspace": ArchiveWorkspaceParams;
  "workspaces/archive_project": ArchiveProjectParams;
  "workspaces/unarchive_project": UnarchiveProjectParams;
  "workspaces/list_archived_projects": undefined;
  "workspaces/get_project_layout": undefined;
  "workspaces/create_project_group": CreateProjectGroupParams;
  "workspaces/update_project_group": UpdateProjectGroupParams;
  "workspaces/delete_project_group": DeleteProjectGroupParams;
  "workspaces/arrange_projects": ArrangeProjectsParams;
  "workspaces/set_project_collapsed": SetProjectCollapsedParams;
  "workspaces/workspace_changes": WorkspaceChangesParams;
  "workspaces/workspace_source_control": WorkspaceSourceControlParams;
  "workspaces/workspace_file_diff": WorkspaceFileDiffParams;
  "workspaces/session_changes": SessionChangesParams;
  "workspaces/commit_session_changes": CommitSessionChangesParams;
  "workspaces/prepare_push_session_branch": PreparePushSessionBranchParams;
  "workspaces/push_session_branch": PushSessionBranchParams;
  "sessions/get_session": GetSessionParams;
  "sessions/list_sessions": ListSessionsParams;
  "sessions/get_session_forest": GetSessionForestParams;
  "sessions/get_session_forest_digest": GetSessionForestDigestParams;
  "sessions/get_earlier_entries": GetEarlierEntriesParams;
  "sessions/get_context_breakdown": GetContextBreakdownParams;
  "sessions/get_context_breakdown_digest": GetContextBreakdownDigestParams;
  "sessions/get_context_windows": GetContextWindowsParams;
  "sessions/replay_session_events": ReplaySessionEventsParams;
  "sessions/activate_session_entry": ActivateSessionEntryParams;
  "sessions/create_chat": CreateChatParams;
  "sessions/create_chat_id": CreateChatIdParams;
  "sessions/create_aside_chat": CreateAsideChatParams;
  "sessions/fork_session": ForkSessionParams;
  "sessions/resolve_reference": ResolveReferenceParams;
  "sessions/create_workspace_session": CreateWorkspaceSessionParams;
  "sessions/start_session": StartSessionParams;
  "sessions/start_chat": StartChatParams;
  "sessions/start_chat_session": StartChatSessionParams;
  "sessions/update_chat_model": UpdateChatModelParams;
  "sessions/carry_session_handoff": CarrySessionHandoffParams;
  "sessions/prepare_turn": PrepareTurnParams;
  "sessions/record_client_latency": RecordClientLatencyParams;
  "sessions/send_turn": SendTurnParams;
  "sessions/submit_input": SubmitInputParams;
  "sessions/approve_auto_plan": ApproveAutoPlanParams;
  "sessions/revise_auto_plan": ReviseAutoPlanParams;
  "sessions/cancel_auto_run": CancelAutoRunParams;
  "sessions/dispatch_agent_shortcut": DispatchAgentShortcutParams;
  "sessions/compact_session": CompactSessionParams;
  "sessions/search_session_entries": SearchSessionEntriesParams;
  "sessions/search_chats": SearchChatsParams;
  "sessions/export_session_transcript": ExportSessionTranscriptParams;
  "sessions/interrupt_turn": InterruptTurnParams;
  "sessions/retry_worker_task": RetryWorkerTaskParams;
  "sessions/refresh_account_usage": undefined;
  "sessions/stop_session": StopSessionParams;
  "voice/voice_capabilities": VoiceCapabilitiesParams;
  "voice/voice_start": VoiceStartParams;
  "voice/voice_append": VoiceAppendParams;
  "voice/voice_stop": VoiceStopParams;
  "voice/voice_cancel": VoiceCancelParams;
  "voice/voice_local_status": undefined;
  "voice/voice_local_setup": VoiceLocalSetupParams;
  "voice/voice_local_remove": VoiceLocalRemoveParams;
  "voice/voice_local_prewarm": undefined;
  "voice/voice_config_get": undefined;
  "voice/voice_config_set": VoiceConfigSetParams;
  "voice/voice_cloud_key_set": VoiceCloudKeySetParams;
  "memory/save_memory_record": SaveMemoryRecordParams;
  "memory/list_memory_records": ListMemoryRecordsParams;
  "memory/delete_memory_record": DeleteMemoryRecordParams;
  "memory/get_memory_capabilities": undefined;
  "memory/supersede_memory_record": SupersedeMemoryRecordParams;
  "memory/approve_memory_record": ApproveMemoryRecordParams;
  "memory/reject_memory_record": RejectMemoryRecordParams;
  "memory/review_memory_records": ReviewMemoryRecordsParams;
  "memory/get_extraction_settings": undefined;
  "memory/update_extraction_settings": UpdateExtractionSettingsParams;
  "memory/get_memory_injection": undefined;
  "memory/set_memory_injection": SetMemoryInjectionParams;
  "memory/get_packet_audit": GetPacketAuditParams;
  "memory/get_recall_stats": undefined;
  "memory/get_activity_log": undefined;
  "memory/get_insights": GetInsightsParams;
  "memory/list_memory_records_as_of": ListMemoryRecordsAsOfParams;
  "memory/get_consolidation_settings": undefined;
  "memory/update_consolidation_settings": UpdateConsolidationSettingsParams;
  "memory/get_memory_model": undefined;
  "memory/set_memory_model": SetMemoryModelParams;
  "memory/get_retention_settings": undefined;
  "memory/set_retention_settings": SetRetentionSettingsParams;
  "memory/restore_memory_record": RestoreMemoryRecordParams;
  "memory/start_dream": undefined;
  "memory/get_dream_report": GetDreamReportParams;
  "memory/undo_dream_operation": UndoDreamOperationParams;
  "memory/undo_dream": UndoDreamParams;
  "memory/get_cleanup_suggestions": undefined;
  "memory/clean_up": CleanUpParams;
  "memory/get_topics": undefined;
  "taste/list_taste_rules": ListTasteRulesParams;
  "taste/get_taste_evidence": GetTasteEvidenceParams;
  "taste/add_taste_rule": AddTasteRuleParams;
  "taste/set_taste_rule_state": SetTasteRuleStateParams;
  "taste/export_taste_rules": ExportTasteRulesParams;
  "taste/import_taste_rules": ImportTasteRulesParams;
  "taste/list_permission_suggestions": undefined;
  "taste/dismiss_permission_suggestion": DismissPermissionSuggestionParams;
  "approvals/resolve_approval": ResolveApprovalParams;
  "approvals/resolve_question": ResolveQuestionParams;
  "attention/list_attention": ListAttentionParams;
  "attention/mark_attention_seen": MarkAttentionSeenParams;
  "attention/mark_attention_unread": MarkAttentionUnreadParams;
  "attention/unread_summary": undefined;
  "attention/report_presence": ReportPresenceParams;
  "attention/post": PostParams;
  "sessions/wait": WaitParams;
  "sessions/deliver_queued_input": DeliverQueuedInputParams;
  "auth/start_provider_login": StartProviderLoginParams;
  "auth/cancel_provider_login": CancelProviderLoginParams;
  "terminal/open_terminal": OpenTerminalParams;
  "terminal/write_terminal": WriteTerminalParams;
  "terminal/resize_terminal": ResizeTerminalParams;
  "terminal/close_terminal": CloseTerminalParams;
  "terminal/list_terminals": ListTerminalsParams;
  "terminal/create_terminal": CreateTerminalParams;
  "terminal/get_terminal_snapshot": GetTerminalSnapshotParams;
  "terminal/get_terminal_workspace": GetTerminalWorkspaceParams;
  "terminal/save_terminal_workspace": SaveTerminalWorkspaceParams;
  "terminal/rename_terminal": RenameTerminalParams;
  "terminal/list_terminal_history": ListTerminalHistoryParams;
  "terminal/reopen_terminal": ReopenTerminalParams;
  "terminal/delete_terminal_history": DeleteTerminalHistoryParams;
  "terminal/search_terminal_history": SearchTerminalHistoryParams;
  "slash/list_slash_commands": ListSlashCommandsParams;
  "slash/resolve_slash_command": ResolveSlashCommandParams;
  "completion/create_completion_plan": CreateCompletionPlanParams;
  "completion/record_completion_check": RecordCompletionCheckParams;
  "completion/reverify_superseded": ReverifySupersededParams;
  "completion/waive_completion": WaiveCompletionParams;
  "completion/register_verifier_manifest": RegisterVerifierManifestParams;
  "completion/verifier_candidates": VerifierCandidatesParams;
  "worktrees/workspace_base_divergence": WorkspaceBaseDivergenceParams;
  "worktrees/session_checkout_divergence": SessionCheckoutDivergenceParams;
  "worktrees/refresh_workspace_base": RefreshWorkspaceBaseParams;
  "worktrees/pending_worker_adoptions": PendingWorkerAdoptionsParams;
  "worktrees/adopt_worker_worktree": AdoptWorkerWorktreeParams;
  "worktrees/discard_worker_worktree": DiscardWorkerWorktreeParams;
  "worktrees/list_worktrees": undefined;
  "worktrees/worktree_usage": undefined;
  "worktrees/reclaim_worktree": ReclaimWorktreeParams;
  "worktrees/sweep_worktrees": undefined;
  "storage/storage_overview": undefined;
  "storage/scan_directory": ScanDirectoryParams;
  "storage/delete_paths": DeletePathsParams;
  "storage/empty_trash": undefined;
  "apps/list_apps": undefined;
  "apps/set_app_pinned": SetAppPinnedParams;
  "apps/set_app_enabled": SetAppEnabledParams;
  "apps/list_personal_apps": undefined;
  "apps/get_personal_app": GetPersonalAppParams;
  "apps/get_personal_app_draft": GetPersonalAppDraftParams;
  "apps/preview_personal_app_tool": PreviewPersonalAppToolParams;
  "apps/get_personal_app_open": GetPersonalAppOpenParams;
  "apps/call_personal_app_tool": CallPersonalAppToolParams;
  "apps/lock_personal_app": LockPersonalAppParams;
  "apps/delete_personal_app": DeletePersonalAppParams;
  "apps/open_personal_app_surface": OpenPersonalAppSurfaceParams;
  "apps/open_page_app_block": OpenPageAppBlockParams;
  "apps/close_personal_app_surface": ClosePersonalAppSurfaceParams;
  "trails/list_trails": ListTrailsParams;
  "trails/read_trail": ReadTrailParams;
  "trails/create_trail": CreateTrailParams;
  "trails/update_trail": UpdateTrailParams;
  "trails/add_trail_member": AddTrailMemberParams;
  "trails/remove_trail_member": RemoveTrailMemberParams;
  "trails/preview_trail_brief": PreviewTrailBriefParams;
  "trails/carry_trail_brief": CarryTrailBriefParams;
  "trails/list_trail_candidates": ListTrailCandidatesParams;
  "factory/initiative_create": InitiativeCreateParams;
  "factory/initiative_list": InitiativeListParams;
  "factory/initiative_get": InitiativeGetParams;
  "factory/run_start": RunStartParams;
  "factory/run_get": RunGetParams;
  "factory/run_list": RunListParams;
  "factory/run_pause": RunPauseParams;
  "factory/run_resume": RunResumeParams;
  "factory/run_stop": RunStopParams;
  "factory/blueprint_approve": BlueprintApproveParams;
  "factory/decision_resolve": DecisionResolveParams;
  "factory/sandbox_preflight": SandboxPreflightParams;
  "outgoing/list_outgoing": ListOutgoingParams;
  "outgoing/update_outgoing": UpdateOutgoingParams;
  "outgoing/copy_outgoing": CopyOutgoingParams;
  "outgoing/send_outgoing": SendOutgoingParams;
  "outgoing/discard_outgoing": DiscardOutgoingParams;
  "outgoing/read_outgoing_attachment": ReadOutgoingAttachmentParams;
  "notes/list_notes": ListNotesParams;
  "notes/read_page": ReadPageParams;
  "notes/export_page": ExportPageParams;
  "notes/capture_note": CaptureNoteParams;
  "notes/create_page": CreatePageParams;
  "notes/edit_page": EditPageParams;
  "notes/update_note": UpdateNoteParams;
  "notes/delete_note": DeleteNoteParams;
  "notes/structure_note": StructureNoteParams;
  "notes/extract_tasks": ExtractTasksParams;
  "notes/split_item": SplitItemParams;
  "notes/page_history": PageHistoryParams;
  "notes/read_version": ReadVersionParams;
  "notes/restore_version": RestoreVersionParams;
  "notes/put_asset_part": PutAssetPartParams;
  "notes/finish_asset": FinishAssetParams;
  "notes/read_asset": ReadAssetParams;
  "notes/get_notes_settings": undefined;
  "notes/save_notes_settings": SaveNotesSettingsParams;
  "notes/create_database": CreateDatabaseParams;
  "notes/update_schema": UpdateSchemaParams;
  "notes/save_view": SaveViewParams;
  "notes/delete_view": DeleteViewParams;
  "notes/query_database": QueryDatabaseParams;
  "notes/set_active_page": SetActivePageParams;
  "notes/list_page_comments": ListPageCommentsParams;
  "notes/add_page_comment": AddPageCommentParams;
  "notes/resolve_page_comment": ResolvePageCommentParams;
  "notes/dispatch_comment_to_agent": DispatchCommentToAgentParams;
  "notes/decide_comment_dispatch": DecideCommentDispatchParams;
  "artifacts/publish_artifact": PublishArtifactParams;
  "artifacts/share_artifact": ShareArtifactParams;
  "artifacts/unpublish_artifact": UnpublishArtifactParams;
  "artifacts/delete_artifact": DeleteArtifactParams;
  "artifacts/get_artifact": GetArtifactParams;
  "artifacts/list_artifacts": ListArtifactsParams;
  "artifacts/list_artifact_versions": ListArtifactVersionsParams;
  "artifacts/name_artifact_version": NameArtifactVersionParams;
  "artifacts/delete_artifact_version": DeleteArtifactVersionParams;
  "artifacts/restore_artifact_version": RestoreArtifactVersionParams;
  "artifacts/reset_artifact_link": ResetArtifactLinkParams;
  "artifacts/put_artifact_og_image": PutArtifactOgImageParams;
  "artifacts/revoke_artifact_invite": RevokeArtifactInviteParams;
  "artifacts/decide_artifact_access_request": DecideArtifactAccessRequestParams;
  "artifacts/open_artifact_link": OpenArtifactLinkParams;
  "artifacts/duplicate_artifact": DuplicateArtifactParams;
  "artifacts/read_artifact": ReadArtifactParams;
  "artifacts/read_artifact_image": ReadArtifactImageParams;
  "artifacts/sync_shared_page": SyncSharedPageParams;
  "artifacts/pin_shared_page": PinSharedPageParams;
  "artifacts/remove_shared_page": RemoveSharedPageParams;
  "artifacts/copy_shared_page": CopySharedPageParams;
  "artifacts/get_agent_artifact_change": GetAgentArtifactChangeParams;
  "artifacts/decide_agent_artifact_change": DecideAgentArtifactChangeParams;
  "artifacts/get_artifact_storage": GetArtifactStorageParams;
  "artifacts/set_artifact_storage": SetArtifactStorageParams;
  "artifacts/delete_artifact_storage": DeleteArtifactStorageParams;
  "artifacts/list_artifact_storage": ListArtifactStorageParams;
  "artifacts/get_artifact_app_connection": GetArtifactAppConnectionParams;
  "artifacts/approve_artifact_app_connection": ApproveArtifactAppConnectionParams;
  "artifacts/call_artifact_app_tool": CallArtifactAppToolParams;
  "sessions/archive_chat": ArchiveChatParams;
  "sessions/get_chat_layout": undefined;
  "sessions/arrange_chats": ArrangeChatsParams;
  "sessions/run_shell_command": RunShellCommandParams;
  "sessions/stop_shell_command": StopShellCommandParams;
  "sessions/stop_background_task": StopBackgroundTaskParams;
  "config/get_worker_settings": GetWorkerSettingsParams;
  "config/save_worker_settings": SaveWorkerSettingsParams;
  "config/get_chat_defaults": GetChatDefaultsParams;
  "config/save_chat_defaults": SaveChatDefaultsParams;
  "account/account_status": undefined;
  "account/begin_account_sign_in": undefined;
  "account/cancel_account_sign_in": undefined;
  "account/sign_out_account": undefined;
  "account/telemetry_status": undefined;
  "sync/sync_status": undefined;
  "sync/set_sync_collection": SetSyncCollectionParams;
  "sync/run_sync_now": undefined;
  "sync/acknowledge_managed_notice": undefined;
  "sync/acknowledge_telemetry_notice": undefined;
  "sync/list_sync_devices": undefined;
  "sync/revoke_sync_device": RevokeSyncDeviceParams;
  "sync/delete_cloud_data": undefined;
  "sync/list_cloud_owners": undefined;
  "sync/leave_cloud_owner": LeaveCloudOwnerParams;
  "sync/share_taste_rule": ShareTasteRuleParams;
  "sync/propose_playbook": ProposePlaybookParams;
  "sync/list_my_playbooks": ListMyPlaybooksParams;
  "sync/list_playbook_drafts": undefined;
  "sync/resolve_playbook_draft": ResolvePlaybookDraftParams;
  "companion/list_companions": undefined;
  "companion/begin_companion_pairing": undefined;
  "companion/remove_companion": RemoveCompanionParams;
  "companion/save_companion_settings": SaveCompanionSettingsParams;
  "companion/send_companion_test": undefined;
  "phone/phone_link_status": undefined;
  "phone/save_phone_link_settings": SavePhoneLinkSettingsParams;
  "phone/create_phone_offer": undefined;
  "phone/cancel_phone_offer": CancelPhoneOfferParams;
  "phone/rename_phone_device": RenamePhoneDeviceParams;
  "phone/revoke_phone_device": RevokePhoneDeviceParams;
  "phone/reset_phone_link": undefined;
  "config/get_app_preferences": undefined;
  "config/save_app_preferences": SaveAppPreferencesParams;
  "sessions/resolve_chat_settings": ResolveChatSettingsParams;
  "sessions/create_configured_chat": CreateConfiguredChatParams;
  "sessions/create_configured_chat_session": CreateConfiguredChatSessionParams;
  "sessions/get_chat_settings": GetChatSettingsParams;
  "sessions/update_chat_options": UpdateChatOptionsParams;
  "sessions/get_chat_tools": GetChatToolsParams;
  "sessions/prewarm_chat": PrewarmChatParams;
  "sessions/cancel_chat_prewarm": CancelChatPrewarmParams;
  "sessions/update_chat_tools": UpdateChatToolsParams;
  "config/get_reviewer_settings": undefined;
  "config/save_reviewer_settings": SaveReviewerSettingsParams;
  "config/get_attribution_settings": undefined;
  "config/save_attribution_settings": SaveAttributionSettingsParams;
  "config/get_delegation_notify_settings": GetDelegationNotifySettingsParams;
  "config/save_delegation_notify_settings": SaveDelegationNotifySettingsParams;
  "config/get_early_compaction_settings": GetEarlyCompactionSettingsParams;
  "config/save_early_compaction_settings": SaveEarlyCompactionSettingsParams;
  "config/get_chat_search_settings": undefined;
  "config/get_limit_recovery_settings": undefined;
  "config/save_limit_recovery_settings": SaveLimitRecoverySettingsParams;
  "sessions/limit_recovery_status": LimitRecoveryStatusParams;
  "sessions/cancel_limit_recovery": CancelLimitRecoveryParams;
  "sessions/resume_limit_recovery": ResumeLimitRecoveryParams;
  "config/save_chat_search_settings": SaveChatSearchSettingsParams;
  "sessions/list_archived_chats": ListArchivedChatsParams;
  "sessions/unarchive_chat": UnarchiveChatParams;
  "usage/summary": SummaryParams;
  "usage/list_price_overrides": undefined;
  "usage/set_price_override": SetPriceOverrideParams;
  "usage/clear_price_override": ClearPriceOverrideParams;
  "usage/refresh_rates": undefined;
  "usage/list_history_sources": undefined;
  "usage/scan_history": ScanHistoryParams;
  "usage/insights": InsightsParams;
  "usage/run_org_insight": RunOrgInsightParams;
  "usage/list_org_insights": ListOrgInsightsParams;
  "usage/draft_org_playbook": DraftOrgPlaybookParams;
  "usage/record_presence": RecordPresenceParams;
  "usage/screen_time": ScreenTimeParams;
  "meter/get_meter_snapshot": undefined;
  "meter/refresh_meter": undefined;
  "usage/save_opencode_usage_session": SaveOpencodeUsageSessionParams;
  "usage/get_provider_usage_overviews": undefined;
  "usage/refresh_provider_usage_overviews": undefined;
  "usage/refresh_provider_usage_overviews_interactive": undefined;
  "usage/redeem_provider_usage_reset": RedeemProviderUsageResetParams;
  "usage/get_usage_overview": undefined;
  "usage/refresh_usage_overview": undefined;
  "menu_bar/get_menu_bar_settings": undefined;
  "menu_bar/save_menu_bar_settings": SaveMenuBarSettingsParams;
  "routing/get_router_preferences": GetRouterPreferencesParams;
  "routing/update_router_preferences": UpdateRouterPreferencesParams;
  "routing/rollback_routing_policy": RollbackRoutingPolicyParams;
  "routing/get_routing_evaluations": GetRoutingEvaluationsParams;
  "routing/get_evaluation_settings": GetEvaluationSettingsParams;
  "routing/update_evaluation_settings": UpdateEvaluationSettingsParams;
  "models/get_model_setup": undefined;
  "models/recommended_model_profiles": undefined;
  "models/save_model_profiles": SaveModelProfilesParams;
  "models/reset_model_profiles": undefined;
  "models/get_suggestion_settings": undefined;
  "models/save_suggestion_settings": SaveSuggestionSettingsParams;
  "models/suggest_completion": SuggestCompletionParams;
  "everywhere/get_everywhere_settings": undefined;
  "everywhere/save_everywhere_settings": SaveEverywhereSettingsParams;
  "everywhere/everywhere_complete": EverywhereCompleteParams;
  "everywhere/everywhere_ask": EverywhereAskParams;
  "everywhere/record_everywhere_activity": RecordEverywhereActivityParams;
  "everywhere/record_everywhere_assist": RecordEverywhereAssistParams;
  "everywhere/list_everywhere_sessions": ListEverywhereSessionsParams;
  "everywhere/delete_everywhere_history": DeleteEverywhereHistoryParams;
  "everywhere/get_everywhere_overview": undefined;
  "everywhere/list_everywhere_connectors": ListEverywhereConnectorsParams;
  "config/get_config_state": undefined;
  "config/save_harness_config": SaveHarnessConfigParams;
  "config/reset_harness_config": ResetHarnessConfigParams;
  "config/refresh_opencode_catalog": RefreshOpencodeCatalogParams;
  "config/set_opencode_provider_api_key": SetOpencodeProviderApiKeyParams;
  "config/remove_opencode_provider_auth": RemoveOpencodeProviderAuthParams;
  "config/set_account_api_key": SetAccountApiKeyParams;
  "config/get_shared_capabilities": GetSharedCapabilitiesParams;
  "config/adopt_shared_capability": AdoptSharedCapabilityParams;
  "config/save_agent_config": SaveAgentConfigParams;
  "config/delete_agent_config": DeleteAgentConfigParams;
  "config/set_default_agent": SetDefaultAgentParams;
  "config/save_permission_policy": SavePermissionPolicyParams;
  "config/reset_all_config": undefined;
  "config/get_prompt_stack": GetPromptStackParams;
  "config/save_prompt_section": SavePromptSectionParams;
  "config/reset_prompt_section": ResetPromptSectionParams;
  "config/restore_prompt_revision": RestorePromptRevisionParams;
  "config/preview_compiled_prompt": PreviewCompiledPromptParams;
  "learning/get_learning_state": GetLearningStateParams;
  "learning/run_learning": RunLearningParams;
  "learning/cancel_learning_run": CancelLearningRunParams;
  "learning/update_learning_schedule": UpdateLearningScheduleParams;
  "learning/register_learning_trigger": RegisterLearningTriggerParams;
  "learning/get_learning_trigger_instructions": GetLearningTriggerInstructionsParams;
  "learning/enable_learning_trigger": EnableLearningTriggerParams;
  "learning/approve_learning_run": ApproveLearningRunParams;
  "browser/browser_bridge_state": undefined;
  "browser/browser_frame": BrowserFrameParams;
  "browser/install_browser_native_host": undefined;
  "browser/browser_action": BrowserActionParams;
  "browser/set_browser_permission": SetBrowserPermissionParams;
  "browser/resolve_browser_approval": ResolveBrowserApprovalParams;
  "browser/takeover_browser": undefined;
  "browser/detach_browser": undefined;
  "browser/route_browser": RouteBrowserParams;
  "browser/browser_skills": undefined;
  "browser/configure_remote_browser": ConfigureRemoteBrowserParams;
  "browser/start_remote_browser": StartRemoteBrowserParams;
  "clones/request_clone": RequestCloneParams;
  "clones/clone_state": CloneStateParams;
  "clones/takeover_clone": TakeoverCloneParams;
  "clones/hand_back_clone": HandBackCloneParams;
  "clones/destroy_clone": DestroyCloneParams;
  "clones/resolve_clone_request": ResolveCloneRequestParams;
  "clones/clone_input": CloneInputParams;
  "clones/read_clone_settings": undefined;
  "clones/write_clone_settings": WriteCloneSettingsParams;
  "clones/clone_requests": undefined;
  "keys/list_api_keys": undefined;
  "keys/save_api_key": SaveApiKeyParams;
  "keys/forget_api_key": ForgetApiKeyParams;
  "agents/list_managed_agents": undefined;
  "agents/inspect_managed_agent": InspectManagedAgentParams;
  "agents/install_managed_agent": InstallManagedAgentParams;
  "agents/repair_managed_agent": RepairManagedAgentParams;
  "agents/uninstall_managed_agent": UninstallManagedAgentParams;
  "agents/acp_registry": undefined;
  "agents/refresh_acp_registry": undefined;
  "agents/install_acp_agent": InstallAcpAgentParams;
  "agents/uninstall_acp_agent": UninstallAcpAgentParams;
  "agents/authenticate_acp_agent": AuthenticateAcpAgentParams;
  "marketplace/marketplace_catalog": undefined;
  "marketplace/marketplace_app_auth_states": undefined;
  "marketplace/marketplace_action": MarketplaceActionParams;
  "work/get_work_board": undefined;
  "work/task_action": TaskActionParams;
  "work/task_pin": TaskPinParams;
  "work/task_prepare_session": TaskPrepareSessionParams;
  "work/task_open_evidence": TaskOpenEvidenceParams;
  "work/read_settings": undefined;
  "work/write_settings": WriteSettingsParams;
  "work/briefing_options": undefined;
  "work/run_briefing": RunBriefingParams;
  "work/cancel_briefing": undefined;
  "skills/skill_catalog": undefined;
  "skills/skill_suggestions": SkillSuggestionsParams;
  "skills/preview_skill_change": PreviewSkillChangeParams;
  "skills/execute_skill_change": ExecuteSkillChangeParams;
  "automations/automation_catalog": undefined;
  "automations/save_automation": SaveAutomationParams;
  "automations/execute_automation_action": ExecuteAutomationActionParams;
  "workflows/list_workflows": undefined;
  "workflows/get_workflow": GetWorkflowParams;
  "workflows/save_workflow": SaveWorkflowParams;
  "workflows/approve_workflow": ApproveWorkflowParams;
  "workflows/delete_workflow": DeleteWorkflowParams;
  "workflows/set_workflow_enabled": SetWorkflowEnabledParams;
  "workflows/share_workflow": ShareWorkflowParams;
  "workflows/copy_workflow_to_personal": CopyWorkflowToPersonalParams;
  "workflows/revoke_always_allow": RevokeAlwaysAllowParams;
  "workflows/workflow_options": undefined;
  "workflows/run_workflow": RunWorkflowParams;
  "workflows/cancel_workflow_run": CancelWorkflowRunParams;
  "workflows/list_workflow_runs": ListWorkflowRunsParams;
  "workflows/read_workflow_settings": undefined;
  "workflows/write_workflow_settings": WriteWorkflowSettingsParams;
  "workflows/always_allow_tool": AlwaysAllowToolParams;
  "workflows/draft_workflow_from_text": DraftWorkflowFromTextParams;
  "workflows/draft_workflow_from_session": DraftWorkflowFromSessionParams;
  "workflows/draft_workflow_from_import": DraftWorkflowFromImportParams;
  "workflows/mark_workflow_runs_read": MarkWorkflowRunsReadParams;
  "workflows/preview_workflow_trigger": PreviewWorkflowTriggerParams;
  "workflows/list_workflow_templates": undefined;
  "workflows/refresh_workflow_connectors": undefined;
  "reviews/start_review": StartReviewParams;
  "reviews/list_reviews": ListReviewsParams;
  "reviews/review_overview": ReviewOverviewParams;
  "reviews/review_activity": ReviewActivityParams;
  "reviews/get_review": GetReviewParams;
  "reviews/cancel_review": CancelReviewParams;
  "reviews/retry_review": RetryReviewParams;
  "reviews/decide_review": DecideReviewParams;
  "reviews/post_review": PostReviewParams;
  "reviews/get_review_job_settings": undefined;
  "reviews/save_review_job_settings": SaveReviewJobSettingsParams;
  "bench/bench_candidates": BenchCandidatesParams;
  "bench/bench_estimate": BenchEstimateParams;
  "bench/start_bench": StartBenchParams;
  "bench/cancel_bench": CancelBenchParams;
  "bench/bench_run": BenchRunParams;
  "bench/bench_result": BenchResultParams;
  "bench/list_bench_runs": ListBenchRunsParams;
  "devices/list_devices": undefined;
  "devices/open_device": OpenDeviceParams;
  "devices/shut_down_device": ShutDownDeviceParams;
}

export interface BridgeMethodResults {
  "health/health": HealthResult;
  "health/refresh_model_catalogs": HealthResult;
  "health/prepare_agent_setup": AdapterDescriptor;
  "health/install_codex_update": UnitResult;
  "state/get_state": BridgeState;
  "state/get_app_state": BridgeState;
  "state/get_app_state_delta": AppStateDelta;
  "projects/add_project": BridgeState;
  "imports/discover_external_import": ExternalImportDiscovery;
  "imports/preview_external_import": ExternalImportPreview;
  "imports/commit_external_import": ExternalImportCommit;
  "imports/detect_import_sources": ImportSourcesDetection;
  "imports/start_import": ImportJob;
  "imports/import_status": ImportJobStatus;
  "imports/import_continuation": ImportContinuation;
  "imports/continue_imported_chat": ContinuedImportedChat;
  "github/github_status": GithubStatusResult;
  "github/github_prs": GithubPullRequestsResult;
  "github/github_pr": GithubPullRequestResult;
  "github/github_checks": GithubChecksResult;
  "github/github_issues": GithubIssuesResult;
  "github/github_issue": GithubIssueResult;
  "github/github_repository": GithubRepositoryResult;
  "github/github_merge_config": GithubMergeConfigResult;
  "github/github_media": GithubMediaResult;
  "github/github_prepare_act": GithubPrepareActResult;
  "github/github_act": GithubActResult;
  "github/github_prepare_open_pull_request": GithubPrepareOpenPullRequestResult;
  "github/github_open_pull_request": GithubOpenPullRequestResult;
  "github/github_review": GithubReviewResult;
  "github/github_checkout": GithubCheckoutResult;
  "github/github_connect": GithubConnectResult;
  "github/github_session_prs": GithubSessionPrsResult;
  "github/github_sidebar_prs": GithubSidebarPrsResult;
  "github/github_attach_pr": GithubAttachPrResult;
  "connectors/connector_list": ConnectorListResult;
  "connectors/connector_inbox": ConnectorInboxResult;
  "connectors/connector_act": ConnectorActResult;
  "connectors/connector_dismiss": ConnectorDismissResult;
  "connectors/connector_refresh": ConnectorRefreshResult;
  "connectors/connector_set_settings": ConnectorSetSettingsResult;
  "workspaces/create_workspace": BridgeState;
  "workspaces/connect_workspace_folder": BridgeState;
  "workspaces/clone_workspace_repo": BridgeState;
  "workspaces/search_github_repos": SearchGithubReposResult;
  "workspaces/locate_workspace_folders": LocateWorkspaceFoldersResult;
  "workspaces/list_workspace_files": ListWorkspaceFilesResult;
  "workspaces/list_workspace_tree": ListWorkspaceTreeResult;
  "workspaces/read_workspace_file": ReadWorkspaceFileResult;
  "workspaces/write_workspace_file": WriteWorkspaceFileResult;
  "workspaces/refresh_workspace": BridgeState;
  "workspaces/refresh_workspace_stats": RefreshWorkspaceStatsResult;
  "workspaces/list_workspace_branches": ListWorkspaceBranchesResult;
  "workspaces/checkout_workspace_branch": BridgeState;
  "workspaces/archive_workspace": BridgeState;
  "workspaces/archive_project": ArchiveProjectResult;
  "workspaces/unarchive_project": UnarchiveProjectResult;
  "workspaces/list_archived_projects": ArchivedProjectsResult;
  "workspaces/get_project_layout": ProjectLayout;
  "workspaces/create_project_group": CreateProjectGroupResult;
  "workspaces/update_project_group": ProjectLayout;
  "workspaces/delete_project_group": ProjectLayout;
  "workspaces/arrange_projects": ProjectLayout;
  "workspaces/set_project_collapsed": ProjectLayout;
  "workspaces/workspace_changes": WorkspaceChangesResult;
  "workspaces/workspace_source_control": WorkspaceSourceControlResult;
  "workspaces/workspace_file_diff": WorkspaceFileDiffResult;
  "workspaces/session_changes": SessionChangesResult;
  "workspaces/commit_session_changes": CommitSessionChangesResult;
  "workspaces/prepare_push_session_branch": PreparePushSessionBranchResult;
  "workspaces/push_session_branch": PushSessionBranchResult;
  "sessions/get_session": GetSessionResult;
  "sessions/list_sessions": ListSessionsResult;
  "sessions/get_session_forest": SessionForestSnapshot;
  "sessions/get_session_forest_digest": SessionForestDigestResult;
  "sessions/get_earlier_entries": GetEarlierEntriesResult;
  "sessions/get_context_breakdown": ContextBreakdownResult;
  "sessions/get_context_breakdown_digest": ContextBreakdownDigestResult;
  "sessions/get_context_windows": ContextWindowsResult;
  "sessions/replay_session_events": ReplaySessionEventsResult;
  "sessions/activate_session_entry": SessionForestSnapshot;
  "sessions/create_chat": BridgeState;
  "sessions/create_chat_id": CreateChatIdResult;
  "sessions/create_aside_chat": CreateAsideChatResult;
  "sessions/fork_session": ForkSessionResult;
  "sessions/resolve_reference": ResolveReferenceResult;
  "sessions/create_workspace_session": BridgeState;
  "sessions/start_session": BridgeState;
  "sessions/start_chat": BridgeState;
  "sessions/start_chat_session": StartChatSessionResult;
  "sessions/update_chat_model": BridgeState;
  "sessions/carry_session_handoff": CarrySessionHandoffResult;
  "sessions/prepare_turn": SanitizedTurn;
  "sessions/record_client_latency": UnitResult;
  "sessions/send_turn": UnitResult;
  "sessions/submit_input": SubmitInputResult;
  "sessions/approve_auto_plan": AutoRunActionResult;
  "sessions/revise_auto_plan": AutoRunActionResult;
  "sessions/cancel_auto_run": AutoRunActionResult;
  "sessions/dispatch_agent_shortcut": DispatchAgentShortcutResult;
  "sessions/compact_session": UnitResult;
  "sessions/search_session_entries": SearchSessionEntriesResult;
  "sessions/search_chats": SearchChatsResult;
  "sessions/export_session_transcript": ExportSessionTranscriptResult;
  "sessions/interrupt_turn": UnitResult;
  "sessions/retry_worker_task": UnitResult;
  "sessions/refresh_account_usage": UnitResult;
  "sessions/stop_session": BridgeState;
  "voice/voice_capabilities": VoiceCapabilitiesResult;
  "voice/voice_start": VoiceStartResult;
  "voice/voice_append": UnitResult;
  "voice/voice_stop": UnitResult;
  "voice/voice_cancel": UnitResult;
  "voice/voice_local_status": VoiceLocalStatusResult;
  "voice/voice_local_setup": VoiceLocalStatusResult;
  "voice/voice_local_remove": VoiceLocalStatusResult;
  "voice/voice_local_prewarm": UnitResult;
  "voice/voice_config_get": VoiceConfigResult;
  "voice/voice_config_set": VoiceConfigResult;
  "voice/voice_cloud_key_set": VoiceConfigResult;
  "sessions/archive_chat": ArchiveChatResult;
  "sessions/get_chat_layout": ChatLayout;
  "sessions/arrange_chats": ChatLayout;
  "sessions/run_shell_command": RunShellCommandResult;
  "sessions/stop_shell_command": StopShellCommandResult;
  "sessions/stop_background_task": StopBackgroundTaskResult;
  "config/get_worker_settings": WorkerSettings;
  "config/save_worker_settings": WorkerSettings;
  "config/get_chat_defaults": ChatDefaultsView;
  "config/save_chat_defaults": ChatDefaultsView;
  "config/get_app_preferences": AppPreferences;
  "config/save_app_preferences": AppPreferences;
  "sessions/resolve_chat_settings": ResolvedChatSettings;
  "sessions/create_configured_chat": ConfiguredChatResult;
  "sessions/create_configured_chat_session": ConfiguredChatSessionResult;
  "sessions/get_chat_settings": ChatSessionSettings;
  "sessions/update_chat_options": ChatSessionSettings;
  "sessions/get_chat_tools": GetChatToolsResult;
  "sessions/prewarm_chat": PrewarmChatResult;
  "sessions/cancel_chat_prewarm": CancelChatPrewarmResult;
  "sessions/update_chat_tools": UpdateChatToolsResult;
  "config/get_reviewer_settings": ReviewerSettingsResult;
  "config/save_reviewer_settings": ReviewerSettingsResult;
  "config/get_attribution_settings": AttributionSettings;
  "config/save_attribution_settings": AttributionSettings;
  "config/get_delegation_notify_settings": DelegationNotifySettingsView;
  "config/save_delegation_notify_settings": DelegationNotifySettingsView;
  "config/get_early_compaction_settings": EarlyCompactionSettingsView;
  "config/save_early_compaction_settings": EarlyCompactionSettingsView;
  "config/get_chat_search_settings": ChatSearchSettings;
  "config/save_chat_search_settings": ChatSearchSettings;
  "config/get_limit_recovery_settings": LimitRecoverySettings;
  "config/save_limit_recovery_settings": LimitRecoverySettings;
  "sessions/limit_recovery_status": LimitRecoveryStatus;
  "sessions/cancel_limit_recovery": LimitRecoveryStatus;
  "sessions/resume_limit_recovery": LimitRecoveryStatus;
  "sessions/list_archived_chats": ArchivedChatsResult;
  "sessions/unarchive_chat": UnitResult;
  "memory/save_memory_record": MemoryRecord;
  "memory/list_memory_records": ListMemoryRecordsResult;
  "memory/delete_memory_record": MemoryRecord;
  "memory/get_memory_capabilities": MemoryCapabilities;
  "memory/supersede_memory_record": MemoryRecord;
  "memory/approve_memory_record": MemoryRecord;
  "memory/reject_memory_record": MemoryRecord;
  "memory/review_memory_records": ReviewMemoryRecordsResult;
  "memory/get_extraction_settings": MemoryExtractionSettings;
  "memory/update_extraction_settings": MemoryExtractionSettings;
  "memory/get_memory_injection": MemoryInjectionSettings;
  "memory/set_memory_injection": MemoryInjectionSettings;
  "memory/get_packet_audit": MemoryPacketAudit;
  "memory/get_recall_stats": MemoryRecallStats;
  "memory/get_activity_log": MemoryActivityLog;
  "memory/get_insights": MemoryInsightsResult;
  "memory/list_memory_records_as_of": ListMemoryRecordsResult;
  "memory/get_consolidation_settings": MemoryConsolidationSettings;
  "memory/update_consolidation_settings": MemoryConsolidationSettings;
  "memory/get_memory_model": MemoryModelSettings;
  "memory/set_memory_model": MemoryModelSettings;
  "memory/get_retention_settings": MemoryRetentionSettings;
  "memory/set_retention_settings": MemoryRetentionSettings;
  "memory/restore_memory_record": MemoryRecord;
  "memory/start_dream": MemoryDreamStarted;
  "memory/get_dream_report": MemoryDreamReport;
  "memory/undo_dream_operation": MemoryDreamUndoResult;
  "memory/undo_dream": MemoryDreamUndoResult;
  "memory/get_cleanup_suggestions": MemoryCleanupSuggestions;
  "memory/clean_up": MemoryCleanUpResult;
  "memory/get_topics": MemoryTopics;
  "taste/list_taste_rules": ListTasteRulesResult;
  "taste/get_taste_evidence": TasteEvidence;
  "taste/add_taste_rule": MemoryRecord;
  "taste/set_taste_rule_state": MemoryRecord;
  "taste/export_taste_rules": ExportTasteRulesResult;
  "taste/import_taste_rules": ImportTasteRulesResult;
  "taste/list_permission_suggestions": PermissionSuggestionList;
  "taste/dismiss_permission_suggestion": PermissionSuggestionList;
  "approvals/resolve_approval": InteractionResolutionResult;
  "approvals/resolve_question": InteractionResolutionResult;
  "attention/list_attention": ListAttentionResult;
  "attention/mark_attention_seen": MarkAttentionSeenResult;
  "attention/mark_attention_unread": MarkAttentionUnreadResult;
  "attention/unread_summary": UnreadSummary;
  "attention/report_presence": ReportPresenceResult;
  "attention/post": PostResult;
  "sessions/wait": WaitResult;
  "sessions/deliver_queued_input": DeliverQueuedInputResult;
  "auth/start_provider_login": StartProviderLoginResult;
  "auth/cancel_provider_login": UnitResult;
  "terminal/open_terminal": UnitResult;
  "terminal/write_terminal": UnitResult;
  "terminal/resize_terminal": UnitResult;
  "terminal/close_terminal": UnitResult;
  "terminal/list_terminals": ListTerminalsResult;
  "terminal/create_terminal": TerminalRecord;
  "terminal/get_terminal_snapshot": TerminalSnapshot;
  "terminal/get_terminal_workspace": TerminalWorkspace;
  "terminal/save_terminal_workspace": UnitResult;
  "terminal/rename_terminal": TerminalRecord;
  "terminal/list_terminal_history": ListTerminalHistoryResult;
  "terminal/reopen_terminal": TerminalRecord;
  "terminal/delete_terminal_history": UnitResult;
  "terminal/search_terminal_history": SearchTerminalHistoryResult;
  "slash/list_slash_commands": SlashCommandsResult;
  "slash/resolve_slash_command": SlashCommandResolveResult;
  "completion/create_completion_plan": CompletionSummary;
  "completion/record_completion_check": CompletionSummary;
  "completion/reverify_superseded": CompletionSummary;
  "completion/waive_completion": CompletionSummary;
  "completion/register_verifier_manifest": UnitResult;
  "completion/verifier_candidates": VerifierCandidatesResult;
  "worktrees/workspace_base_divergence": BaseBranchDivergence;
  "worktrees/session_checkout_divergence": BaseBranchDivergence;
  "worktrees/refresh_workspace_base": BaseBranchDivergence;
  "worktrees/pending_worker_adoptions": PendingWorkerAdoptionsResult;
  "worktrees/adopt_worker_worktree": WorkerRepositoryBinding;
  "worktrees/discard_worker_worktree": WorkerRepositoryBinding;
  "worktrees/list_worktrees": WorktreeInventoryResult;
  "worktrees/worktree_usage": WorktreeUsage;
  "worktrees/reclaim_worktree": WorktreeReclaimResult;
  "worktrees/sweep_worktrees": WorktreeSweepResult;
  "storage/storage_overview": DiskOverview;
  "storage/scan_directory": DiskListing;
  "storage/delete_paths": DiskDeleteResult;
  "storage/empty_trash": EmptyTrashResult;
  "apps/list_apps": ListAppsResult;
  "apps/set_app_pinned": ListAppsResult;
  "apps/set_app_enabled": ListAppsResult;
  "apps/list_personal_apps": ListPersonalAppsResult;
  "apps/get_personal_app": PersonalApp;
  "apps/get_personal_app_draft": PersonalAppDraft;
  "apps/preview_personal_app_tool": Value;
  "apps/get_personal_app_open": PersonalAppOpen;
  "apps/call_personal_app_tool": PersonalAppCallResult;
  "apps/lock_personal_app": LockPersonalAppResult;
  "apps/delete_personal_app": ListPersonalAppsResult;
  "apps/open_personal_app_surface": PersonalAppSurfaceOpen;
  "apps/open_page_app_block": PersonalAppSurfaceOpen;
  "apps/close_personal_app_surface": ClosePersonalAppSurfaceResult;
  "trails/list_trails": ListTrailsResult;
  "trails/read_trail": ReadTrailResult;
  "trails/create_trail": CreateTrailResult;
  "trails/update_trail": UpdateTrailResult;
  "trails/add_trail_member": AddTrailMemberResult;
  "trails/remove_trail_member": RemoveTrailMemberResult;
  "trails/preview_trail_brief": PreviewTrailBriefResult;
  "trails/carry_trail_brief": CarryTrailBriefResult;
  "trails/list_trail_candidates": ListTrailCandidatesResult;
  "factory/initiative_create": InitiativeCreateResult;
  "factory/initiative_list": InitiativeListResult;
  "factory/initiative_get": InitiativeGetResult;
  "factory/run_start": FactoryRunResult;
  "factory/run_get": RunGetResult;
  "factory/run_list": RunListResult;
  "factory/run_pause": FactoryRunResult;
  "factory/run_resume": FactoryRunResult;
  "factory/run_stop": FactoryRunResult;
  "factory/blueprint_approve": BlueprintApproveResult;
  "factory/decision_resolve": DecisionResolveResult;
  "factory/sandbox_preflight": SandboxPreflightResult;
  "outgoing/list_outgoing": ListOutgoingResult;
  "outgoing/update_outgoing": UpdateOutgoingResult;
  "outgoing/copy_outgoing": CopyOutgoingResult;
  "outgoing/send_outgoing": SendOutgoingResult;
  "outgoing/discard_outgoing": DiscardOutgoingResult;
  "outgoing/read_outgoing_attachment": ReadOutgoingAttachmentResult;
  "notes/list_notes": NotesList;
  "notes/read_page": NotePage;
  "notes/export_page": NotePageExport;
  "notes/capture_note": Note;
  "notes/create_page": Note;
  "notes/edit_page": NoteEditResult;
  "notes/update_note": Note;
  "notes/delete_note": UnitResult;
  "notes/structure_note": NoteJobQueued;
  "notes/extract_tasks": NoteJobQueued;
  "notes/split_item": Note;
  "notes/page_history": NoteHistory;
  "notes/read_version": NoteVersionPage;
  "notes/restore_version": NoteEditResult;
  "notes/put_asset_part": NoteAssetPart;
  "notes/finish_asset": NoteAsset;
  "notes/read_asset": NoteAssetData;
  "notes/get_notes_settings": NotesSettings;
  "notes/save_notes_settings": NotesSettings;
  "notes/create_database": NotePage;
  "notes/update_schema": NoteDatabase;
  "notes/save_view": NoteDatabaseView;
  "notes/delete_view": UnitResult;
  "notes/query_database": DatabaseQueryResult;
  "notes/set_active_page": ActivePage;
  "notes/list_page_comments": PageComments;
  "notes/add_page_comment": PageComments;
  "notes/resolve_page_comment": PageComments;
  "notes/dispatch_comment_to_agent": PageComments;
  "notes/decide_comment_dispatch": PageComments;
  "artifacts/publish_artifact": PublishArtifactResult;
  "artifacts/share_artifact": Artifact;
  "artifacts/unpublish_artifact": Artifact;
  "artifacts/delete_artifact": UnitResult;
  "artifacts/get_artifact": Artifact;
  "artifacts/list_artifacts": ArtifactList;
  "artifacts/list_artifact_versions": ArtifactVersionList;
  "artifacts/name_artifact_version": ArtifactVersion;
  "artifacts/delete_artifact_version": UnitResult;
  "artifacts/restore_artifact_version": Artifact;
  "artifacts/reset_artifact_link": Artifact;
  "artifacts/put_artifact_og_image": Artifact;
  "artifacts/revoke_artifact_invite": Artifact;
  "artifacts/decide_artifact_access_request": Artifact;
  "artifacts/open_artifact_link": OpenArtifactLinkResult;
  "artifacts/duplicate_artifact": DuplicateArtifactResult;
  "artifacts/read_artifact": ArtifactReading;
  "artifacts/read_artifact_image": ArtifactImage;
  "artifacts/sync_shared_page": SharedPage;
  "artifacts/pin_shared_page": SharedPage;
  "artifacts/remove_shared_page": RemoveSharedPageResult;
  "artifacts/copy_shared_page": CopySharedPageResult;
  "artifacts/get_agent_artifact_change": AgentArtifactChange;
  "artifacts/decide_agent_artifact_change": AgentArtifactChange;
  "artifacts/get_artifact_storage": ArtifactStorageValue;
  "artifacts/set_artifact_storage": ArtifactStorageWritten;
  "artifacts/delete_artifact_storage": ArtifactStorageDeleted;
  "artifacts/list_artifact_storage": ArtifactStorageList;
  "artifacts/get_artifact_app_connection": ArtifactAppConnection;
  "artifacts/approve_artifact_app_connection": ApproveArtifactAppConnectionResult;
  "artifacts/call_artifact_app_tool": PersonalAppCallResult;
  "usage/summary": UsageSummaryResult;
  "usage/list_price_overrides": ListUsagePriceOverridesResult;
  "usage/set_price_override": ListUsagePriceOverridesResult;
  "usage/clear_price_override": ListUsagePriceOverridesResult;
  "usage/refresh_rates": UsagePricingStatus;
  "usage/list_history_sources": ListHistorySourcesResult;
  "usage/scan_history": ScanHistoryResult;
  "usage/insights": UsageInsightsResult;
  "usage/run_org_insight": UsageRunOrgInsightResult;
  "usage/list_org_insights": UsageListOrgInsightsResult;
  "usage/draft_org_playbook": UsageDraftOrgPlaybookResult;
  "usage/record_presence": UsageRecordPresenceResult;
  "usage/screen_time": UsageScreenTimeResult;
  "meter/get_meter_snapshot": MeterRegistry;
  "meter/refresh_meter": UnitResult;
  "usage/save_opencode_usage_session": UnitResult;
  "usage/get_provider_usage_overviews": ProviderUsageOverviews;
  "usage/refresh_provider_usage_overviews": ProviderUsageOverviews;
  "usage/refresh_provider_usage_overviews_interactive": ProviderUsageOverviews;
  "usage/redeem_provider_usage_reset": RedeemProviderUsageResetResult;
  "usage/get_usage_overview": UsageOverviewSnapshot;
  "usage/refresh_usage_overview": UsageOverviewSnapshot;
  "menu_bar/get_menu_bar_settings": MenuBarSettings;
  "menu_bar/save_menu_bar_settings": MenuBarSettings;
  "routing/get_router_preferences": RouterPreferences;
  "routing/update_router_preferences": RouterPreferences;
  "routing/rollback_routing_policy": unknown;
  "routing/get_routing_evaluations": RoutingEvaluationsResult;
  "routing/get_evaluation_settings": RoutingEvaluationSettings;
  "routing/update_evaluation_settings": RoutingEvaluationSettings;
  "models/get_model_setup": unknown;
  "models/recommended_model_profiles": RecommendedModelProfilesResult;
  "models/save_model_profiles": unknown;
  "models/reset_model_profiles": unknown;
  "models/get_suggestion_settings": SuggestionSettingsSnapshot;
  "models/save_suggestion_settings": SuggestionSettingsSnapshot;
  "models/suggest_completion": SuggestCompletionResult;
  "everywhere/get_everywhere_settings": EverywhereSettingsSnapshot;
  "everywhere/save_everywhere_settings": EverywhereSettingsSnapshot;
  "everywhere/everywhere_complete": EverywhereCompleteResult;
  "everywhere/everywhere_ask": EverywhereAskResult;
  "everywhere/record_everywhere_activity": RecordEverywhereActivityResult;
  "everywhere/record_everywhere_assist": UnitResult;
  "everywhere/list_everywhere_sessions": ListEverywhereSessionsResult;
  "everywhere/delete_everywhere_history": DeleteEverywhereHistoryResult;
  "everywhere/get_everywhere_overview": EverywhereOverview;
  "everywhere/list_everywhere_connectors": ListEverywhereConnectorsResult;
  "account/account_status": AccountStatus;
  "account/begin_account_sign_in": BeginAccountSignIn;
  "account/cancel_account_sign_in": AccountStatus;
  "account/sign_out_account": AccountStatus;
  "account/telemetry_status": TeamTelemetryStatus;
  "sync/sync_status": SyncStatus;
  "sync/set_sync_collection": SyncStatus;
  "sync/run_sync_now": SyncStatus;
  "sync/acknowledge_managed_notice": SyncStatus;
  "sync/acknowledge_telemetry_notice": SyncStatus;
  "sync/list_sync_devices": SyncDevices;
  "sync/revoke_sync_device": SyncDevices;
  "sync/delete_cloud_data": SyncStatus;
  "sync/list_cloud_owners": CloudOwners;
  "sync/leave_cloud_owner": CloudOwners;
  "sync/share_taste_rule": ShareTasteRuleResult;
  "sync/propose_playbook": Playbook;
  "sync/list_my_playbooks": MyPlaybooks;
  "sync/list_playbook_drafts": PlaybookDrafts;
  "sync/resolve_playbook_draft": ResolvePlaybookDraftResult;
  "companion/list_companions": CompanionList;
  "companion/begin_companion_pairing": CompanionPairing;
  "companion/remove_companion": CompanionList;
  "companion/save_companion_settings": CompanionSettings;
  "companion/send_companion_test": CompanionTestResult;
  "phone/phone_link_status": PhoneLinkStatus;
  "phone/save_phone_link_settings": PhoneLinkStatus;
  "phone/create_phone_offer": PhoneOffer;
  "phone/cancel_phone_offer": PhoneLinkStatus;
  "phone/rename_phone_device": PhoneLinkStatus;
  "phone/revoke_phone_device": PhoneLinkStatus;
  "phone/reset_phone_link": PhoneLinkStatus;
  "config/get_config_state": ConfigState;
  "config/save_harness_config": ConfigState;
  "config/reset_harness_config": ConfigState;
  "config/refresh_opencode_catalog": unknown;
  "config/set_opencode_provider_api_key": unknown;
  "config/remove_opencode_provider_auth": unknown;
  "config/set_account_api_key": ConfigState;
  "config/get_shared_capabilities": SharedCapabilities;
  "config/adopt_shared_capability": SharedCapabilities;
  "config/save_agent_config": ConfigState;
  "config/delete_agent_config": ConfigState;
  "config/set_default_agent": ConfigState;
  "config/reset_all_config": ConfigState;
  "config/save_permission_policy": ConfigState;
  "config/get_prompt_stack": PromptStackView;
  "config/save_prompt_section": PromptSectionMutationResult;
  "config/reset_prompt_section": PromptSectionMutationResult;
  "config/restore_prompt_revision": PromptSectionMutationResult;
  "config/preview_compiled_prompt": CompiledPromptPreviewResult;
  "learning/get_learning_state": unknown;
  "learning/run_learning": unknown;
  "learning/cancel_learning_run": unknown;
  "learning/update_learning_schedule": LearningSchedule;
  "learning/register_learning_trigger": UnitResult;
  "learning/get_learning_trigger_instructions": LearningTriggerInstructionsResult;
  "learning/enable_learning_trigger": UnitResult;
  "learning/approve_learning_run": unknown;
  "browser/browser_bridge_state": unknown;
  "browser/browser_frame": BrowserFrameResult;
  "browser/install_browser_native_host": InstallBrowserNativeHostResult;
  "browser/browser_action": BrowserActionResult;
  "browser/set_browser_permission": UnitResult;
  "browser/resolve_browser_approval": UnitResult;
  "browser/takeover_browser": UnitResult;
  "browser/detach_browser": DetachBrowserResult;
  "browser/route_browser": BrowserRouteDecision;
  "browser/browser_skills": BrowserSkillsResult;
  "browser/configure_remote_browser": UnitResult;
  "browser/start_remote_browser": unknown;
  "clones/request_clone": CloneStateResult;
  "clones/clone_state": CloneStateResult;
  "clones/takeover_clone": UnitResult;
  "clones/hand_back_clone": UnitResult;
  "clones/destroy_clone": UnitResult;
  "clones/resolve_clone_request": CloneStateResult;
  "clones/clone_input": UnitResult;
  "clones/read_clone_settings": CloneSettingsSnapshot;
  "clones/write_clone_settings": CloneSettingsSnapshot;
  "clones/clone_requests": CloneRequestsResult;
  "keys/list_api_keys": ApiKeysSnapshot;
  "keys/save_api_key": ApiKeysSnapshot;
  "keys/forget_api_key": ApiKeysSnapshot;
  "agents/list_managed_agents": ManagedAgentList;
  "agents/inspect_managed_agent": ManagedAgentInspection;
  "agents/install_managed_agent": ManagedAgentOperationResult;
  "agents/repair_managed_agent": ManagedAgentOperationResult;
  "agents/uninstall_managed_agent": ManagedAgentOperationResult;
  "agents/acp_registry": AcpRegistrySnapshot;
  "agents/refresh_acp_registry": AcpRegistrySnapshot;
  "agents/install_acp_agent": AcpRegistrySnapshot;
  "agents/uninstall_acp_agent": AcpRegistrySnapshot;
  "agents/authenticate_acp_agent": AcpRegistrySnapshot;
  "marketplace/marketplace_catalog": unknown;
  "marketplace/marketplace_app_auth_states": unknown;
  "marketplace/marketplace_action": unknown;
  "work/get_work_board": WorkBoard;
  "work/task_action": UnitResult;
  "work/task_pin": UnitResult;
  "work/task_prepare_session": WorkTaskDraft;
  "work/task_open_evidence": WorkEvidenceTarget;
  "work/read_settings": WorkSettingsSnapshot;
  "work/write_settings": WorkSettingsSnapshot;
  "work/briefing_options": WorkBriefingOptions;
  "work/run_briefing": WorkBriefReceipt;
  "work/cancel_briefing": WorkBriefReceipt;
  "skills/skill_catalog": unknown;
  "skills/skill_suggestions": unknown;
  "skills/preview_skill_change": unknown;
  "skills/execute_skill_change": unknown;
  "automations/automation_catalog": unknown;
  "automations/save_automation": unknown;
  "automations/execute_automation_action": unknown;
  "workflows/list_workflows": WorkflowList;
  "workflows/get_workflow": WorkflowSnapshot;
  "workflows/save_workflow": SaveWorkflowResult;
  "workflows/approve_workflow": WorkflowSnapshot;
  "workflows/delete_workflow": UnitResult;
  "workflows/set_workflow_enabled": WorkflowSnapshot;
  "workflows/share_workflow": ShareWorkflowResult;
  "workflows/copy_workflow_to_personal": SaveWorkflowResult;
  "workflows/revoke_always_allow": WorkflowSnapshot;
  "workflows/workflow_options": WorkflowOptions;
  "workflows/run_workflow": RunWorkflowResult;
  "workflows/cancel_workflow_run": WorkflowRunSnapshot;
  "workflows/list_workflow_runs": WorkflowRunList;
  "workflows/read_workflow_settings": WorkflowSettingsSnapshot;
  "workflows/write_workflow_settings": WorkflowSettingsSnapshot;
  "workflows/always_allow_tool": AlwaysAllowToolResult;
  "workflows/draft_workflow_from_text": WorkflowDraftResult;
  "workflows/draft_workflow_from_session": WorkflowDraftResult;
  "workflows/draft_workflow_from_import": WorkflowImportResult;
  "workflows/mark_workflow_runs_read": UnitResult;
  "workflows/preview_workflow_trigger": WorkflowTriggerPreview;
  "workflows/list_workflow_templates": WorkflowTemplateList;
  "workflows/refresh_workflow_connectors": WorkflowOptions;
  "reviews/start_review": ReviewJobResult;
  "reviews/list_reviews": ReviewJobList;
  "reviews/review_overview": ReviewOverview;
  "reviews/review_activity": ReviewActivityList;
  "reviews/get_review": ReviewJobDetail;
  "reviews/cancel_review": ReviewJobResult;
  "reviews/retry_review": ReviewJobResult;
  "reviews/decide_review": ReviewFindingList;
  "reviews/post_review": ReviewJobResult;
  "reviews/get_review_job_settings": ReviewJobSettings;
  "reviews/save_review_job_settings": ReviewJobSettings;
  "bench/bench_candidates": BenchCandidates;
  "bench/bench_estimate": BenchEstimate;
  "bench/start_bench": BenchRunResult;
  "bench/cancel_bench": BenchRunResult;
  "bench/bench_run": BenchRunDetail;
  "bench/bench_result": BenchResultDetail;
  "bench/list_bench_runs": BenchRunList;
  "devices/list_devices": DeviceList;
  "devices/open_device": DeviceStream;
  "devices/shut_down_device": DeviceShutDown;
}

export interface AccountCapabilities {
  home: string;
  id: string;
  kept: string[];
  label: string;
  layout: SharedCapabilityLayout;
  onlyHere: AccountOnlyCapability[];
  signedInAs?: string | null;
}

export type AccountCapabilityStatus = "adoptable" | "conflict";

export interface AccountOnlyCapability {
  kind: SharedCapabilityKind;
  name: string;
  status: AccountCapabilityStatus;
}

export type AccountState = "signed_out" | "signing_in" | "signed_in";

export interface AccountUser {
  avatarUrl?: string | null;
  email: string;
  id: string;
  name: string;
  organizationId?: string | null;
}

export interface AcpAgentOperation {
  error?: string | null;
  kind: string;
  running: boolean;
}

export interface AcpInstalledAgent {
  checking?: boolean;
  distribution: string;
  installedAt: string;
  problem?: string | null;
  signInMethods: AcpSignInMethod[];
  signedIn?: boolean;
  updateAvailable: boolean;
  version: string;
}

export interface AcpRegistryEntry {
  authors: string[];
  builtIn?: string | null;
  delisted?: boolean;
  description: string;
  distributions: string[];
  icon?: string | null;
  id: string;
  installMethod?: string | null;
  installed?: AcpInstalledAgent | null;
  license: string;
  name: string;
  operation?: AcpAgentOperation | null;
  repository?: string | null;
  version: string;
  website?: string | null;
}

export type AcpSignInKind = "agent" | "terminal" | "env_var";

export interface AcpSignInMethod {
  description?: string | null;
  id: string;
  kind: AcpSignInKind;
  link?: string | null;
  name: string;
  terminal: boolean;
  variables?: string[];
}

export type ActiveTurnInput = "steer" | "queue";

export interface AdapterDescriptor {
  authState: AuthState;
  available: boolean;
  capabilities: string[];
  defaultModel?: string | null;
  id: string;
  label: string;
  modelCatalog?: ModelCatalogDiagnostics;
  models: ModelOption[];
  sandboxModes?: SandboxMode[];
  unavailableKind?: UnavailableKind | null;
  unavailableReason?: string | null;
  version?: string | null;
}

export interface AgentDefinition {
  createdAt?: string;
  description?: string;
  effort: Effort;
  enabled: boolean;
  harness: string;
  id?: string;
  isBuiltIn?: boolean;
  isDefault?: boolean;
  model?: string | null;
  name: string;
  role: string;
  systemPrompt?: string;
  updatedAt?: string;
}

export type AgentShortcutDisposition = "launched" | "queued" | "awaitingApproval";

export interface AppBadge {
  count: number;
}

export interface AppManifest {
  description: string;
  events: string[];
  id: string;
  memory: string[];
  name: string;
  source: AppSource;
  tools: AppTool[];
  version: string;
  views: AppView[];
}

export interface AppPreferenceValues {
  allowDeviceTools?: boolean | null;
  allowOpencodeAppCourier?: boolean | null;
  autoExpandEdits?: boolean | null;
  showThinking?: boolean | null;
  skin?: ThemeSkin | null;
  theme?: ThemePreference | null;
  toolCallsInChat?: ToolCallsInChat | null;
  warmStart?: Record<string, boolean> | null;
}

export type AppSlot = "screen" | "dock" | "card" | "launcher" | "other";

export type AppSource = "builtin" | "community" | "other";

export interface AppSummary {
  badge?: AppBadge | null;
  canDisable: boolean;
  enabled: boolean;
  manifest: AppManifest;
  pinned?: number | null;
}

export interface AppTool {
  asksFirst: boolean;
  name: string;
}

export interface AppView {
  slot: AppSlot;
  title?: string | null;
}

export type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export interface ArchivedChat {
  archivedAt: string;
  harness: string;
  id: string;
  title: string;
  workspaceTitle?: string | null;
}

export interface ArchivedProject {
  archivedAt: string;
  chats: number;
  id: string;
  path?: string | null;
  title: string;
}

export interface Artifact {
  accessRequests?: ArtifactAccessRequest[];
  allowViewerHistory: boolean;
  allowViewerSharedStorage: boolean;
  createdAt: string;
  currentVersion?: string | null;
  currentVersionRoomSeq: number;
  grantEpoch: number;
  grants: ArtifactGrant[];
  id: string;
  inheritedRole?: ArtifactRole | null;
  lastPublishedAt?: string | null;
  links: ArtifactLink;
  orgId?: string | null;
  ownerId: string;
  ownerKind: ArtifactOwnerKind;
  pageId: string;
  pendingInvites: ArtifactEmailInvite[];
  pinnedVersion?: string | null;
  publicLinkRole?: ArtifactPublicLinkRole | null;
  publicLinkSuspended?: boolean;
  shareLatest: boolean;
  sharingPolicy?: ArtifactSharingPolicy | null;
  summary: string;
  takedown?: ArtifactTakedown | null;
  title: string;
  updatedAt: string;
  viewerRole: ArtifactRole;
  visibility: ArtifactVisibility;
}

export type ArtifactAccessDecision = "approve" | "deny";

export interface ArtifactAccessRequest {
  createdAt: string;
  displayName: string;
  email?: string | null;
  id: string;
  note: string;
  personId: string;
  role: ArtifactGrantRole;
}

export type ArtifactAudience = "people" | "team" | "organization" | "public_link";

export type ArtifactChangeReason = "published" | "shared" | "unpublished" | "deleted" | "versions_changed" | "link_reset" | "takedown" | "access_revoked";

export interface ArtifactEmailInvite {
  createdAt: string;
  email: string;
  expiresAt: string;
  id: string;
  inviteUrl?: string | null;
  role: ArtifactGrantRole;
}

export interface ArtifactGrant {
  displayName: string;
  email?: string | null;
  grantedAt: string;
  principalId: string;
  principalKind: ArtifactPrincipalKind;
  role: ArtifactGrantRole;
  suspended?: boolean;
}

export interface ArtifactGrantChange {
  principalId: string;
  principalKind: ArtifactPrincipalKind;
  role: ArtifactGrantRole;
}

export type ArtifactGrantRole = "viewer" | "commenter" | "editor";

export interface ArtifactInviteChange {
  email: string;
  role: ArtifactGrantRole;
}

export interface ArtifactLink {
  appUrl: string;
  embedUrl?: string | null;
  publicUrl?: string | null;
  webUrl: string;
}

export type ArtifactListFilter = "mine" | "shared_with_me" | "page";

export type ArtifactOwnerKind = "person" | "team" | "org";

export type ArtifactPrincipalKind = "person" | "team" | "organization";

export interface ArtifactPrincipalRef {
  principalId: string;
  principalKind: ArtifactPrincipalKind;
}

export type ArtifactPublicLinkRole = "viewer";

export type ArtifactPublicLinkSetting = "off" | "viewer";

export type ArtifactPublishOutcome = "published" | "unchanged" | "skipped_stale";

export type ArtifactPublishing = "on" | "off";

export type ArtifactQuotaResource = "artifacts" | "total_bytes" | "versions_per_artifact" | "asset_bytes" | "pending_uploads" | "storage_keys" | "storage_bytes" | "personal_bytes";

export interface ArtifactReadingImage {
  mime: string;
  sha256: string;
  shortHash: string;
}

export type ArtifactRole = "viewer" | "commenter" | "editor" | "owner";

export interface ArtifactSharingPolicy {
  artifacts: ArtifactPublishing;
  audiences: ArtifactAudience[];
  peopleOutsideOrg: boolean;
}

export interface ArtifactStorageItem {
  key: string;
  rev: number;
  value: string;
}

export interface ArtifactTakedown {
  at: string;
  by: string;
  reason: string;
}

export interface ArtifactVersion {
  actor: string;
  authorPersonId: string;
  createdAt: string;
  hash: string;
  isCurrent: boolean;
  isPinned: boolean;
  name?: string | null;
  ogImageHash?: string | null;
  roomSeq: number;
  sizeBytes: number;
}

export type ArtifactVisibility = "private" | "shared" | "organization" | "public";

export interface AttentionItem {
  approvalEventId?: number | null;
  body?: string | null;
  createdAt: string;
  id: string;
  kind: AttentionKind;
  resolvedAt?: string | null;
  seenAt?: string | null;
  sequence: number;
  sessionId?: string | null;
  severity: AttentionSeverity;
  title: string;
}

export type AttentionKind = "finished" | "failed" | "needsYou" | "escalation" | "posted" | "other";

export type AttentionSeverity = "informational" | "actionable" | "other";

export interface AttributionSettings {
  hideAiAttribution?: boolean;
}

export type AuthState = "signed_in" | "signed_out" | "unknown";

export interface AutoDeliverable {
  id: string;
  inGit: boolean;
  kind: DeliverableKind;
  path?: string | null;
}

export interface AutoEvidenceRequest {
  criterion: string;
  hint?: string | null;
  id: string;
  kinds: EvidenceKind[];
}

export type AutoGoalKind = "code_change" | "new_project" | "ml_model" | "research_document" | "data_analysis" | "other";

export interface AutoGoalSpec {
  deliverables: AutoDeliverable[];
  evidence: AutoEvidenceRequest[];
  goalKind: AutoGoalKind;
  resources: AutoResourceRequest;
}

export interface AutoPlanProposal {
  executionMode: WorkspaceSessionKind;
  goalSpec: AutoGoalSpec;
  planId: string;
  revision: number;
  steps: string[];
  summary: string;
}

export interface AutoResourceRequest {
  cpus: number;
  diskGib: number;
  gpu?: GpuRequest | null;
  maxWallClockSecs: number;
  memoryMib: number;
}

export type AutoRunState = "planning" | "awaiting_plan_approval" | "running" | "verifying" | "completed" | "failed" | "cancelled";

export type AutomationAction = "pause" | "resume" | "runNow" | "delete";

export type AutomationProvider = "claude" | "codex" | "cursor" | "opencode";

export interface BenchEvidence {
  label: string;
  output: string;
  passed?: boolean | null;
  tier: BenchTier;
}

export interface BenchExcludedChat {
  reason: BenchExclusion;
  sessionId: string;
  title: string;
}

export type BenchExclusion = "no_start_state" | "no_outcome" | "reverted" | "abandoned" | "non_git" | "needs_outside_context" | "several_changes";

export type BenchFamily = "feature" | "fix" | "refactor" | "docs" | "tests" | "performance" | "chore" | "other";

export interface BenchModel {
  harness: string;
  model: string;
}

export type BenchOutcomeSource = "pull_request" | "chat_snapshots";

export type BenchPhase = "queued" | "preparing" | "replaying" | "grading" | "done" | "failed";

export interface BenchReport {
  averageWallMs?: number | null;
  correctiveTurns: number;
  costMicrousd: number;
  costPerResolvedMicrousd?: number | null;
  infraErrors: number;
  pending: number;
  resolved: number;
  resolvedByTier: BenchTierCount[];
  successBps?: number | null;
  tasks: number;
  tokensIn: number;
  tokensOut: number;
  unresolved: number;
}

export interface BenchResult {
  correctiveTurns: number;
  costMicrousd: number;
  dirtyDigest?: string | null;
  error?: string | null;
  outsideLookups: number;
  phase: BenchPhase;
  repositoryHead?: string | null;
  task: BenchTask;
  tier?: BenchTier | null;
  tiers: BenchTierResult[];
  tokensIn: number;
  tokensOut: number;
  verdict?: BenchVerdict | null;
  wallMs: number;
}

export interface BenchRun {
  budgetCents: number;
  comparisonKey: string;
  completedAt?: string | null;
  effort?: string | null;
  error?: string | null;
  graderVersion: number;
  harness: string;
  judge?: BenchModel | null;
  model: string;
  report: BenchReport;
  runId: string;
  spentMicrousd: number;
  startedAt: string;
  status: BenchRunStatus;
  taskSetKey: string;
  tiers: BenchTier[];
}

export type BenchRunStatus = "running" | "completed" | "cancelled" | "budget_reached" | "interrupted" | "failed";

export type BenchSpeaker = "person" | "agent" | "tool";

export interface BenchTask {
  acceptedAt?: string | null;
  changedFiles: number;
  family: BenchFamily;
  original?: BenchModel | null;
  originalTokens?: number | null;
  originalTurns: number;
  pullRequest?: number | null;
  sessionId: string;
  source: BenchOutcomeSource;
  startCommit: string;
  taskId: string;
  title: string;
  workspaceId: string;
}

export type BenchTier = "checks" | "hidden_tests" | "reference_review";

export interface BenchTierCount {
  results: number;
  tier: BenchTier;
}

export interface BenchTierResult {
  status: BenchTierStatus;
  summary: string;
  tier: BenchTier;
}

export type BenchTierStatus = "passed" | "failed" | "unavailable";

export interface BenchTranscriptEntry {
  speaker: BenchSpeaker;
  text: string;
}

export type BenchVerdict = "resolved" | "unresolved" | "infra_error";

export type BlockStorageScope = "personal" | "shared";

export interface BridgeEvent {
  body: string;
  createdAt: string;
  entityId: string;
  id: JsSafeI64;
  kind: string;
  source: string;
}

export interface BridgeState {
  events: BridgeEvent[];
  projects: Project[];
  sessions: Session[];
  workspaces: Workspace[];
}

export interface BrowserActionRequest {
  actor?: string | null;
  elementId?: string | null;
  expectedDomain?: string | null;
  kind: string;
  sensitiveKind?: string | null;
  tabId?: number | null;
  text?: string | null;
  url?: string | null;
  x?: number | null;
  y?: number | null;
}

export interface BrowserFrame {
  dataUrl: string;
  leaseId: string;
  redactedRegions: number;
  revision: number;
}

export type BrowserPermission = "read_only" | "interact";

export interface BrowserRouteRequest {
  domControlAvailable: boolean;
  needsGeoOrProxy: boolean;
  needsIsolation: boolean;
  needsParallelism: boolean;
  needsUserAuth: boolean;
  remoteProviderConfigured: boolean;
  structuredApiAvailable: boolean;
  taskClass?: string | null;
  unattended: boolean;
}

export interface BrowserSkill {
  description: string;
  domains: string[];
  id: string;
  name: string;
  steps: unknown[];
}

export type CapabilityTier = "fast" | "standard" | "strong";

export type ChatAccess = "ask" | "full";

export interface ChatApiKey {
  hosts: string[];
  kind: string;
  reference: string;
  savedAs?: string | null;
  sessionId: string;
  sessionLabel?: string | null;
}

export interface ChatDefaults {
  access?: ChatAccess | null;
  activeTurnInput?: ActiveTurnInput | null;
  createWorktree?: boolean | null;
  effort?: ChatEffortChoice | null;
  model?: ChatModelChoice | null;
  target?: ChatLaunchTarget | null;
}

export interface ChatDefaultsRecord {
  defaults: ChatDefaults;
  revision: number;
}

export interface ChatDefaultsRevision {
  application: number;
  project: number;
}

export interface ChatEffortChoice {
  value?: string | null;
}

export type ChatLaunchTarget = { kind: "direct" } | { kind: "orchestrator" } | { agentId: string; kind: "agent" };

export interface ChatModelChoice {
  account?: string | null;
  harness: string;
  model?: string | null;
}

export interface ChatPullRequests {
  pullRequests: SessionPullRequest[];
  sessionId: string;
}

export interface ChatSearchHit {
  archived: boolean;
  ended: boolean;
  harness: string;
  lastActiveAt: string;
  matchCount: number;
  score: number;
  sessionId: string;
  snippet: string;
  title: string;
  why: string;
  workspaceId?: string | null;
  workspaceTitle?: string | null;
}

export interface ChatSearchSettings {
  deepSearch?: boolean;
  model?: string | null;
}

export type ChatSearchStage = "index" | "model" | "index_fallback";

export interface ChatSessionSettings {
  revision: number;
  settings: ResolvedChatSettings;
}

export interface ChatToolItem {
  fixedReason?: string | null;
  group: string;
  id: string;
  kind: ChatToolKind;
  label: string;
  seen: boolean;
  state: ChatToolState;
  tokens?: ChatToolTokens | null;
}

export type ChatToolKind = "server" | "apps" | "app" | "skill" | "allSkills" | "plugin";

export interface ChatToolSelection {
  account?: string | null;
  claudeSkills?: ClaudeSkillChoice | null;
  codexAppsOff?: boolean;
  codexSkillsOff?: string[];
  harness: string;
  serversOff?: string[];
}

export interface ChatToolSelectionStatus {
  account?: string | null;
  applies: boolean;
  harness: string;
  notAppliedReason?: string | null;
  revision: number;
}

export interface ChatToolSource {
  at?: string | null;
  available: boolean;
  kind: ChatToolSourceKind;
  label: string;
  note?: string | null;
}

export type ChatToolSourceKind = "catalog" | "claudeInit" | "contextReading" | "runtime";

export type ChatToolState = "on" | "off" | "fixed";

export interface ChatToolTokens {
  at?: string | null;
  source: string;
  value: number;
}

export interface ChatToolsDraft {
  account?: string | null;
  harness: string;
  workspaceId?: string | null;
}

export interface CheckRollup {
  cancelled: number;
  failed: number;
  inProgress: number;
  passed: number;
  queued: number;
  skipped: number;
  total: number;
}

export interface CheckRun {
  artifactRefs: string[];
  checkId: string;
  command?: string | null;
  detail?: string | null;
  executor: string;
  kind: EvalKind;
  outputDigest?: string | null;
  required: boolean;
  status: CheckStatus;
  verifierFamily?: string | null;
}

export type CheckStatus = "pending" | "running" | "passed" | "failed" | "skipped" | "blocked" | "stale";

export interface ClaudeSkillChoice {
  only: string[];
}

export interface ClientInfo {
  name: string;
  version: string;
}

export interface ClientLatencyStep {
  atMs: number;
  name: string;
}

export interface CloneAgentPointer {
  action: string;
  ageMs: number;
  x: number;
  y: number;
}

export type CloneBrowserKind = "chrome" | "brave" | "safari";

export type CloneInputEvent = { kind: "click"; x: number; y: number } | { deltaY: number; kind: "scroll"; x: number; y: number } | { kind: "type"; text: string } | { key: string; kind: "key" };

export interface CloneRequest {
  additionalDomains?: string[] | null;
  domain: string;
  extensionPath?: string | null;
  requestId: string;
  sessionId: string;
}

export interface CloneSettings {
  agentVision?: boolean;
  defaultBrowser?: CloneBrowserKind;
  defaultSignInPath: CloneSignInPath;
  ttlMinutes: number;
}

export type CloneSignInPath = "import" | "sign_in_inside";

export interface CloneSnapshot {
  additionalDomains?: string[] | null;
  agentPointer?: CloneAgentPointer | null;
  agentVision?: boolean | null;
  cloneId: string;
  domain: string;
  extensionPath?: string | null;
  minutesLeft: number;
  pendingRequest?: string | null;
  pendingRequestId?: string | null;
  screenshot?: string | null;
  screenshotRedactedRegions: number;
  sessionId: string;
  signInPath: CloneSignInPath;
  status: string;
  waitingReason?: string | null;
}

export interface CloudOwner {
  id: string;
  kind: string;
  name: string;
  orgId?: string | null;
  parentOwnerId?: string | null;
  role: string;
}

export interface CommentAnchor {
  endUtf16: number;
  exact: string;
  headingSlug?: string | null;
  prefix?: string;
  startUtf16: number;
  suffix?: string;
  versionHash?: string | null;
}

export interface CommentDispatch {
  commentId: string;
  createdAt: string;
  errorCode?: string | null;
  id: string;
  replyCommentId?: string | null;
  requestedBy: string;
  requestedByName: string;
  status: CommentDispatchStatus;
  waitingForYou: boolean;
}

export type CommentDispatchDecision = "page_only" | "linked_chat" | "dismiss";

export type CommentDispatchStatus = "queued" | "waiting_for_owner" | "claimed" | "running" | "replied" | "failed" | "canceled" | "expired";

export type CommentPlacement = "page" | "anchored" | "detached";

export type CommentRole = "viewer" | "commenter" | "editor" | "owner";

export interface CommentThread {
  anchor?: CommentAnchor | null;
  comments: PageComment[];
  dispatch?: CommentDispatch | null;
  endUtf16?: number | null;
  placement: CommentPlacement;
  resolved: boolean;
  resolvedByName?: string | null;
  startUtf16?: number | null;
  threadId: string;
}

export type CommitRefusalReason = "no_checkout" | "worker_checkout" | "turn_active" | "detached_head" | "nothing_to_commit" | "empty_message" | "path_outside_checkout" | "identity_missing" | "repository_busy" | "signing_failed" | "hook_failed" | "timed_out";

export interface Companion {
  appVersion?: string | null;
  id: string;
  lastSeenAt?: string | null;
  liveActivity: boolean;
  model?: string | null;
  name: string;
  notifications: boolean;
  pairedAt: string;
  platform: string;
}

export type CompanionNotifyKind = "needs_you" | "posted" | "failed" | "finished" | "escalation";

export interface CompanionSettings {
  limits: boolean;
  notifications: boolean;
  notifyKinds: CompanionNotifyKind[];
}

export interface CompletionSummary {
  attemptId: string;
  canWaiveSuperseded?: boolean;
  checks: CheckRun[];
  contractId: string;
  markdownCommitted: boolean;
  passedRequired: JsSafeU64;
  repository: RepositoryStamp;
  reverifyReason?: string | null;
  totalRequired: JsSafeU64;
  verdict: CompletionVerdict;
  waiverReason?: string | null;
}

export type CompletionVerdict = "verifying" | "changes_requested" | "verified" | "waived" | "failed" | "superseded";

export type ConnectorActionRequest = { kind: "reply"; text: string } | { emoji: string; kind: "react" };

export type ConnectorCardBlock = { author: string; kind: "message"; text: string; timestamp?: string | null } | { kind: "context"; text: string } | { kind: "summary"; text: string } | { kind: "fact"; label: string; value: string };

export interface ConnectorCardPayload {
  blocks: ConnectorCardBlock[];
  harnessRendered: boolean;
  headline: string;
  itemKey: string;
  suggestedReplies: string[];
}

export interface ConnectorDescriptor {
  available: boolean;
  displayName: string;
  explanation?: string | null;
  family: string;
  harness?: string | null;
  hasInbox: boolean;
  reason?: ConnectorUnavailableReason | null;
  server?: string | null;
}

export interface ConnectorInboxItem {
  author: string;
  card?: ConnectorCardPayload | null;
  channelId: string;
  channelLabel: string;
  family: string;
  itemKey: string;
  kind: ConnectorItemKind;
  permalink?: string | null;
  receivedAt: string;
  renderRejection?: string | null;
  resolution?: string | null;
  state: ConnectorItemState;
  text: string;
}

export type ConnectorItemKind = "directMessage" | "mention" | "threadReply";

export type ConnectorItemState = "pending" | "rendered" | "resolved";

export interface ConnectorPollStatus {
  degraded?: string | null;
  family: string;
  lastAttemptAt?: string | null;
  lastSuccessAt?: string | null;
}

export type ConnectorUnavailableReason = "authRequired" | "unreachable" | "notConfigured" | "noResolver";

export interface ContextBreakdownConversation {
  contextPressure: number;
  contextWindowTokens: number;
  effort?: string | null;
  entryCount: number;
  model?: string | null;
  renderedEntryCount: number;
  restorationBoundaryEntryId?: string | null;
  tokenEstimate: number;
}

export interface ContextBreakdownDelta {
  boundaryEntryId: string;
  currentTokenEstimate: number;
  firstRetainedEntryId: string;
  growthTokens: number;
  reason?: string | null;
  sourceAgent: string;
  tokensBefore: number;
}

export type ContextBreakdownOrigin = "conversation" | "promptCompilation" | "adapterInventory";

export interface ContextBreakdownSegment {
  bytes?: number | null;
  capped: boolean;
  itemCount?: number | null;
  method?: string | null;
  names?: string[];
  origin: ContextBreakdownOrigin;
  reason?: string | null;
  segmentClass: string;
  state: ContextBreakdownState;
  tokens?: number | null;
}

export type ContextBreakdownState = "reported" | "measured" | "estimated" | "unavailable";

export interface ContextBreakdownTotals {
  bytes?: number | null;
  itemCount?: number | null;
  tokens?: number | null;
  unavailableSources: number;
}

export interface ContextBridgeContribution {
  method?: string | null;
  stableTokens?: number | null;
  variableTokens?: number | null;
}

export type ContextCompactionOwner = "harness" | "bridge";

export type ContextReadingState = "reported" | "measured" | "estimated";

export type ContextSegmentKind = "used" | "free" | "buffer" | "deferred";

export interface ContextWindow {
  current?: ContextWindowReading | null;
  depth: number;
  harness: string;
  kind: string;
  label: string;
  model?: string | null;
  role: ContextWindowRole;
  sessionId: string;
  status: string;
  unavailableReason?: string | null;
}

export interface ContextWindowConsumer {
  detail?: string | null;
  label: string;
  tokens: number;
}

export interface ContextWindowForecast {
  growthPerTurn: number;
  samples: number;
  turnsRemaining: number;
}

export interface ContextWindowReading {
  autoCompactTokens?: number | null;
  compactionOwner: ContextCompactionOwner;
  consumers: ContextWindowConsumer[];
  forecast?: ContextWindowForecast | null;
  observedAt: string;
  percent: number;
  segments: ContextWindowSegment[];
  source: string;
  state: ContextReadingState;
  turnId?: string | null;
  usedTokens: number;
  windowTokens: number;
}

export type ContextWindowRole = "chat" | "orchestrator" | "worker";

export interface ContextWindowSegment {
  kind: ContextSegmentKind;
  name: string;
  tokens: number;
}

export type ContinuationFidelity = "native" | "projected_at_boundary" | "projected_mid_turn";

export type CredentialPolicy = "user-managed" | "api-key-only" | "enterprise-managed";

export interface DatabaseGroup {
  count: number;
  key: string;
  label: string;
  rows: DatabaseRow[];
}

export interface DatabaseRow {
  note: Note;
  values: Record<string, unknown>;
}

export type DelegationNotifyLevel = "all" | "actionable" | "results-only";

export type DeliverableKind = "branch" | "file" | "directory" | "model_weights" | "dataset" | "document" | "report";

export interface DeploymentInfo {
  credentialPolicy: CredentialPolicy;
  topology: ExecutionTopology;
}

export interface DetectedImportSource {
  counts: ImportSourceCounts;
  installed: boolean;
  label: string;
  note?: string | null;
  roots: string[];
  supported: boolean;
  tool: string;
}

export interface DeviceInfo {
  device: string;
  kind: DeviceKind;
  name: string;
  needsApproval: boolean;
  osVersion?: string | null;
  running: boolean;
}

export type DeviceKind = "emulator" | "physical";

export interface DiskDeleteFailure {
  path: string;
  reason: string;
}

export interface DiskEntry {
  itemCount?: number | null;
  kind: string;
  measuring: boolean;
  modifiedAt?: string | null;
  name: string;
  partial: boolean;
  path: string;
  protectedReason?: string | null;
  sizeBytes?: number | null;
}

export interface DiskSuggestion {
  description: string;
  group: string;
  id: string;
  label: string;
  measuring: boolean;
  path: string;
  protectedReason?: string | null;
  safety: string;
  sizeBytes?: number | null;
}

export interface DiskVolume {
  freeBytes: number;
  mountPoint: string;
  totalBytes: number;
  usedBytes: number;
}

export interface EarlierContextWindow {
  harness: string;
  model?: string | null;
  observedAt: string;
  percent: number;
  state: ContextReadingState;
  usedTokens: number;
  windowTokens: number;
}

export type Effort = "low" | "medium" | "high" | "xhigh";

export type EvalKind = "deterministic" | "scrutiny" | "user_testing";

export type EverywhereAccess = "off" | "suggest" | "remember";

export type EverywhereAccessReason = "secure_field" | "password_manager" | "private_window" | "code_or_terminal" | "bridge" | "rule" | "default";

export interface EverywhereActivityEvent {
  appName: string;
  bundleId: string;
  observedAt: string;
  text?: string | null;
  windowTitle: string;
}

export interface EverywhereAppRule {
  access: EverywhereAccess;
  bundleId: string;
  name: string;
}

export interface EverywhereAppStats {
  accepted: number;
  access: EverywhereEffectiveAccess;
  appName: string;
  bundleId: string;
  lastSeenAt?: string | null;
  reason: EverywhereAccessReason;
  suggested: number;
}

export type EverywhereAssistKind = "continue" | "write" | "expand" | "rewrite" | "ask";

export type EverywhereAssistOutcome = "accepted" | "partial" | "dismissed" | "ignored" | "undone";

export type EverywhereCaptureLevel = "titles" | "shared" | "everything";

export interface EverywhereConnector {
  displayName: string;
  enabled: boolean;
  family?: string | null;
  harness: string;
  readOnly: boolean;
  reason?: string | null;
  server: string;
  status: EverywhereConnectorStatus;
  usable: boolean;
}

export type EverywhereConnectorLookups = "off" | "ask" | "ask_and_write";

export interface EverywhereConnectorRule {
  enabled: boolean;
  harness: string;
  server: string;
}

export type EverywhereConnectorStatus = "connected" | "needs_sign_in" | "failed" | "disabled" | "unknown";

export type EverywhereEffectiveAccess = "skip" | "off" | "suggest" | "remember";

export interface EverywhereFieldSnapshot {
  appName: string;
  bundleId: string;
  role: string;
  selectedText: string;
  subrole?: string | null;
  textAfter: string;
  textBefore: string;
  url?: string | null;
  visibleText: string;
  windowTitle: string;
}

export type EverywhereHistoryScope = { kind: "all" } | { id: string; kind: "session" } | { bundleId: string; kind: "app" };

export interface EverywhereKnownApp {
  access: EverywhereEffectiveAccess;
  bundleId: string;
  lastSeenAt?: string | null;
  name: string;
  reason: EverywhereAccessReason;
}

export type EverywhereMode = "continue" | "write" | "expand" | "rewrite";

export type EverywhereNamedBy = "model" | "heuristic" | "pending";

export interface EverywherePolicy {
  defaultOffBundles: string[];
  defaultOffPrefixes: string[];
  hardSkippedBundles: string[];
  privateWindowPatterns: string[];
}

export interface EverywhereRecentAssist {
  appName: string;
  bundleId: string;
  createdAt: string;
  id: string;
  kind: EverywhereAssistKind;
  latencyMs?: number | null;
  outcome?: EverywhereAssistOutcome | null;
  preview: string;
  sources: string[];
}

export interface EverywhereSettings {
  apps: EverywhereAppRule[];
  askEnabled: boolean;
  askIncludeFrontApp: boolean;
  captureLevel: EverywhereCaptureLevel;
  connectorLookups: EverywhereConnectorLookups;
  connectors: EverywhereConnectorRule[];
  defaultAccess: EverywhereAccess;
  enabled: boolean;
  hideFromScreenShare: boolean;
  model: string;
  pauseMs: number;
  paused: boolean;
  pausedUntil?: string | null;
  provider: string;
  showEdgeHandle: boolean;
  tabTwice: boolean;
  unrestrictedHarnesses?: string[];
}

export interface EverywhereSource {
  app: string;
  excerpt: string;
  id: string;
  kind: EverywhereSourceKind;
  link?: string | null;
  title: string;
}

export type EverywhereSourceKind = "screen" | "session" | "memory" | "connector" | "chat";

export interface EverywhereStats {
  acceptanceRateBps?: number | null;
  accepted: number;
  asked: number;
  charsAccepted: number;
  dismissed: number;
  medianLatencyMs?: number | null;
  partial: number;
  suggested: number;
  written: number;
}

export interface EverywhereToolCall {
  app: string;
  harness: string;
  ok: boolean;
  tool: string;
}

export interface EverywhereWorkSession {
  apps: string[];
  endedAt: string;
  id: string;
  minutes: number;
  name: string;
  namedBy: EverywhereNamedBy;
  open: boolean;
  startedAt: string;
  summary: string;
}

export type EvidenceKind = "command_log" | "test_report" | "metrics" | "plot" | "screenshot" | "video" | "document" | "notebook" | "model_card" | "reproduce_script" | "citation_report" | "toolchain_ledger" | "other";

export type ExecutionTopology = "embedded" | "local-daemon" | "remote-runner";

export interface ExternalImportArtifact {
  artifactId: string;
  canonicalSourceRef: string;
  classification: ExternalImportSourceClassification;
  estimatedBytes: number;
  kind: ExternalImportCandidateKind;
  modifiedAt?: string | null;
  projectPath?: string | null;
  requiredSchemaGate?: string | null;
  sourceLabel: string;
  stability: ExternalImportStability;
  startedAt?: string | null;
  title?: string | null;
}

export interface ExternalImportCandidate {
  candidateId: string;
  confidenceBps: number;
  contentHash: string;
  createdAt?: string | null;
  diagnostics: ExternalImportDiagnostic[];
  kind: ExternalImportCandidateKind;
  normalizedPayload: unknown;
  projectHint?: string | null;
  redactionSummary: ExternalImportRedactionSummary;
  selectedByDefault: boolean;
  source: ExternalImportSource;
  sourceNativeId?: string | null;
  stability: ExternalImportStability;
  title: string;
  updatedAt?: string | null;
}

export type ExternalImportCandidateKind = "conversation" | "message" | "attachment" | "memory" | "project_hint" | "instruction" | "rule" | "prompt" | "command" | "skill" | "agent" | "hook" | "mcp_server" | "plugin" | "script" | "preference" | "provider_instance" | "unsupported";

export interface ExternalImportCandidateResult {
  candidateId: string;
  createdBridgeIds: string[];
  diagnostics: ExternalImportDiagnostic[];
  revisionOf?: string | null;
  status: ExternalImportCandidateStatus;
}

export type ExternalImportCandidateStatus = "imported" | "skipped_duplicate" | "changed_source" | "conflicted" | "rejected" | "unsupported" | "dry_run";

export type ExternalImportConflictPolicy = "skip" | "import_as_new_historical_revision" | "keep_existing" | "import_alongside";

export interface ExternalImportDiagnostic {
  classification: ExternalImportSourceClassification;
  code: string;
  message: string;
  recovery?: string | null;
  severity: string;
  sourceLabel?: string | null;
}

export interface ExternalImportPlan {
  conflictPolicy: ExternalImportConflictPolicy;
  createdAt: string;
  dryRun: boolean;
  memoryScope?: string | null;
  selectedCandidateIds: string[];
  setupActivationPolicy: ExternalImportSetupActivationPolicy;
}

export interface ExternalImportRedactionSummary {
  categories: string[];
  safelyRepresentable: boolean;
  structuredFieldsExcluded: number;
  textValuesRedacted: number;
}

export type ExternalImportSetupActivationPolicy = "disabled";

export interface ExternalImportSource {
  adapterVersion: string;
  canonicalSourceRef: string;
  discoveredAt: string;
  provider: string;
  schemaVersion?: string | null;
  sourceMetadata: unknown;
  sourcePathFingerprint: string;
  sourceVersion?: string | null;
}

export type ExternalImportSourceClassification = "documented" | "version_gated_private" | "unsupported_private";

export type ExternalImportStability = "stable" | "version_gated" | "experimental" | "unavailable";

export type ExternalLearningTriggerKind = "codex" | "claude" | "open_code";

export type FactoryAutonomyTier = "l0" | "l1" | "l2" | "l3" | "l4";

export interface FactoryDecision {
  answer?: string | null;
  answeredAt?: string | null;
  answeredBy?: string | null;
  createdAt: string;
  id: string;
  kind: string;
  options: string[];
  question: string;
  recommended?: string | null;
  requiredApprovers: string[];
  requiredRole?: string | null;
  runId: string;
  snoozeUntil?: string | null;
  taskId?: string | null;
}

export interface FactoryEgressProxyStatus {
  error?: string | null;
  listening: boolean;
  port?: number | null;
}

export interface FactoryGithubAppStatus {
  configured: boolean;
  error?: string | null;
}

export interface FactoryInitiative {
  budgetUsdCents?: number | null;
  createdAt: string;
  createdBy: string;
  goal: string;
  id: string;
  orgId?: string | null;
  ownerId: string;
  spentUsdCents: number;
  status: FactoryInitiativeStatus;
  title: string;
  updatedAt: string;
}

export type FactoryInitiativeStatus = "active" | "archived";

export interface FactoryRevision {
  approvedAt?: string | null;
  approvedBy?: string | null;
  createdAt: string;
  id: string;
  kind: FactoryRevisionKind;
  markdown: string;
  notesPageId?: string | null;
  runId: string;
  sha256: string;
  structuredJson: string;
}

export type FactoryRevisionKind = "prototypeTake" | "blueprint";

export type FactoryRiskClass = "low" | "medium" | "high" | "critical";

export interface FactoryRun {
  autonomyCeiling: FactoryAutonomyTier;
  autonomyTier: FactoryAutonomyTier;
  blueprintRevisionId?: string | null;
  blueprintSha256?: string | null;
  budgetTokens?: number | null;
  budgetUsdCents?: number | null;
  createdAt: string;
  createdBy: string;
  id: string;
  initiativeId: string;
  leaseExpiresAt?: string | null;
  leaseHolder?: string | null;
  orgId?: string | null;
  overlay: FactoryRunOverlay;
  ownerId: string;
  policyHash: string;
  projectId?: string | null;
  runnerId?: string | null;
  spentTokens: number;
  spentUsdCents: number;
  stage: FactoryRunStage;
  trailId?: string | null;
  updatedAt: string;
  workflowRef?: string | null;
}

export type FactoryRunOverlay = "running" | "paused" | "stopped" | "failed";

export type FactoryRunStage = "shaping" | "prototyping" | "blueprint" | "build" | "verify" | "integrate" | "done";

export interface FactorySandboxAdmission {
  admitted: boolean;
  code?: string | null;
  reason?: string | null;
}

export interface FactorySandboxCheck {
  detail: string;
  name: string;
  ok: boolean;
}

export type FactorySandboxProvider = "microsandbox" | "container" | "e2b" | "localWorktree";

export interface FactorySandboxStatus {
  admission?: FactorySandboxAdmission | null;
  available: boolean;
  capabilities?: SandboxCapabilities | null;
  checks: FactorySandboxCheck[];
  egressEnforced: boolean;
  engine?: string | null;
  kind: FactorySandboxProvider;
  rootless?: boolean | null;
  version?: string | null;
  vmIsolated?: boolean | null;
}

export interface FactorySnapshotCacheStatus {
  cached: number;
  capacity: number;
}

export interface FactoryTask {
  attempt: number;
  branch?: string | null;
  builderChatId?: string | null;
  dependsOn: string[];
  headSha?: string | null;
  id: string;
  key: string;
  laneId?: string | null;
  maxAttempts: number;
  prNumber?: number | null;
  prUrl?: string | null;
  repoId?: string | null;
  riskClass: FactoryRiskClass;
  runId: string;
  sandboxId?: string | null;
  stackBaseBranch?: string | null;
  state: FactoryTaskState;
  title: string;
  updatedAt: string;
}

export type FactoryTaskState = "pending" | "ready" | "running" | "verifying" | "prOpen" | "merged" | "failed" | "cancelled";

export type GithubAction = { admin?: boolean | null; body?: string | null; deleteBranch?: boolean | null; kind: "merge"; number: number; strategy: MergeStrategy; subject?: string | null } | { body: string; event: ReviewEvent; kind: "review"; number: number } | { body: string; commentId: number; kind: "reply"; number: number } | { kind: "rerun"; number: number } | { kind: "label"; label: string; number: number; operation: LabelOperation; target: GithubTarget } | { body: string; kind: "comment"; number: number; target: GithubTarget } | { kind: "setState"; number: number; operation: StateOperation; target: GithubTarget } | { kind: "ready"; number: number } | { branch: string; kind: "restoreBranch"; number: number } | { kind: "resolveThread"; number: number; resolved: boolean; threadId: string } | { body: string; kind: "reviewComment"; line: number; number: number; path: string; side: GithubDiffSide };

export interface GithubActor {
  avatarUrl?: string | null;
  login: string;
}

export type GithubAvailability = { status: "available" } | { status: "notInstalled" } | { remediation: string; status: "notAuthenticated" };

export type GithubCheckConclusion = "success" | "failure" | "cancelled" | "skipped" | "neutral" | "timedOut" | "actionRequired" | "startupFailure" | "stale";

export type GithubCheckStatus = "queued" | "inProgress" | "completed";

export interface GithubComment {
  author?: GithubActor | null;
  body: string;
  createdAt: string;
  id: string;
  url: string;
}

export interface GithubConnectHistory {
  blockedPaths: string[];
  blockedTotal: number;
  branch?: string | null;
  message?: string | null;
  outcome: GithubConnectHistoryOutcome;
}

export type GithubConnectHistoryOutcome = "checked_out" | "empty" | "blocked" | "failed";

export type GithubDiffSide = "left" | "right";

export interface GithubLabel {
  color: string;
  description: string;
  name: string;
}

export interface GithubRepoCandidate {
  isPrivate: boolean;
  nameWithOwner: string;
  pushedAt?: string | null;
  sshUrl: string;
  url: string;
}

export interface GithubRepository {
  host: string;
  name: string;
  owner: string;
}

export type GithubTarget = "pullRequest" | "issue";

export type GpuKind = "cuda" | "rocm" | "metal" | "vulkan" | "any";

export interface GpuRequest {
  count: number;
  kind: GpuKind;
  minVramGib?: number | null;
}

export interface HarnessConfig {
  advanced?: unknown;
  defaultModel?: string | null;
  effort?: Effort | null;
  enabled: boolean;
  id: string;
  isOverride?: boolean;
  label: string;
  systemPrompt?: string;
}

export type HarnessId = string;

export interface HealthWarning {
  detail: string;
  id: string;
  paths: string[];
  title: string;
}

export interface ImportJob {
  alreadyInBridge: number;
  changed: number;
  currentProject?: string | null;
  errors?: string[];
  failed: number;
  finishedAt?: string | null;
  imported: number;
  jobId: string;
  leftOut: number;
  notCarried?: ImportNotCarried[];
  processed: number;
  startedAt: string;
  status: string;
  tool: string;
  total: number;
  updatedAt: string;
  warnings?: string[];
  workspaces?: number;
}

export interface ImportNotCarried {
  count: number;
  text: string;
}

export interface ImportSourceCounts {
  background?: number;
  chats: number;
  memories: number;
  projects: number;
  setup: number;
  workspaces: number;
}

export interface ImportedWorkflowDraft {
  draft: WorkflowDraft;
  sourceName: string;
}

export type InputDisposition = "startedNewTurn" | "steeredActiveTurn" | "queuedForPhaseBoundary";

export type InteractionResolutionDisposition = "resolved" | "alreadyResolved";

export interface InteractionResolutionResult {
  decision: string;
  disposition: InteractionResolutionDisposition;
  interactionKind: string;
  reason?: string | null;
  resolvedBy: string;
  status: string;
}

export interface IssueDetail {
  body: string;
  comments: GithubComment[];
  summary: IssueSummary;
}

export type IssueState = "open" | "closed";

export interface IssueSummary {
  author?: GithubActor | null;
  createdAt: string;
  labels: GithubLabel[];
  number: number;
  state: IssueState;
  title: string;
  updatedAt: string;
  url: string;
}

export type JsSafeI64 = number;

export type JsSafeU64 = number;

export type JsonRpcVersion = "2.0";

export type LabelOperation = "add" | "remove";

export interface LearningSchedule {
  cadenceMinutes: number;
  enabled: boolean;
  jobId: string;
  mode: string;
  nextRunAt?: string | null;
  runBudgetMicrousd: number;
  runBudgetTokens: number;
}

export type LimitRecoveryMode = "off" | "resume" | "backup" | "failover";

export interface LimitRecoverySettings {
  backup?: LimitRecoveryTarget | null;
  mode?: LimitRecoveryMode;
}

export type LimitRecoveryState = "pending" | "acting" | "done" | "cancelled" | "gave_up" | "expired" | "failed" | "paused";

export interface LimitRecoveryTarget {
  effort?: Effort | null;
  harness?: string;
  model?: string | null;
}

export interface LimitRecoveryView {
  attempts: number;
  dueAt: string;
  from?: LimitRecoveryTarget | null;
  mode: LimitRecoveryMode;
  outcome?: string | null;
  resetAt?: string | null;
  sessionId: string;
  signal: string;
  state: LimitRecoveryState;
  switchesModel: boolean;
  target: LimitRecoveryTarget;
  updatedAt: string;
}

export type LivePageState = "off" | "connecting" | "live" | "offline" | "refused";

export type LocalLearningTriggerKind = "manual" | "in_app";

export type ManagedAgentBacking = "managed" | "external" | "explicit" | "bundled" | "none";

export interface ManagedAgentFailure {
  attempt: number;
  context: string;
}

export type ManagedAgentOperationKind = "install" | "repair" | "uninstall";

export type ManagedAgentOperationOutcome = "installed" | "repaired" | "removed" | "already_current" | "already_absent";

export interface ManagedAgentReceiptSummary {
  agentId: string;
  installationId: string;
  installedAt: string;
  integritySha256: string;
  platform: string;
  schemaVersion: number;
  source: string;
  version: string;
}

export interface ManagedAgentStatus {
  agentId: string;
  backing: ManagedAgentBacking;
  consecutiveFailures: number;
  executable?: string | null;
  label: string;
  lastFailure?: ManagedAgentFailure | null;
  pinnedVersion?: string | null;
  processId?: number | null;
  removable: boolean;
  state: string;
  updateAvailable: boolean;
  updating?: boolean;
  vendorMessage?: string | null;
  version?: string | null;
}

export type MarketplaceAction = "install" | "enable" | "disable" | "update" | "uninstall" | "authenticate";

export type MarketplaceProvider = "codex" | "claude";

export interface MemoryActivityEntry {
  applied: number;
  at: string;
  detail?: string | null;
  dream?: MemoryDreamTally | null;
  known?: number;
  refused: number;
  runId?: string | null;
  source: string;
  spendMicrousd?: number;
  status: string;
}

export interface MemoryCleanupSuggestion {
  duplicateOf?: string | null;
  reason: string;
  record: MemoryRecord;
}

export interface MemoryConsolidationRun {
  appliedCount: number;
  detail?: string | null;
  id?: string | null;
  observedTokens: number;
  refusedCount: number;
  spendMicrousd: number;
  status: string;
  trigger?: string | null;
  updatedAt: string;
}

export interface MemoryDreamOperation {
  after: MemoryDreamRecord[];
  before: MemoryDreamRecord[];
  index: number;
  operation: string;
  reason?: string | null;
  undoneAt?: string | null;
}

export interface MemoryDreamRecord {
  body: string;
  expiresAt?: string | null;
  id: string;
  kind: string;
  pin: boolean;
  status: string;
}

export interface MemoryDreamReport {
  at: string;
  deferred: number;
  kept: number;
  operations: MemoryDreamOperation[];
  refused: number;
  runId: string;
  spendMicrousd: number;
  status: string;
  trigger?: string | null;
}

export interface MemoryDreamSkip {
  index: number;
  reason: string;
}

export interface MemoryDreamTally {
  approved: number;
  corrected: number;
  expired: number;
  grouped: number;
  kept: number;
  merged: number;
  rejected: number;
  retired: number;
  sorted?: number;
  topics?: number;
  undone: number;
}

export interface MemoryExclusionCount {
  code: string;
  count: number;
}

export interface MemoryExtractionRun {
  detail?: string | null;
  knownCount?: number;
  observedTokens: number;
  proposalCount: number;
  spendMicrousd: number;
  status: string;
  updatedAt: string;
}

export interface MemoryInsightsReport {
  headline: string;
  highlights: UsageInsightHighlight[];
  memoriesAnalysed: number;
  recommendations: string[];
  stats: MemoryRecallStats;
  summary: string;
  themes: UsageInsightTheme[];
}

export interface MemoryKindUse {
  active: number;
  kind: string;
  recalled: number;
  recalls: number;
}

export interface MemoryLedgerCapability {
  exists: boolean;
  kinds: string[];
  maxBodyChars: number;
  scopeKey: string;
}

export interface MemoryModelChoice {
  harness: string;
  model: string;
}

export type MemoryModelSource = "user" | "chat_default" | "standard";

export interface MemoryPacketItem {
  body: string;
  kind: string;
  reason: string;
  recordId: string;
}

export interface MemoryRecallStat {
  daily: number[];
  id: string;
  inPacketRatio: number;
  lastRecalledDay: number;
  recalls: number;
}

export interface MemoryRecallStats {
  activeRecords: number;
  budgetCharsMax: number;
  budgetCharsUsed: number;
  byKind: MemoryKindUse[];
  exclusions: MemoryExclusionCount[];
  injectionsPerDay: number[];
  packets: number;
  packetsWithMemories: number;
  perRecord: MemoryRecallStat[];
  recalledRecords: number;
}

export interface MemoryRecord {
  body: string;
  cloudOwnerId?: string | null;
  cloudOwnerName?: string | null;
  confidenceBps?: number | null;
  conflictGroup?: string | null;
  createdAt: string;
  evidenceCount?: number;
  expiresAt?: string | null;
  id: string;
  kind: string;
  layer?: string;
  locked?: boolean;
  outcomeScore?: number;
  pathGlobs?: string[] | null;
  pausedReason?: string | null;
  pinned?: boolean;
  provenance: string;
  rationale?: string | null;
  readOnly?: boolean;
  scopeKey: string;
  sourceSessionId?: string | null;
  status: string;
  supersedes?: string | null;
  updatedAt: string;
  validFrom: string;
  validTo?: string | null;
  visibility?: string;
}

export interface MemoryReviewRefusal {
  id: string;
  reason: string;
}

export interface MemoryTopic {
  id: string;
  name: string;
  records: MemoryTopicRecord[];
  summary?: string | null;
}

export interface MemoryTopicRecord {
  body: string;
  id: string;
  kind: string;
  status: string;
}

export type MenuBarDisplayMode = "icon" | "used" | "remaining" | "cost";

export type MenuBarIconStyle = "bridge" | "meter";

export type MenuBarLayoutToken = "icon" | "provider" | "used" | "remaining" | "weeklyUsed" | "weeklyRemaining" | "fiveHourUsed" | "fiveHourRemaining" | "reset" | "todayCost" | "dot" | "space";

export type MenuBarProvider = "codex" | "claude" | "cursor" | "opencode" | "antigravity";

export type MenuBarQuotaDisplayMode = "used" | "remaining";

export type MenuBarQuotaWindow = "auto" | "session" | "weekly";

export interface MenuBarSettings {
  antigravityEnabled?: boolean;
  claudeEnabled?: boolean;
  codexEnabled: boolean;
  cursorEnabled?: boolean;
  displayMode: MenuBarDisplayMode;
  enabled: boolean;
  iconStyle?: MenuBarIconStyle;
  openToOverview?: boolean;
  opencodeEnabled?: boolean;
  opencodeWorkspace?: string | null;
  pinnedProviders?: MenuBarProvider[];
  quotaDisplayMode?: MenuBarQuotaDisplayMode;
  quotaWindow: MenuBarQuotaWindow;
  refreshSeconds: number;
  schemaVersion: number;
  selectedProvider?: MenuBarProvider;
  separateProviderIcons?: boolean;
  showAccount: boolean;
  showCost: boolean;
  showHistory?: boolean;
  showOverviewSummary?: boolean;
  showTokens: boolean;
  statusLayout?: MenuBarLayoutToken[][];
}

export interface MergeStrategies {
  merge: boolean;
  rebase: boolean;
  squash: boolean;
}

export type MergeStrategy = "merge" | "squash" | "rebase";

export type Mergeability = "mergeable" | "conflicting" | "unknown";

export interface MeterProviderEntry {
  id: string;
  label: string;
  plannedSource?: string | null;
  supported: boolean;
}

export interface ModelCatalogDiagnostics {
  expiresAt?: string | null;
  fetchedAt?: string | null;
  lastError?: string | null;
  source: ModelCatalogSource;
  stale: boolean;
}

export type ModelCatalogSource = "runtime_api" | "last_known_good" | "curated_fallback";

export type ModelLifecycle = "stable" | "preview" | "deprecated" | "unknown";

export interface ModelOption {
  available?: boolean;
  compatible?: boolean;
  defaultForTier: boolean;
  id: string;
  label: string;
  lifecycle?: ModelLifecycle;
  source?: ModelCatalogSource;
  speedTiers?: SpeedTier[];
  supportedEffortLevels?: string[];
  tier: CapabilityTier;
}

export interface ModelProfileDraft {
  budgetPreference?: string | null;
  effort: Effort;
  fallbackPurpose?: ProfilePurpose | null;
  latencyPreference?: string | null;
  learningEnabled: boolean;
  model: string;
  pinned: boolean;
  provider: string;
  purpose: ProfilePurpose;
  selectionMode?: ProfileSelectionMode | null;
}

export interface Note {
  createdAt: string;
  createdBy: string;
  id: string;
  kind: string;
  lastActor: string;
  parentId?: string | null;
  path?: string | null;
  preview: string;
  seq: number;
  sessionIds: string[];
  sourceExcerpt?: string | null;
  sourceId?: string | null;
  spaceId: string;
  state: string;
  tags: string[];
  title?: string | null;
  updatedAt: string;
  workspaceId?: string | null;
}

export interface NoteAppend {
  content: string;
  position?: string;
}

export interface NoteBacklink {
  excerpt: string;
  kind: string;
  pageId: string;
  title: string;
  updatedAt: string;
}

export interface NoteDatabase {
  id: string;
  properties: NoteProperty[];
  scope: string;
  views: NoteDatabaseView[];
}

export interface NoteDatabaseView {
  dateProperty?: string | null;
  filter?: unknown;
  groupBy?: NoteGroupBy | null;
  id: string;
  name: string;
  order: number;
  properties?: NoteViewProperty[];
  sorts?: NoteSort[];
  type: string;
}

export interface NoteExportImage {
  data: string;
  mime: string;
  shortHash: string;
}

export interface NoteGroupBy {
  dateBucket?: string | null;
  property: string;
}

export interface NoteJob {
  createdAt: string;
  detail?: string | null;
  harness?: string | null;
  id: string;
  kind: string;
  model?: string | null;
  pageId: string;
  status: string;
  updatedAt: string;
}

export interface NoteNotice {
  createdAt: string;
  expected: string;
  kind: string;
  propertyId: string;
  raw: string;
  seq: number;
}

export interface NoteOption {
  color?: string | null;
  group?: string | null;
  id: string;
  name: string;
}

export interface NoteOptionInput {
  color?: string | null;
  group?: string | null;
  id?: string | null;
  name: string;
}

export interface NotePeer {
  anchorUtf16?: number | null;
  blockHint?: string | null;
  color: string;
  displayName: string;
  headUtf16?: number | null;
  personId: string;
}

export interface NoteProperty {
  dateFormat?: string | null;
  id: string;
  name: string;
  options?: NoteOption[];
  order: number;
  relation?: NoteRelation | null;
  type: string;
}

export interface NotePropertyInput {
  dateFormat?: string | null;
  name: string;
  options?: NoteOptionInput[] | null;
  relation?: string | null;
  type: string;
}

export interface NoteRelation {
  databaseId: string;
}

export type NoteSchemaChange = { op: "add"; property: NotePropertyInput } | { name: string; op: "rename"; propertyId: string } | { op: "retype"; propertyId: string; type: string } | { op: "delete"; propertyId: string } | { base?: string[] | null; op: "setOptions"; options: NoteOptionInput[]; propertyId: string } | { op: "reorder"; propertyIds: string[] };

export interface NoteSort {
  direction: string;
  property: string;
}

export interface NoteTextEdit {
  newStr: string;
  oldStr: string;
}

export interface NoteVersion {
  actor: string;
  added: number;
  at: string;
  bodyChanged: boolean;
  personId?: string | null;
  removed: number;
  seq: number;
  title?: string | null;
}

export interface NoteViewInput {
  dateProperty?: string | null;
  filter?: unknown;
  groupBy?: NoteGroupBy | null;
  id?: string | null;
  name: string;
  order?: number | null;
  properties?: NoteViewProperty[] | null;
  sorts?: NoteSort[] | null;
  type: string;
}

export interface NoteViewProperty {
  id: string;
  visible: boolean;
  width?: number | null;
}

export type OpenPullRequestRefusalReason = "no_checkout" | "worker_checkout" | "detached_head" | "empty_title" | "title_too_long" | "invalid_title" | "body_too_long" | "invalid_base" | "invalid_head" | "github_unavailable" | "no_remote" | "ambiguous_remote" | "unsupported_remote" | "remote_not_github" | "repository_mismatch" | "auth_failed" | "remote_unreachable" | "timed_out" | "branch_not_on_remote" | "remote_branch_not_at_head" | "default_branch_unknown" | "base_missing" | "head_is_base" | "nothing_to_open" | "approval_unknown" | "approval_expired" | "approval_wrong_session" | "title_changed" | "body_changed" | "base_changed" | "draft_changed" | "branch_changed" | "head_moved" | "remote_changed" | "repository_changed" | "already_open_into_another_base" | "github_refused";

export type OpenedPullRequestReadBack = { base: string; headSha: string; status: "confirmed" } | { approvedHeadSha: string; status: "unconfirmed" };

export interface OrgInsight {
  createdAt: string;
  createdBy: OrgInsightPerson;
  harness: string;
  insightId: string;
  model: string;
  names: Record<string, OrgInsightPerson>;
  period: OrgInsightPeriod;
  report: OrgInsightReport;
  scope: string;
  scopeName: string;
}

export interface OrgInsightMayGenerate {
  org: boolean;
  teams?: string[] | null;
}

export interface OrgInsightPeriod {
  from: string;
  to: string;
}

export interface OrgInsightPerson {
  name?: string | null;
  personId: string;
}

export interface OrgInsightRecommendation {
  action: string;
  target: string;
  title: string;
  why: string;
}

export interface OrgInsightReport {
  headline: string;
  highlights: UsageInsightHighlight[];
  recommendations: OrgInsightRecommendation[];
  risks: OrgInsightRisk[];
  summary: string;
}

export interface OrgInsightRisk {
  detail: string;
  title: string;
}

export type OrgInsightRunStatus = "ready" | "failed" | "unavailable";

export type OrgInsightScope = { kind: "org" } | { kind: "team"; teamId: string } | { kind: "person"; personId?: string | null };

export type OrgPlaybookDraftStatus = "ready" | "nothing" | "failed" | "unavailable";

export interface OutgoingAttachment {
  bytes: number;
  mime: string;
  name: string;
  path: string;
  sha256?: string;
}

export type OutgoingDestination = { channel: string; kind: "slackChannel" } | { channel: string; kind: "slackThread"; thread: string } | { kind: "slackDm"; user: string } | { kind: "githubComment"; number: number; repo: string } | { commentId: number; kind: "githubReviewReply"; number: number; repo: string } | { format: OutgoingFormat; kind: "clipboard" };

export type OutgoingFormat = "slackMarkdown" | "slack" | "github" | "plain";

export interface OutgoingLintFinding {
  fixable: boolean;
  fixed: boolean;
  line?: number | null;
  message: string;
  rule: string;
}

export interface OutgoingMessage {
  attachments?: OutgoingAttachment[];
  body: string;
  createdAt: string;
  destination: OutgoingDestination;
  format: OutgoingFormat;
  id: string;
  label: string;
  lastError?: string | null;
  lint: OutgoingLintFinding[];
  permalink?: string | null;
  reason: string;
  remoteRef?: string | null;
  rendered: string;
  revision: number;
  sentAt?: string | null;
  sessionId: string;
  sourceId?: string | null;
  state: OutgoingState;
  updatedAt: string;
}

export type OutgoingState = "draft" | "copied" | "discarded" | "sending" | "sent" | "failed";

export interface PageComment {
  actor: string;
  authorName: string;
  authorPersonId: string;
  body: string;
  createdAt: string;
  deleted: boolean;
  id: string;
  label: string;
  mine: boolean;
  parentId?: string | null;
  updatedAt: string;
}

export interface PageCursor {
  anchorUtf16: number;
  blockHint?: string | null;
  headUtf16: number;
}

export type Params = Record<string, unknown> | unknown[];

export interface PermissionPolicy {
  autoApproveProviderPermissions?: boolean;
  updatedAt?: string;
  workerPromptProposalRoles?: PromptProposalWorkerRole[];
}

export interface PermissionSuggestion {
  count: number;
  key: string;
  lastAt: string;
  pattern: string;
  scopeKey: string;
  sessions: number;
  tool: string;
  verdict: string;
}

export interface PersonalAppConnection {
  account?: string | null;
  cwd?: string | null;
  harness: string;
  server: string;
}

export interface PersonalAppEntry {
  app: PersonalAppSummary;
  enabled: boolean;
  pinned?: number | null;
}

export interface PersonalAppSummary {
  account?: string | null;
  contentHash: string;
  cwd?: string | null;
  harness: string;
  id: string;
  intent: string;
  lockedAt: string;
  name: string;
  reads: string[];
  server: string;
  version: number;
  viewBytes: number;
  writes: string[];
}

export interface PhoneDevice {
  connected: boolean;
  deviceId: string;
  lastSeenAt?: string | null;
  name: string;
  pairedAt: string;
}

export interface PhoneLinkSettings {
  enabled: boolean;
  port: number;
}

export interface Playbook {
  comment?: string | null;
  createdAt?: string;
  decidedAt?: string | null;
  kind?: string;
  pathGlobs?: string[];
  playbookId?: string;
  publishedAt?: string | null;
  reason?: string | null;
  required?: boolean;
  ruleKind?: string | null;
  status?: string;
  targetKind?: string;
  targetOwnerId?: string;
  text?: string;
  title?: string;
}

export interface PlaybookDraft {
  createdAt: string;
  draftId: string;
  orgId: string;
  orgName: string;
  reason?: string | null;
  ruleKind: string;
  sessionId: string;
  targetName?: string | null;
  targetOwnerId?: string | null;
  text: string;
  title: string;
}

export type PlaybookDraftAction = "send" | "discard";

export interface PolicyLimits {
  maxCapabilityUnitsPerTurn: JsSafeI64;
  maxStrongWorkersPerTurn: JsSafeI64;
  maxWorkersPerTurn: JsSafeI64;
}

export type PostReason = "shown" | "rateLimited" | "other";

export interface PresenceChat {
  minutes: number[];
  sessionId: string;
}

export type PresenceClientKind = "desktop" | "web";

export type PrewarmOutcome = "warming" | "kept" | "skipped";

export type PrewarmSkipReason = "disabled" | "not_claude" | "not_opted_in" | "worktree" | "agent" | "harness_disabled" | "unavailable" | "stale_defaults" | "consumed" | "pinned";

export type ProfilePurpose = "standard_orchestrator" | "premium_orchestrator" | "planner" | "implementer" | "verifier" | "reviewer" | "research" | "documentation" | "evaluator";

export type ProfileSelectionMode = "track_standard" | "pinned";

export interface Project {
  createdAt: string;
  id: string;
  name: string;
  path: string;
}

export type ProjectContainer = { kind: "root" } | { id: string; kind: "group" } | { id: string; kind: "project" };

export interface ProjectGroup {
  collapsed: boolean;
  color?: string | null;
  id: string;
  name: string;
  parentId?: string | null;
  position: number;
}

export interface ProjectItem {
  id: string;
  kind: ProjectItemKind;
}

export type ProjectItemKind = "group" | "project" | "workspace";

export interface ProjectLayout {
  groups: ProjectGroup[];
  places: ProjectPlace[];
}

export interface ProjectPlace {
  collapsed: boolean;
  groupId?: string | null;
  item: ProjectItem;
  position?: number | null;
}

export type PromptLayerSource = "reported" | "measured" | "estimated" | "unavailable";

export interface PromptLintWarningView {
  marker: string;
  message: string;
}

export type PromptProposalWorkerRole = "research" | "implementation" | "verification" | "planning" | "documentation";

export interface PromptProviderLayerStatus {
  adapter: string;
  bytes?: number | null;
  detail?: string | null;
  layer: string;
  source: PromptLayerSource;
}

export interface PromptRevisionAttribution {
  actorRole: string;
  actorSessionId: string;
  actorTurnId: string;
  proposalId: string;
  rationale: string;
}

export type PromptRevisionOperation = "override" | "delete" | "reset" | "restore";

export interface PromptRevisionView {
  attribution?: PromptRevisionAttribution | null;
  createdAt: string;
  id: number;
  operation: PromptRevisionOperation;
  restoredFromRevisionId?: number | null;
  state: PromptSectionStatePayload;
}

export type PromptSectionStatePayload = { state: "default" } | { state: "overridden"; text: string } | { state: "deleted" };

export interface PromptSectionView {
  bytes: number;
  defaultText: string;
  effectiveText?: string | null;
  id: string;
  lintWarnings: PromptLintWarningView[];
  revisions: PromptRevisionView[];
  state: PromptSectionStatePayload;
  tokenEstimate: number;
}

export interface PromptStackView {
  depth: number;
  sections: PromptSectionView[];
  target: string;
}

export type PromptTargetChoice = "orchestrator" | "worker:research" | "worker:implementation" | "worker:verification" | "worker:planning" | "worker:documentation" | "direct_session";

export interface ProtocolVersion {
  major: number;
  minor: number;
}

export type ProviderFailureCategory = "safety_block" | "harness_denial" | "usage_limit" | "rate_limit" | "capacity" | "auth" | "context_full" | "output_limit" | "model_unavailable" | "server_error" | "connection" | "aborted" | "unknown";

export type ProviderFailureSource = "typed" | "text";

export interface ProviderMemoryCommand {
  command: string;
  description: string;
  harness: string;
}

export interface PublishedAppBlock {
  appId: string;
  blockContentHash: string;
  blockId: string;
  intent: string;
  name: string;
  reads: string[];
  sampleArgs?: unknown;
  server: string;
  snapshot?: PublishedAppSnapshot | null;
  version: number;
  viewHtml: string;
  writes: string[];
}

export interface PublishedAppCall {
  arguments: unknown;
  result: unknown;
  tool: string;
}

export interface PublishedAppSnapshot {
  at: string;
  calls: PublishedAppCall[];
}

export interface PullRequestCheck {
  conclusion?: GithubCheckConclusion | null;
  logUrl: string;
  name: string;
  status: GithubCheckStatus;
  workflow: string;
}

export interface PullRequestCommit {
  abbreviatedOid: string;
  authors: GithubActor[];
  committedAt: string;
  messageBody: string;
  messageHeadline: string;
  oid: string;
}

export interface PullRequestDetail {
  additions: number;
  baseBranch: string;
  body: string;
  changedFiles: number;
  comments: GithubComment[];
  commits: PullRequestCommit[];
  deletions: number;
  labels: GithubLabel[];
  summary: PullRequestSummary;
}

export interface PullRequestFile {
  additions: number;
  deletions: number;
  patch?: string | null;
  path: string;
  previousPath?: string | null;
  status: string;
}

export type PullRequestState = "open" | "closed" | "merged";

export interface PullRequestSummary {
  author?: GithubActor | null;
  checks: CheckRollup;
  headBranch: string;
  isDraft: boolean;
  mergeStateStatus: string;
  mergeability: Mergeability;
  number: number;
  reviewDecision: ReviewDecision;
  state: PullRequestState;
  title: string;
  url: string;
}

export type PushRefusalReason = "no_checkout" | "worker_checkout" | "turn_active" | "detached_head" | "no_remote" | "ambiguous_remote" | "multiple_push_urls" | "mirror_remote" | "default_branch" | "default_branch_unknown" | "approval_unknown" | "approval_expired" | "approval_wrong_session" | "branch_changed" | "head_moved" | "remote_changed" | "non_fast_forward" | "auth_failed" | "timed_out" | "remote_unreachable" | "remote_rejected" | "hook_failed";

export type QuestionAction = "answer" | "decline" | "cancel";

export type QueuedInputDelivery = "delivered" | "nothingQueued" | "afterCurrentTurn" | "other";

export interface QueuedWorkerRequest {
  actualModel: string;
  attemptCount: JsSafeI64;
  blockedAt?: string | null;
  claimedAt?: string | null;
  createdAt: string;
  dispatchedSessionId?: string | null;
  expiresAt: string;
  id: string;
  lastError?: string | null;
  parentSessionId: string;
  queueStatus: string;
  request: unknown;
  sequence: JsSafeI64;
  turnId: string;
  updatedAt: string;
  workspaceId: string;
}

export interface RemoteBrowserConfig {
  bearerTokenEnv: string;
  enabled: boolean;
  endpoint: string;
}

export interface ReplaySessionEvent {
  createdAt: string;
  data: StructuredJson;
  id: number;
  itemId?: string | null;
  kind: string;
  protocolVersion: number;
  providerMeta: unknown;
  role?: string | null;
  sequence: number;
  sessionId: string;
  status?: string | null;
  text?: string | null;
  title?: string | null;
}

export interface RepositoryDivergence {
  currentState: unknown;
  selectedState?: unknown;
  status: string;
}

export interface RepositoryStamp {
  dirtyDigest: string;
  head: string;
}

export type RequestId = number | string;

export interface ResolvedChatSettings {
  access: ChatAccess;
  activeTurnInput: ActiveTurnInput;
  createWorktree: boolean;
  effort?: string | null;
  model: ChatModelChoice;
  projectId?: string | null;
  revision: ChatDefaultsRevision;
  sources: Record<string, string>;
  target: ChatLaunchTarget;
  workspaceId?: string | null;
}

export interface ResolvedMemoryModel {
  harness: string;
  model?: string | null;
  source: MemoryModelSource;
}

export type ResponseId = RequestId | null;

export type RestorationMode = "hot" | "native" | "native_fork" | "checkpoint_restored" | "fresh";

export type ResumeEligibility = "native" | "checkpoint_restored" | "fresh";

export interface ReviewActivityEntry {
  at: string;
  jobId: string;
  kind: ReviewActivityKind;
  passId: string;
  seq: number;
  text?: string | null;
  title?: string | null;
}

export type ReviewActivityKind = "prompt" | "message" | "tool" | "command" | "denied" | "error";

export type ReviewAutoMode = "off" | "mine" | "all";

export interface ReviewComment {
  author?: GithubActor | null;
  body: string;
  createdAt: string;
  databaseId?: number | null;
  id: string;
  replyToId?: string | null;
  url: string;
}

export type ReviewDecision = "none" | "approved" | "changesRequested" | "reviewRequired";

export type ReviewEvent = "approve" | "requestChanges" | "comment";

export interface ReviewFinding {
  agreedBy: number;
  body: string;
  category?: string | null;
  confidence: number;
  decidedAt?: string | null;
  decision: ReviewFindingDecision;
  editedBody?: string | null;
  fingerprint: string;
  fixedInSha?: string | null;
  githubCommentId?: string | null;
  hiddenReason?: string | null;
  id: string;
  jobId: string;
  line: number;
  outsideDiff: boolean;
  passId: string;
  passIds?: string[];
  path: string;
  postedAt?: string | null;
  ruleIds?: string[];
  severity: ReviewSeverity;
  side: ReviewSide;
  startLine?: number | null;
  title: string;
}

export interface ReviewFindingCounts {
  critical: number;
  major: number;
  minor: number;
  nit: number;
  total: number;
}

export type ReviewFindingDecision = "pending" | "kept" | "dropped" | "edited";

export interface ReviewFindingDecisionInput {
  decision: ReviewFindingDecision;
  editedBody?: string | null;
  findingId: string;
}

export type ReviewHandoff = "off" | "drafted" | "posted";

export interface ReviewHarnessStats {
  dropped: number;
  failed: number;
  findings: number;
  harness: string;
  kept: number;
  medianSeconds?: number | null;
  passes: number;
  spendMicrousd: number;
}

export interface ReviewJob {
  createdAt: string;
  error?: string | null;
  findingCounts: ReviewFindingCounts;
  finishedAt?: string | null;
  handoffAt?: string | null;
  handoffChat?: string | null;
  handoffNote?: string | null;
  handoffSessionId?: string | null;
  harnesses: string[];
  headSha: string;
  id: string;
  incrementalFromSha?: string | null;
  number: number;
  postMode: ReviewPostMode;
  postedReviewUrl?: string | null;
  prAuthor?: string | null;
  prTitle?: string | null;
  repoName?: string | null;
  repoOwner?: string | null;
  retryOf?: string | null;
  startedAt?: string | null;
  status: ReviewJobStatus;
  trigger: ReviewTrigger;
  workspaceId: string;
}

export interface ReviewJobSettings {
  autoReview?: ReviewAutoMode;
  defaultHarnesses?: string[];
  fallbackHarnesses?: string[];
  followTasteRules?: boolean;
  handoff?: ReviewHandoff;
  hideRepeatDrops?: boolean;
  incremental?: boolean;
  maxConcurrentReviews?: number;
  maxReviewWorktrees?: number;
  postMode?: ReviewPostMode;
  secondOpinion?: boolean;
  skipDraftPrs?: boolean;
}

export type ReviewJobStatus = "queued" | "preparing" | "reviewing" | "drafted" | "posting" | "posted" | "failed" | "cancelled" | "interrupted";

export interface ReviewOverviewFinding {
  createdAt: string;
  finding: ReviewFinding;
  harnesses: string[];
  number: number;
  prTitle?: string | null;
  repoName: string;
  repoOwner: string;
  workspaceId: string;
}

export interface ReviewOverviewStats {
  agreed: number;
  cancelled: number;
  dropped: number;
  edited: number;
  failed: number;
  findings: ReviewFindingCounts;
  fixedLater: number;
  kept: number;
  medianSeconds?: number | null;
  pending: number;
  posted: number;
  reviews: number;
  running: number;
  spendMicrousd: number;
  tokensIn: number;
  tokensOut: number;
  waiting: number;
}

export interface ReviewPass {
  attempt: number;
  costMicrousd: number;
  deniedRequests: number;
  effort?: string | null;
  error?: string | null;
  finishedAt?: string | null;
  harness: string;
  id: string;
  jobId: string;
  model?: string | null;
  sessionId?: string | null;
  slot: number;
  startedAt?: string | null;
  status: ReviewPassStatus;
  tasteRuleIds?: string[];
  tokensIn: number;
  tokensOut: number;
}

export type ReviewPassStatus = "running" | "done" | "failed" | "cancelled";

export type ReviewPostMode = "draft" | "auto";

export type ReviewSeverity = "critical" | "major" | "minor" | "nit";

export type ReviewSide = "LEFT" | "RIGHT";

export interface ReviewThread {
  comments: ReviewComment[];
  diffHunk?: string | null;
  id: string;
  isOutdated: boolean;
  isResolved: boolean;
  line?: number | null;
  originalLine?: number | null;
  path: string;
  viewerCanReply?: boolean;
  viewerCanResolve?: boolean;
  viewerCanUnresolve?: boolean;
}

export type ReviewTrigger = "manual" | "push";

export interface ReviewerHarnessSettings {
  effort?: Effort | null;
  model?: string | null;
}

export interface ReviewerSettings {
  harnesses?: Record<string, ReviewerHarnessSettings>;
  systemPrompt?: string;
}

export type RiskTier = "low" | "medium" | "high";

export type RouterMode = "disabled" | "shadow" | "autonomous";

export interface RouterPreferences {
  excludedHarnesses?: string[];
  excludedModels?: string[];
  minimumPassBps: number;
  mode: RouterMode;
  pinnedHarness?: string | null;
  pinnedModel?: string | null;
}

export interface RoutingEvaluationRun {
  confidenceBps?: number | null;
  createdAt: string;
  decisionId: string;
  detail?: string | null;
  evaluatorVersion: string;
  evidenceDigest?: string | null;
  harness: string;
  model: string;
  observedTokens: number;
  runId: string;
  scoreBps?: number | null;
  spendMicrousd: number;
  status: string;
  updatedAt: string;
}

export interface RoutingEvaluationSettings {
  harness?: string | null;
  mode: string;
  model?: string | null;
  scopeKey: string;
}

export interface RpcError {
  code: number;
  data?: unknown;
  message: string;
}

export interface RpcFailure {
  error: RpcError;
  id: ResponseId;
  jsonrpc: JsonRpcVersion;
}

export interface RpcSuccess {
  id: ResponseId;
  jsonrpc: JsonRpcVersion;
  result: unknown;
}

export interface SandboxCapabilities {
  gpu?: GpuKind | null;
  maxCpus: number;
  maxDiskGib: number;
  maxMemoryMib: number;
}

export type SandboxMode = "read_only" | "workspace_write" | "danger_full_access";

export interface SavedApiKey {
  hosts: string[];
  kind: string;
  name: string;
  needsValue?: boolean;
}

export type ScreenTimeAgentHistory = "complete" | "counting";

export interface ScreenTimeDay {
  agentSeconds: number;
  day: string;
  humanSeconds: number;
}

export interface ScreenTimeHarness {
  agentSeconds: number;
  chats: number;
  harness: string;
}

export interface ScreenTimeHour {
  agentSeconds: number;
  hour: number;
  humanSeconds: number;
}

export interface ScreenTimeProject {
  agentSeconds: number;
  chats: number;
  humanSeconds: number;
  name: string;
  projectId?: string | null;
  pullRequests: number;
}

export interface ScreenTimePullRequest {
  number: number;
  openedDay: string;
  repo: string;
  state: ScreenTimePullRequestState;
  title: string;
  url: string;
}

export type ScreenTimePullRequestState = "open" | "merged" | "closed" | "unknown";

export interface ScreenTimePullRequests {
  closed: number;
  merged: number;
  open: number;
  opened: number;
  recent: ScreenTimePullRequest[];
  repos: ScreenTimeRepo[];
}

export interface ScreenTimeRepo {
  merged: number;
  opened: number;
  repo: string;
}

export interface ScreenTimeTotals {
  agentSeconds: number;
  agentSinceDay?: string | null;
  humanSeconds: number;
  humanSinceDay?: string | null;
}

export interface SecretInterception {
  detector: string;
  reference: string;
}

export interface ServerInfo {
  name: string;
  version: string;
}

export interface Session {
  account?: string | null;
  activeTurnId?: string | null;
  autoMode?: boolean | null;
  autoNonInteractive?: boolean | null;
  autoRunState?: AutoRunState | null;
  backgroundTasks?: number | null;
  contextPercent?: JsSafeI64 | null;
  continuationFidelity: ContinuationFidelity;
  cwd?: string | null;
  depth?: JsSafeI64 | null;
  effort?: string | null;
  endedAt?: string | null;
  forkParentEntryId?: string | null;
  forkParentSessionId?: string | null;
  harness: StoredHarnessId;
  id: string;
  incognito?: boolean | null;
  kind: string;
  label: string;
  metricSource: string;
  model?: string | null;
  parentSessionId?: string | null;
  providerSessionId?: string | null;
  requestedTier?: CapabilityTier | null;
  restorationMode: RestorationMode;
  speed?: string | null;
  startedAt?: string | null;
  status: SessionStatus;
  stopReason?: SessionStopReason | null;
  title?: string | null;
  titleLadder?: string[];
  usagePercent?: JsSafeI64 | null;
  workspaceId?: string | null;
}

export type SessionChangesUnavailable = "no_folder" | "not_git" | "no_turns" | "snapshot_failed";

export interface SessionEntry {
  contextVisibility: string;
  createdAt: string;
  id: string;
  kind: string;
  parentEntryId?: string | null;
  payload: unknown;
  providerEventId?: string | null;
  semanticSchemaVersion: JsSafeI64;
  sequence: JsSafeI64;
  sessionId: string;
  tokenEstimate?: JsSafeI64 | null;
}

export interface SessionEntryWindowSummary {
  returned: JsSafeI64;
  total: JsSafeI64;
  trimmedPayloads: JsSafeI64;
}

export interface SessionForestSnapshot {
  activeProcessEntries?: SessionEntry[];
  completion?: CompletionSummary | null;
  entries: SessionEntry[];
  entryWindow: SessionEntryWindowSummary;
  head?: SessionHead | null;
  leaves: SessionEntry[];
  policyLimits: PolicyLimits;
  reasons: BridgeEvent[];
  repositoryDivergence: RepositoryDivergence;
  sessionId: string;
  usage: UsageLedgerRow[];
  workerLeases: WorkerLease[];
  workerQueue: QueuedWorkerRequest[];
  workerRuntimes: WorkerRuntimeRecord[];
}

export interface SessionHead {
  activeEntryId?: string | null;
  latestCheckpointEntryId?: string | null;
  nativeProviderSessionId?: string | null;
  restorationMode: RestorationMode;
  resumeEligibility: ResumeEligibility;
  sessionId: string;
  updatedAt: string;
}

export interface SessionPullRequest {
  attachedAt: string;
  attribution: string;
  checkDetails: PullRequestCheck[];
  checks: CheckRollup;
  error?: string | null;
  fetchedAt?: string | null;
  headBranch: string;
  headSha: string;
  isDraft: boolean;
  mergeability?: Mergeability;
  number: number;
  stale: boolean;
  state: PullRequestState;
  title: string;
  url: string;
}

export interface SessionRecallHit {
  createdAt: string;
  entryId: string;
  kind: string;
  sequence: number;
  snippet: string;
}

export type SessionStatus = "idle" | "starting" | "working" | "waiting" | "warm" | "checkpointing" | "ready" | "stopped" | "resuming" | "restored" | "failed" | "completed" | "cancelled";

export type SessionStopReason = "interrupted";

export interface SharedCapabilityItem {
  kind: SharedCapabilityKind;
  name: string;
}

export type SharedCapabilityKind = "skill" | "command" | "agent" | "outputStyle" | "instructions" | "mcpServer" | "plugin" | "prompt";

export type SharedCapabilityLayout = "linked" | "shadowHome" | "ownFolder";

export type SharedPageState = "live" | "offline" | "revoked";

export type SkillAction = "install" | "rollback" | "uninstall";

export type SkillProvider = "codex" | "claude" | "opencode";

export interface SkippedMemoryModel {
  harness: string;
  model?: string | null;
  reason: string;
  source: MemoryModelSource;
}

export interface SlashCommand {
  description: string;
  harness: string;
  kind: string;
  name: string;
}

export interface SlashCommandResolve {
  harness: string;
  kind: string;
  name: string;
  switchHarness: boolean;
}

export type SourceControlArea = "staged" | "unstaged" | "untracked" | "committed";

export interface SourceControlCompare {
  ahead: number;
  baseRef: string;
  behind: number;
  entries: SourceControlEntry[];
  entriesTruncated: boolean;
  mergeBase: string;
}

export interface SourceControlEntry {
  additions?: number | null;
  area: SourceControlArea;
  binary: boolean;
  deletions?: number | null;
  path: string;
  previousPath?: string | null;
  status: SourceControlStatus;
}

export type SourceControlStatus = "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted";

export interface SpeedTier {
  description?: string | null;
  id: string;
  label: string;
}

export type StateOperation = "close" | "reopen";

export type StoredHarnessId = string;

export interface StructuredItem {
  excerpt: string;
  kind: string;
  title: string;
}

export type StructuredJson = Record<string, unknown> | unknown[];

export interface StructuredView {
  createdAt: string;
  harness?: string | null;
  items: StructuredItem[];
  kind: string;
  model?: string | null;
  stale: boolean;
  summary: string;
  tags: string[];
  title: string;
  workspaceId?: string | null;
}

export type SuggestionFallbackReason = "unknown_model" | "unauthorized" | "rate_limited";

export interface SuggestionSettings {
  enabled: boolean;
  model: string;
  provider: string;
}

export interface SyncCollectionStatus {
  collection: string;
  enabled: boolean;
  lastError?: string | null;
  lastSyncedAt?: string | null;
  pending: number;
  policyReason?: string | null;
}

export interface SyncDevice {
  current: boolean;
  id: string;
  lastSeenAt?: string | null;
  name: string;
  platform: string;
}

export interface SyncManagedNotice {
  acknowledged: boolean;
  organizationName: string;
}

export interface SyncTelemetry {
  level: number;
  noticePending: boolean;
  organizationName: string;
  repositories?: string[] | null;
}

export interface TasteCheckout {
  path: string;
  title: string;
  workspaceId: string;
}

export interface TasteFileChange {
  after: string;
  before: string;
  changed: boolean;
  path: string;
}

export interface TasteRuleUpdate {
  body: string;
  recordId: string;
}

export interface TasteSignal {
  at: string;
  harness?: string | null;
  id: string;
  path?: string | null;
  prNumber?: number | null;
  severity?: string | null;
  source: string;
  title?: string | null;
  verdict: string;
  weight: number;
}

export interface TeamBudget {
  month: string;
  monthMicrousd?: number | null;
  name: string;
  percent: number;
  spentMicrousd?: number | null;
  state: TeamBudgetState;
  targetKind: TeamBudgetTarget;
}

export type TeamBudgetState = "warning" | "over";

export type TeamBudgetTarget = "org" | "team" | "person";

export interface TeamTelemetryScope {
  repositories?: string[] | null;
}

export interface TerminalRecord {
  agentId?: string | null;
  agentSessionId?: string | null;
  agentStartedAt?: string | null;
  agentTitle?: string | null;
  chatId?: string | null;
  closedAt?: string | null;
  cols: number;
  command?: string | null;
  createdAt: string;
  cwd: string;
  exitCode?: number | null;
  generation: string;
  historyTruncated?: boolean;
  lastActiveAt?: string | null;
  rows: number;
  status: string;
  terminalId: string;
  title: string;
  workspaceId: string;
}

export interface TerminalSearchHit {
  record: TerminalRecord;
  snippet: string;
}

export type ThemePreference = "system" | "light" | "dark";

export type ThemeSkin = "graphite" | "vibrancy" | "omarchy";

export type ToolCallsInChat = "showAll" | "hideSuccessful" | "hideAll" | "zen";

export type TrailAddedBy = "person" | "auto";

export interface TrailBriefItem {
  defaultOn: boolean;
  id: string;
  label: string;
  tokens: number;
}

export interface TrailCandidate {
  at: string;
  detail?: string | null;
  harness?: string | null;
  member: TrailMemberRef;
  onTrailId?: string | null;
  onTrailTitle?: string | null;
  title: string;
}

export interface TrailDetail {
  branch?: string | null;
  events: TrailEvent[];
  members: TrailMember[];
  open: TrailOpenItem[];
  summary: TrailSummary;
}

export interface TrailEvent {
  addedBy: TrailAddedBy;
  at: string;
  detail?: string | null;
  excerpt?: string | null;
  harness?: string | null;
  id: string;
  kind: TrailEventKind;
  member: TrailMemberRef;
  sessionId?: string | null;
  title: string;
  tone: TrailTone;
  url?: string | null;
}

export type TrailEventKind = "issue" | "note" | "chat" | "pullRequest" | "checks" | "message" | "removed";

export interface TrailHarnessCount {
  chats: number;
  harness: string;
}

export interface TrailLastEvent {
  at: string;
  title: string;
}

export interface TrailMember {
  addedAt: string;
  addedBy: TrailAddedBy;
  kind: TrailMemberKind;
  ref: string;
}

export type TrailMemberKind = "issue" | "note" | "session" | "pullRequest" | "outgoing";

export interface TrailMemberRef {
  kind: TrailMemberKind;
  ref: string;
}

export interface TrailOpenItem {
  kind: TrailOpenKind;
  label: string;
  member: TrailMemberRef;
  url?: string | null;
}

export type TrailOpenKind = "failingCheck" | "unsentDraft" | "chatWaiting";

export type TrailState = "needsYou" | "inProgress" | "shipped";

export interface TrailSummary {
  archivedAt?: string | null;
  createdAt: string;
  harnesses: TrailHarnessCount[];
  id: string;
  lastEvent?: TrailLastEvent | null;
  memberCount: number;
  needsYouReason?: string | null;
  sessionIds: string[];
  stage: number;
  state: TrailState;
  title: string;
  updatedAt: string;
  workspaceId?: string | null;
}

export type TrailTone = "plain" | "success" | "warning" | "danger";

export type TranscriptExportScope = "active_branch" | "forest";

export interface TurnImage {
  base64Data: string;
  mediaType: string;
}

export type UnavailableKind = "cannot_start" | "not_ready";

export interface UnreadablePersonalApp {
  id: string;
  pinned?: number | null;
  version: number;
}

export interface UsageAccountMetric {
  id: string;
  label: string;
  value: UsageMetric;
}

export interface UsageBucket {
  cacheSavingsMicrousd: number;
  costMicrousd: number;
  costSource: UsageCostSource;
  day: string;
  harness: string;
  hourStart?: string | null;
  model: string;
  records: number;
  sessions?: number | null;
  totals: UsageBucketTotals;
  unpricedRecords: number;
}

export interface UsageBucketTotals {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  uncachedInputTokens: number;
}

export type UsageCostSource = "provider_reported" | "model_priced" | "unpriced";

export type UsageCoverageState = "complete" | "partial" | "stale" | "unsupported" | "unreadable" | "empty";

export interface UsageDailyOverview {
  day: string;
  usage: UsagePeriodOverview;
}

export type UsageHistoryOrigin = "local" | "dashboard";

export interface UsageHistoryScanOutcome {
  agent: string;
  capability: UsageImporterCapability;
  coverage: UsageCoverageState;
  location: string;
  nextCursor?: string | null;
  provider: string;
  recordsImported: number;
  recordsSkipped: number;
  sourceId: string;
  warning?: string | null;
}

export interface UsageHistorySource {
  agent: string;
  capability: UsageImporterCapability;
  coverageEndAt?: string | null;
  coverageReason?: string | null;
  coverageStartAt?: string | null;
  coverageState: UsageCoverageState;
  detectedVersion?: string | null;
  id: string;
  lastError?: string | null;
  lastSuccessfulScanAt?: string | null;
  location: string;
  origin?: UsageHistoryOrigin;
  provider: string;
  recordsImported: number;
  recordsSkipped: number;
}

export type UsageImporterCapability = "supported" | "unsupported";

export interface UsageInsightDay {
  day: string;
  processedTokens: number;
  prompts: number;
}

export interface UsageInsightGithub {
  awaitingReview: number;
  draftPrs: number;
  failingChecks: number;
  openPrs: number;
  repositories: number;
}

export interface UsageInsightHarness {
  costMicrousd: number;
  harness: string;
  processedTokens: number;
  prompts: number;
  records: number;
  sessions: number;
}

export interface UsageInsightHighlight {
  detail: string;
  title: string;
  tone: UsageInsightTone;
}

export interface UsageInsightHour {
  hour: number;
  prompts: number;
}

export interface UsageInsightTheme {
  example?: string | null;
  label: string;
  share: number;
}

export type UsageInsightTone = "neutral" | "good" | "watch";

export interface UsageInsightsReport {
  days: UsageInsightDay[];
  github?: UsageInsightGithub | null;
  harnesses: UsageInsightHarness[];
  headline: string;
  highlights: UsageInsightHighlight[];
  hours: UsageInsightHour[];
  promptsAnalysed: number;
  recommendations: string[];
  summary: string;
  themes: UsageInsightTheme[];
}

export type UsageInsightsStatus = "ready" | "unavailable" | "failed" | "empty";

export interface UsageLedgerRow {
  account?: string | null;
  cacheReadTokens?: JsSafeI64 | null;
  cacheSavingsMicrousd?: JsSafeI64 | null;
  cacheWriteTokens?: JsSafeI64 | null;
  capabilityUnits: JsSafeI64;
  contextPercent?: JsSafeI64 | null;
  contextUsedTokens?: JsSafeI64 | null;
  contextWindowTokens?: JsSafeI64 | null;
  costMicrousd?: JsSafeI64 | null;
  costSource?: string | null;
  createdAt: string;
  crossHarnessReuse?: string | null;
  harness?: string | null;
  id: JsSafeI64;
  inputTokens?: JsSafeI64 | null;
  model?: string | null;
  outputTokens?: JsSafeI64 | null;
  prefixTokenEstimate?: JsSafeI64 | null;
  promptSchemaVersion?: JsSafeI64 | null;
  providerRecordId?: string | null;
  reasoningTokens?: JsSafeI64 | null;
  restorationMode?: string | null;
  role?: string | null;
  runtimeMs?: JsSafeI64 | null;
  servingModel?: string | null;
  sessionId?: string | null;
  source: string;
  stablePrefixHash?: string | null;
  stablePrefixId?: string | null;
  taskFamily?: string | null;
  turnId?: string | null;
  uncachedInputTokens?: JsSafeI64 | null;
  workspaceId: string;
}

export interface UsageMetric {
  source?: UsageMetricSource | null;
  status: UsageMetricStatus;
  value?: number | null;
}

export type UsageMetricSource = "reported" | "measured" | "estimated";

export type UsageMetricStatus = "current" | "stale" | "unavailable";

export interface UsageModelOverview {
  cacheTokens: UsageMetric;
  costMicrousd: UsageMetric;
  inputTokens: UsageMetric;
  model: string;
  outputTokens: UsageMetric;
  totalTokens: UsageMetric;
}

export interface UsageOverviewSnapshot {
  account?: string | null;
  accountId?: string | null;
  accountLabel?: string | null;
  accountMetrics?: UsageAccountMetric[];
  coverage: string;
  daily?: UsageDailyOverview[];
  error?: string | null;
  generatedAt: number;
  month: UsagePeriodOverview;
  observedAt?: number | null;
  plan?: string | null;
  provider: string;
  quotaSource?: string | null;
  resetCredits?: UsageResetCredits | null;
  schemaVersion: number;
  today: UsagePeriodOverview;
  windows: UsageQuotaWindow[];
}

export interface UsagePeriodOverview {
  costMicrousd: UsageMetric;
  models: UsageModelOverview[];
  tokens: UsageMetric;
}

export interface UsagePriceOverride {
  cacheReadMicrousdPerMtok?: number | null;
  cacheWriteMicrousdPerMtok?: number | null;
  inputMicrousdPerMtok: number;
  model: string;
  outputMicrousdPerMtok: number;
  updatedAt: string;
}

export interface UsagePricingStatus {
  fetchedAt?: string | null;
  knownModels: number;
  overrides: number;
  snapshotDate: string;
  source: string;
  status: string;
}

export interface UsageQuotaWindow {
  id: string;
  label: string;
  resetsAt?: number | null;
  usedPercent: UsageMetric;
  windowMinutes?: number | null;
}

export interface UsageResetCredit {
  clears: string[];
  expiresAt?: number | null;
  grantedAt?: number | null;
  id: string;
  program?: string | null;
  requiresLimit?: boolean | null;
  title?: string | null;
  usableNow?: boolean | null;
}

export interface UsageResetCredits {
  availableCount?: number | null;
  credits: UsageResetCredit[];
  detailsKnown: boolean;
  nextExpiresAt?: number | null;
}

export type UsageResolution = "day" | "hour";

export interface UsageSummarySource {
  agent: string;
  coverageReason?: string | null;
  coverageState: string;
  id: string;
  lastSuccessfulScanAt?: string | null;
  origin?: UsageHistoryOrigin;
  provider: string;
  recordsImported: number;
  recordsSkipped: number;
}

export interface VerifierCandidate {
  eligible: boolean;
  exclusionReasons: string[];
  manifest: VerifierManifest;
}

export interface VerifierManifest {
  checks: string[];
  differentModelFamily: boolean;
  evidenceRequired?: string[];
  id: string;
  kind: EvalKind;
  requiredCapabilities?: string[];
  triggers?: string[];
}

export type VoiceAudioEncoding = "pcm_s16_le";

export type VoiceAvailability = "ready" | "needsSetup" | "unsupported" | "failed";

export interface VoiceCloudModelInfo {
  description: string;
  id: string;
  name: string;
  provider: VoiceCloudProviderId;
  streaming: boolean;
}

export type VoiceCloudProviderId = "deepgram" | "groq" | "openai" | "soniox" | "elevenlabs" | "mistral";

export interface VoiceCloudProviderInfo {
  description: string;
  hasApiKey: boolean;
  id: VoiceCloudProviderId;
  models: VoiceCloudModelInfo[];
  name: string;
  streaming: boolean;
}

export interface VoiceLocalModelInfo {
  active: boolean;
  description: string;
  downloadBytes: number;
  family: string;
  id: string;
  installed: boolean;
  languages: string[];
  license: string;
  licenseUrl: string;
  name: string;
  streaming: boolean;
}

export type VoiceLocalSetupState = "notInstalled" | "downloadingRuntime" | "downloadingModel" | "installing" | "ready" | "failed" | "unsupported";

export type VoiceProcessingLocation = "onDevice" | "remote";

export interface VoiceProviderCapability {
  channels: number;
  encoding: VoiceAudioEncoding;
  maxChunkBytes: number;
  maxSessionBytes: number;
  processing: VoiceProcessingLocation;
  provider: VoiceProviderId;
  recoveryAction?: VoiceRecoveryAction | null;
  sampleRate: number;
  state: VoiceAvailability;
  supportedLocales: string[];
  unavailableReason?: string | null;
}

export type VoiceProviderId = "local" | "cloud" | "codex";

export type VoiceRecoveryAction = "setup" | "retry";

export type VoiceTranscriptKind = "started" | "partial" | "delta" | "final" | "error" | "closed";

export type WaitState = "finished" | "failed" | "needsYou" | "idle" | "other";

export interface WorkBriefLimits {
  costCeilingMicrousd?: number | null;
  maxOutputTokens?: number | null;
  maxToolCalls: number;
  maxTurns: number;
  maxWallSeconds: number;
}

export type WorkBriefReceiptOutcome = "started" | "observed" | "refused";

export interface WorkBriefRun {
  completedAt?: string | null;
  failureCode?: string | null;
  failureDetail?: string | null;
  id: string;
  outputDigest?: string | null;
  profileReference?: string | null;
  sessionId?: string | null;
  startedAt: string;
  status: WorkBriefRunStatus;
  trigger: WorkBriefTrigger;
  usage?: WorkRunUsage | null;
}

export type WorkBriefRunStatus = "running" | "succeeded" | "failed" | "cancelled" | "skipped";

export type WorkBriefTrigger = "manual" | "focus" | "schedule";

export interface WorkBriefingConnector {
  connected?: boolean | null;
  family: string;
  id: string;
}

export interface WorkBriefingHarness {
  available: boolean;
  connectors: WorkBriefingConnector[];
  defaultModel?: string | null;
  id: string;
  label: string;
  models: WorkBriefingModel[];
  reason?: string | null;
  supported: boolean;
}

export interface WorkBriefingModel {
  defaultForBriefing: boolean;
  id: string;
  label: string;
  tier: string;
}

export interface WorkBriefingProfile {
  effort?: Effort | null;
  harness: HarnessId;
  model: string;
}

export type WorkEvidenceTarget = { host: string; kind: "externalLink"; url: string } | { kind: "session"; sessionId: string };

export interface WorkFact {
  action: WorkFactAction;
  actionableAt: string;
  dedupeKey: string;
  detail?: string | null;
  freshness: WorkFactFreshness;
  kind: WorkFactKind;
  observedAt: string;
  severity: WorkFactSeverity;
  target: WorkFactTarget;
  title: string;
}

export type WorkFactAction = { attemptId: string; checkId: string; kind: "reviewCompletionCheck"; sessionId: string } | { approvalSequence?: number | null; kind: "answerApproval"; sessionId: string } | { kind: "refreshWorkspaceBase"; sessionId: string; workspaceId: string } | { kind: "refreshBaseObservation"; sessionId: string; workspaceId: string };

export type WorkFactFreshness = "live" | "stale" | "unknown";

export type WorkFactKind = "failed_completion_check" | "blocked_worker_queue_item" | "actionable_approval" | "workspace_behind_base";

export type WorkFactSeverity = "blocking" | "attention" | "info";

export type WorkFactTarget = { kind: "session"; sessionId: string } | { kind: "workspace"; sessionId?: string | null; workspaceId: string } | { attemptId: string; kind: "completionAttempt"; sessionId: string } | { kind: "workerQueueItem"; queueId: string; workspaceId: string };

export interface WorkRunUsage {
  cachedInputTokens: JsSafeU64;
  costMicrousd?: number | null;
  inputTokens: JsSafeU64;
  outputTokens: JsSafeU64;
  toolCalls: number;
  turns: number;
}

export interface WorkSettings {
  briefing?: WorkBriefingProfile | null;
  cooldownMinutes: number;
  enabledConnectorInstances: string[];
  limits: WorkBriefLimits;
  refreshIntervalMinutes?: number | null;
  refreshOnFocus: boolean;
}

export interface WorkSourceCoverage {
  connectorFamily: string;
  connectorInstanceId: string;
  detail?: string | null;
  observedAt?: string | null;
  status: WorkSourceStatus;
}

export type WorkSourceStatus = "ineligible" | "eligible" | "consulted" | "succeeded" | "failed" | "auth_required";

export interface WorkSuggestions {
  detail?: string | null;
  state: WorkSuggestionsState;
}

export type WorkSuggestionsState = "not_configured" | "provider_unsupported" | "running" | "degraded" | "ready";

export interface WorkTask {
  canonicalResourceId?: string | null;
  confidenceBps: number;
  connectorInstanceId: string;
  createdAt: string;
  evidenceDigest?: string | null;
  evidenceObservedAt?: string | null;
  evidenceTarget?: WorkEvidenceTarget | null;
  fingerprint?: string | null;
  id: string;
  missCount: number;
  pinned: boolean;
  rank: number;
  snoozedUntil?: string | null;
  sourceActivityAt?: string | null;
  sourceKind: string;
  state: WorkTaskState;
  title: string;
  updatedAt: string;
  why: string;
  workspaceId?: string | null;
}

export type WorkTaskActionKind = "done" | "snooze" | "dismiss" | "restore";

export type WorkTaskState = "active" | "snoozed" | "done" | "dismissed" | "stale";

export interface WorkerLease {
  capabilityTier: string;
  createdAt: string;
  expiresAt?: string | null;
  leaseStatus: string;
  ownedPaths: unknown;
  role: string;
  sessionId: string;
  taskFamily: string;
  updatedAt: string;
  workspaceId: string;
  writeMode: string;
}

export interface WorkerRepositoryBinding {
  baseBranch?: string | null;
  baseCommit?: string | null;
  baselineDirtyPaths: string[];
  changedPaths: string[];
  createdAt: string;
  detail?: string | null;
  diffstat?: string | null;
  dirty: boolean;
  head?: string | null;
  parentSessionId: string;
  sessionId: string;
  state: string;
  taskWorktreePath: string;
  updatedAt: string;
  workspaceId: string;
  worktreeBranch: string;
  worktreePath: string;
}

export interface WorkerRuntimeRecord {
  compatibilityKey: string;
  failureClass?: string | null;
  lastActivityAt?: string | null;
  lastResult?: unknown;
  lifecycleState: string;
  parentSessionId: string;
  progressSummary?: string | null;
  resultStatus: string;
  retryCount: JsSafeI64;
  sessionId: string;
  taskFamily: string;
  updatedAt: string;
  waitingReason?: string | null;
  waitingSince?: string | null;
  warmUntil?: string | null;
  worktreeBranch?: string | null;
  worktreePath?: string | null;
}

export interface WorkerSettings {
  automaticRetry: boolean;
  defaultHarness?: string | null;
  maxConcurrentWorkers: number;
  maxWorkersPerTurn: number;
  providerFailover: boolean;
  stallTimeoutSeconds: number;
  warmRetentionMinutes: number;
}

export interface Workflow {
  approved: boolean;
  approvedAt?: string | null;
  approvedByMe?: boolean | null;
  createdAt: string;
  definition: WorkflowDefinition;
  disabledReason?: string | null;
  enabled: boolean;
  id: string;
  myAlwaysAllow?: string[] | null;
  owner?: WorkflowOwner | null;
  readOnly?: boolean | null;
  repoFileError?: string | null;
  repoFilePath?: string | null;
  revision: number;
  revisionId: string;
  updatedAt: string;
}

export interface WorkflowBatch {
  cron: string;
  timezone: string;
}

export type WorkflowConnectorState = "connected" | "needs_sign_in" | "missing" | "unknown";

export interface WorkflowConnectorStatus {
  server: string;
  state: WorkflowConnectorState;
}

export interface WorkflowDefinition {
  alwaysAllow?: string[];
  budget: WorkBriefLimits;
  expectedResult?: string;
  files: WorkflowFiles;
  grants?: WorkflowGrant[];
  name: string;
  notify?: WorkflowNotify;
  projectId?: string | null;
  steps: WorkflowStep[];
  trigger: WorkflowTrigger;
}

export interface WorkflowDraft {
  definition: WorkflowDefinition;
  notes: string[];
}

export type WorkflowEventKind = "slack_mention" | "slack_direct_message" | "slack_thread_reply" | "github_pull_request_opened" | "github_issue_opened" | "github_review_requested" | "gmail_message_received" | "linear_issue_assigned" | "notion_page_created";

export interface WorkflowEventSample {
  key: string;
  kind: WorkflowEventKind;
  occurredAt: string;
  payload?: unknown;
  title: string;
  url?: string | null;
}

export type WorkflowFiles = "none" | "worktree";

export interface WorkflowGrant {
  read: boolean;
  server: string;
  write: WorkflowWriteAccess;
}

export interface WorkflowHarnessOption {
  available: boolean;
  connectorsAllowed: boolean;
  connectorsReason?: string | null;
  defaultModel?: string | null;
  id: string;
  label: string;
  models: WorkBriefingModel[];
  worktreeAllowed: boolean;
}

export type WorkflowImportFormat = "n8n" | "zapier";

export interface WorkflowNotify {
  onSuccess?: boolean;
}

export interface WorkflowOwner {
  id: string;
  kind: string;
  name: string;
}

export interface WorkflowRun {
  costMicrousd?: number | null;
  createdAt: string;
  dryRun: boolean;
  event?: WorkflowEventSample | null;
  eventCount?: number;
  failureCode?: string | null;
  finishedAt?: string | null;
  id: string;
  missedSlots: number;
  quotaUnknown: boolean;
  revisionId: string;
  scheduledFor?: string | null;
  sessionId?: string | null;
  startedAt?: string | null;
  status: WorkflowRunStatus;
  steps?: WorkflowRunStep[];
  summary?: string | null;
  tokens?: number | null;
  triggerKind: WorkflowTriggerKind;
  unread: boolean;
  workflowId: string;
}

export type WorkflowRunStatus = "queued" | "waiting_quota" | "running" | "waiting_approval" | "succeeded" | "unverified" | "failed" | "cancelled" | "skipped";

export interface WorkflowRunStep {
  costMicrousd?: number | null;
  failureCode?: string | null;
  finishedAt?: string | null;
  harness: HarnessId;
  index: number;
  model: string;
  sessionId: string;
  startedAt: string;
  status: WorkflowRunStatus;
  summary?: string | null;
  tokens?: number | null;
}

export interface WorkflowServerOption {
  connected?: boolean | null;
  family: string;
  id: string;
}

export interface WorkflowSettings {
  maxConcurrentRuns?: number;
  paused: boolean;
  quotaReservePercent: number;
}

export interface WorkflowStep {
  action?: WorkflowStepAction | null;
  effort?: string | null;
  files?: WorkflowFiles | null;
  harness: HarnessId;
  instructions: string;
  model: string;
  servers?: string[] | null;
}

export type WorkflowStepAction = { kind: "orgInsight"; orgId: string; scope: OrgInsightScope };

export interface WorkflowSummary {
  approved: boolean;
  averageRunCostMicrousd?: number | null;
  connectors?: WorkflowConnectorStatus[];
  disabledReason?: string | null;
  enabled: boolean;
  files: WorkflowFiles;
  harness: HarnessId;
  id: string;
  lastRun?: WorkflowRun | null;
  model: string;
  monthlyCostEstimateMicrousd?: number | null;
  name: string;
  nextRunAt?: string | null;
  owner?: WorkflowOwner | null;
  projectId?: string | null;
  readOnly?: boolean | null;
  repoFileError?: string | null;
  repoFilePath?: string | null;
  trigger: WorkflowTrigger;
  updatedAt: string;
}

export interface WorkflowTemplate {
  definition: WorkflowDefinition;
  description: string;
  id: string;
  missing: string[];
  name: string;
  needs: string[];
  needsProject: boolean;
  ready: boolean;
}

export type WorkflowTrigger = { kind: "manual" } | { cron: string; kind: "schedule"; timezone: string } | { batch?: WorkflowBatch | null; channel?: string | null; event: WorkflowEventKind; from?: string | null; kind: "event"; repo?: string | null };

export type WorkflowTriggerKind = "manual" | "schedule" | "catch_up" | "event";

export type WorkflowWriteAccess = "never" | "ask";

export interface Workspace {
  additions: JsSafeI64;
  branch?: string | null;
  city?: string | null;
  createdAt: string;
  deletions: JsSafeI64;
  dirtyFiles: JsSafeI64;
  id: string;
  path?: string | null;
  projectId?: string | null;
  status: SessionStatus;
  title: string;
}

export type WorkspaceChangeKind = "added" | "modified" | "deleted" | "renamed" | "mode_only";

export interface WorkspaceChangesResult {
  baseCommit?: string | null;
  files: WorkspaceFileChange[];
  filesTruncated: boolean;
  repositoryState: WorkspaceRepositoryState;
  totalFiles?: number | null;
}

export interface WorkspaceFileChange {
  additions: number;
  binary: boolean;
  changeKind: WorkspaceChangeKind;
  deletions: number;
  importance: RiskTier;
  labels: string[];
  lowSignal: boolean;
  patch: string;
  patchTruncated: boolean;
  path: string;
  previousPath?: string | null;
}

export type WorkspaceRepositoryState = "normal" | "unborn" | "not_git";

export type WorkspaceSessionKind = "orchestrator" | "direct";

export interface WorktreeInventoryEntry {
  assessedAt?: string | null;
  branch?: string | null;
  createdAt: string;
  disposition?: string | null;
  id: string;
  idleSeconds: number;
  kind: string;
  lastUsedAt: string;
  ownerSessionId?: string | null;
  ownerWorkspaceId?: string | null;
  path: string;
  repoRoot: string;
  retainedReason?: string | null;
  sizeBytes?: number | null;
  sizeMeasuredAt?: string | null;
  state: string;
}

export interface WorktreeRepositoryUsage {
  count: number;
  overBudget: boolean;
  reclaimableBytes: number;
  repoRoot: string;
  sizeBytes: number;
}

export interface RpcRequest {
  id: RequestId;
  jsonrpc: JsonRpcVersion;
  method: string;
  params?: Params;
}

export type RpcResponse = RpcSuccess | RpcFailure;

export interface RpcNotification {
  jsonrpc: JsonRpcVersion;
  method: string;
  params?: Params;
}

export interface CancelParams {
  id: RequestId;
}

export interface HandshakeRequest {
  authToken?: string | null;
  client: ClientInfo;
  protocolVersion: ProtocolVersion;
}

export interface HandshakeResponse {
  buildId?: string | null;
  capabilities: string[];
  protocolVersion: ProtocolVersion;
  server: ServerInfo;
}

export interface HealthResult {
  adapters: AdapterDescriptor[];
  database: string;
  deployment?: DeploymentInfo;
  harnesses: Record<string, boolean>;
  ok: boolean;
  snapshot_count: number;
  snapshot_directory: string;
  snapshot_total_bytes: number;
  telemetry_database: string;
  version: string;
  warnings?: HealthWarning[];
}

export interface PrepareAgentSetupParams {
  agentId: string;
}

export type UnitResult = null;

export interface GetAppStateDeltaParams {
  since?: string | null;
}

export interface AppStateDelta {
  events?: BridgeEvent[] | null;
  full?: BridgeState | null;
  projects?: Project[] | null;
  removedSessionIds: string[];
  revision: string;
  sessions: Session[];
  since?: string | null;
  workspaces?: Workspace[] | null;
}

export interface AddProjectParams {
  path: string;
}

export interface DiscoverExternalImportParams {
  approvedRoots: string[];
  formatVersions: Record<string, string>;
  provider: string;
  schemaVersion?: string | null;
  selectedExport?: string | null;
  sourceVersion?: string | null;
}

export interface ExternalImportDiscovery {
  approvedRoots: string[];
  artifacts: ExternalImportArtifact[];
  diagnostics: ExternalImportDiagnostic[];
  discoveredAt: string;
  discoveryId: string;
  formatVersions: Record<string, string>;
  provider: string;
  sourceVersion?: string | null;
}

export interface PreviewExternalImportParams {
  artifactIds: string[];
  discoveryId: string;
}

export interface ExternalImportPreview {
  candidates: ExternalImportCandidate[];
}

export interface CommitExternalImportParams {
  artifactIds?: string[] | null;
  discoveryId: string;
  plan: ExternalImportPlan;
}

export interface ExternalImportCommit {
  candidateResults: ExternalImportCandidateResult[];
  changed: number;
  conflicted: number;
  createdAt: string;
  createdBridgeIds: string[];
  diagnostics: ExternalImportDiagnostic[];
  importId: string;
  imported: number;
  rejected: number;
  rollbackState: string;
  skipped: number;
  unsupported: number;
}

export interface ImportSourcesDetection {
  detectedAt: string;
  sources: DetectedImportSource[];
}

export interface StartImportParams {
  tool: string;
}

export interface ImportJobStatus {
  job?: ImportJob | null;
  jobs?: ImportJob[];
}

export interface ImportContinuationParams {
  sessionId: string;
}

export interface ImportContinuation {
  mode: string;
  reason?: string | null;
}

export interface ContinueImportedChatParams {
  sessionId: string;
}

export interface ContinuedImportedChat {
  mode: string;
  reason?: string | null;
  sessionId: string;
}

export interface GithubStatusParams {
  refresh?: boolean;
  workspaceId: string;
}

export interface GithubStatusResult {
  availability: GithubAvailability;
  repository?: GithubRepository | null;
}

export interface GithubPrsParams {
  workspaceId: string;
}

export interface GithubPullRequestsResult {
  pullRequests: PullRequestSummary[];
}

export interface GithubPrParams {
  number: number;
  workspaceId: string;
}

export interface GithubPullRequestResult {
  files: PullRequestFile[];
  pullRequest: PullRequestDetail;
  reviewThreads: ReviewThread[];
}

export interface GithubChecksParams {
  number: number;
  workspaceId: string;
}

export interface GithubChecksResult {
  checks: PullRequestCheck[];
}

export interface GithubIssuesParams {
  workspaceId: string;
}

export interface GithubIssuesResult {
  issues: IssueSummary[];
}

export interface GithubIssueParams {
  number: number;
  workspaceId: string;
}

export interface GithubIssueResult {
  issue: IssueDetail;
}

export interface GithubRepositoryParams {
  workspaceId: string;
}

export interface GithubRepositoryResult {
  defaultBranch: string;
  description: string;
  labels: GithubLabel[];
  nameWithOwner: string;
  openIssues: number;
  openPullRequests: number;
  primaryLanguage?: string | null;
  url: string;
  visibility: string;
}

export interface GithubMergeConfigParams {
  workspaceId: string;
}

export interface GithubMergeConfigResult {
  defaultStrategy: MergeStrategy;
  strategies: MergeStrategies;
  viewerCanBypass?: boolean;
}

export interface GithubMediaParams {
  url: string;
  workspaceId: string;
}

export interface GithubMediaResult {
  data: string;
  mimeType: string;
}

export interface GithubPrepareActParams {
  action: GithubAction;
  workspaceId: string;
}

export interface GithubPrepareActResult {
  approvalId: string;
  expiresAt: string;
  statement: string;
}

export interface GithubActParams {
  approvalId: string;
  workspaceId: string;
}

export interface GithubActResult {
  executed: boolean;
  message: string;
}

export interface GithubPrepareOpenPullRequestParams {
  base?: string | null;
  body: string;
  draft?: boolean;
  sessionId: string;
  title: string;
}

export type GithubPrepareOpenPullRequestResult = { approvalId: string; base: string; draft: boolean; expiresAt: string; head: string; headSha: string; repository: string; statement: string; status: "prepared" } | { availability?: GithubAvailability | null; detail?: string | null; message: string; reason: OpenPullRequestRefusalReason; status: "refused" };

export interface GithubOpenPullRequestParams {
  approvalId: string;
  base: string;
  body: string;
  draft?: boolean;
  sessionId: string;
  title: string;
}

export type GithubOpenPullRequestResult = { notice?: string | null; pullRequest: SessionPullRequest; readBack: OpenedPullRequestReadBack; recorded: boolean; status: "created" } | { pullRequest: SessionPullRequest; status: "existing" } | { base: string; detail?: string | null; head: string; notice: string; readBack: OpenedPullRequestReadBack; recorded: boolean; repository: string; status: "openedUnconfirmed" } | { approvedRepository: string; notice: string; repository: string; status: "openedElsewhere"; url: string } | { approvedBase: string; approvedHeadSha: string; githubBase: string; githubHeadSha: string; head: string; notice: string; recorded: boolean; repository: string; status: "openedDiffers"; url: string } | { availability?: GithubAvailability | null; detail?: string | null; message: string; reason: OpenPullRequestRefusalReason; status: "refused" };

export interface GithubReviewParams {
  harness: string;
  number: number;
  sessionId?: string | null;
  workspaceId: string;
}

export interface GithubReviewResult {
  jobId?: string | null;
  message: string;
  sessionId?: string | null;
  status: string;
}

export interface GithubCheckoutParams {
  number: number;
  workspaceId: string;
}

export interface GithubCheckoutResult {
  branch: string;
  path: string;
  reused: boolean;
  workspaceId: string;
}

export interface GithubConnectParams {
  remoteUrl: string;
  workspaceId: string;
}

export interface GithubConnectResult {
  history?: GithubConnectHistory | null;
  initialized: boolean;
  replacedRemote: boolean;
  repository: GithubRepository;
}

export interface GithubSessionPrsParams {
  refresh?: boolean;
  sessionId: string;
}

export interface GithubSessionPrsResult {
  pullRequests: SessionPullRequest[];
}

export interface GithubSidebarPrsParams {
  refresh?: boolean;
}

export interface GithubSidebarPrsResult {
  chats: ChatPullRequests[];
}

export interface GithubAttachPrParams {
  reference: string;
  sessionId: string;
}

export interface GithubAttachPrResult {
  attached: boolean;
  message: string;
  pullRequest?: SessionPullRequest | null;
}

export interface ConnectorListParams {
  refresh?: boolean;
}

export interface ConnectorListResult {
  connectors: ConnectorDescriptor[];
}

export interface ConnectorInboxParams {
  limit?: number | null;
  viewing?: boolean;
}

export interface ConnectorInboxResult {
  includeReadMentions: boolean;
  items: ConnectorInboxItem[];
  poll: ConnectorPollStatus[];
  unreadCount: number;
}

export interface ConnectorActParams {
  action: ConnectorActionRequest;
  approved?: boolean | null;
  itemKey: string;
}

export type ConnectorActResult = { effect: string; status: "approvalRequired" } | { itemKey: string; status: "sent" } | { reason: string; status: "refused" };

export interface ConnectorDismissParams {
  itemKey: string;
}

export interface ConnectorDismissResult {
  dismissed: boolean;
}

export interface ConnectorSetSettingsParams {
  includeReadMentions: boolean;
}

export interface ConnectorSetSettingsResult {
  includeReadMentions: boolean;
}

export interface ConnectorRefreshParams {
  family: string;
}

export interface ConnectorRefreshResult {
  announced: number;
}

export interface CreateWorkspaceParams {
  title: string;
}

export interface ConnectWorkspaceFolderParams {
  path: string;
  workspaceId: string;
}

export interface CloneWorkspaceRepoParams {
  destination?: string | null;
  url: string;
}

export interface SearchGithubReposParams {
  query: string;
}

export interface SearchGithubReposResult {
  repositories: GithubRepoCandidate[];
}

export interface LocateWorkspaceFoldersParams {
  query: string;
  searchRoots: string[];
}

export interface LocateWorkspaceFoldersResult {
  candidates: string[];
}

export interface ListWorkspaceFilesParams {
  sessionId: string;
}

export type ListWorkspaceFilesResult = string[];

export interface ListWorkspaceTreeParams {
  workspaceId: string;
}

export type ListWorkspaceTreeResult = string[];

export interface ReadWorkspaceFileParams {
  path: string;
  workspaceId: string;
}

export interface ReadWorkspaceFileResult {
  binary: boolean;
  content: string;
  path: string;
  sha256: string;
  sizeBytes: number;
  tooLarge: boolean;
}

export interface WriteWorkspaceFileParams {
  baseSha256?: string | null;
  content: string;
  path: string;
  workspaceId: string;
}

export interface WriteWorkspaceFileResult {
  sha256: string;
}

export interface RefreshWorkspaceParams {
  workspaceId: string;
}

export interface RefreshWorkspaceStatsParams {
  workspaceId: string;
}

export interface RefreshWorkspaceStatsResult {
  workspace?: Workspace | null;
}

export interface ListWorkspaceBranchesParams {
  workspaceId: string;
}

export interface ListWorkspaceBranchesResult {
  branches: string[];
  current?: string | null;
}

export interface CheckoutWorkspaceBranchParams {
  branch: string;
  workspaceId: string;
}

export interface ArchiveWorkspaceParams {
  workspaceId: string;
}

export interface ArchiveProjectParams {
  workspaceId: string;
}

export interface ArchiveProjectResult {
  archivedChats: number;
  bytesFreed: number;
  worktreesKept: number;
}

export interface UnarchiveProjectParams {
  workspaceId: string;
}

export interface UnarchiveProjectResult {
  restoredChats: number;
}

export interface ArchivedProjectsResult {
  projects: ArchivedProject[];
}

export interface CreateProjectGroupParams {
  color?: string | null;
  index?: number | null;
  name: string;
  parentId?: string | null;
}

export interface CreateProjectGroupResult {
  groupId: string;
  layout: ProjectLayout;
}

export interface UpdateProjectGroupParams {
  color?: string | null;
  id: string;
  name?: string | null;
}

export interface DeleteProjectGroupParams {
  id: string;
}

export interface ArrangeProjectsParams {
  children: ProjectItem[];
  container: ProjectContainer;
}

export interface SetProjectCollapsedParams {
  collapsed: boolean;
  item: ProjectItem;
}

export interface WorkspaceChangesParams {
  workspaceId: string;
}

export interface WorkspaceSourceControlParams {
  workspaceId: string;
}

export interface WorkspaceSourceControlResult {
  branch?: string | null;
  compare?: SourceControlCompare | null;
  compareUnavailable?: string | null;
  entries: SourceControlEntry[];
  entriesTruncated: boolean;
  head?: string | null;
  ignored: string[];
  ignoredTruncated: boolean;
  repositoryState: WorkspaceRepositoryState;
  upstream?: string | null;
}

export interface WorkspaceFileDiffParams {
  area: SourceControlArea;
  path: string;
  previousPath?: string | null;
  workspaceId: string;
}

export interface WorkspaceFileDiffResult {
  binary: boolean;
  patch: string;
  truncated: boolean;
}

export interface SessionChangesParams {
  includePatches?: boolean | null;
  sessionId: string;
}

export interface SessionChangesResult {
  additions: number;
  available: boolean;
  changes?: WorkspaceChangesResult | null;
  deletions: number;
  since?: string | null;
  turns: number;
  unavailableReason?: SessionChangesUnavailable | null;
}

export interface CommitSessionChangesParams {
  message: string;
  paths?: string[] | null;
  sessionId: string;
}

export type CommitSessionChangesResult = { branch: string; deletions: number; filesChanged: number; insertions: number; sha: string; status: "committed" } | { hookOutput?: string | null; message: string; reason: CommitRefusalReason; status: "refused" };

export interface PreparePushSessionBranchParams {
  sessionId: string;
}

export type PreparePushSessionBranchResult = { approvalId: string; branch: string; expiresAt: string; headSha: string; remote: string; statement: string; status: "prepared" } | { message: string; reason: PushRefusalReason; status: "refused" };

export interface PushSessionBranchParams {
  approvalId: string;
  sessionId: string;
}

export type PushSessionBranchResult = { branch: string; headSha: string; remote: string; setUpstream: boolean; status: "pushed"; upToDate: boolean } | { detail?: string | null; hookOutput?: string | null; message: string; reason: PushRefusalReason; status: "refused" };

export interface GetSessionParams {
  sessionId: string;
}

export interface GetSessionResult {
  session?: Session | null;
}

export interface ListSessionsParams {
  cursor?: string | null;
  includeArchived?: boolean | null;
  kind?: string | null;
  limit?: number | null;
}

export interface ListSessionsResult {
  nextCursor?: string | null;
  sessions: Session[];
  total: JsSafeI64;
}

export interface GetSessionForestParams {
  limit?: number | null;
  sessionId: string;
}

export interface GetSessionForestDigestParams {
  sessionId: string;
}

export interface SessionForestDigestResult {
  digest: string;
}

export interface GetEarlierEntriesParams {
  beforeEntryId: string;
  limit?: number | null;
  sessionId: string;
}

export interface GetEarlierEntriesResult {
  entries: SessionEntry[];
  hasMore: boolean;
  trimmedPayloads: JsSafeI64;
}

export interface GetContextBreakdownParams {
  sessionId: string;
}

export interface ContextBreakdownResult {
  compactionDelta?: ContextBreakdownDelta | null;
  conversation: ContextBreakdownConversation;
  digest: string;
  segments: ContextBreakdownSegment[];
  sessionId: string;
  totals: ContextBreakdownTotals;
}

export interface GetContextBreakdownDigestParams {
  sessionId: string;
}

export interface ContextBreakdownDigestResult {
  digest: string;
}

export interface GetContextWindowsParams {
  sessionId: string;
}

export interface ContextWindowsResult {
  bridge?: ContextBridgeContribution | null;
  earlier: EarlierContextWindow[];
  sessionId: string;
  windows: ContextWindow[];
}

export interface ReplaySessionEventsParams {
  afterSequence: number;
  limit?: number | null;
  sessionId: string;
  tail?: boolean | null;
}

export type ReplaySessionEventsResult = ReplaySessionEvent[];

export interface ActivateSessionEntryParams {
  entryId: string;
  sessionId: string;
}

export interface CreateChatParams {
  autoMode?: boolean | null;
  harness: HarnessId;
  model?: string | null;
  purpose?: string | null;
  title?: string | null;
}

export interface CreateChatIdParams {
  harness: HarnessId;
  model?: string | null;
  title?: string | null;
}

export interface CreateChatIdResult {
  sessionId: string;
}

export interface CreateAsideChatParams {
  harness: HarnessId;
  model?: string | null;
  sourceSessionId: string;
  title?: string | null;
}

export interface CreateAsideChatResult {
  fidelity: string;
  handoffStatus: string;
  sessionId: string;
  sourceSessionId: string;
  state: BridgeState;
}

export interface ForkSessionParams {
  entryId: string;
  harness?: HarnessId | null;
  model?: string | null;
  sessionId: string;
  title?: string | null;
  worktreePolicy: string;
}

export interface ForkSessionResult {
  fidelity: string;
  sessionId: string;
  snapshot: SessionForestSnapshot;
  state: BridgeState;
}

export interface ResolveReferenceParams {
  id: string;
}

export type ResolveReferenceResult = { activeEntryId?: string | null; authorized: boolean; continuationFidelity: string; depth: number; harness: string; kind: "session"; label: string; latestCheckpointEntryId?: string | null; parentSessionId?: string | null; restorationMode: string; sessionId: string; updatedAt?: string | null; workspaceId?: string | null } | { authorized: boolean; createdAt: string; entryId: string; entryKind: string; kind: "entry"; sequence: number; sessionId: string; summary: string } | { authorized: boolean; kind: "unknown" };

export interface CreateWorkspaceSessionParams {
  autoMode?: boolean | null;
  createWorktree?: boolean | null;
  harness?: HarnessId | null;
  kind?: WorkspaceSessionKind | null;
  model?: string | null;
  workspaceId: string;
}

export interface StartSessionParams {
  harness?: HarnessId | null;
  model?: string | null;
  workspaceId: string;
}

export interface StartChatParams {
  sessionId: string;
}

export interface StartChatSessionParams {
  sessionId: string;
}

export interface StartChatSessionResult {
  session: Session;
}

export interface UpdateChatModelParams {
  account?: string | null;
  effort?: string | null;
  harness: HarnessId;
  model?: string | null;
  sessionId: string;
  speed?: string | null;
}

export interface CarrySessionHandoffParams {
  sourceSessionId: string;
  targetSessionId: string;
}

export interface CarrySessionHandoffResult {
  carried: boolean;
}

export interface PrepareTurnParams {
  sessionId: string;
  text: string;
}

export interface SanitizedTurn {
  interceptions: SecretInterception[];
  text: string;
}

export interface RecordClientLatencyParams {
  flow: string;
  sessionId: string;
  steps: ClientLatencyStep[];
}

export interface SendTurnParams {
  sessionId: string;
  text: string;
}

export interface SubmitInputParams {
  activeTurnInput?: ActiveTurnInput | null;
  attachments?: TurnImage[] | null;
  sessionId: string;
  text: string;
}

export interface SubmitInputResult {
  disposition: InputDisposition;
  interceptions: SecretInterception[];
  queuedInputId?: string | null;
}

export interface ApproveAutoPlanParams {
  planId: string;
  sessionId: string;
}

export interface AutoRunActionResult {
  proposal?: AutoPlanProposal | null;
  session: Session;
}

export interface ReviseAutoPlanParams {
  feedback: string;
  goalSpec?: AutoGoalSpec | null;
  planId: string;
  sessionId: string;
}

export interface CancelAutoRunParams {
  sessionId: string;
}

export interface DispatchAgentShortcutParams {
  objective: string;
  sessionId: string;
  token: string;
}

export interface DispatchAgentShortcutResult {
  agentId: string;
  agentName: string;
  childSessionId?: string | null;
  disposition: AgentShortcutDisposition;
  interceptions: SecretInterception[];
  role: string;
}

export interface CompactSessionParams {
  sessionId: string;
}

export interface SearchSessionEntriesParams {
  limit?: number | null;
  offset?: number | null;
  query: string;
  sessionId: string;
}

export interface SearchSessionEntriesResult {
  hasMore?: boolean;
  hits: SessionRecallHit[];
  offset?: number;
  query: string;
  sessionId: string;
}

export interface SearchChatsParams {
  deep?: boolean;
  limit?: number | null;
  query: string;
}

export interface SearchChatsResult {
  confident: boolean;
  deepAvailable: boolean;
  detail?: string | null;
  elapsedMs: number;
  hits: ChatSearchHit[];
  modelTokens: number;
  query: string;
  stage: ChatSearchStage;
  terms: string[];
  toolCalls: number;
}

export interface ExportSessionTranscriptParams {
  destinationPath?: string | null;
  includeHidden?: boolean | null;
  scope?: TranscriptExportScope | null;
  sessionId: string;
}

export interface ExportSessionTranscriptResult {
  bytes: JsSafeU64;
  digest: string;
  entryCount: JsSafeU64;
  exportedAt: string;
  lineCount: JsSafeU64;
  path: string;
  schemaVersion: JsSafeU64;
  scope: TranscriptExportScope;
  sessionId: string;
}

export interface InterruptTurnParams {
  sessionId: string;
}

export interface RetryWorkerTaskParams {
  childSessionId: string;
}

export interface StopSessionParams {
  sessionId: string;
}

export interface VoiceCapabilitiesParams {
  sessionId?: string | null;
}

export interface VoiceCapabilitiesResult {
  providers: VoiceProviderCapability[];
  selectedProvider?: VoiceProviderId | null;
  sessionId?: string | null;
}

export interface VoiceStartParams {
  language?: string | null;
  ownerKey: string;
  provider: VoiceProviderId;
  sessionId?: string | null;
}

export interface VoiceStartResult {
  channels: number;
  encoding: VoiceAudioEncoding;
  maxChunkBytes: number;
  maxSessionBytes: number;
  ownerKey: string;
  provider: VoiceProviderId;
  sampleRate: number;
  sessionId?: string | null;
  voiceSessionId: string;
}

export interface VoiceAppendParams {
  data: string;
  samplesPerChannel: number;
  sequence: number;
  voiceSessionId: string;
}

export interface VoiceStopParams {
  voiceSessionId: string;
}

export interface VoiceCancelParams {
  voiceSessionId: string;
}

export interface VoiceLocalStatusResult {
  downloadBytes: number;
  downloadedBytes: number;
  engineVersion: string;
  installedBytes: number;
  locale: string;
  modelId: string;
  reason?: string | null;
  state: VoiceLocalSetupState;
}

export interface VoiceLocalSetupParams {
  confirmDownload: boolean;
  modelId?: string | null;
}

export interface VoiceLocalRemoveParams {
  confirmRemoval: boolean;
  modelId?: string | null;
}

export interface VoiceConfigResult {
  cloudModelId: string;
  cloudProvider: VoiceCloudProviderId;
  cloudProviders: VoiceCloudProviderInfo[];
  language: string;
  localModelId: string;
  localModels: VoiceLocalModelInfo[];
  provider: VoiceProviderId;
}

export interface VoiceConfigSetParams {
  cloudModelId?: string | null;
  cloudProvider?: VoiceCloudProviderId | null;
  language?: string | null;
  localModelId?: string | null;
  provider?: VoiceProviderId | null;
}

export interface VoiceCloudKeySetParams {
  apiKey?: string | null;
  provider: VoiceCloudProviderId;
}

export interface SaveMemoryRecordParams {
  body: string;
  kind?: string | null;
  sessionId?: string | null;
}

export interface ListMemoryRecordsParams {
  cursor?: string | null;
  layer?: string | null;
  limit?: number | null;
  scopeKey: string;
  status?: string | null;
}

export interface ListMemoryRecordsResult {
  nextCursor?: string | null;
  records: MemoryRecord[];
  scopeKey: string;
  total?: number;
}

export interface DeleteMemoryRecordParams {
  recordId: string;
}

export interface MemoryCapabilities {
  ledger: MemoryLedgerCapability;
  providerNative: ProviderMemoryCommand[];
}

export interface SupersedeMemoryRecordParams {
  body: string;
  kind?: string | null;
  recordId: string;
}

export interface ApproveMemoryRecordParams {
  recordId: string;
}

export interface RejectMemoryRecordParams {
  recordId: string;
}

export interface ReviewMemoryRecordsParams {
  approve?: string[];
  reject?: string[];
  scopeKey: string;
}

export interface ReviewMemoryRecordsResult {
  approved: string[];
  refused: MemoryReviewRefusal[];
  rejected: string[];
  scopeKey: string;
}

export interface MemoryExtractionSettings {
  harness?: string | null;
  lastRun?: MemoryExtractionRun | null;
  mode: string;
  model?: string | null;
  scopeKey: string;
}

export interface UpdateExtractionSettingsParams {
  harness?: string | null;
  mode: string;
  model?: string | null;
}

export interface MemoryInjectionSettings {
  enabled: boolean;
  scopeKey: string;
}

export interface SetMemoryInjectionParams {
  enabled: boolean;
}

export interface GetPacketAuditParams {
  sessionId: string;
}

export interface MemoryPacketAudit {
  createdAt?: string | null;
  selected: MemoryPacketItem[];
  sessionId: string;
  tokenEstimate: number;
}

export interface MemoryActivityLog {
  entries: MemoryActivityEntry[];
}

export interface GetInsightsParams {
  refresh?: boolean;
}

export interface MemoryInsightsResult {
  detail?: string | null;
  generatedAt?: string | null;
  harness?: string | null;
  model?: string | null;
  report?: MemoryInsightsReport | null;
  status: UsageInsightsStatus;
}

export interface ListMemoryRecordsAsOfParams {
  at: string;
  scopeKey: string;
}

export interface MemoryConsolidationSettings {
  allowRemoval: boolean;
  debounceSeconds: number;
  dreamHour?: number;
  harness?: string | null;
  heldRecords: number;
  lastRun?: MemoryConsolidationRun | null;
  maxRecords: number;
  mode: string;
  model?: string | null;
  scopeKey: string;
}

export interface UpdateConsolidationSettingsParams {
  allowRemoval?: boolean | null;
  debounceSeconds?: number | null;
  dreamHour?: number | null;
  harness?: string | null;
  maxRecords?: number | null;
  mode: string;
  model?: string | null;
}

export interface MemoryModelSettings {
  pinned?: MemoryModelChoice | null;
  resolved?: ResolvedMemoryModel | null;
  skipped: SkippedMemoryModel[];
}

export interface SetMemoryModelParams {
  harness?: string | null;
  model?: string | null;
}

export interface MemoryRetentionSettings {
  heldActive: number;
  heldProposals: number;
  maxActive: number;
  maxProposals: number;
  proposalTtlDays: number;
  retireUnusedAfterDays?: number | null;
  scopeKey: string;
}

export interface SetRetentionSettingsParams {
  maxProposals?: number | null;
  proposalTtlDays: number;
  retireUnusedAfterDays?: number | null;
}

export interface RestoreMemoryRecordParams {
  recordId: string;
}

export interface MemoryDreamStarted {
  alreadyOpen: boolean;
  runId: string;
}

export interface GetDreamReportParams {
  runId: string;
}

export interface UndoDreamOperationParams {
  opIndex: number;
  runId: string;
}

export interface MemoryDreamUndoResult {
  report: MemoryDreamReport;
  skipped: MemoryDreamSkip[];
}

export interface UndoDreamParams {
  runId: string;
}

export interface MemoryCleanupSuggestions {
  scopeKey: string;
  suggestions: MemoryCleanupSuggestion[];
}

export interface CleanUpParams {
  keep?: string[];
  retire?: string[];
}

export interface MemoryCleanUpResult {
  kept: string[];
  refused: MemoryReviewRefusal[];
  retired: string[];
}

export interface MemoryTopics {
  scopeKey: string;
  sortedAt?: string | null;
  topics: MemoryTopic[];
  unsorted: MemoryTopicRecord[];
}

export interface ListTasteRulesParams {
  status?: string | null;
}

export interface ListTasteRulesResult {
  neverUsed?: string[];
  rules: MemoryRecord[];
}

export interface GetTasteEvidenceParams {
  recordId: string;
}

export interface TasteEvidence {
  signals: TasteSignal[];
  swept: number;
}

export interface AddTasteRuleParams {
  body: string;
  kind: string;
  pathGlobs?: string[] | null;
  scopeKey: string;
}

export interface SetTasteRuleStateParams {
  pinned?: boolean | null;
  recordId: string;
  state?: string | null;
}

export interface ExportTasteRulesParams {
  scopeKey: string;
  targets?: string[] | null;
  workspaceId?: string | null;
  write: boolean;
}

export interface ExportTasteRulesResult {
  checkouts: TasteCheckout[];
  files: TasteFileChange[];
  workspaceId: string;
}

export interface ImportTasteRulesParams {
  apply: boolean;
  scopeKey: string;
  workspaceId?: string | null;
}

export interface ImportTasteRulesResult {
  added: string[];
  checkouts: TasteCheckout[];
  missing: string[];
  updated: TasteRuleUpdate[];
  workspaceId: string;
}

export interface PermissionSuggestionList {
  suggestions: PermissionSuggestion[];
}

export interface DismissPermissionSuggestionParams {
  key: string;
}

export interface ResolveApprovalParams {
  decision: ApprovalDecision;
  eventId: number;
  optionId?: string | null;
  sessionId: string;
}

export interface ResolveQuestionParams {
  action: QuestionAction;
  answers?: Record<string, string[]>;
  eventId: number;
  sessionId: string;
}

export interface ListAttentionParams {
  afterSequence?: number | null;
  limit?: number | null;
  unseenOnly?: boolean;
}

export interface ListAttentionResult {
  items: AttentionItem[];
  latestSequence: number;
}

export interface MarkAttentionSeenParams {
  sessionId: string;
}

export interface MarkAttentionSeenResult {
  updated: number;
}

export interface MarkAttentionUnreadParams {
  sessionId: string;
}

export interface MarkAttentionUnreadResult {
  updated: number;
}

export interface UnreadSummary {
  byChat: Record<string, AttentionKind>;
  bySession: Record<string, AttentionKind>;
  needsYou: number;
  total: number;
}

export interface ReportPresenceParams {
  canPostBanners?: boolean | null;
  clientId: string;
  clientKind: PresenceClientKind;
  focused: boolean;
  gone?: boolean;
}

export interface ReportPresenceResult {
  bannerOwner: boolean;
}

export interface PostParams {
  body?: string | null;
  sessionId: string;
  severity?: AttentionSeverity | null;
  title: string;
}

export interface PostResult {
  reason: PostReason;
  shown: boolean;
}

export interface WaitParams {
  afterSequence?: number | null;
  sessionId: string;
  timeoutMs?: number | null;
  until: WaitState[];
}

export interface WaitResult {
  item?: AttentionItem | null;
  matched: boolean;
  state: WaitState;
}

export interface DeliverQueuedInputParams {
  sessionId: string;
}

export interface DeliverQueuedInputResult {
  disposition: QueuedInputDelivery;
}

export interface StartProviderLoginParams {
  account?: string | null;
  method?: string | null;
  provider: string;
}

export interface StartProviderLoginResult {
  terminalId: string;
  workspaceId: string;
}

export interface CancelProviderLoginParams {
  account?: string | null;
  provider: string;
}

export interface OpenTerminalParams {
  terminalId: string;
  workspaceId: string;
}

export interface WriteTerminalParams {
  binary?: boolean;
  data: string;
  terminalId: string;
  workspaceId: string;
}

export interface ResizeTerminalParams {
  cols: number;
  rows: number;
  terminalId: string;
  workspaceId: string;
}

export interface CloseTerminalParams {
  terminalId: string;
  workspaceId: string;
}

export interface ListTerminalsParams {
  workspaceId: string;
}

export interface ListTerminalsResult {
  terminalIds: string[];
}

export interface CreateTerminalParams {
  agentId?: string | null;
  chatId?: string | null;
  cwd?: string | null;
  restart?: boolean;
  terminalId: string;
  workspaceId: string;
}

export interface GetTerminalSnapshotParams {
  terminalId: string;
  workspaceId: string;
}

export interface TerminalSnapshot {
  ansi: string;
  record: TerminalRecord;
  sequence: number;
}

export interface GetTerminalWorkspaceParams {
  workspaceId: string;
}

export interface TerminalWorkspace {
  layout: unknown;
  terminals: TerminalRecord[];
}

export interface SaveTerminalWorkspaceParams {
  layout: unknown;
  workspaceId: string;
}

export interface RenameTerminalParams {
  terminalId: string;
  title: string;
  workspaceId: string;
}

export interface ListTerminalHistoryParams {
  workspaceIds?: string[] | null;
}

export interface ListTerminalHistoryResult {
  terminals: TerminalRecord[];
}

export interface ReopenTerminalParams {
  terminalId: string;
  workspaceId: string;
}

export interface DeleteTerminalHistoryParams {
  terminalId: string;
  workspaceId: string;
}

export interface SearchTerminalHistoryParams {
  limit?: number | null;
  query: string;
  workspaceIds?: string[] | null;
}

export interface SearchTerminalHistoryResult {
  hits: TerminalSearchHit[];
}

export interface ListSlashCommandsParams {
  sessionId?: string | null;
}

export type SlashCommandsResult = SlashCommand[];

export interface ResolveSlashCommandParams {
  sessionId: string;
  text: string;
}

export type SlashCommandResolveResult = SlashCommandResolve | null;

export interface CreateCompletionPlanParams {
  acceptanceCriteria: string[];
  changedPaths: string[];
  markdownCommitted: boolean;
  markdownProjection?: string | null;
  repositoryCommands: string[];
  sessionId: string;
}

export interface RecordCompletionCheckParams {
  attemptId: string;
  run: CheckRun;
}

export interface ReverifySupersededParams {
  attemptId: string;
}

export interface WaiveCompletionParams {
  attemptId: string;
  checkIds: string[];
  reason: string;
}

export interface RegisterVerifierManifestParams {
  manifest: VerifierManifest;
  source: string;
}

export interface VerifierCandidatesParams {
  availableCapabilities: string[];
  changeLabels: string[];
}

export type VerifierCandidatesResult = VerifierCandidate[];

export interface WorkspaceBaseDivergenceParams {
  fetch: boolean;
  sessionId: string;
}

export interface BaseBranchDivergence {
  ahead: number;
  baseCommit?: string | null;
  baseRef?: string | null;
  behind: number;
  branch?: string | null;
  dirty: boolean;
  dirtyFiles?: number | null;
  fetchAttempted: boolean;
  fetched: boolean;
  head?: string | null;
  refAgeSeconds?: number | null;
  unavailableReason?: string | null;
}

export interface SessionCheckoutDivergenceParams {
  sessionId: string;
}

export interface RefreshWorkspaceBaseParams {
  sessionId: string;
}

export interface PendingWorkerAdoptionsParams {
  sessionId: string;
}

export type PendingWorkerAdoptionsResult = WorkerRepositoryBinding[];

export interface AdoptWorkerWorktreeParams {
  sessionId: string;
}

export interface DiscardWorkerWorktreeParams {
  reason: string;
  sessionId: string;
}

export type WorktreeInventoryResult = WorktreeInventoryEntry[];

export interface WorktreeUsage {
  githubIdleTtlSeconds: number;
  maxPerRepo: number;
  maxTotalBytes: number;
  orchestratorIdleTtlSeconds: number;
  reclaimableBytes: number;
  reclaimableCount: number;
  repositories: WorktreeRepositoryUsage[];
  retainedCount: number;
  totalBytes: number;
  totalCount: number;
  workerIdleTtlSeconds: number;
}

export interface ReclaimWorktreeParams {
  force?: boolean;
  worktreeId: string;
}

export interface WorktreeReclaimResult {
  bytesFreed: number;
  detail?: string | null;
  disposition: string;
  reclaimed: boolean;
}

export interface WorktreeSweepResult {
  measurementsTruncated: number;
  overBudgetBytes: number;
  removed: number;
  removedBytes: number;
  retained: number;
  retainedBytes: number;
  skipped: number;
}

export interface DiskOverview {
  home: string;
  measuring: boolean;
  suggestions: DiskSuggestion[];
  volume?: DiskVolume | null;
}

export interface ScanDirectoryParams {
  path?: string | null;
  refresh?: boolean;
}

export interface DiskListing {
  entries: DiskEntry[];
  measuring: boolean;
  omittedBytes: number;
  omittedCount: number;
  parent?: string | null;
  path: string;
  sizeBytes: number;
  unreadable?: string | null;
}

export interface DeletePathsParams {
  paths: string[];
  permanent?: boolean;
}

export interface DiskDeleteResult {
  bytesFreed: number;
  deleted: string[];
  failed: DiskDeleteFailure[];
  trashed: boolean;
}

export interface EmptyTrashResult {
  detail?: string | null;
  emptied: boolean;
}

export interface ListAppsResult {
  apps: AppSummary[];
  personal?: PersonalAppEntry[];
  unreadablePersonal?: UnreadablePersonalApp[];
}

export interface SetAppPinnedParams {
  id: string;
  pinned: boolean;
}

export interface SetAppEnabledParams {
  enabled: boolean;
  id: string;
}

export interface ListPersonalAppsResult {
  apps: PersonalAppSummary[];
}

export interface GetPersonalAppParams {
  id: string;
}

export interface PersonalApp {
  app: PersonalAppSummary;
  viewHtml: string;
}

export interface GetPersonalAppDraftParams {
  contentHash: string;
  draftId: string;
  sessionId: string;
}

export interface PersonalAppDraft {
  account?: string | null;
  appId: string;
  appOff?: boolean;
  contentHash: string;
  cwd?: string | null;
  draftId: string;
  harness: string;
  intent: string;
  locked: boolean;
  name: string;
  reads: string[];
  sampleArgs?: unknown;
  server: string;
  viewHtml: string;
  writes: string[];
}

export interface PreviewPersonalAppToolParams {
  arguments: unknown;
  contentHash: string;
  draftId: string;
  sessionId: string;
  tool: string;
}

export type Value = unknown;

export interface GetPersonalAppOpenParams {
  contentHash: string;
  openId: string;
  sessionId?: string | null;
}

export interface PersonalAppOpen {
  account?: string | null;
  appId: string;
  contentHash: string;
  cwd?: string | null;
  harness: string;
  intent: string;
  name: string;
  openId: string;
  prefill?: unknown;
  reads: string[];
  server: string;
  version: number;
  viewHtml: string;
  writes: string[];
}

export interface CallPersonalAppToolParams {
  approvalToken?: string | null;
  arguments: unknown;
  contentHash: string;
  openId: string;
  sessionId?: string | null;
  tool: string;
}

export type PersonalAppCallResult = { kind: "result"; result: unknown } | { account?: string | null; argumentsJson: string; cwd?: string | null; harness: string; kind: "approvalRequired"; server: string; token: string; tool: string };

export interface LockPersonalAppParams {
  allowWider?: boolean;
  contentHash: string;
  draftId: string;
  review?: string | null;
}

export type LockPersonalAppResult = { app: PersonalAppSummary; kind: "locked" } | { app: PersonalAppSummary; kind: "unchanged" } | { addedReads: string[]; addedWrites: string[]; after?: PersonalAppConnection | null; before?: PersonalAppConnection | null; kind: "widens"; review?: string | null; targetChanged: boolean };

export interface DeletePersonalAppParams {
  id: string;
}

export interface OpenPersonalAppSurfaceParams {
  appId: string;
}

export interface PersonalAppSurfaceOpen {
  appId: string;
  contentHash: string;
  openId: string;
  version: number;
}

export interface OpenPageAppBlockParams {
  appId: string;
  blockId: string;
  pageId: string;
  snapshot: boolean;
}

export interface ClosePersonalAppSurfaceParams {
  openId: string;
}

export interface ClosePersonalAppSurfaceResult {
  closed: boolean;
}

export interface ListTrailsParams {
  includeArchived?: boolean;
}

export interface ListTrailsResult {
  trails: TrailSummary[];
}

export interface ReadTrailParams {
  refresh?: boolean;
  trailId: string;
}

export interface ReadTrailResult {
  trail: TrailDetail;
}

export interface CreateTrailParams {
  sessionId?: string | null;
  title: string;
  workspaceId?: string | null;
}

export interface CreateTrailResult {
  trail: TrailSummary;
}

export interface UpdateTrailParams {
  archived?: boolean | null;
  title?: string | null;
  trailId: string;
}

export interface UpdateTrailResult {
  trail: TrailSummary;
}

export interface AddTrailMemberParams {
  member: TrailMemberRef;
  trailId: string;
}

export interface AddTrailMemberResult {
  trail: TrailSummary;
}

export interface RemoveTrailMemberParams {
  member: TrailMemberRef;
  trailId: string;
}

export interface RemoveTrailMemberResult {
  trail: TrailSummary;
}

export interface PreviewTrailBriefParams {
  trailId: string;
}

export interface PreviewTrailBriefResult {
  budgetTokens: number;
  items: TrailBriefItem[];
  totalTokens: number;
}

export interface CarryTrailBriefParams {
  items: string[];
  sessionId: string;
  trailId: string;
}

export interface CarryTrailBriefResult {
  carried: number;
  trail: TrailSummary;
}

export interface ListTrailCandidatesParams {
  kind: TrailMemberKind;
  query?: string | null;
  trailId: string;
}

export interface ListTrailCandidatesResult {
  candidates: TrailCandidate[];
}

export interface InitiativeCreateParams {
  budgetUsdCents?: number | null;
  goal: string;
  title: string;
}

export interface InitiativeCreateResult {
  initiative: FactoryInitiative;
}

export interface InitiativeListParams {
  includeArchived?: boolean;
}

export interface InitiativeListResult {
  initiatives: FactoryInitiative[];
}

export interface InitiativeGetParams {
  initiativeId: string;
}

export interface InitiativeGetResult {
  initiative: FactoryInitiative;
  runs: FactoryRun[];
}

export interface RunStartParams {
  autonomyTier: FactoryAutonomyTier;
  budgetTokens?: number | null;
  budgetUsdCents?: number | null;
  initiativeId: string;
  projectId?: string | null;
  trailId?: string | null;
  workflowRef?: string | null;
}

export interface FactoryRunResult {
  run: FactoryRun;
}

export interface RunGetParams {
  runId: string;
}

export interface RunGetResult {
  decisions: FactoryDecision[];
  revisions: FactoryRevision[];
  run: FactoryRun;
  tasks: FactoryTask[];
}

export interface RunListParams {
  includeFinished?: boolean;
  initiativeId?: string | null;
}

export interface RunListResult {
  runs: FactoryRun[];
}

export interface RunPauseParams {
  runId: string;
}

export interface RunResumeParams {
  runId: string;
}

export interface RunStopParams {
  runId: string;
}

export interface BlueprintApproveParams {
  expectedSha256: string;
  revisionId: string;
  runId: string;
}

export interface BlueprintApproveResult {
  run: FactoryRun;
  tasks: FactoryTask[];
}

export interface DecisionResolveParams {
  answer: string;
  decisionId: string;
}

export interface DecisionResolveResult {
  decision: FactoryDecision;
}

export interface SandboxPreflightParams {
  provider?: FactorySandboxProvider | null;
  runId?: string | null;
}

export interface SandboxPreflightResult {
  egressProxy: FactoryEgressProxyStatus;
  githubApp: FactoryGithubAppStatus;
  liveSandboxes: string[];
  providers: FactorySandboxStatus[];
  recommended?: FactorySandboxProvider | null;
  recommendedReason?: string | null;
  snapshots: FactorySnapshotCacheStatus;
}

export interface ListOutgoingParams {
  sessionId: string;
}

export interface ListOutgoingResult {
  items: OutgoingMessage[];
}

export interface UpdateOutgoingParams {
  applyFixes?: boolean;
  attachments?: string[] | null;
  body?: string | null;
  id: string;
  revision: number;
}

export interface UpdateOutgoingResult {
  item: OutgoingMessage;
}

export interface CopyOutgoingParams {
  id: string;
  revision: number;
}

export interface CopyOutgoingResult {
  item: OutgoingMessage;
  text: string;
}

export interface SendOutgoingParams {
  approvalToken?: string | null;
  approved?: boolean | null;
  id: string;
  revision: number;
}

export type SendOutgoingResult = { approvalToken: string; effect: string; item: OutgoingMessage; kind: "approvalRequired"; rendered: string } | { detail: string; kind: "refused" } | { item: OutgoingMessage; kind: "sent" } | { item: OutgoingMessage; kind: "failed" };

export interface DiscardOutgoingParams {
  id: string;
}

export interface DiscardOutgoingResult {
  item: OutgoingMessage;
}

export interface ReadOutgoingAttachmentParams {
  id: string;
  index: number;
}

export interface ReadOutgoingAttachmentResult {
  dataBase64: string;
  mime: string;
}

export interface ListNotesParams {
  includeArchived?: boolean | null;
  kind?: string | null;
  parentId?: string | null;
  query?: string | null;
  state?: string | null;
  tags?: string[] | null;
}

export interface NotesList {
  jobs: NoteJob[];
  notes: Note[];
  root: string;
  systemDatabaseId?: string | null;
}

export interface ReadPageParams {
  id: string;
}

export interface NotePage {
  backlinks: NoteBacklink[];
  database?: NoteDatabase | null;
  databaseId?: string | null;
  markdown: string;
  note: Note;
  notices?: NoteNotice[];
  seq: number;
  structured?: StructuredView | null;
  tasks: Note[];
  values?: Record<string, unknown> | null;
}

export interface ExportPageParams {
  id: string;
}

export interface NotePageExport {
  images: NoteExportImage[];
  markdown: string;
  title: string;
}

export interface CaptureNoteParams {
  body: string;
}

export interface CreatePageParams {
  content?: string | null;
  kind?: string | null;
  parentId?: string | null;
  tags?: string[] | null;
  title?: string | null;
  workspaceId?: string | null;
}

export interface EditPageParams {
  allowDeletingChildren?: boolean | null;
  append?: NoteAppend | null;
  baseSeq?: number | null;
  edits?: NoteTextEdit[] | null;
  id: string;
  text?: string | null;
}

export interface NoteEditResult {
  note: Note;
  seq: number;
  warnings: string[];
}

export interface UpdateNoteParams {
  addSessionId?: string | null;
  clearParent?: boolean;
  clearWorkspace?: boolean | null;
  id: string;
  kind?: string | null;
  parentId?: string | null;
  state?: string | null;
  tags?: string[] | null;
  title?: string | null;
  values?: Record<string, unknown> | null;
  workspaceId?: string | null;
}

export interface DeleteNoteParams {
  id: string;
}

export interface StructureNoteParams {
  harness?: string | null;
  id: string;
  model?: string | null;
}

export interface NoteJobQueued {
  jobId: string;
}

export interface ExtractTasksParams {
  harness?: string | null;
  id: string;
  model?: string | null;
}

export interface SplitItemParams {
  id: string;
  itemIndex: number;
}

export interface PageHistoryParams {
  id: string;
}

export interface NoteHistory {
  versions: NoteVersion[];
}

export interface ReadVersionParams {
  id: string;
  seq: number;
}

export interface NoteVersionPage {
  actor: string;
  at: string;
  markdown: string;
  seq: number;
  title?: string | null;
}

export interface RestoreVersionParams {
  id: string;
  seq: number;
}

export interface PutAssetPartParams {
  data: string;
  uploadId?: string | null;
}

export interface NoteAssetPart {
  size: number;
  uploadId: string;
}

export interface FinishAssetParams {
  mime: string;
  uploadId: string;
}

export interface NoteAsset {
  mime: string;
  path: string;
  size: number;
}

export interface ReadAssetParams {
  path: string;
}

export interface NoteAssetData {
  data: string;
  mime: string;
  path: string;
}

export interface NotesSettings {
  autoStructure: boolean;
  root: string;
}

export interface SaveNotesSettingsParams {
  autoStructure?: boolean | null;
  root?: string | null;
}

export interface CreateDatabaseParams {
  parentId?: string | null;
  properties?: NotePropertyInput[] | null;
  title?: string | null;
  views?: NoteViewInput[] | null;
  workspaceId?: string | null;
}

export interface UpdateSchemaParams {
  changes: NoteSchemaChange[];
  id: string;
}

export interface SaveViewParams {
  databaseId: string;
  view: NoteViewInput;
}

export interface DeleteViewParams {
  databaseId: string;
  viewId: string;
}

export interface QueryDatabaseParams {
  cursor?: string | null;
  databaseId: string;
  filter?: unknown;
  groupBy?: NoteGroupBy | null;
  groupLimit?: number | null;
  limit?: number | null;
  notesOnly?: boolean;
  query?: string | null;
  sorts?: NoteSort[] | null;
  today?: string | null;
  viewId?: string | null;
}

export interface DatabaseQueryResult {
  groups?: DatabaseGroup[] | null;
  nextCursor?: string | null;
  rows: DatabaseRow[];
  total: number;
}

export interface SetActivePageParams {
  cursor?: PageCursor | null;
  pageId?: string | null;
}

export interface ActivePage {
  live: LivePageState;
  pageId?: string | null;
}

export interface ListPageCommentsParams {
  pageId: string;
}

export interface PageComments {
  canComment: boolean;
  canResolveAny: boolean;
  canSendToAgent: boolean;
  notice?: string | null;
  pageId: string;
  role: CommentRole;
  threads: CommentThread[];
}

export interface AddPageCommentParams {
  anchor?: CommentAnchor | null;
  body: string;
  pageId: string;
  parentId?: string | null;
  sendToAgent?: boolean | null;
  threadId?: string | null;
}

export interface ResolvePageCommentParams {
  pageId: string;
  resolved: boolean;
  threadId: string;
}

export interface DispatchCommentToAgentParams {
  commentId: string;
  pageId: string;
}

export interface DecideCommentDispatchParams {
  decision: CommentDispatchDecision;
  dispatchId: string;
  pageId: string;
}

export interface PublishArtifactParams {
  baseRoomSeq?: number | null;
  name?: string | null;
  pageId: string;
}

export interface PublishArtifactResult {
  artifact: Artifact;
  outcome: ArtifactPublishOutcome;
  version?: ArtifactVersion | null;
}

export interface ShareArtifactParams {
  allowViewerHistory?: boolean | null;
  allowViewerSharedStorage?: boolean | null;
  artifactId: string;
  grants?: ArtifactGrantChange[] | null;
  invites?: ArtifactInviteChange[] | null;
  publicLink?: ArtifactPublicLinkSetting | null;
  removeGrants?: ArtifactPrincipalRef[] | null;
  revokeInvites?: string[] | null;
  shareLatest?: boolean | null;
}

export interface UnpublishArtifactParams {
  artifactId: string;
}

export interface DeleteArtifactParams {
  artifactId: string;
}

export interface GetArtifactParams {
  artifactId: string;
}

export interface ListArtifactsParams {
  cursor?: string | null;
  filter: ArtifactListFilter;
  limit?: number | null;
  pageId?: string | null;
}

export interface ArtifactList {
  artifacts: Artifact[];
  nextCursor?: string | null;
}

export interface ListArtifactVersionsParams {
  artifactId: string;
  cursor?: string | null;
  limit?: number | null;
}

export interface ArtifactVersionList {
  nextCursor?: string | null;
  versions: ArtifactVersion[];
}

export interface NameArtifactVersionParams {
  artifactId: string;
  hash: string;
  name?: string | null;
}

export interface DeleteArtifactVersionParams {
  artifactId: string;
  hash: string;
}

export interface RestoreArtifactVersionParams {
  artifactId: string;
  hash: string;
}

export interface ResetArtifactLinkParams {
  artifactId: string;
}

export interface PutArtifactOgImageParams {
  artifactId: string;
  png: string;
}

export interface RevokeArtifactInviteParams {
  artifactId: string;
  inviteId: string;
}

export interface DecideArtifactAccessRequestParams {
  artifactId: string;
  decision: ArtifactAccessDecision;
  requestId: string;
  role?: ArtifactGrantRole | null;
}

export interface OpenArtifactLinkParams {
  url: string;
}

export interface OpenArtifactLinkResult {
  artifact: Artifact;
  localPageId?: string | null;
}

export interface DuplicateArtifactParams {
  artifactId: string;
}

export interface DuplicateArtifactResult {
  pageId: string;
}

export interface ReadArtifactParams {
  artifactId: string;
}

export interface ArtifactReading {
  apps?: PublishedAppBlock[];
  artifact: Artifact;
  images: ArtifactReadingImage[];
  markdown: string;
  title: string;
  version: string;
}

export interface ReadArtifactImageParams {
  artifactId: string;
  sha256: string;
}

export interface ArtifactImage {
  data: string;
  mime: string;
  sha256: string;
}

export interface SyncSharedPageParams {
  artifactId: string;
}

export interface SharedPage {
  artifactId: string;
  lastSyncedAt?: string | null;
  mirrored: boolean;
  orgOwned: boolean;
  pageId: string;
  pinned: boolean;
  role: ArtifactRole;
  state: SharedPageState;
}

export interface PinSharedPageParams {
  pageId: string;
  pinned: boolean;
}

export interface RemoveSharedPageParams {
  pageId: string;
}

export interface RemoveSharedPageResult {
  removed: boolean;
}

export interface CopySharedPageParams {
  pageId: string;
}

export interface CopySharedPageResult {
  pageId: string;
}

export interface GetAgentArtifactChangeParams {
  id: string;
}

export interface AgentArtifactChange {
  artifactId: string;
  changes: string[];
  createdAt: string;
  error?: string | null;
  expiresAt: string;
  harness: string;
  id: string;
  pageId: string;
  pageTitle: string;
  sessionId: string;
  status: string;
}

export interface DecideAgentArtifactChangeParams {
  decision: ArtifactAccessDecision;
  id: string;
}

export interface GetArtifactStorageParams {
  blockId: string;
  key: string;
  pageId: string;
  scope: BlockStorageScope;
}

export interface ArtifactStorageValue {
  rev: number;
  value?: string | null;
}

export interface SetArtifactStorageParams {
  blockId: string;
  ifRev?: number | null;
  key: string;
  pageId: string;
  scope: BlockStorageScope;
  value: string;
}

export interface ArtifactStorageWritten {
  rev: number;
}

export interface DeleteArtifactStorageParams {
  blockId: string;
  ifRev?: number | null;
  key: string;
  pageId: string;
  scope: BlockStorageScope;
}

export interface ArtifactStorageDeleted {
  deleted: boolean;
}

export interface ListArtifactStorageParams {
  blockId: string;
  cursor?: string | null;
  limit?: number | null;
  pageId: string;
  prefix?: string | null;
  scope: BlockStorageScope;
}

export interface ArtifactStorageList {
  cursor?: string | null;
  items: ArtifactStorageItem[];
}

export interface GetArtifactAppConnectionParams {
  artifactId: string;
  ask?: boolean | null;
  blockContentHash: string;
  blockId: string;
}

export type ArtifactAppConnection = { connection: PersonalAppConnection; kind: "approved"; openId: string } | { connections: PersonalAppConnection[]; kind: "needsApproval" } | { kind: "notConnected"; server: string };

export interface ApproveArtifactAppConnectionParams {
  artifactId: string;
  blockContentHash: string;
  blockId: string;
  connection: PersonalAppConnection;
}

export interface ApproveArtifactAppConnectionResult {
  connection: PersonalAppConnection;
  openId: string;
}

export interface CallArtifactAppToolParams {
  approvalToken?: string | null;
  arguments: unknown;
  blockContentHash: string;
  openId: string;
  tool: string;
}

export interface ArchiveChatParams {
  sessionId: string;
}

export interface ArchiveChatResult {
  archived: boolean;
  bytesFreed: number;
  worktreeDetail?: string | null;
}

export interface ChatLayout {
  order: string[];
  pinned: string[];
}

export interface ArrangeChatsParams {
  order?: string[] | null;
  pinned?: string[] | null;
}

export interface RunShellCommandParams {
  command: string;
  sessionId: string;
}

export interface RunShellCommandResult {
  itemId: string;
}

export interface StopShellCommandParams {
  itemId: string;
  sessionId: string;
}

export interface StopShellCommandResult {
  stopped: boolean;
}

export interface StopBackgroundTaskParams {
  itemId: string;
  sessionId: string;
}

export interface StopBackgroundTaskResult {
  stopped: boolean;
}

export interface GetWorkerSettingsParams {
  workspaceId: string;
}

export interface SaveWorkerSettingsParams {
  settings: WorkerSettings;
  workspaceId: string;
}

export interface GetChatDefaultsParams {
  projectId?: string | null;
}

export interface ChatDefaultsView {
  application: ChatDefaultsRecord;
  project?: ChatDefaultsRecord | null;
}

export interface SaveChatDefaultsParams {
  defaults: ChatDefaults;
  expectedRevision: number;
  projectId?: string | null;
}

export interface AccountStatus {
  available: boolean;
  error?: string | null;
  pagesOrigin?: string | null;
  state: AccountState;
  user?: AccountUser | null;
}

export interface BeginAccountSignIn {
  authorizationUrl: string;
}

export interface TeamTelemetryStatus {
  budget?: TeamBudget | null;
  lastError?: string | null;
  lastUploadAt?: string | null;
  level: number;
  myUsageUrl?: string | null;
  pending: number;
  scope: TeamTelemetryScope;
}

export interface SyncStatus {
  available: boolean;
  collections: SyncCollectionStatus[];
  lastError?: string | null;
  managed?: SyncManagedNotice | null;
  reason?: string | null;
  syncing: boolean;
  telemetry?: SyncTelemetry | null;
}

export interface SetSyncCollectionParams {
  collection: string;
  enabled: boolean;
}

export interface SyncDevices {
  devices: SyncDevice[];
}

export interface RevokeSyncDeviceParams {
  deviceId: string;
}

export interface CloudOwners {
  owners: CloudOwner[];
}

export interface LeaveCloudOwnerParams {
  ownerId: string;
}

export interface ShareTasteRuleParams {
  recordId: string;
  teamOwnerId: string;
}

export interface ShareTasteRuleResult {
  recordId: string;
  teamName: string;
  teamOwnerId: string;
}

export interface ProposePlaybookParams {
  orgId: string;
  pathGlobs?: string[];
  reason?: string | null;
  ruleKind?: string | null;
  targetOwnerId: string;
  text: string;
  title: string;
}

export interface ListMyPlaybooksParams {
  orgId: string;
}

export interface MyPlaybooks {
  active: Playbook[];
  maxOpenProposals: number;
  proposals: Playbook[];
}

export interface PlaybookDrafts {
  drafts: PlaybookDraft[];
}

export interface ResolvePlaybookDraftParams {
  action: PlaybookDraftAction;
  draftId: string;
  targetOwnerId?: string | null;
}

export interface ResolvePlaybookDraftResult {
  drafts: PlaybookDraft[];
  proposed?: Playbook | null;
}

export interface CompanionList {
  available: boolean;
  companions: Companion[];
  lastError?: string | null;
  reason?: string | null;
  settings: CompanionSettings;
}

export interface CompanionPairing {
  expiresAt: string;
  qr: string[];
  url: string;
}

export interface RemoveCompanionParams {
  companionId: string;
}

export interface SaveCompanionSettingsParams {
  settings: CompanionSettings;
}

export interface CompanionTestResult {
  companions: number;
  delivered: number;
}

export interface PhoneLinkStatus {
  devices: PhoneDevice[];
  endpoints: string[];
  lastError?: string | null;
  listening: boolean;
  port?: number | null;
  settings: PhoneLinkSettings;
}

export interface SavePhoneLinkSettingsParams {
  settings: PhoneLinkSettings;
}

export interface PhoneOffer {
  deviceId: string;
  expiresAt: string;
  link: string;
  qr: string[];
}

export interface CancelPhoneOfferParams {
  deviceId: string;
}

export interface RenamePhoneDeviceParams {
  deviceId: string;
  name: string;
}

export interface RevokePhoneDeviceParams {
  deviceId: string;
}

export interface AppPreferences {
  revision: number;
  values: AppPreferenceValues;
}

export interface SaveAppPreferencesParams {
  values: AppPreferenceValues;
}

export interface ResolveChatSettingsParams {
  expectedRevision?: ChatDefaultsRevision | null;
  overrides: ChatDefaults;
  workspaceId?: string | null;
}

export interface CreateConfiguredChatParams {
  autoMode?: boolean | null;
  expectedRevision: ChatDefaultsRevision;
  incognito?: boolean | null;
  overrides: ChatDefaults;
  title?: string | null;
  toolSelection?: ChatToolSelection | null;
  workspaceId?: string | null;
}

export interface ConfiguredChatResult {
  configuration: ChatSessionSettings;
  sessionId: string;
  state: BridgeState;
}

export interface CreateConfiguredChatSessionParams {
  autoMode?: boolean | null;
  expectedRevision: ChatDefaultsRevision;
  incognito?: boolean | null;
  overrides: ChatDefaults;
  reservedId?: string | null;
  title?: string | null;
  toolSelection?: ChatToolSelection | null;
  workspaceId?: string | null;
}

export interface ConfiguredChatSessionResult {
  configuration: ChatSessionSettings;
  session: Session;
}

export interface GetChatSettingsParams {
  sessionId: string;
}

export interface UpdateChatOptionsParams {
  access: ChatAccess;
  activeTurnInput: ActiveTurnInput;
  expectedRevision: number;
  sessionId: string;
}

export interface GetChatToolsParams {
  draft?: ChatToolsDraft | null;
  sessionId?: string | null;
}

export interface GetChatToolsResult {
  account?: string | null;
  choice?: ChatToolSelection | null;
  harness: string;
  items: ChatToolItem[];
  selection: ChatToolSelectionStatus;
  sources: ChatToolSource[];
}

export interface PrewarmChatParams {
  expectedRevision: ChatDefaultsRevision;
  overrides: ChatDefaults;
  reservedId?: string | null;
  speed?: string | null;
  toolSelection?: ChatToolSelection | null;
  workspaceId?: string | null;
}

export interface PrewarmChatResult {
  outcome: PrewarmOutcome;
  reason?: PrewarmSkipReason | null;
  reservedId?: string | null;
}

export interface CancelChatPrewarmParams {
  reservedId: string;
}

export interface CancelChatPrewarmResult {
  cancelled: boolean;
}

export interface UpdateChatToolsParams {
  expectedRevision: number;
  selection: ChatToolSelection;
  sessionId: string;
}

export interface UpdateChatToolsResult {
  refusal?: string | null;
  revision?: number | null;
}

export interface ReviewerSettingsResult {
  defaultSystemPrompt: string;
  settings: ReviewerSettings;
}

export interface SaveReviewerSettingsParams {
  settings: ReviewerSettings;
}

export interface SaveAttributionSettingsParams {
  settings: AttributionSettings;
}

export interface GetDelegationNotifySettingsParams {
  sessionId?: string | null;
}

export interface DelegationNotifySettingsView {
  globalLevel?: DelegationNotifyLevel;
  level?: DelegationNotifyLevel;
  sessionOverride?: DelegationNotifyLevel | null;
}

export interface SaveDelegationNotifySettingsParams {
  level?: DelegationNotifyLevel | null;
  sessionId?: string | null;
}

export interface GetEarlyCompactionSettingsParams {
  sessionId?: string | null;
}

export interface EarlyCompactionSettingsView {
  enabled?: boolean;
  globalEnabled?: boolean;
  sessionEligible?: boolean;
  sessionOptedOut?: boolean;
}

export interface SaveEarlyCompactionSettingsParams {
  enabled?: boolean | null;
  sessionId?: string | null;
}

export interface SaveLimitRecoverySettingsParams {
  settings: LimitRecoverySettings;
}

export interface LimitRecoveryStatusParams {
  sessionId: string;
}

export interface LimitRecoveryStatus {
  recovery?: LimitRecoveryView | null;
}

export interface CancelLimitRecoveryParams {
  sessionId: string;
}

export interface ResumeLimitRecoveryParams {
  sessionId: string;
}

export interface SaveChatSearchSettingsParams {
  settings: ChatSearchSettings;
}

export interface ListArchivedChatsParams {
  offset?: number;
  query?: string;
  rootSessionId?: string | null;
}

export interface ArchivedChatsResult {
  chats: ArchivedChat[];
  hasMore: boolean;
}

export interface UnarchiveChatParams {
  sessionId: string;
}

export interface SummaryParams {
  includeDashboard?: boolean | null;
  includeImported: boolean;
  resolution: UsageResolution;
  sinceDay: string;
  sinceTime?: string | null;
  timeZone?: string | null;
  untilDay: string;
  untilTime?: string | null;
  workspaceId?: string | null;
}

export interface UsageSummaryResult {
  buckets: UsageBucket[];
  duplicatesDropped: number;
  importedRecords: number;
  liveRecords: number;
  pricing: UsagePricingStatus;
  resolution: UsageResolution;
  scanDurationMs: number;
  sinceDay: string;
  sources: UsageSummarySource[];
  timeZone: string;
  untilDay: string;
}

export type ListUsagePriceOverridesResult = UsagePriceOverride[];

export interface SetPriceOverrideParams {
  cacheReadMicrousdPerMtok?: number | null;
  cacheWriteMicrousdPerMtok?: number | null;
  inputMicrousdPerMtok: number;
  model: string;
  outputMicrousdPerMtok: number;
}

export interface ClearPriceOverrideParams {
  model: string;
}

export type ListHistorySourcesResult = UsageHistorySource[];

export interface ScanHistoryParams {
  maxRecords?: number | null;
  sourceIds?: string[] | null;
}

export interface ScanHistoryResult {
  durationMs: number;
  recordsImported: number;
  recordsSkipped: number;
  sources: UsageHistoryScanOutcome[];
}

export interface InsightsParams {
  refresh?: boolean;
  windowDays: number;
}

export interface UsageInsightsResult {
  detail?: string | null;
  generatedAt?: string | null;
  harness?: string | null;
  model?: string | null;
  report?: UsageInsightsReport | null;
  status: UsageInsightsStatus;
  windowDays: number;
}

export interface RunOrgInsightParams {
  from?: string | null;
  orgId: string;
  scope: OrgInsightScope;
  to?: string | null;
}

export interface UsageRunOrgInsightResult {
  detail?: string | null;
  insight?: OrgInsight | null;
  status: OrgInsightRunStatus;
}

export interface ListOrgInsightsParams {
  orgId: string;
  scope?: OrgInsightScope | null;
}

export interface UsageListOrgInsightsResult {
  consoleUrl?: string | null;
  insights: OrgInsight[];
  level: number;
  mayGenerate: OrgInsightMayGenerate;
}

export interface DraftOrgPlaybookParams {
  findingId?: string | null;
  orgId: string;
  targetOwnerId: string;
}

export interface UsageDraftOrgPlaybookResult {
  detail?: string | null;
  playbook?: Playbook | null;
  status: OrgPlaybookDraftStatus;
}

export interface RecordPresenceParams {
  chats?: PresenceChat[] | null;
  minutes: number[];
}

export interface UsageRecordPresenceResult {
  recorded: number;
}

export interface ScreenTimeParams {
  sinceDay: string;
  timeZone?: string | null;
  untilDay: string;
}

export interface UsageScreenTimeResult {
  agentHistory: ScreenTimeAgentHistory;
  allTime: ScreenTimeTotals;
  days: ScreenTimeDay[];
  harnesses: ScreenTimeHarness[];
  hours: ScreenTimeHour[];
  projects: ScreenTimeProject[];
  pullRequests: ScreenTimePullRequests;
  sinceDay: string;
  timeZone: string;
  untilDay: string;
}

export interface MeterRegistry {
  adaptiveDefaultSeconds: number;
  attribution: string;
  nominalIntervalSeconds: number;
  providers: MeterProviderEntry[];
}

export interface SaveOpencodeUsageSessionParams {
  cookie: string;
  workspace: string;
}

export interface ProviderUsageOverviews {
  generatedAt: number;
  providers: UsageOverviewSnapshot[];
  schemaVersion: number;
}

export interface RedeemProviderUsageResetParams {
  creditId?: string | null;
  idempotencyKey: string;
  provider: string;
}

export interface RedeemProviderUsageResetResult {
  cleared: string[];
  cooldownUntil?: number | null;
  outcome: string;
  resetsLeft?: number | null;
  weeklyResetsAt?: number | null;
}

export interface SaveMenuBarSettingsParams {
  settings: MenuBarSettings;
}

export interface GetRouterPreferencesParams {
  workspaceId: string;
}

export interface UpdateRouterPreferencesParams {
  preferences: RouterPreferences;
  workspaceId: string;
}

export interface RollbackRoutingPolicyParams {
  explanation: string;
  targetVersion: number;
  workspaceId: string;
}

export interface GetRoutingEvaluationsParams {
  workspaceId: string;
}

export interface RoutingEvaluationsResult {
  runs: RoutingEvaluationRun[];
  settings: RoutingEvaluationSettings;
}

export interface GetEvaluationSettingsParams {
  workspaceId: string;
}

export interface UpdateEvaluationSettingsParams {
  harness?: string | null;
  mode: string;
  model?: string | null;
  workspaceId: string;
}

export type RecommendedModelProfilesResult = ModelProfileDraft[];

export interface SaveModelProfilesParams {
  profiles: ModelProfileDraft[];
}

export interface SuggestionSettingsSnapshot {
  configured: boolean;
  settings: SuggestionSettings;
}

export interface SaveSuggestionSettingsParams {
  settings: SuggestionSettings;
}

export interface SuggestCompletionParams {
  text: string;
}

export interface SuggestCompletionResult {
  fallbackReason?: SuggestionFallbackReason | null;
  suggestion: string;
  usedFallback: boolean;
}

export interface EverywhereSettingsSnapshot {
  configured: boolean;
  knownApps: EverywhereKnownApp[];
  policy: EverywherePolicy;
  settings: EverywhereSettings;
}

export interface SaveEverywhereSettingsParams {
  settings: EverywhereSettings;
}

export interface EverywhereCompleteParams {
  field: EverywhereFieldSnapshot;
  mode: EverywhereMode;
}

export interface EverywhereCompleteResult {
  assistId: string;
  mode: EverywhereMode;
  sources: EverywhereSource[];
  text: string;
  usedFallback: boolean;
}

export interface EverywhereAskParams {
  frontApp?: EverywhereFieldSnapshot | null;
  includeFrontApp: boolean;
  question: string;
}

export interface EverywhereAskResult {
  answer: string;
  sources: EverywhereSource[];
  unrestrictedCalls?: EverywhereToolCall[];
  usedFallback: boolean;
}

export interface RecordEverywhereActivityParams {
  events: EverywhereActivityEvent[];
}

export interface RecordEverywhereActivityResult {
  recorded: number;
  skipped: number;
}

export interface RecordEverywhereAssistParams {
  acceptedText: string;
  assistId: string;
  finalText?: string | null;
  outcome: EverywhereAssistOutcome;
}

export interface ListEverywhereSessionsParams {
  limit?: number | null;
  query?: string | null;
}

export interface ListEverywhereSessionsResult {
  sessions: EverywhereWorkSession[];
}

export interface DeleteEverywhereHistoryParams {
  scope: EverywhereHistoryScope;
}

export interface DeleteEverywhereHistoryResult {
  activity: number;
  assists: number;
  samples: number;
  sessions: number;
}

export interface EverywhereOverview {
  apps: EverywhereAppStats[];
  recent: EverywhereRecentAssist[];
  sessionsToday: number;
  today: EverywhereStats;
  week: EverywhereStats;
}

export interface ListEverywhereConnectorsParams {
  refresh?: boolean;
}

export interface ListEverywhereConnectorsResult {
  connectors: EverywhereConnector[];
  lookups: EverywhereConnectorLookups;
}

export interface ConfigState {
  agents: AgentDefinition[];
  defaultAgentId: string;
  harnesses: HarnessConfig[];
  permissionPolicy: PermissionPolicy;
}

export interface SaveHarnessConfigParams {
  config: HarnessConfig;
}

export interface ResetHarnessConfigParams {
  id: string;
}

export interface RefreshOpencodeCatalogParams {
  directory?: string | null;
}

export interface SetOpencodeProviderApiKeyParams {
  account?: string | null;
  apiKey: string;
  directory?: string | null;
  providerId: string;
}

export interface RemoveOpencodeProviderAuthParams {
  directory?: string | null;
  providerId: string;
}

export interface SetAccountApiKeyParams {
  account: string;
  apiKey: string;
  harness: string;
}

export interface GetSharedCapabilitiesParams {
  harness: string;
}

export interface SharedCapabilities {
  accounts: AccountCapabilities[];
  harness: string;
  shared: SharedCapabilityItem[];
  sharedHome: string;
  signedInAs?: string | null;
}

export interface AdoptSharedCapabilityParams {
  account: string;
  harness: string;
  kind: SharedCapabilityKind;
  name: string;
}

export interface SaveAgentConfigParams {
  agent: AgentDefinition;
}

export interface DeleteAgentConfigParams {
  id: string;
}

export interface SetDefaultAgentParams {
  id: string;
}

export interface SavePermissionPolicyParams {
  policy: PermissionPolicy;
}

export interface GetPromptStackParams {
  depth?: number | null;
  target: PromptTargetChoice;
}

export interface SavePromptSectionParams {
  depth?: number | null;
  sectionId: string;
  target: PromptTargetChoice;
  text: string;
}

export interface PromptSectionMutationResult {
  revision: PromptRevisionView;
  stack: PromptStackView;
}

export interface ResetPromptSectionParams {
  depth?: number | null;
  sectionId: string;
  target: PromptTargetChoice;
}

export interface RestorePromptRevisionParams {
  depth?: number | null;
  revisionId: number;
  sectionId: string;
  target: PromptTargetChoice;
}

export interface PreviewCompiledPromptParams {
  depth?: number | null;
  target: PromptTargetChoice;
}

export interface CompiledPromptPreviewResult {
  depth: number;
  prefixBytes: number;
  prefixHash: string;
  prefixId: string;
  prefixTokenEstimate: number;
  providerLayers: PromptProviderLayerStatus[];
  schemaVersion: number;
  stablePrefix: string;
  stack: PromptStackView;
  target: string;
  variableSuffix: string;
}

export interface GetLearningStateParams {
  workspaceId: string;
}

export interface RunLearningParams {
  triggerKind: LocalLearningTriggerKind;
  workspaceId: string;
}

export interface CancelLearningRunParams {
  runId: string;
}

export interface UpdateLearningScheduleParams {
  schedule: LearningSchedule;
}

export interface RegisterLearningTriggerParams {
  credentialRef?: string | null;
  expiresAt?: string | null;
  kind: ExternalLearningTriggerKind;
  registrationId: string;
}

export interface GetLearningTriggerInstructionsParams {
  databasePath: string;
  kind: ExternalLearningTriggerKind;
  registrationId: string;
}

export type LearningTriggerInstructionsResult = string;

export interface EnableLearningTriggerParams {
  kind: ExternalLearningTriggerKind;
  registrationId: string;
}

export interface ApproveLearningRunParams {
  runId: string;
}

export interface BrowserFrameParams {
  afterRevision: number;
}

export type BrowserFrameResult = BrowserFrame | null;

export type InstallBrowserNativeHostResult = string;

export interface BrowserActionParams {
  request: BrowserActionRequest;
}

export type BrowserActionResult = string;

export interface SetBrowserPermissionParams {
  permission: BrowserPermission;
}

export interface ResolveBrowserApprovalParams {
  allow: boolean;
  approvalId: string;
}

export type DetachBrowserResult = string;

export interface RouteBrowserParams {
  request: BrowserRouteRequest;
}

export interface BrowserRouteDecision {
  reason: string;
  requiresUserGrant: boolean;
  route: string;
}

export type BrowserSkillsResult = BrowserSkill[];

export interface ConfigureRemoteBrowserParams {
  config?: RemoteBrowserConfig | null;
}

export interface StartRemoteBrowserParams {
  initialUrl: string;
}

export interface RequestCloneParams {
  browser: CloneBrowserKind;
  domain: string;
  sessionId: string;
  signInPath: CloneSignInPath;
}

export type CloneStateResult = CloneSnapshot | null;

export interface CloneStateParams {
  sessionId: string;
}

export interface TakeoverCloneParams {
  sessionId: string;
}

export interface HandBackCloneParams {
  sessionId: string;
}

export interface DestroyCloneParams {
  sessionId: string;
}

export interface ResolveCloneRequestParams {
  agentVision?: boolean | null;
  allow: boolean;
  browser?: CloneBrowserKind | null;
  requestId: string;
  sessionId: string;
  signInPath: CloneSignInPath;
  ttlMinutes: number;
}

export interface CloneInputParams {
  input: CloneInputEvent;
  sessionId: string;
}

export interface CloneSettingsSnapshot {
  connected: boolean;
  settings: CloneSettings;
}

export interface WriteCloneSettingsParams {
  settings: CloneSettings;
}

export type CloneRequestsResult = CloneRequest[];

export interface ApiKeysSnapshot {
  canSave: boolean;
  chat: ChatApiKey[];
  proxyRunning: boolean;
  saved: SavedApiKey[];
}

export interface SaveApiKeyParams {
  fromReference?: string | null;
  hosts: string[];
  name: string;
  value?: string | null;
}

export interface ForgetApiKeyParams {
  reference: string;
}

export interface ManagedAgentList {
  agents: ManagedAgentStatus[];
}

export interface InspectManagedAgentParams {
  agentId: string;
}

export interface ManagedAgentInspection {
  externalRuntime?: string | null;
  receipt?: ManagedAgentReceiptSummary | null;
  status: ManagedAgentStatus;
}

export interface InstallManagedAgentParams {
  agentId: string;
}

export interface ManagedAgentOperationResult {
  agentId: string;
  kind: ManagedAgentOperationKind;
  outcome: ManagedAgentOperationOutcome;
  status: ManagedAgentStatus;
}

export interface RepairManagedAgentParams {
  agentId: string;
}

export interface UninstallManagedAgentParams {
  agentId: string;
}

export interface AcpRegistrySnapshot {
  agents: AcpRegistryEntry[];
  error?: string | null;
  fetchedAt?: string | null;
  platform?: string | null;
  refreshing?: boolean;
  stale: boolean;
}

export interface InstallAcpAgentParams {
  agentId: string;
}

export interface UninstallAcpAgentParams {
  agentId: string;
}

export interface AuthenticateAcpAgentParams {
  agentId: string;
  methodId: string;
}

export interface MarketplaceActionParams {
  action: MarketplaceAction;
  marketplace?: string | null;
  pluginId: string;
  provider: MarketplaceProvider;
}

export interface WorkBoard {
  facts: WorkFact[];
  generatedAt: string;
  latestRun?: WorkBriefRun | null;
  settings: WorkSettings;
  sources: WorkSourceCoverage[];
  suggestions: WorkSuggestions;
  tasks: WorkTask[];
  usage?: WorkRunUsage | null;
}

export interface TaskActionParams {
  action: WorkTaskActionKind;
  snoozedUntil?: string | null;
  taskId: string;
}

export interface TaskPinParams {
  pinned: boolean;
  taskId: string;
}

export interface TaskPrepareSessionParams {
  harness: HarnessId;
  model?: string | null;
  taskId: string;
}

export interface WorkTaskDraft {
  draft: string;
  sessionId: string;
  title: string;
}

export interface TaskOpenEvidenceParams {
  taskId: string;
}

export interface WorkSettingsSnapshot {
  configured: boolean;
  settings: WorkSettings;
}

export interface WriteSettingsParams {
  settings: WorkSettings;
}

export interface WorkBriefingOptions {
  harnesses: WorkBriefingHarness[];
}

export interface RunBriefingParams {
  trigger: WorkBriefTrigger;
}

export interface WorkBriefReceipt {
  code?: string | null;
  detail?: string | null;
  outcome: WorkBriefReceiptOutcome;
  runId?: string | null;
}

export interface SkillSuggestionsParams {
  provider: SkillProvider;
  query: string;
}

export interface PreviewSkillChangeParams {
  action: SkillAction;
  skillId: string;
  targets: SkillProvider[];
}

export interface ExecuteSkillChangeParams {
  confirmationId: string;
}

export interface SaveAutomationParams {
  id?: string | null;
  prompt: string;
  provider: AutomationProvider;
  recurring: boolean;
  scheduleExpression: string;
}

export interface ExecuteAutomationActionParams {
  action: AutomationAction;
  id: string;
  provider: AutomationProvider;
}

export interface WorkflowList {
  workflows: WorkflowSummary[];
}

export interface GetWorkflowParams {
  workflowId: string;
}

export interface WorkflowSnapshot {
  workflow: Workflow;
}

export interface SaveWorkflowParams {
  definition: WorkflowDefinition;
  workflowId?: string | null;
}

export interface SaveWorkflowResult {
  needsApproval: boolean;
  workflow: Workflow;
}

export interface ApproveWorkflowParams {
  revisionId: string;
  workflowId: string;
}

export interface DeleteWorkflowParams {
  workflowId: string;
}

export interface SetWorkflowEnabledParams {
  enabled: boolean;
  workflowId: string;
}

export interface ShareWorkflowParams {
  teamOwnerId: string;
  workflowId: string;
}

export interface ShareWorkflowResult {
  teamName: string;
  teamOwnerId: string;
  workflowId: string;
}

export interface CopyWorkflowToPersonalParams {
  workflowId: string;
}

export interface RevokeAlwaysAllowParams {
  toolIdentity: string;
  workflowId: string;
}

export interface WorkflowOptions {
  connectorsError?: string | null;
  harnesses: WorkflowHarnessOption[];
  servers: WorkflowServerOption[];
}

export interface RunWorkflowParams {
  dryRun?: boolean;
  event?: WorkflowEventSample | null;
  requestId: string;
  workflowId: string;
}

export interface RunWorkflowResult {
  created: boolean;
  run: WorkflowRun;
}

export interface CancelWorkflowRunParams {
  runId: string;
}

export interface WorkflowRunSnapshot {
  run: WorkflowRun;
}

export interface ListWorkflowRunsParams {
  limit: number;
  unreadOnly?: boolean;
  workflowId?: string | null;
}

export interface WorkflowRunList {
  runs: WorkflowRun[];
}

export interface WorkflowSettingsSnapshot {
  configured: boolean;
  settings: WorkflowSettings;
}

export interface WriteWorkflowSettingsParams {
  settings: WorkflowSettings;
}

export interface AlwaysAllowToolParams {
  eventId: number;
  sessionId: string;
  toolIdentity: string;
  workflowId: string;
}

export interface AlwaysAllowToolResult {
  resolution: InteractionResolutionResult;
  workflow: Workflow;
}

export interface DraftWorkflowFromTextParams {
  projectId?: string | null;
  text: string;
}

export interface WorkflowDraftResult {
  draft: WorkflowDraft;
}

export interface DraftWorkflowFromSessionParams {
  sessionId: string;
}

export interface DraftWorkflowFromImportParams {
  content: string;
  projectId?: string | null;
}

export interface WorkflowImportResult {
  drafts: ImportedWorkflowDraft[];
  format: WorkflowImportFormat;
}

export interface MarkWorkflowRunsReadParams {
  runIds: string[];
}

export interface PreviewWorkflowTriggerParams {
  trigger: WorkflowTrigger;
}

export interface WorkflowTriggerPreview {
  matches: number;
  note?: string | null;
  reason?: string | null;
  samples: WorkflowEventSample[];
  supported: boolean;
  windowDays: number;
}

export interface WorkflowTemplateList {
  templates: WorkflowTemplate[];
}

export interface StartReviewParams {
  harnesses?: string[] | null;
  number: number;
  trigger?: ReviewTrigger | null;
  workspaceId: string;
}

export interface ReviewJobResult {
  job: ReviewJob;
}

export interface ListReviewsParams {
  number?: number | null;
  workspaceId: string;
}

export interface ReviewJobList {
  jobs: ReviewJob[];
}

export interface ReviewOverviewParams {
  days?: number | null;
  repository?: string | null;
}

export interface ReviewOverview {
  findings: ReviewOverviewFinding[];
  harnesses: ReviewHarnessStats[];
  jobs: ReviewJob[];
  repositories: string[];
  stats: ReviewOverviewStats;
}

export interface ReviewActivityParams {
  jobId: string;
}

export interface ReviewActivityList {
  entries: ReviewActivityEntry[];
}

export interface GetReviewParams {
  jobId: string;
}

export interface ReviewJobDetail {
  findings: ReviewFinding[];
  job: ReviewJob;
  passes: ReviewPass[];
  summary?: string | null;
}

export interface CancelReviewParams {
  jobId: string;
}

export interface RetryReviewParams {
  jobId: string;
}

export interface DecideReviewParams {
  decisions: ReviewFindingDecisionInput[];
  jobId: string;
}

export interface ReviewFindingList {
  findings: ReviewFinding[];
}

export interface PostReviewParams {
  jobId: string;
}

export interface SaveReviewJobSettingsParams {
  settings: ReviewJobSettings;
}

export interface BenchCandidatesParams {
  sessionIds?: string[] | null;
  workspaceId?: string | null;
}

export interface BenchCandidates {
  excluded: BenchExcludedChat[];
  tasks: BenchTask[];
}

export interface BenchEstimateParams {
  harness: string;
  model: string;
  taskIds: string[];
}

export interface BenchEstimate {
  costMicrousd?: number | null;
  guessedTasks: number;
  judge?: BenchModel | null;
  tokens: number;
  wallMs: number;
}

export interface StartBenchParams {
  budgetCents: number;
  effort?: string | null;
  harness: string;
  judge?: BenchModel | null;
  model: string;
  taskIds: string[];
  tiers?: BenchTier[] | null;
}

export interface BenchRunResult {
  run: BenchRun;
}

export interface CancelBenchParams {
  runId: string;
}

export interface BenchRunParams {
  runId: string;
}

export interface BenchRunDetail {
  results: BenchResult[];
  run: BenchRun;
}

export interface BenchResultParams {
  runId: string;
  taskId: string;
}

export interface BenchResultDetail {
  evidence: BenchEvidence[];
  referencePatch: string;
  replayPatch: string;
  request: string;
  result: BenchResult;
  transcript: BenchTranscriptEntry[];
}

export interface ListBenchRunsParams {
  workspaceId?: string | null;
}

export interface BenchRunList {
  runs: BenchRun[];
}

export interface DeviceList {
  devices: DeviceInfo[];
  sdkMissing?: string | null;
}

export interface OpenDeviceParams {
  device: string;
}

export interface DeviceStream {
  device: string;
  streamUrl: string;
}

export interface ShutDownDeviceParams {
  device: string;
}

export interface DeviceShutDown {
  device: string;
}

export interface VoiceTranscriptEvent {
  error?: string | null;
  kind: VoiceTranscriptKind;
  ownerKey: string;
  provider: VoiceProviderId;
  sessionId?: string | null;
  text?: string | null;
  voiceSessionId: string;
}

export interface ProviderFailure {
  category: ProviderFailureCategory;
  code?: string | null;
  explanation?: string | null;
  learnMoreUrl?: string | null;
  reason?: string | null;
  retryable: boolean;
  source: ProviderFailureSource;
  vendor?: string | null;
}

export interface ArtifactsChanged {
  artifactId: string;
  pageId: string;
  reason: ArtifactChangeReason;
}

export interface NotePresenceChanged {
  live: LivePageState;
  pageId: string;
  peers: NotePeer[];
}

export interface NoteCommentsChanged {
  pageId: string;
  threadId?: string | null;
}

export type ArtifactErrorDetail = { kind: "not_available" } | { currentRev: number; kind: "stale" } | { kind: "quota_exceeded"; limit: number; resource: ArtifactQuotaResource; used: number } | { kind: "policy_refused"; reason: string } | { kind: "takedown_active"; reason: string } | { currentRev: number; currentValue?: string | null; kind: "storage_conflict" };

export type HiddenSessionKind = "briefing" | "suggestion" | "extraction" | "outcome_evaluation" | "consolidation" | "connector" | "chat_search" | "workflow" | "workflow_draft";
