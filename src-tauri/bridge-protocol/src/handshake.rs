//! Protocol-version handshake. The first request on every connection must be
//! `protocol/handshake`; anything else is answered with
//! [`ErrorCode::InvalidRequest`]. The server advertises its capabilities (the
//! method domains it serves) so clients can feature-gate instead of sniffing
//! versions.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::envelope::RpcError;
use crate::error::ErrorCode;
use crate::methods::MethodName;

pub const HANDSHAKE_METHOD: &str = "protocol/handshake";

/// The protocol version this crate describes.
///
/// Versioning policy: a **major** bump means breaking changes (clients must
/// upgrade); a **minor** bump means additive changes (new methods,
/// notifications, or optional fields). Ordinarily a server accepts a client
/// when the majors match and the client's minor is not newer than the server's.
/// Protocol 1.17 is also a minimum-client boundary: an older client cannot
/// represent or disable a persisted automatic-memory setting, so a 1.17-or-
/// newer daemon must reject it rather than run invisible automatic behavior.
///
/// **1.0 is a breaking bump, not a stability claim.** Opening `HarnessId`
/// widened a value domain that appears in *results*: a session can now report
/// `acp:<agent>`, which a 0.8-generated client decodes as an out-of-set enum
/// value. Because `accepts` only compares majors and an upper minor bound,
/// keeping this at 0.9 would let such a client handshake successfully and then
/// fail decoding `state/get_state` — a silent success followed by a failure at
/// the worst possible moment. Widening a result domain is precisely the
/// "clients must upgrade" case this policy reserves the major for.
///
/// The alternative — serving 0.8-compatible responses per connection — was
/// rejected: the only ways to make an `acp:` session fit a 0.8 client are to
/// hide it or to rename it, and both break the guarantee that history never
/// vanishes and is never re-attributed.
///
/// **1.3 adds `config/save_permission_policy`.** The minor bump is what stops a
/// client that needs it from handshaking against a daemon that does not have it
/// and only finding out at `method_not_found` — the daemon outlives the app, so
/// that pairing is routine rather than exotic.
///
/// **1.4 adds the optional `warnings` array to `health/health`** (macOS
/// TCC-protected paths and ad-hoc signing). Defaulted on decode, so a 1.4
/// client still reads a 1.3 daemon's health — the bump only records that a
/// daemon serving 1.4 emits it.
///
/// **1.5 adds workspace branch listing and checkout.** A new desktop must not
/// accept an older daemon and discover the missing methods only after the user
/// opens the branch menu.
/// **1.6 adds exact chat creation identity** for concurrent CLI clients.
///
/// **1.7 adds worker prompt proposal grants and attributed prompt revisions.**
/// A new client must not pair with an older daemon that silently discards
/// `workerPromptProposalRoles` when saving the permission policy.
/// **1.8 adds persistent terminal workspaces, snapshots and sequenced frames.**
///
/// **1.13 integrates native Menu Bar usage, provider collection and preferences.**
/// Menu Bar previews independently used versions 1.8 through 1.12 without the
/// terminal workspace contract. The integrated client must reject both the
/// mainline 1.8 daemon and those preview daemons, rather than accepting a
/// numerically newer preview that is missing terminal methods.
/// **1.14 adds overview summary visibility and separate provider status items.**
/// **1.15 supports expandable favorites; only favorites appear in provider tabs.**
/// **1.16 adds dashboard history origins and nullable usage session counts.**
/// **1.17 enables the `auto_apply` memory extraction mode.** A new client must
/// not pair with an older daemon that still rejects that persisted setting,
/// and an older client must not pair with a daemon that may already hold it.
/// **1.18 adds `config/get_attribution_settings` and
/// `config/save_attribution_settings`.** A new client must not pair with an
/// older daemon that answers both with `method_not_found`, leaving the toggle
/// unable to load or persist; a 1.17 client still pairs with a 1.18 daemon,
/// which simply serves it without attribution methods.
/// **1.19 adds `sessions/search_chats`, `config/get_chat_search_settings` and
/// `config/save_chat_search_settings`.** A new client must not pair with an
/// older daemon, whose sidebar search would fail with `method_not_found` on
/// the first keystroke; a 1.18 client still pairs with a 1.19 daemon.
/// **1.20 adds `sessions/get_context_windows`.** A new client must not pair
/// with an older daemon, whose Context pane would fail with
/// `method_not_found`; a 1.19 client still pairs with a 1.20 daemon.
/// **1.21 adds draft-owned composer dictation, local setup and transcript events.**
/// Pre-voice clients and daemons are rejected to keep transient events compatible.
/// **1.22 adds `config/get_delegation_notify_settings` and
/// `config/save_delegation_notify_settings`.** A new client must not pair with
/// an older daemon, whose notification-level control would fail with
/// `method_not_found`; a 1.21 client still pairs with a 1.22 daemon.
/// **1.23 adds personal project defaults and enforced session-scoped access.**
/// Older clients cannot display that authority, so both directions require 1.23.
/// **1.24 adds `attention/list_attention`, `attention/mark_attention_seen` and
/// the `attention/changed` hint.** A new client must not pair with an older
/// daemon, whose ledger reads would fail with `method_not_found`; a 1.23
/// client still pairs with a 1.24 daemon.
/// **1.25 adds `sessions/deliver_queued_input` and the `escalation` attention
/// kind.** A 1.24 client still pairs with a 1.25 daemon: its `AttentionKind`
/// already carries the `other` fallback, so it decodes `escalation` as
/// `other` and shows nothing for it rather than failing the read.
/// **1.26 adds `attention/unread_summary`.** A new client must not pair with
/// an older daemon, whose unread dots and badge would fail with
/// `method_not_found`; a 1.25 client still pairs with a 1.26 daemon.
/// **1.27 adds `attention/report_presence`.** A new client must not pair with
/// an older daemon, whose presence reports would fail with `method_not_found`;
/// a 1.26 client still pairs with a 1.27 daemon, never reports, and keeps
/// posting its own banners.
/// **1.28 adds `canPostBanners` to `attention/report_presence`**, so a browser
/// tab can own banners. A 1.27 daemon refuses the field, so a new client
/// needs 1.28; a 1.27 client still pairs with a 1.28 daemon.
/// **1.29 adds `attention/post` and the `posted` attention kind.** A 1.28
/// client decodes `posted` as `other` and shows nothing for it, so it still
/// pairs; a new client needs 1.29 for the method.
/// **1.30 adds `sessions/wait`.** A new client must not pair with an older
/// daemon, whose waits would fail with `method_not_found`; a 1.29 client
/// still pairs with a 1.30 daemon.
/// **1.31 adds the `outgoing` domain and its `outgoing/changed` hint.** A new
/// client must not pair with an older daemon, whose draft cards would fail
/// with `method_not_found`; a 1.30 client still pairs with a 1.31 daemon and
/// simply never shows a draft card.
/// **1.32 adds revision-bound outgoing sends and remote receipts.** New clients
/// require this method before offering Send on a draft card. It is also a
/// minimum-client boundary: older clients cannot decode the new persisted
/// sending/sent/failed states, so both sides must upgrade together.
/// **1.33 adds the `trails` domain and its `trails/changed` hint.** A new
/// client must not pair with an older daemon, whose Trails screen would fail
/// with `method_not_found`; a 1.32 client still pairs with a 1.33 daemon and
/// simply never shows trails.
/// **1.34 adds `attention/mark_attention_unread`.** A new client must not
/// pair with an older daemon, whose Mark as unread would fail with
/// `method_not_found`; a 1.33 client still pairs with a 1.34 daemon.
/// **1.35 adds GitHub issues to trails** (`issue` member and event kinds). A
/// 1.33 or 1.34 client reads trails but cannot draw an `issue` member, so a
/// 1.35 daemon refuses those two; a 1.32 client never reads trails and still
/// pairs.
/// **1.36 adds the `apps` domain and its `apps/changed` hint.** A new client
/// must not pair with an older daemon, whose launcher, pins and Store would
/// fail with `method_not_found`; a 1.35 client still pairs with a 1.36 daemon
/// and keeps its own local app list.
/// **1.37 adds `trails/list_trail_candidates`.** A new client must not pair
/// with an older daemon, whose Add picker on a trail would fail with
/// `method_not_found`; a 1.36 client still pairs with a 1.37 daemon.
///
/// **1.38 adds personal apps** (`apps/list_personal_apps`,
/// `apps/get_personal_app`, `apps/lock_personal_app`,
/// `apps/delete_personal_app`). A new client must not pair with an older
/// daemon, whose personal app calls would fail with `method_not_found`; a 1.37
/// client still pairs with a 1.38 daemon.
/// **1.39 adds chat-bound personal app draft previews** and read-only MCP calls.
///
/// **1.40 adds `sessions/record_client_latency`**, the webview's marks for one
/// send. A new client must not pair with an older daemon, which would answer
/// it with `method_not_found`; a 1.39 client still pairs with a 1.40 daemon.
///
/// **1.41 adds opened personal apps**: `apps/get_personal_app_open` and
/// `apps/call_personal_app_tool`, whose writes wait for an approval token.
///
/// **1.42 adds `allowOpencodeAppCourier` to app preferences.** A 1.42 client
/// saving it to a 1.41 daemon would be refused as an unknown field.
///
/// **1.43 adds "My apps": `apps/open_personal_app_surface` and
/// `apps/close_personal_app_surface`, `personal` in `apps/list_apps`, and an
/// optional `sessionId` on opened-app calls (none means the person's own app
/// surface).** A 1.42 client still pairs: it always sends a session id.
///
/// **1.44 adds the background import**: `imports/start_import`,
/// `imports/import_status` and the `imports/progress` event.
///
/// **1.45 adds continuing an imported chat**: `imports/import_continuation`
/// and `imports/continue_imported_chat`.
///
/// **1.46 adds the tools of a chat**: `sessions/get_chat_tools`,
/// `sessions/update_chat_tools` and an optional `toolSelection` on
/// `sessions/create_configured_chat`. A 1.45 client still pairs: it never
/// sends the field.
///
/// **1.47 adds Screen Time**: `usage/record_presence` and
/// `usage/screen_time`. A 1.46 client still pairs: it never calls them.
///
/// **1.48 adds binary terminal input**: an optional `binary` on
/// `terminal/write_terminal`, for xterm's X10 mouse reports. A 1.48 client
/// always sends the field, so it must not pair with a 1.47 daemon, which
/// would refuse it as unknown on every keystroke; a 1.47 client still pairs
/// with a 1.48 daemon.
///
/// **1.49 adds chat-scoped changes**: `workspaces/session_changes`. A 1.48
/// client still pairs: it never calls it.
///
/// **1.50 adds the reviews domain**: `reviews/*` methods and the
/// `reviews/job_updated` notification. Review job settings are their own
/// record, so `ReviewerSettings` keeps its 1.49 shape. A 1.49 client still
/// pairs: it never calls `reviews/*`, and every response it can ask for
/// decodes as before.
///
/// **1.51 adds two lean reads for the app**: `state/get_app_state` (the
/// `state/get_state` document without Bridge's own background runs) and
/// `workspaces/refresh_workspace_stats` (one workspace's Git counts instead of
/// the whole state). `state/get_state` answers exactly as before. Results that
/// carry the app state (`sessions/start_chat`, `workspaces/refresh_workspace`
/// and the other mutations) now leave out the background runs too; no client
/// shows them. A 1.50 client still pairs: it never calls the new methods.
///
/// **1.52 adds the early compaction switch**:
/// `config/get_early_compaction_settings` and
/// `config/save_early_compaction_settings`. A 1.51 client still pairs: it
/// never calls them.
///
/// **1.53 adds review triage and posting**: `reviews/decide_review`,
/// `reviews/post_review`, and `ReviewFinding.decidedAt`. A 1.52 client still
/// pairs: it never calls them, and the new field is optional.
///
/// **1.54 adds event workflows**: the `event` workflow trigger (in summaries,
/// definitions and runs), queue and connector fields on workflow summaries and
/// settings, `viewing` on `connectors/connector_inbox`, and
/// `workflows/preview_workflow_trigger`, `workflows/list_workflow_templates`
/// and `workflows/refresh_workflow_connectors`. A 1.54 daemon refuses older
/// clients: they cannot read an event trigger, and would fail on the first
/// workflow list that holds one. A 1.54 client cannot pair with a 1.53 daemon,
/// which lacks the new methods.
///
/// **1.55 adds Gmail, Linear and Notion event triggers**: three
/// `WorkflowEventKind` values. A 1.55 daemon refuses older clients, which
/// cannot read a workflow that uses one; a 1.55 client cannot pair with a 1.54
/// daemon, which would refuse those triggers.
///
/// **1.56 adds the Reviews dashboard**: `reviews/review_overview`, the
/// optional `repoOwner`, `repoName`, `prTitle` and `prAuthor` on `ReviewJob`,
/// and `summary` on `ReviewJobDetail`. A 1.55 client still pairs: it never
/// calls the new method, and the new fields are optional.
///
/// **1.57 pages memory lists**: `memory/list_memory_records` takes optional
/// `cursor` and `limit` and returns `total` and `nextCursor`, and
/// `memory/review_memory_records` approves and rejects a batch. Additive: a
/// 1.57 daemon serves older clients, which read the first page as before; a
/// 1.57 client cannot pair with a 1.56 daemon, which lacks the batch method.
///
/// **1.58 adds reviewer activity**: `reviews/review_activity` and the
/// `reviews/activity` notification. A 1.57 client still pairs: it never calls
/// the method and ignores the notification.
///
/// **1.59 adds one memory model**: `memory/get_memory_model` and
/// `memory/set_memory_model`. The `harness` and `model` fields on the
/// extraction and consolidation settings become read-only mirrors of it.
/// Additive: a 1.59 daemon serves older clients; a 1.59 client cannot pair
/// with a 1.58 daemon, which lacks the new methods.
///
/// **1.60 adds memory retention**: `memory/get_retention_settings`,
/// `memory/set_retention_settings`, `memory/restore_memory_record`, and
/// `expired` as a listable status. Additive: a 1.60 daemon serves older
/// clients; a 1.60 client cannot pair with a 1.59 daemon.
///
/// **1.61 breaks Screen Time down**: `usage/record_presence` takes optional
/// `chats` (which chat was open each minute) and `usage/screen_time` answers
/// `projects`, `pullRequests`, `hours` and `harnesses`. Additive: a 1.61
/// daemon serves older clients; a 1.61 client cannot pair with a 1.60
/// daemon, which refuses the `chats` field.
///
/// **1.62 reconciles extraction against known memories**: `knownCount` on
/// `MemoryExtractionRun` and `known` on `MemoryActivityEntry`. Additive: both
/// default to 0, so a 1.62 daemon serves older clients unchanged.
///
/// **1.63 dreams nightly**: `memory/start_dream`, `memory/get_dream_report`,
/// `memory/undo_dream_operation` and `memory/undo_dream`; `dreamHour` on the
/// consolidation settings; `id` and `trigger` on `MemoryConsolidationRun`;
/// `runId`, `spendMicrousd` and `dream` on `MemoryActivityEntry`. Additive: an
/// older client never calls the new methods and reads the new fields as
/// absent.
///
/// **1.64 adds the account domain**: `account/account_status`,
/// `account/begin_account_sign_in`, `account/cancel_account_sign_in`,
/// `account/sign_out_account` and the `account/changed` hint. No method in it
/// accepts or returns a token. A 1.63 client still pairs: it never calls
/// `account/*` and ignores the hint.
///
/// **1.65 names a personal app's connection and adds multi-step workflows**:
/// optional `account` and `cwd` on personal app summaries, drafts, opens and
/// write approvals, `before`/`after` connections on a widening lock, and
/// `unreadablePersonal` on `apps/list_apps`. Multi-step workflows add optional
/// `servers` and `files` on `WorkflowStep` and `steps` on `WorkflowRun`. A 1.65
/// daemon refuses older clients, which would drop each step's servers and files
/// and save every step as the first; a 1.65 client cannot pair with a 1.64
/// daemon.
///
/// **1.66 adds the sync domain**: `sync/sync_status`,
/// `sync/set_sync_collection`, `sync/run_sync_now` and the `sync/changed`
/// hint. No method carries a token or a record payload. A 1.65 client still
/// pairs: it never calls `sync/*` and ignores the hint.
///
/// **1.67 adds on-demand background-run reads**: `sessions/get_session` and
/// `sessions/list_sessions`, and exports `HIDDEN_SESSION_KINDS` so clients
/// share one canonical list with the daemon. `state/get_app_state` now omits
/// `workflow` and `workflow_draft` alongside the other background kinds (no
/// client read them from app state); `state/get_state` stays unchanged.
/// Additive: a 1.66 client still pairs with a 1.67 daemon; a 1.66 daemon
/// refuses a 1.67 client, which needs the new session read methods.
///
/// **1.68 makes the GitHub write gate server-issued**: a client calls
/// `github/github_prepare_act { workspaceId, action }` for a single-use
/// approval, then `github/github_act { workspaceId, approvalId }`. The
/// caller-supplied `confirmed` flag and the action on `github_act` are gone.
/// An older client still pairs: its `github_act` body carries `confirmed`
/// and no `approvalId`, so every GitHub write it sends is refused at decode
/// and nothing else it does is affected. A 1.67 daemon refuses a 1.68 client,
/// which needs `github_prepare_act`.
///
/// **1.69 lets a person commit and push a chat's checkout**:
/// `workspaces/commit_session_changes`, then
/// `workspaces/prepare_push_session_branch` for a single-use approval and
/// `workspaces/push_session_branch { sessionId, approvalId }`. Additive: a
/// 1.68 client still pairs with a 1.69 daemon; a 1.68 daemon refuses a 1.69
/// client, which needs the new methods. See [`SESSION_PUSH_MINOR`].
///
/// **1.70 archives a project with its chats**: `workspaces/archive_project`,
/// `workspaces/unarchive_project` and `workspaces/list_archived_projects`.
/// App state omits an archived project. Additive: a 1.69 client still pairs
/// and never calls them; a 1.69 daemon refuses a 1.70 client, which needs them.
///
/// **1.71 marks interrupted chats**: `Session.stopReason` (optional, present
/// only while `status` is `stopped`) says a chat stopped because Bridge closed
/// before its last turn finished, and error code 1007 `worktree_missing`
/// refuses a turn whose worktree is gone and could not be restored from its
/// branch. Additive: a 1.70 client still pairs and shows the chat as stopped.
///
/// **1.72 lets a person open a pull request for a chat's branch**:
/// `github/github_prepare_open_pull_request` for a single-use approval bound to the
/// branch, its commit, the base, the title, the body and the draft flag, then
/// `github/github_open_pull_request`. Additive: older clients still pair with a 1.72
/// daemon; an older daemon refuses a 1.72 client. See [`OPEN_PULL_REQUEST_MINOR`].
///
/// **1.73 adds sync devices and cloud data deletion**:
/// `sync/list_sync_devices`, `sync/revoke_sync_device` and
/// `sync/delete_cloud_data`. None carries a token, an owner id or a record
/// payload. Additive: a 1.72 client still pairs with a 1.73 daemon; a 1.72
/// daemon refuses a 1.73 client, which needs the new methods.
///
/// **1.74 adds lean create and start for the app**: sibling methods
/// `sessions/create_configured_chat_session` and `sessions/start_chat_session`
/// return the one `Session` that changed (and the reviewed configuration on
/// create) instead of the aggregate `BridgeState`. The existing
/// `sessions/create_configured_chat` and `sessions/start_chat` results are
/// unchanged for older clients and for callers that still need the full state.
/// Additive: a 1.73 client still pairs with a 1.74 daemon; a 1.73 daemon
/// refuses a 1.74 client, which needs the new methods.
///
/// **1.75 pages a chat back past its snapshot window**:
/// `sessions/get_earlier_entries { sessionId, beforeEntryId, limit? }` returns
/// the entries just before one the client holds, on that entry's own branch.
/// Additive: a 1.74 client still pairs and never calls it; a 1.74 daemon
/// refuses a 1.75 client, which needs it to scroll past 1,500 entries.
///
/// **1.76 pairs an iPhone**: `companion/list_companions`,
/// `companion/begin_companion_pairing`, `companion/remove_companion`,
/// `companion/save_companion_settings` and `companion/send_companion_test`.
/// None carries a token or a push token. Additive: a 1.75 client still pairs
/// and never calls them; a 1.75 daemon refuses a 1.76 client, which needs them.
///
/// **1.77 reports a workflow's exported repository file**:
/// optional `repoFilePath` and `repoFileError` on `Workflow` and
/// `WorkflowSummary`. Additive: a 1.76 client still pairs and ignores them; a
/// 1.76 daemon refuses a 1.77 client.
/// **1.78 shares one capability set with every account**:
/// `config/get_shared_capabilities { harness }` reads what every account of an
/// agent shares and what each has on its own, and
/// `config/adopt_shared_capability { harness, account, kind, name }` adds an
/// item only one account has to the shared set. Additive: a 1.77 client still
/// pairs and never calls them; a 1.77 daemon refuses a 1.78 client.
///
/// **1.79 reads Git action state from the chat's own checkout**:
/// `worktrees/session_checkout_divergence` reports the branch, tracking ref,
/// and checkout-wide dirty file count without fetching or updating the
/// workspace cache. Additive: a 1.78 client still pairs and never calls it; a
/// 1.78 daemon refuses a 1.79 client.
///
/// **1.80 re-verifies a superseded proof**:
/// `completion/reverify_superseded { attemptId }` opens one fresh attempt of
/// the stored plan against the current checkout. Additive: a 1.79 client
/// still pairs and never calls it; a 1.79 daemon refuses a 1.80 client.
///
/// **1.81 adds organizations, teams, and record sharing**:
/// `sync/list_cloud_owners`, `sync/leave_cloud_owner`, and
/// `sync/share_taste_rule`, plus optional `visibility`, `cloudOwnerId`,
/// `cloudOwnerName`, `locked`, and `readOnly` markers on `MemoryRecord`.
/// Additive: a 1.80 client still pairs and ignores the optional fields; a 1.80
/// daemon refuses a 1.81 client, which needs the new methods.
///
/// **1.82 tells a person their company manages their cloud copy**:
/// `sync/acknowledge_managed_notice`, plus an optional `managed` notice on
/// `SyncStatus`. Additive: a 1.81 client still pairs and ignores the field; a
/// 1.81 daemon refuses a 1.82 client, which needs the new method.
///
/// **1.83 says when a company's policy holds a collection off**: optional
/// `policyReason` on each `SyncCollectionStatus`. Additive: a 1.82 client
/// still pairs and ignores the field; a 1.82 daemon refuses a 1.83 client,
/// which reads it to disable the switch.
///
/// **1.84 imports an n8n or Zapier export as drafts**:
/// `workflows/draft_workflow_from_import { content, projectId? }` returns one
/// unsaved draft per workflow in the file. Additive: a 1.83 client still pairs
/// and never calls it; a 1.83 daemon refuses a 1.84 client.
///
/// **1.85 adds Bridge Factory**: `factory/initiative_create`, `initiative_list`,
/// `initiative_get`, `run_start`, `run_get`, `run_list`, `run_pause`,
/// `run_resume`, `run_stop`, `blueprint_approve` and `decision_resolve`, and
/// the transient `factory/run_changed` and `factory/decision_created` hints.
/// Additive: a 1.84 client pairs and never calls them; a 1.84 daemon refuses
/// a 1.85 client, which needs the new methods.
///
/// **1.86 adds Factory sandboxes**: `factory/sandbox_preflight
/// { provider?, runId? }` reports each sandbox provider's readiness, the
/// egress proxy, the GitHub App and, with a `runId`, whether that run may use
/// each provider. Additive: a 1.85 client pairs and never calls it; a 1.85
/// daemon refuses a 1.86 client. The provider kinds `e2b` and
/// `microsandbox` and the optional `recommended` and `recommendedReason`
/// fields joined this method before any client used it.
///
/// **1.87 adds Bridge Everywhere**: the `everywhere/*` methods (settings,
/// complete, ask, activity, assists, work sessions, history, the dashboard
/// overview and the harness connectors). Additive: a 1.86 client still pairs
/// and never calls them; a 1.86 daemon refuses a 1.87 client.
///
/// **1.88 adds Auto mode plan-approval gate**: optional `autoMode` on chat
/// creation, `autoMode` / `autoRunState` / `autoNonInteractive` on `Session`,
/// and `sessions/approve_auto_plan`, `sessions/revise_auto_plan`, and
/// `sessions/cancel_auto_run`. Additive: a 1.87 client pairs and never calls
/// them; a 1.87 daemon refuses a 1.88 client.
///
/// **1.89 adds structured `AutoGoalSpec` on `AutoPlanProposal`** (replacing
/// `verificationChecklist`), optional `goalSpec` on `sessions/revise_auto_plan`,
/// and optional `capabilities` on `FactorySandboxStatus`.
///
/// **1.90 makes workflow approvals and "always allow" per person**: optional
/// `approvedByMe` and `myAlwaysAllow` on `Workflow`. Additive: a 1.89 client
/// still pairs and reads `approved`, which now answers for the current
/// person; a 1.89 daemon refuses a 1.90 client.
///
/// **1.91 shares workflows with a team**: `workflows/share_workflow` and
/// `workflows/copy_workflow_to_personal`, `workflows/revoke_always_allow`,
/// plus optional `owner` and `readOnly` on `Workflow` and `WorkflowSummary`. Additive: a 1.90 client still pairs
/// and ignores the optional fields; a 1.90 daemon refuses a 1.91 client.
///
/// **1.92 tells a managed person what their company records of their agent
/// work**: optional `telemetry` on `SyncStatus` and
/// `sync/acknowledge_telemetry_notice`. Additive: a 1.91 client still pairs
/// and ignores the field; a 1.91 daemon refuses a 1.92 client, which needs the
/// new method.
///
/// **1.93 shows what this Mac sends of the person's agent work**:
/// `account/telemetry_status`. Additive: a 1.92 client still pairs and never
/// asks; a 1.92 daemon refuses a 1.93 client, which needs the new method.
///
/// **1.94 keeps closed terminals reachable**: optional `closedAt`,
/// `lastActiveAt`, `command`, `chatId` and `agentSessionId` on
/// `TerminalRecord`, optional `chatId` on `CreateTerminalParams`, and
/// `terminal/list_terminal_history`, `terminal/reopen_terminal`,
/// `terminal/delete_terminal_history` and `terminal/search_terminal_history`.
/// Additive: a 1.93 client still pairs and never asks; a 1.93 daemon refuses
/// a 1.94 client, which needs the new methods.
///
/// **1.95 prewarms a new Claude chat**: `sessions/prewarm_chat` and
/// `sessions/cancel_chat_prewarm`, and an optional `reservedId` on
/// `sessions/create_configured_chat(_session)`. Additive: a 1.94 client pairs
/// and never calls them; a 1.94 daemon refuses a 1.95 client.
///
/// **1.96 lets a repository admin merge past branch rules**: optional `admin`
/// on the `merge` GitHub action (`gh pr merge --admin`) and `viewerCanBypass`
/// on `github/github_merge_config`. Additive: a 1.95 client still pairs and
/// never sends `admin`; a 1.95 daemon refuses a 1.96 client, because its
/// `GithubAction` denies the unknown field and every admin merge would fail at
/// decode instead of at the handshake.
///
/// **1.97 contracts shared pages (artifacts)**: the fourteen `artifacts/*`
/// methods, the `artifacts/changed` event, and error codes 3100 to 3104 whose
/// `data` is an `ArtifactErrorDetail`. Every method answers 3100
/// `artifact_not_available` until its slice ships. Additive: a 1.96 client
/// still pairs and never calls them; a 1.96 daemon refuses a 1.97 client.
/// **1.98 carries account identity on capabilities and usage ledger rows**:
/// optional `signedInAs` on `SharedCapabilities` and `AccountCapabilities`, and
/// optional `account` on `UsageLedgerRow`. Additive: a 1.97 client still pairs
/// and ignores the fields; a 1.97 daemon refuses a 1.98 client.
/// **1.99 reads the app state as a delta**: `state/get_app_state_delta` sends
/// only the sessions that changed since a revision the client already holds.
/// Additive: a 1.98 client still pairs and reads `state/get_app_state`; a
/// 1.98 daemon refuses a 1.99 client.
/// **1.100 shares artifacts**: `artifacts/decide_artifact_access_request`,
/// pending `accessRequests` and the owner's `sharingPolicy` on `Artifact`, and
/// an owner-only `inviteUrl` on `ArtifactEmailInvite`. Additive: a 1.99 client still pairs and ignores the
/// fields; a 1.99 daemon refuses a 1.100 client.
/// **1.101 keeps the chat list's layout in core**: `sessions/get_chat_layout`,
/// `sessions/arrange_chats` (pinned chats and the manual order) and the
/// `sessions/chat_layout_changed` hint. Additive: a 1.100 client still pairs
/// and never calls them; a 1.100 daemon refuses a 1.101 client.
/// **1.102 reads artifacts in Bridge**: `artifacts/read_artifact` and
/// `artifacts/read_artifact_image`, and `pagesOrigin` on `AccountStatus`.
/// Additive: a 1.101 client still pairs and never calls them; a 1.101 daemon
/// refuses a 1.102 client.
/// **1.103 edits shared pages in Bridge**: `artifacts/sync_shared_page`,
/// `artifacts/pin_shared_page`, `artifacts/remove_shared_page` and
/// `artifacts/copy_shared_page`. Additive: a 1.102 client still pairs and
/// never calls them; a 1.102 daemon refuses a 1.103 client.
/// **1.104 writes org insights**: `usage/run_org_insight`,
/// `usage/list_org_insights`, and an optional `action` on a workflow step
/// (`orgInsight`, the weekly org digest). Additive: a 1.103 client still
/// pairs, never calls them and never sends an action; a 1.103 daemon refuses
/// a 1.104 client.
/// **1.105 runs the person's `!` commands**: `sessions/run_shell_command` and
/// `sessions/stop_shell_command`. Additive: a 1.104 client still pairs and
/// never calls them; a 1.104 daemon refuses a 1.105 client.
/// **1.106 names agent terminals**: optional `agentTitle` and `agentStartedAt`
/// on a terminal record and the `terminal-changed` hint. Additive: a 1.105
/// client still pairs and ignores both; a 1.105 daemon refuses a 1.106 client.
/// **1.107 lets the person decide what an agent asked to share**:
/// `artifacts/get_agent_artifact_change` and `artifacts/decide_agent_artifact_change`, the card
/// behind every widening of an artifact's access an agent asks for.
/// Additive: a 1.106 client still pairs and never calls them; a 1.106 daemon
/// refuses a 1.107 client.
/// **1.108 lets the person stop a background process**:
/// `sessions/stop_background_task`. Additive: a 1.107 client still pairs and
/// never calls it; a 1.107 daemon refuses a 1.108 client.
/// **1.109 keeps the project layout in core**: `workspaces/get_project_layout`,
/// `workspaces/create_project_group`, `workspaces/update_project_group`,
/// `workspaces/delete_project_group`, `workspaces/arrange_projects`,
/// `workspaces/set_project_collapsed` and the
/// `workspaces/project_layout_changed` hint. Additive: a 1.108 client still
/// pairs and never calls them; a 1.108 daemon refuses a 1.109 client.
/// **1.110 adds `toolCallsInChat` to app preferences**: how much of the agent's
/// tool work a chat draws. Additive: a 1.109 client still pairs and ignores it;
/// a 1.109 daemon refuses a 1.110 client, which would save a field it does not
/// know.
/// **1.111 adds `history` to the GitHub connect result**: whether the
/// repository's files arrived in a folder that had no commits. Additive: an
/// older client ignores it.
/// **1.112 adds the personal benchmark**: the `bench` methods and the
/// `bench/progress` hint. Additive: a 1.111 client still pairs and never calls
/// them; a 1.111 daemon refuses a 1.112 client.
/// **1.113 lets the Bridge phone app in on the local network**:
/// `phone/phone_link_status`, `save_phone_link_settings`,
/// `create_phone_offer`, `cancel_phone_offer`, `rename_phone_device`,
/// `revoke_phone_device` and `reset_phone_link`. A phone itself handshakes with no token: its signed-in
/// device stands in for it, on the phone listener only. Additive: a 1.112
/// client pairs and never calls them; a 1.112 daemon refuses a 1.113 client.
/// **1.114 makes synced pages live and commentable** (artifacts A7, A8):
/// `notes/set_active_page`, `notes/list_page_comments`,
/// `notes/add_page_comment`, `notes/resolve_page_comment`,
/// `notes/dispatch_comment_to_agent`, `notes/decide_comment_dispatch`, and the
/// `notes/presence_changed` and `notes/comments_changed` events. Additive: a
/// 1.113 client still pairs and never calls them; a 1.113 daemon refuses a
/// 1.114 client.
/// **1.115 cleans up and sorts memory**: `memory/get_cleanup_suggestions`,
/// `memory/clean_up`, `memory/get_topics`, and `sorted` and `topics` on a
/// dream's tally. Additive: a 1.114 client still pairs and never calls them; a
/// 1.114 daemon refuses a 1.115 client.
/// **1.116 lets a person propose a team playbook (#1440)**:
/// `sync/propose_playbook`, `sync/list_my_playbooks`,
/// `sync/list_playbook_drafts` and `sync/resolve_playbook_draft`. Additive: a
/// 1.115 client still pairs and never calls them; a 1.115 daemon refuses a
/// 1.116 client.
/// **1.117 lets an admin draft a team playbook with an agent (#1440)**:
/// `usage/draft_org_playbook`. Additive: a 1.116 client still pairs and never
/// calls it; a 1.116 daemon refuses a 1.117 client.
/// **1.118 runs HTML blocks with state** (artifacts A9):
/// `artifacts/get_artifact_storage`, `set_artifact_storage`,
/// `delete_artifact_storage` and `list_artifact_storage`, the
/// `storage_conflict` error detail, and the `storage_keys`, `storage_bytes`
/// and `personal_bytes` quotas. Additive: a 1.117 client still pairs and never
/// calls them; a 1.117 daemon refuses a 1.118 client.
/// **1.119 adds Android devices**: `devices/list_devices`,
/// `devices/open_device`, `devices/shut_down_device` and the
/// `allowDeviceTools` app preference. Additive: a 1.118 client still pairs and
/// never calls them; a 1.118 daemon refuses a 1.119 client.
/// **1.120 runs personal-app blocks in pages** (artifacts A9):
/// `apps/open_page_app_block`, `artifacts/get_artifact_app_connection`,
/// `artifacts/approve_artifact_app_connection`,
/// `artifacts/call_artifact_app_tool`, and `ArtifactReading.apps`. Additive:
/// a 1.119 client still pairs, never calls them and ignores the field; a
/// 1.119 daemon refuses a 1.120 client.
/// **1.122 adds source control for the Files and Changes panes**:
/// `workspaces/workspace_source_control` and `workspaces/workspace_file_diff`.
/// Additive: a 1.121 client still pairs and never calls them; a 1.121 daemon
/// refuses a 1.122 client.
/// **1.123 adds a public link's preview image** (artifacts A10):
/// `artifacts/put_artifact_og_image`. Additive: a 1.122 client still pairs and
/// never calls it; a 1.122 daemon refuses a 1.123 client.
/// **1.124 pages a chat's history without its surroundings** (#1658):
/// `sessions/get_session_history { sessionId, cursor?, maxEntries?, maxBytes? }`
/// returns the head, a history revision, whole turns of the active branch and
/// an opaque cursor for the page before them, with no Git and no workspace
/// read. Additive: a 1.123 client still pairs and keeps using
/// `sessions/get_session_forest`; a 1.123 daemon refuses a 1.124 client.
/// **1.125 adds team and organization shared skills**:
/// `skills/list_shared_skills`, `skills/preview_shared_skill_publish`,
/// `skills/publish_shared_skill` and `skills/remove_shared_skill`, and
/// `shared:<owner>:<record>` ids on `skills/preview_skill_change`. Additive: a
/// 1.124 client still pairs and never calls them; a 1.124 daemon refuses a
/// 1.125 client.
/// **1.126 lets the person decide an agent's organization change**:
/// `sync/get_org_change` and `sync/decide_org_change`, the card behind every
/// `bridge-org` write tool. Additive: a 1.125 client still pairs and never
/// calls them; a 1.125 daemon refuses a 1.126 client.
///
/// **1.127 lets a review continue the one before it**: `fresh` on
/// `reviews/start_review`, and `resumedFromSha` on a review pass. Additive: a
/// 1.126 client leaves `fresh` out, which follows the setting; a 1.126 daemon
/// would refuse the field.
///
/// **1.128 adds saved color themes**: `config/list_themes`,
/// `config/save_theme`, `config/remove_theme`, `config/select_themes` and the
/// `config/themes_changed` hint. Additive: a 1.127 client still pairs and never
/// calls them; a 1.127 daemon refuses a 1.128 client.
///
/// **1.129 adds themes from Open VSX**: `config/search_open_vsx`,
/// `config/download_open_vsx_pack` and `config/save_theme_pack`. Additive: a
/// 1.128 client still pairs and never calls them; a 1.128 daemon refuses a
/// 1.129 client.
///
/// **1.130 adds color themes a chat proposes**: `config/get_theme_draft`, the
/// card behind the `themes_draft` tool. Additive: a 1.129 client still pairs
/// and never calls it; a 1.129 daemon refuses a 1.130 client.
///
/// **1.131 adds sharing a color theme**: `config/share_theme`, which puts a
/// theme on a page and publishes it. Additive: a 1.130 client still pairs and
/// never calls it; a 1.130 daemon refuses a 1.131 client.
///
/// **1.132 starts a stopped agent while the person types**:
/// `sessions/warm_chat`. Additive: a 1.131 client still pairs and never calls
/// it; a 1.131 daemon refuses a 1.132 client.
///
/// **1.133 adds lists of themes**: `config/browse_theme_list`,
/// `take_listed_theme`, `publish_theme`, `list_my_listed_themes`,
/// `list_waiting_themes` and `act_on_listed_theme`. Additive: a 1.132 client
/// still pairs and never calls them; a 1.132 daemon refuses a 1.133 client.
///
/// **1.134 adds project knowledge**: `memory/list_memory_projects`,
/// `memory/move_memory_record`, and `project` on a nightly change. Additive: a
/// 1.133 client still pairs, never calls them and reads the change without its
/// project; a 1.133 daemon refuses a 1.134 client.
///
/// **1.135 adds pictures to color themes**: `picture` on a theme file and on a
/// theme draft. Additive: a 1.134 client still pairs and shows the colors; a
/// 1.134 daemon refuses a 1.135 client, as it would drop the picture.
///
/// **1.136 adds learning from one chat on request**: `memory/learn_from_chat`
/// and `memory/get_chat_learning`. Additive: a 1.135 client still pairs and
/// never calls them; a 1.135 daemon refuses a 1.136 client.
///
/// **1.137 adds CSS to color themes**: `css` on a theme file, and
/// `config/read_listed_picture` for the picture of a theme on a team's list.
/// `config/share_theme` answers whether the page is up to date and changes one
/// that is there only when asked. **A 1.137 daemon refuses older clients**:
/// they would save a theme without the CSS it has. A 1.136 daemon refuses a
/// 1.137 client, as it would refuse a theme with CSS.
///
/// **1.138 adds a theme by its link**: `config/take_linked_theme`, behind **Add
/// to Bridge** on a shared page. Additive: a 1.137 client still pairs and never
/// calls it; a 1.137 daemon refuses a 1.138 client.
///
/// **1.139 adds attaching any file from the composer**:
/// `workspaces/read_image_file`. Additive: a 1.138 client still pairs and
/// never calls it; a 1.138 daemon refuses a 1.139 client.
///
/// **1.140 runs an Auto plan in a closed sandbox**: `sandbox` on
/// `sessions/approve_auto_plan`. Additive: a 1.139 client still pairs and its
/// approvals run on this computer; a 1.139 daemon refuses a 1.140 client.
///
/// **1.141 proposes that sandbox's setup**: `sessions/get_auto_sandbox`.
/// Additive: a 1.140 client still pairs; a 1.140 daemon refuses a 1.141 client.
///
/// **1.143 adds Appshots**: `appshots` and `appshotDestination` on Everywhere
/// settings, and `windows` on `sessions/submit_input`, the text of a window
/// attached with both Option keys. Additive: a 1.142 client still pairs and
/// sends no windows; a 1.142 daemon refuses a 1.143 client.
///
/// **1.144 asks before a project's Claude files are left out**:
/// `config/get_folder_trust` and `folderTrust` in the app preferences.
/// Additive: a 1.143 client still pairs and never asks; a 1.143 daemon refuses
/// a 1.144 client.
///
/// **1.145 lets the sidebar's trails make themselves**:
/// `trails/get_trail_grouping`, `trails/set_trail_grouping`,
/// `trails/answer_trail_suggestion`, `trails/dissolve_trail`, `suggestions` on
/// `trails/list_trails` and `newTrail` on `trails/changed`. Additive: a 1.144
/// client still pairs and never turns it on; a 1.144 daemon refuses a 1.145
/// client.
///
/// **1.146 adds the story behind a memory**: `memory/get_memory_sources`,
/// `memory/get_memory_story` and `memory/get_new_chat_memories`. Additive: a
/// 1.145 client still pairs and never calls them; a 1.145 daemon refuses a
/// 1.146 client.
///
/// **1.147 connects a Slack bot**: `slack/slack_status`, `slack/connect_slack`,
/// `slack/disconnect_slack`, `slack/slack_directory`, `slack/set_slack_channel`,
/// `slack/set_slack_person` and `slack/set_slack_team_key`. Additive: a 1.146 client still pairs and never
/// calls them; a 1.146 daemon refuses a 1.147 client.
///
/// **1.148 adds Bridge Bench's search for a counterexample**: the `proof` tier,
/// the `counterexample` verdict and its count in a report, and `benchProof` in
/// app preferences. Additive: a 1.147 client still pairs and never asks for the
/// tier; a 1.147 daemon refuses a 1.148 client. The preference is off by
/// default, so a 1.147 client meets the new words only after a newer one turned
/// it on.
///
/// **1.149 adds Bridge Cloud projects**: `sync/call_cloud_projects`,
/// `sync/sign_in_cloud_agent`, and `cloud` on a new chat and on `Session`.
/// Additive: a 1.148 client still pairs and never calls them; a 1.148 daemon refuses a
/// 1.149 client.
///
/// **1.150 acts on one queued follow-up**: an optional `queueId` on
/// `sessions/deliver_queued_input` sends that follow-up now, with the
/// `redirected` and `afterCheckpoint` dispositions, and
/// `sessions/discard_queued_input` removes it. Additive: a 1.149 client still
/// pairs and never sends either; a 1.149 daemon refuses a 1.150 client.
///
/// **1.151 adds picking auto-review's repositories**:
/// `reviews/list_review_repositories`, and `autoReviewSelectedOnly` and
/// `autoReviewRepositories` in the review job settings. Additive: a 1.150
/// client still pairs and sends both fields back as it read them; a 1.150
/// daemon refuses a 1.151 client, whose choice it would drop.
///
/// **1.152 continues another agent's chat by its own id**:
/// `imports/continue_native_session`. Additive: a 1.151 client still pairs and
/// never calls it; a 1.151 daemon refuses a 1.152 client.
///
/// **1.153 reads a window of the app state**: an optional `settledLimit` on
/// `state/get_app_state_delta` answers with the live and pinned chats and the
/// newest finished ones, and `window` on `AppStateDelta` counts the rest.
/// Additive: a 1.152 client still pairs and reads the whole document; a 1.152
/// daemon refuses a 1.153 client, whose limit it would reject.
pub const PROTOCOL_VERSION: ProtocolVersion = ProtocolVersion {
    major: 1,
    minor: CHAT_WINDOW_MINOR,
};

/// The minor that added a window of the app state.
pub const CHAT_WINDOW_MINOR: u32 = 153;

/// The minor that added continuing another agent's chat by its own id.
pub const CONTINUE_NATIVE_MINOR: u32 = 152;

/// The minor that added picking which repositories auto-review watches.
pub const REVIEW_REPOSITORIES_MINOR: u32 = 151;

/// The minor that added Send now and Remove for one queued follow-up.
pub const QUEUED_FOLLOW_UP_MINOR: u32 = 150;

/// The minor that added projects an agent sets up on a computer Bridge runs.
pub const CLOUD_PROJECTS_MINOR: u32 = 149;

/// The minor that added the Slack bot's connection.
pub const SLACK_BOT_MINOR: u32 = 147;

/// The minor that added where a memory came from and what a new chat knows.
pub const MEMORY_STORY_MINOR: u32 = 146;

/// The minor that added trails that make themselves.
pub const TRAIL_GROUPING_MINOR: u32 = 145;

/// The minor that added asking whether to trust a project folder.
pub const FOLDER_TRUST_MINOR: u32 = 144;

/// The minor that added attaching another app's window to a chat.
pub const APPSHOTS_MINOR: u32 = 143;

/// The minor that added the `proof` tier, `counterexample` and `benchProof`.
pub const BENCH_PROOF_MINOR: u32 = 148;

/// **1.142 adds `caret` to app preferences**: how the composer draws its
/// caret.
pub const CARET_MINOR: u32 = 142;

/// The minor that proposes the sandbox of an Auto plan.
pub const AUTO_SANDBOX_SETUP_MINOR: u32 = 141;

/// The minor that let an Auto plan run in a closed sandbox.
pub const AUTO_SANDBOX_MINOR: u32 = 140;

/// The minor that added attaching any file from the composer.
pub const ATTACH_FILES_MINOR: u32 = 139;

/// The minor that added a theme by its link.
pub const LINKED_THEMES_MINOR: u32 = 138;

/// The minor that added CSS to color themes, and pictures to lists of them.
pub const THEME_CSS_MINOR: u32 = 137;

/// The minor that added learning from one chat on request.
pub const LEARN_FROM_CHAT_MINOR: u32 = 136;

/// The minor that added pictures to color themes.
pub const THEME_PICTURES_MINOR: u32 = 135;

/// The minor that added project knowledge.
pub const PROJECT_KNOWLEDGE_MINOR: u32 = 134;

/// The minor that added lists of themes.
pub const THEME_LISTS_MINOR: u32 = 133;

/// The minor that starts a stopped agent while the person types.
pub const WARM_CHAT_MINOR: u32 = 132;

/// The minor that added sharing a color theme.
pub const SHARED_THEMES_MINOR: u32 = 131;

/// The minor that added color themes a chat proposes.
pub const THEME_DRAFTS_MINOR: u32 = 130;

/// The minor that added themes from Open VSX.
pub const OPEN_VSX_MINOR: u32 = 129;

/// The minor that added saved color themes.
pub const THEMES_MINOR: u32 = 128;

/// The minor that added re-reviews that continue the earlier session.
pub const REVIEW_MEMORY_MINOR: u32 = 127;

/// The minor that added agents' organization changes.
pub const ORG_CHANGES_MINOR: u32 = 126;

/// The minor that added team and organization shared skills.
pub const SHARED_SKILLS_MINOR: u32 = 125;

/// The minor that added `sessions/get_session_history`.
pub const SESSION_HISTORY_MINOR: u32 = 124;

/// The minor that added a public link's preview image.
pub const OG_IMAGE_MINOR: u32 = 123;

/// The minor that added the branch-aware source control reads.
pub const SOURCE_CONTROL_MINOR: u32 = 122;

/// The minor that added exporting a Notes page as files.
pub const EXPORT_PAGE_MINOR: u32 = 121;

/// The minor that added personal-app blocks in pages.
pub const APP_BLOCKS_MINOR: u32 = 120;

/// The minor that added interactive blocks' storage.
pub const BLOCK_STORAGE_MINOR: u32 = 118;

/// The first minor with the device methods.
pub const DEVICES_MINOR: u32 = 119;

/// The minor that added memory clean-up suggestions and topics.
pub const MEMORY_TOPICS_MINOR: u32 = 115;

/// The first minor with live pages and comments.
pub const LIVE_PAGES_MINOR: u32 = 114;

/// The first minor with the phone listener.
pub const PHONE_LINK_MINOR: u32 = 113;

/// The first minor with the benchmark methods.
pub const BENCH_MINOR: u32 = 112;

/// The first minor where connecting a repository reports on its files.
pub const CONNECT_HISTORY_MINOR: u32 = 111;

/// The first minor with the tool calls display preference.
pub const TOOL_CALLS_IN_CHAT_MINOR: u32 = 110;

/// The minor that adds proposing team playbooks. See [`PROTOCOL_VERSION`].
pub const PLAYBOOK_PROPOSALS_MINOR: u32 = 116;

/// The minor that adds drafting team playbooks with an agent. See [`PROTOCOL_VERSION`].
pub const PLAYBOOK_DRAFTS_MINOR: u32 = 117;

/// The first minor where the person stops a background process.
pub const BACKGROUND_STOP_MINOR: u32 = 108;

/// The first minor where the person decides an agent's share in a card.
pub const AGENT_SHARING_MINOR: u32 = 107;

/// The first minor with the org insight methods.
pub const ORG_INSIGHTS_MINOR: u32 = 104;

/// The first minor where Notes edits pages shared with this person.
pub const SHARED_EDITING_MINOR: u32 = 103;

/// The first minor with the composer's `!` shell commands.
pub const SHELL_COMMAND_MINOR: u32 = 105;

/// The first minor where a terminal says which agent runs in it and what the
/// conversation is called.
pub const AGENT_TERMINAL_MINOR: u32 = 106;

/// The first minor with project groups and the project layout methods.
pub const PROJECT_LAYOUT_MINOR: u32 = 109;

/// The first minor where Notes reads shared pages it does not hold.
pub const ARTIFACT_READING_MINOR: u32 = 102;

/// The first minor with the chat layout methods.
pub const CHAT_LAYOUT_MINOR: u32 = 101;

/// The first minor where an owner answers artifact access requests.
pub const ARTIFACT_SHARING_MINOR: u32 = 100;

/// The first minor with `state/get_app_state_delta`.
pub const APP_STATE_DELTA_MINOR: u32 = 99;

/// The first minor carrying account sign-in identity and per-turn ledger account ids.
pub const ACCOUNT_SIGN_IN_IDENTITY_MINOR: u32 = 98;

/// The first minor with the `artifacts/*` methods.
pub const ARTIFACTS_MINOR: u32 = 97;

/// The first minor where a merge may bypass branch rules with admin rights.
pub const GITHUB_ADMIN_MERGE_MINOR: u32 = 96;

/// The first minor with the chat prewarm methods.
pub const PREWARM_CHAT_MINOR: u32 = 95;

/// The first minor where closed terminals keep a reachable history.
pub const TERMINAL_HISTORY_MINOR: u32 = 94;

/// The first minor where the app reads what this Mac sends of agent work.
pub const TEAM_TELEMETRY_STATUS_MINOR: u32 = 93;

/// The first minor where a managed person learns their telemetry level.
pub const TELEMETRY_POLICY_MINOR: u32 = 92;

/// The first minor where a team shares workflows.
pub const TEAM_SHARED_WORKFLOWS_MINOR: u32 = 91;

/// The first minor with per-person workflow approvals and grants.
pub const WORKFLOW_PEOPLE_MINOR: u32 = 90;

/// The first minor with structured Auto goal specs and sandbox capabilities.
pub const AUTO_SANDBOX_RUNNER_MINOR: u32 = 89;

/// The first minor with Auto mode plan-approval gate methods.
pub const AUTO_PLAN_GATE_MINOR: u32 = 88;

/// The first minor with the `everywhere/*` methods.
pub const EVERYWHERE_MINOR: u32 = 87;

/// The first minor with `factory/sandbox_preflight`.
pub const FACTORY_SANDBOX_MINOR: u32 = 86;

/// The first minor with the `factory/*` methods.
pub const FACTORY_MINOR: u32 = 85;

/// The first minor with `workflows/draft_workflow_from_import`.
pub const WORKFLOW_IMPORT_MINOR: u32 = 84;

/// The first minor with the lean chat create and start methods.
pub const CHAT_SESSION_RESPONSE_MINOR: u32 = 74;

/// First minor supporting manual re-verification of superseded proofs.
pub const REVERIFY_SUPERSEDED_MINOR: u32 = 80;

/// The first minor with the chat commit and push methods. Not a
/// minimum-client boundary: the methods are additive, so older clients pair.
pub const SESSION_PUSH_MINOR: u32 = 69;

/// The first minor with the open-pull-request methods. Not a minimum-client
/// boundary: the methods are additive, so older clients pair.
pub const OPEN_PULL_REQUEST_MINOR: u32 = 72;

/// The first minor with the session checkout divergence read.
pub const SESSION_CHECKOUT_DIVERGENCE_MINOR: u32 = 79;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolVersion {
    pub major: u32,
    pub minor: u32,
}

impl ProtocolVersion {
    /// Whether a server at `self` can serve a client that expects `client`.
    pub fn accepts(self, client: ProtocolVersion) -> bool {
        const AUTOMATIC_MEMORY_MINOR: u32 = 17;
        const INDEPENDENT_VOICE_MINOR: u32 = 21;
        const SCOPED_CHAT_SETTINGS_MINOR: u32 = 23;
        const OUTGOING_SEND_MINOR: u32 = 32;
        const TRAILS_MINOR: u32 = 33;
        const TRAIL_ISSUES_MINOR: u32 = 35;
        const WORKFLOW_EVENTS_MINOR: u32 = 54;
        const MORE_TRIGGERS_MINOR: u32 = 55;
        const MULTI_STEP_MINOR: u32 = 65;
        self.major == client.major
            && client.minor <= self.minor
            && !(self.major == 1
                && self.minor >= AUTOMATIC_MEMORY_MINOR
                && client.minor < AUTOMATIC_MEMORY_MINOR)
            && !(self.major == 1
                && self.minor >= INDEPENDENT_VOICE_MINOR
                && client.minor < INDEPENDENT_VOICE_MINOR)
            && !(self.major == 1
                && self.minor >= SCOPED_CHAT_SETTINGS_MINOR
                && client.minor < SCOPED_CHAT_SETTINGS_MINOR)
            && !(self.major == 1
                && self.minor >= OUTGOING_SEND_MINOR
                && client.minor < OUTGOING_SEND_MINOR)
            && !(self.major == 1
                && self.minor >= TRAIL_ISSUES_MINOR
                && (TRAILS_MINOR..TRAIL_ISSUES_MINOR).contains(&client.minor))
            && !(self.major == 1
                && self.minor >= WORKFLOW_EVENTS_MINOR
                && client.minor < WORKFLOW_EVENTS_MINOR)
            && !(self.major == 1
                && self.minor >= MORE_TRIGGERS_MINOR
                && client.minor < MORE_TRIGGERS_MINOR)
            // A workflow step's own servers and files, and a run's steps: an
            // older client would drop them and save every step as the first.
            && !(self.major == 1
                && self.minor >= MULTI_STEP_MINOR
                && client.minor < MULTI_STEP_MINOR)
            // An older client drops the CSS of every theme it saves.
            && !(self.major == 1
                && self.minor >= THEME_CSS_MINOR
                && client.minor < THEME_CSS_MINOR)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeRequest {
    pub protocol_version: ProtocolVersion,
    pub client: ClientInfo,
    /// The per-install authentication token, required by hosts that serve
    /// remote-capable transports (the `bridged` daemon). Clients read it from
    /// the token file in the data directory; it never appears in any response.
    /// Version negotiation itself ignores it — enforcement is the host's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HandshakeResponse {
    pub protocol_version: ProtocolVersion,
    pub server: ServerInfo,
    /// The method domains this server serves (sorted, deduplicated).
    pub capabilities: Vec<String>,
    /// A content-addressed identity of the server's own executable, so a
    /// launcher holding a newer binary can tell it is talking to a stale
    /// daemon. `ServerInfo.version` cannot: it is the workspace version, a
    /// constant on every dev build. Optional — a host that has none (tests,
    /// the embedded host, older daemons) omits it, and a launcher treats the
    /// absence as stale when it has a binary of its own to offer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_id: Option<String>,
}

/// Negotiate a connection. Rejection uses the stable
/// [`ErrorCode::IncompatibleProtocol`] code and carries both versions in
/// `data` so clients can render a precise upgrade prompt.
pub fn negotiate(request: &HandshakeRequest) -> Result<HandshakeResponse, RpcError> {
    if !PROTOCOL_VERSION.accepts(request.protocol_version) {
        return Err(RpcError::with_data(
            ErrorCode::IncompatibleProtocol,
            format!(
                "client {} speaks protocol {}.{}, server speaks {}.{}",
                request.client.name,
                request.protocol_version.major,
                request.protocol_version.minor,
                PROTOCOL_VERSION.major,
                PROTOCOL_VERSION.minor,
            ),
            json!({
                "clientProtocolVersion": request.protocol_version,
                "serverProtocolVersion": PROTOCOL_VERSION,
            }),
        ));
    }
    Ok(HandshakeResponse {
        protocol_version: PROTOCOL_VERSION,
        server: ServerInfo {
            name: "bridge".into(),
            // Inherited from [workspace.package], so this is always the
            // application version.
            version: env!("CARGO_PKG_VERSION").into(),
        },
        capabilities: MethodName::domains()
            .iter()
            .map(|domain| (*domain).into())
            .collect(),
        // The host fills this in: negotiation is about the protocol, and only
        // the serving process knows which binary it is.
        build_id: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_bar_client_rejects_daemon_without_usage_overview() {
        let older = ProtocolVersion { major: 1, minor: 8 };
        assert!(!older.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn menu_layout_client_rejects_daemon_without_customization() {
        let older = ProtocolVersion { major: 1, minor: 9 };
        assert!(!older.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn manual_refresh_client_rejects_daemon_without_interaction_boundary() {
        assert!(!ProtocolVersion {
            major: 1,
            minor: 10
        }
        .accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn favorites_client_rejects_daemon_that_cannot_persist_provider_order() {
        assert!(!ProtocolVersion {
            major: 1,
            minor: 11
        }
        .accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn integrated_client_rejects_both_pre_menu_and_pre_terminal_daemons() {
        for older in [
            ProtocolVersion { major: 1, minor: 8 },
            ProtocolVersion {
                major: 1,
                minor: 12,
            },
        ] {
            assert!(!older.accepts(PROTOCOL_VERSION));
        }
    }

    #[test]
    fn menu_presentation_client_rejects_daemon_without_new_settings() {
        assert!(!ProtocolVersion {
            major: 1,
            minor: 13
        }
        .accepts(PROTOCOL_VERSION));
        assert!(!ProtocolVersion {
            major: 1,
            minor: 14
        }
        .accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn dashboard_history_client_rejects_a_daemon_without_account_history() {
        let older = ProtocolVersion {
            major: 1,
            minor: 15,
        };
        assert!(!older.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn automatic_memory_is_a_bidirectional_compatibility_boundary() {
        let before_automatic_memory = ProtocolVersion {
            major: 1,
            minor: 16,
        };
        assert!(!before_automatic_memory.accepts(PROTOCOL_VERSION));
        assert!(!PROTOCOL_VERSION.accepts(before_automatic_memory));
    }

    #[test]
    fn independent_voice_rejects_stale_clients_and_daemons() {
        for minor in [17, 18, 19, 20] {
            let older = ProtocolVersion { major: 1, minor };
            assert!(!older.accepts(PROTOCOL_VERSION));
            assert!(!PROTOCOL_VERSION.accepts(older));
        }
    }

    #[test]
    fn attribution_client_rejects_daemon_without_attribution_settings() {
        // A 1.18 client must not pair with a 1.17 daemon: both attribution
        // calls would fail with `method_not_found` only when the toggle is
        // used. A 1.17 client still pairs with a 1.18 daemon, which serves it
        // without attribution methods.
        let before_attribution = ProtocolVersion { major: 1, minor: 17 };
        assert!(!before_attribution.accepts(PROTOCOL_VERSION));
        assert!(
            ProtocolVersion { major: 1, minor: 18 }.accepts(before_attribution),
            "attribution is additive: a 1.17 client still pairs with a 1.18 daemon"
        );
        assert!(
            ProtocolVersion { major: 1, minor: 18 }.accepts(before_attribution),
            "the 1.17 minimum-client boundary still holds on a 1.18 daemon"
        );
    }

    #[test]
    fn chat_search_client_rejects_daemon_without_search_chats() {
        let before_search = ProtocolVersion { major: 1, minor: 18 };
        assert!(!before_search.accepts(PROTOCOL_VERSION));
        assert!(
            ProtocolVersion { major: 1, minor: 19 }.accepts(before_search),
            "chat search is additive: a 1.18 client still pairs with a 1.19 daemon"
        );
    }

    #[test]
    fn context_windows_client_rejects_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 19 };
        assert!(!before.accepts(PROTOCOL_VERSION));
        assert!(
            ProtocolVersion { major: 1, minor: 20 }.accepts(before),
            "context windows are additive: a 1.19 client still pairs with a 1.20 daemon"
        );
    }

    #[test]
    fn unread_summary_client_rejects_a_daemon_without_the_method() {
        // A 1.26 client reads `attention/unread_summary` for its dots and
        // badge, which a 1.25 daemon answers with `method_not_found`. The
        // method is additive, so a 1.25 client still pairs with a newer daemon.
        let before_unread = ProtocolVersion { major: 1, minor: 25 };
        let unread = ProtocolVersion { major: 1, minor: 26 };
        assert!(!before_unread.accepts(unread));
        assert!(unread.accepts(before_unread), "a 1.25 client still pairs with a 1.26 daemon");
        assert!(
            !PROTOCOL_VERSION.accepts(before_unread),
            "the outgoing send boundary intentionally requires a 1.32 client"
        );
    }

    #[test]
    fn presence_client_rejects_a_daemon_without_the_lease() {
        let before = ProtocolVersion { major: 1, minor: 26 };
        let presence = ProtocolVersion { major: 1, minor: 27 };
        assert!(!before.accepts(presence));
        assert!(presence.accepts(before), "a 1.26 client still pairs with a 1.27 daemon");
        assert!(!PROTOCOL_VERSION.accepts(before), "the outgoing send boundary requires 1.32");
    }

    #[test]
    fn web_banner_client_rejects_a_daemon_without_the_capability() {
        let before = ProtocolVersion { major: 1, minor: 27 };
        let web_banners = ProtocolVersion { major: 1, minor: 28 };
        assert!(!before.accepts(web_banners));
        assert!(web_banners.accepts(before), "a 1.27 client still pairs with a 1.28 daemon");
        assert!(!PROTOCOL_VERSION.accepts(before), "the outgoing send boundary requires 1.32");
    }

    #[test]
    fn post_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 28 };
        let post = ProtocolVersion { major: 1, minor: 29 };
        assert!(!before.accepts(post));
        assert!(post.accepts(before), "a 1.28 client still pairs with a 1.29 daemon");
        assert!(!PROTOCOL_VERSION.accepts(before), "the outgoing send boundary requires 1.32");
    }

    #[test]
    fn wait_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 29 };
        let wait = ProtocolVersion { major: 1, minor: 30 };
        assert!(!before.accepts(wait));
        assert!(wait.accepts(before), "a 1.29 client still pairs with a 1.30 daemon");
        assert!(!PROTOCOL_VERSION.accepts(before), "the outgoing send boundary requires 1.32");
    }

    #[test]
    fn trail_issues_require_new_clients_and_daemons() {
        let before = ProtocolVersion { major: 1, minor: 34 };
        let issues = ProtocolVersion { major: 1, minor: 35 };
        assert!(!before.accepts(issues), "a 1.35 client needs the issue kinds");
        assert!(!issues.accepts(before), "a 1.34 client cannot draw an issue member");
        assert!(!issues.accepts(ProtocolVersion { major: 1, minor: 33 }), "nor can the first trails client");
        assert!(issues.accepts(ProtocolVersion { major: 1, minor: 32 }), "a client without trails never meets an issue");
        assert!(issues.accepts(issues));
    }

    #[test]
    fn continue_imported_client_rejects_a_daemon_without_it() {
        let before = ProtocolVersion { major: 1, minor: 44 };
        let continuing = ProtocolVersion { major: 1, minor: 45 };
        assert!(!before.accepts(continuing));
        assert!(continuing.accepts(before), "a 1.44 client still pairs with a 1.45 daemon");
    }

    #[test]
    fn a_1_45_client_pairs_with_a_1_46_daemon() {
        let before = ProtocolVersion { major: 1, minor: 45 };
        let tools = ProtocolVersion { major: 1, minor: 46 };
        assert!(tools.accepts(before), "a 1.45 client still pairs with a 1.46 daemon");
        // ...and with every daemon up to 1.52; 1.53 refuses it (event workflows).
        assert!(ProtocolVersion { major: 1, minor: 52 }.accepts(before));
        assert!(!before.accepts(tools), "a 1.46 client needs the tool methods");
    }

    #[test]
    fn a_1_46_client_pairs_with_a_1_47_daemon() {
        let before = ProtocolVersion { major: 1, minor: 46 };
        let screen_time = ProtocolVersion { major: 1, minor: 47 };
        assert!(screen_time.accepts(before), "a 1.46 client still pairs with a 1.47 daemon");
        assert!(!before.accepts(screen_time), "a 1.47 client needs the Screen Time methods");
    }

    #[test]
    fn a_binary_input_client_rejects_a_daemon_that_refuses_the_field() {
        let before = ProtocolVersion { major: 1, minor: 47 };
        let binary = ProtocolVersion { major: 1, minor: 48 };
        assert!(binary.accepts(before), "a 1.47 client still pairs with a 1.48 daemon");
        assert!(!before.accepts(binary), "a 1.48 client sends `binary` on every terminal write");
    }

    #[test]
    fn a_1_48_client_pairs_with_a_chat_changes_daemon() {
        let before = ProtocolVersion { major: 1, minor: 48 };
        let chat_changes = ProtocolVersion { major: 1, minor: 49 };
        assert!(chat_changes.accepts(before), "a 1.48 client never calls session_changes");
        assert!(!before.accepts(chat_changes), "a 1.49 client needs session_changes");
    }

    #[test]
    fn a_1_49_client_pairs_with_a_reviews_daemon() {
        let before = ProtocolVersion { major: 1, minor: 49 };
        let reviews = ProtocolVersion { major: 1, minor: 50 };
        assert!(reviews.accepts(before), "a 1.49 client never calls reviews/*");
        assert!(!before.accepts(reviews), "a 1.50 client needs the reviews domain");
    }

    #[test]
    fn a_1_50_client_pairs_with_a_lean_state_daemon() {
        let before = ProtocolVersion { major: 1, minor: 50 };
        let lean = ProtocolVersion { major: 1, minor: 51 };
        assert!(lean.accepts(before), "a 1.50 client never calls get_app_state or refresh_workspace_stats");
        assert!(!before.accepts(lean), "a 1.51 app reads its state through get_app_state");
    }

    #[test]
    fn a_1_51_client_pairs_with_an_early_compaction_daemon() {
        let before = ProtocolVersion { major: 1, minor: 51 };
        let early = ProtocolVersion { major: 1, minor: 52 };
        assert!(!before.accepts(early), "a 1.52 client needs the switch methods");
        assert!(early.accepts(before), "a 1.51 client still pairs with a 1.52 daemon");
    }

    #[test]
    fn event_workflows_pair_only_with_a_matching_daemon_and_client() {
        let before = ProtocolVersion { major: 1, minor: 53 };
        let events = ProtocolVersion { major: 1, minor: 54 };
        assert!(!events.accepts(before), "a 1.53 client cannot read an event trigger in a workflow list");
        assert!(!before.accepts(events), "a 1.54 client needs the preview, template and refresh methods");
        assert!(events.accepts(events));
        assert!(!PROTOCOL_VERSION.accepts(ProtocolVersion { major: 1, minor: 17 }), "older clients stay refused");
    }

    #[test]
    fn more_triggers_pair_only_with_a_matching_daemon_and_client() {
        let before = ProtocolVersion { major: 1, minor: 54 };
        let more = ProtocolVersion { major: 1, minor: 55 };
        assert!(!more.accepts(before), "a 1.54 client cannot read a Gmail, Linear or Notion trigger");
        assert!(!before.accepts(more), "a 1.55 client's new triggers would be refused by a 1.54 daemon");
        assert!(more.accepts(more));
    }

    #[test]
    fn multi_step_workflows_pair_only_with_a_matching_daemon_and_client() {
        let before = ProtocolVersion { major: 1, minor: 64 };
        let steps = ProtocolVersion { major: 1, minor: 65 };
        assert!(!steps.accepts(before), "a 1.64 client would save every step's servers and files away");
        assert!(!steps.accepts(ProtocolVersion { major: 1, minor: 56 }));
        assert!(!before.accepts(steps), "a 1.65 client's steps would be refused by a 1.64 daemon");
        assert!(steps.accepts(steps));
    }

    #[test]
    fn archived_projects_are_additive_over_1_69() {
        let before = ProtocolVersion { major: 1, minor: 69 };
        let archive = ProtocolVersion { major: 1, minor: 70 };
        assert!(archive.accepts(before), "a 1.69 client never calls the project archive methods");
        assert!(!before.accepts(archive), "a 1.70 client needs workspaces/archive_project");
        for method in ["workspaces/archive_project", "workspaces/unarchive_project", "workspaces/list_archived_projects"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn on_demand_session_reads_are_additive_over_1_66() {
        let before = ProtocolVersion { major: 1, minor: 66 };
        let on_demand = ProtocolVersion { major: 1, minor: 67 };
        assert!(
            on_demand.accepts(before),
            "a 1.66 client never calls sessions/get_session or sessions/list_sessions"
        );
        assert!(
            !before.accepts(on_demand),
            "a 1.67 client needs sessions/get_session and sessions/list_sessions"
        );
        assert!(on_demand.accepts(on_demand));
        assert!(
            !on_demand.accepts(ProtocolVersion { major: 1, minor: 64 }),
            "1.67 preserves the 1.65 multi-step workflow boundary"
        );
    }

    #[test]
    fn companion_methods_are_additive_over_1_75() {
        let before = ProtocolVersion { major: 1, minor: 75 };
        let companion = ProtocolVersion { major: 1, minor: 76 };
        assert!(PROTOCOL_VERSION.minor >= companion.minor);
        assert!(companion.accepts(before), "a 1.75 client never calls the companion methods");
        assert!(!before.accepts(companion), "a 1.76 client needs companion/list_companions");
        for method in [
            "companion/list_companions",
            "companion/begin_companion_pairing",
            "companion/remove_companion",
            "companion/save_companion_settings",
            "companion/send_companion_test",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn shared_capability_methods_are_additive_over_1_77() {
        let before = ProtocolVersion { major: 1, minor: 77 };
        let shared = ProtocolVersion { major: 1, minor: 78 };
        assert!(PROTOCOL_VERSION.minor >= shared.minor);
        assert!(shared.accepts(before), "a 1.77 client never calls the shared capability methods");
        assert!(!before.accepts(shared), "a 1.78 client needs config/get_shared_capabilities");
        for method in ["config/get_shared_capabilities", "config/adopt_shared_capability"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn earlier_entries_are_additive_over_1_74() {
        let before = ProtocolVersion { major: 1, minor: 74 };
        let earlier = ProtocolVersion { major: 1, minor: 75 };
        assert!(PROTOCOL_VERSION.minor >= earlier.minor);
        assert!(earlier.accepts(before), "a 1.74 client never calls sessions/get_earlier_entries");
        assert!(!before.accepts(earlier), "a 1.75 client needs sessions/get_earlier_entries");
        assert!(MethodName::parse("sessions/get_earlier_entries").is_some());
    }

    #[test]
    fn workflow_repo_file_fields_are_additive_over_1_76() {
        let before = ProtocolVersion { major: 1, minor: 76 };
        let repo_file = ProtocolVersion { major: 1, minor: 77 };
        assert!(PROTOCOL_VERSION.minor >= repo_file.minor);
        assert!(repo_file.accepts(before), "a 1.76 client ignores optional repo file fields");
        assert!(!before.accepts(repo_file), "a 1.77 client expects repo file fields from the daemon");
    }

    #[test]
    fn sync_devices_and_cloud_data_deletion_are_additive_over_1_72() {
        let before = ProtocolVersion { major: 1, minor: 72 };
        let devices = ProtocolVersion { major: 1, minor: 73 };
        assert!(devices.accepts(before), "a 1.72 client never calls the device or delete methods");
        assert!(
            !before.accepts(devices),
            "a 1.73 client needs sync/list_sync_devices, sync/revoke_sync_device and sync/delete_cloud_data"
        );
        assert!(devices.accepts(devices));
        assert!(
            !devices.accepts(ProtocolVersion { major: 1, minor: 64 }),
            "1.73 preserves the 1.65 multi-step workflow boundary"
        );
    }

    #[test]
    fn lean_chat_create_and_start_are_additive_over_1_73() {
        let before = ProtocolVersion { major: 1, minor: 73 };
        let lean = ProtocolVersion {
            major: 1,
            minor: CHAT_SESSION_RESPONSE_MINOR,
        };
        assert!(
            lean.accepts(before),
            "a 1.73 client never calls create_configured_chat_session or start_chat_session"
        );
        assert!(
            !before.accepts(lean),
            "a 1.74 client needs sessions/create_configured_chat_session and sessions/start_chat_session"
        );
        assert!(lean.accepts(lean));
        for method in [
            "sessions/create_configured_chat_session",
            "sessions/start_chat_session",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn server_issued_github_approvals_keep_older_clients_paired() {
        let before = ProtocolVersion { major: 1, minor: 67 };
        let approvals = ProtocolVersion { major: 1, minor: 68 };
        assert!(
            approvals.accepts(before),
            "a 1.67 client keeps its session; only its GitHub writes are refused, at decode"
        );
        assert!(!before.accepts(approvals), "a 1.68 client needs github/github_prepare_act");
        assert!(approvals.accepts(approvals));
    }

    #[test]
    fn chat_commit_and_push_methods_are_additive_for_1_68_clients() {
        let before = ProtocolVersion { major: 1, minor: 68 };
        let push = ProtocolVersion { major: 1, minor: SESSION_PUSH_MINOR };
        assert!(push.accepts(before), "a 1.68 client never calls the commit or push methods");
        assert!(!before.accepts(push), "a 1.69 client needs workspaces/push_session_branch");
        assert!(
            push.accepts(ProtocolVersion { major: 1, minor: 67 }),
            "a 1.67 client still pairs; its GitHub writes are refused at decode"
        );
    }

    #[test]
    fn interrupted_chat_marks_are_additive_over_1_70() {
        let before = ProtocolVersion { major: 1, minor: 70 };
        let marked = ProtocolVersion { major: 1, minor: 71 };
        assert!(
            marked.accepts(before),
            "a 1.70 client ignores Session.stopReason and shows the chat as stopped"
        );
        assert!(
            marked.accepts(ProtocolVersion { major: 1, minor: SESSION_PUSH_MINOR }),
            "a 1.69 client still pairs, as it did with 1.70"
        );
        assert!(marked.accepts(marked));
        assert!(
            marked.accepts(ProtocolVersion { major: 1, minor: 67 }),
            "1.71 keeps the 1.67 client paired, as 1.70 did"
        );
        assert!(
            !marked.accepts(ProtocolVersion { major: 1, minor: 64 }),
            "1.71 preserves the 1.65 multi-step workflow boundary"
        );
    }

    #[test]
    fn workflow_import_is_additive() {
        let current = ProtocolVersion { major: 1, minor: WORKFLOW_IMPORT_MINOR };
        for minor in [78, 79, 80, 81, 82, 83] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn everywhere_is_additive() {
        let current = ProtocolVersion { major: 1, minor: EVERYWHERE_MINOR };
        for minor in [80, 81, 82, 83, WORKFLOW_IMPORT_MINOR, FACTORY_MINOR, FACTORY_SANDBOX_MINOR] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn chat_prewarm_is_additive() {
        let current = ProtocolVersion { major: 1, minor: PREWARM_CHAT_MINOR };
        assert_eq!(PREWARM_CHAT_MINOR, TERMINAL_HISTORY_MINOR + 1);
        for minor in [TELEMETRY_POLICY_MINOR, TEAM_TELEMETRY_STATUS_MINOR, TERMINAL_HISTORY_MINOR] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before), "a 1.{minor} client pairs");
            assert!(!before.accepts(current), "a 1.{minor} daemon refuses a 1.95 client");
        }
        for method in ["sessions/prewarm_chat", "sessions/cancel_chat_prewarm"] {
            assert!(crate::MethodName::parse(method).is_some(), "{method} parses");
        }
    }

    #[test]
    fn auto_plan_gate_is_additive() {
        let current = ProtocolVersion { major: 1, minor: AUTO_PLAN_GATE_MINOR };
        for minor in [FACTORY_MINOR, FACTORY_SANDBOX_MINOR, EVERYWHERE_MINOR] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn auto_sandbox_runner_is_additive() {
        let current = ProtocolVersion { major: 1, minor: AUTO_SANDBOX_RUNNER_MINOR };
        for minor in [FACTORY_SANDBOX_MINOR, EVERYWHERE_MINOR, AUTO_PLAN_GATE_MINOR] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn reverify_superseded_is_additive() {
        let current = ProtocolVersion { major: 1, minor: REVERIFY_SUPERSEDED_MINOR };
        for minor in [76, 77, 78, 79] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(current.accepts(before));
            assert!(!before.accepts(current));
        }
    }

    #[test]
    fn open_pull_request_methods_are_additive_for_older_clients() {
        let open = ProtocolVersion { major: 1, minor: OPEN_PULL_REQUEST_MINOR };
        for minor in [70, 71] {
            let before = ProtocolVersion { major: 1, minor };
            assert!(open.accepts(before), "a 1.{minor} client never opens a pull request");
            assert!(!before.accepts(open), "a 1.72 client needs github/github_open_pull_request");
        }
        assert!(
            open.accepts(ProtocolVersion { major: 1, minor: 67 }),
            "a 1.67 client still pairs; its GitHub writes are refused at decode"
        );
    }

    #[test]
    fn session_checkout_divergence_is_additive() {
        let before = ProtocolVersion { major: 1, minor: SESSION_CHECKOUT_DIVERGENCE_MINOR - 1 };
        assert!(!before.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn a_1_57_client_pairs_with_a_reviewer_activity_daemon() {
        let before = ProtocolVersion { major: 1, minor: 57 };
        let activity = ProtocolVersion { major: 1, minor: 58 };
        assert!(activity.accepts(before), "a 1.57 client never asks for activity");
        assert!(!before.accepts(activity), "a 1.58 client needs reviews/review_activity");
    }

    #[test]
    fn a_1_55_client_pairs_with_a_reviews_dashboard_daemon() {
        let before = ProtocolVersion { major: 1, minor: 55 };
        let dashboard = ProtocolVersion { major: 1, minor: 56 };
        assert!(dashboard.accepts(before), "a 1.55 client never asks for the overview");
        assert!(!before.accepts(dashboard), "a 1.56 client needs reviews/review_overview");
    }

    #[test]
    fn memory_paging_is_additive_for_older_clients() {
        let before = ProtocolVersion { major: 1, minor: 56 };
        let paging = ProtocolVersion { major: 1, minor: 57 };
        assert!(paging.accepts(before), "a 1.56 client reads the first page as before");
        assert!(!before.accepts(paging), "a 1.57 client needs memory/review_memory_records");
        assert!(paging.accepts(paging));
    }

    #[test]
    fn one_memory_model_is_additive_for_older_clients() {
        let before = ProtocolVersion { major: 1, minor: 58 };
        let memory_model = ProtocolVersion { major: 1, minor: 59 };
        assert!(memory_model.accepts(before), "a 1.58 client never asks for the memory model");
        assert!(!before.accepts(memory_model), "a 1.59 client needs memory/get_memory_model");
    }

    #[test]
    fn memory_retention_is_additive_for_older_clients() {
        let before = ProtocolVersion { major: 1, minor: 59 };
        let retention = ProtocolVersion { major: 1, minor: 60 };
        assert!(retention.accepts(before), "a 1.59 client never asks for retention settings");
        assert!(!before.accepts(retention), "a 1.60 client needs memory/get_retention_settings");
    }

    #[test]
    fn a_1_60_client_pairs_with_a_screen_time_breakdown_daemon() {
        let before = ProtocolVersion { major: 1, minor: 60 };
        let breakdown = ProtocolVersion { major: 1, minor: 61 };
        assert!(breakdown.accepts(before), "a 1.60 client never sends chats and ignores the new result fields");
        assert!(!before.accepts(breakdown), "a 1.61 client sends chats, which a 1.60 daemon refuses");
    }

    #[test]
    fn a_1_61_client_pairs_with_a_reconciling_daemon() {
        let before = ProtocolVersion { major: 1, minor: 61 };
        let reconcile = ProtocolVersion { major: 1, minor: 62 };
        assert!(reconcile.accepts(before), "a 1.61 client reads the new counts as absent");
    }

    #[test]
    fn a_1_62_client_pairs_with_a_dreaming_daemon() {
        let before = ProtocolVersion { major: 1, minor: 62 };
        let dreaming = ProtocolVersion { major: 1, minor: 63 };
        assert!(dreaming.accepts(before), "a 1.62 client never asks for a dream and reads its fields as absent");
    }

    #[test]
    fn a_1_65_client_pairs_with_a_daemon_that_syncs() {
        let before = ProtocolVersion { major: 1, minor: 65 };
        let sync = ProtocolVersion { major: 1, minor: 66 };
        assert!(sync.accepts(before), "a 1.65 client never calls sync/* and ignores the hint");
        assert!(!before.accepts(sync), "a 1.66 client needs the sync domain");
        assert!(MethodName::domains().contains(&"sync"));
    }

    #[test]
    fn a_1_63_client_pairs_with_a_daemon_that_has_accounts() {
        let before = ProtocolVersion { major: 1, minor: 63 };
        let accounts = ProtocolVersion { major: 1, minor: 64 };
        assert!(accounts.accepts(before), "a 1.63 client never calls account/* and ignores the hint");
        assert!(!before.accepts(accounts), "a 1.64 client needs the account domain");
        assert!(MethodName::domains().contains(&"account"));
    }

    #[test]
    fn a_1_52_client_pairs_with_a_daemon_that_posts_reviews() {
        let before = ProtocolVersion { major: 1, minor: 52 };
        let posting = ProtocolVersion { major: 1, minor: 53 };
        assert!(posting.accepts(before), "a 1.52 client never decides or posts a review");
        assert!(!before.accepts(posting));
    }

    #[test]
    fn background_import_client_rejects_a_daemon_without_it() {
        let before = ProtocolVersion { major: 1, minor: 43 };
        let import = ProtocolVersion { major: 1, minor: 44 };
        assert!(!before.accepts(import));
        assert!(import.accepts(before), "a 1.43 client still pairs with a 1.44 daemon");
    }

    #[test]
    fn my_apps_client_rejects_a_daemon_without_surfaces() {
        let before = ProtocolVersion { major: 1, minor: 42 };
        let surfaces = ProtocolVersion { major: 1, minor: 43 };
        assert!(!before.accepts(surfaces));
        assert!(surfaces.accepts(before), "a 1.42 client still pairs with a 1.43 daemon");
    }

    #[test]
    fn opencode_courier_preference_client_rejects_an_older_daemon() {
        let before = ProtocolVersion { major: 1, minor: 41 };
        let flag = ProtocolVersion { major: 1, minor: 42 };
        assert!(!before.accepts(flag));
        assert!(flag.accepts(before), "a 1.41 client still pairs with a 1.42 daemon");
    }

    #[test]
    fn opened_apps_client_rejects_a_daemon_without_them() {
        let before = ProtocolVersion { major: 1, minor: 40 };
        let opened = ProtocolVersion { major: 1, minor: 41 };
        assert!(!before.accepts(opened));
        assert!(opened.accepts(before), "a 1.40 client still pairs with a 1.41 daemon");
    }

    #[test]
    fn client_latency_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 39 };
        let latency = ProtocolVersion { major: 1, minor: 40 };
        assert!(!before.accepts(latency));
        assert!(latency.accepts(before), "a 1.39 client still pairs with a 1.40 daemon");
    }

    #[test]
    fn personal_apps_client_rejects_a_daemon_without_them() {
        let before = ProtocolVersion { major: 1, minor: 37 };
        let personal = ProtocolVersion { major: 1, minor: 38 };
        assert!(!before.accepts(personal));
        assert!(personal.accepts(before), "a 1.37 client still pairs with a 1.38 daemon");
    }

    #[test]
    fn trail_candidates_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 36 };
        let candidates = ProtocolVersion { major: 1, minor: 37 };
        assert!(!before.accepts(candidates));
        assert!(candidates.accepts(before), "a 1.36 client still pairs with a 1.37 daemon");
    }

    #[test]
    fn mark_unread_client_rejects_a_daemon_without_the_method() {
        let before = ProtocolVersion { major: 1, minor: 33 };
        let unread = ProtocolVersion { major: 1, minor: 34 };
        assert!(!before.accepts(unread));
        assert!(unread.accepts(before), "a 1.33 client still pairs with a 1.34 daemon");
    }

    #[test]
    fn apps_client_rejects_a_daemon_without_the_domain() {
        let before = ProtocolVersion { major: 1, minor: 35 };
        let apps = ProtocolVersion { major: 1, minor: 36 };
        assert!(!before.accepts(apps));
        assert!(apps.accepts(before), "a 1.35 client still pairs with a 1.36 daemon");
    }

    #[test]
    fn outgoing_send_states_require_new_clients_and_daemons() {
        for minor in 23..32 {
            let old = ProtocolVersion { major: 1, minor };
            assert!(!PROTOCOL_VERSION.accepts(old), "client {minor} cannot decode sent states");
            assert!(!old.accepts(PROTOCOL_VERSION));
        }
        assert!(ProtocolVersion { major: 1, minor: PROTOCOL_VERSION.minor + 1 }.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn a_trails_daemon_still_serves_a_client_without_trails() {
        let without_trails = ProtocolVersion { major: 1, minor: 32 };
        // The last daemon that served it; 1.53 refuses it (event workflows).
        let last = ProtocolVersion { major: 1, minor: 52 };
        assert!(last.accepts(without_trails), "a 1.32 client pairs and never shows trails");
        assert!(!without_trails.accepts(PROTOCOL_VERSION), "a trails client needs a daemon that serves trails");
    }

    fn request(major: u32, minor: u32) -> HandshakeRequest {
        HandshakeRequest {
            protocol_version: ProtocolVersion { major, minor },
            client: ClientInfo {
                name: "test-client".into(),
                version: "1.2.3".into(),
            },
            auth_token: None,
        }
    }

    #[test]
    fn compatible_client_receives_server_identity_and_capabilities() {
        let response = negotiate(&request(PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor)).unwrap();
        assert_eq!(response.protocol_version, PROTOCOL_VERSION);
        assert_eq!(response.server.name, "bridge");
        assert_eq!(response.server.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(response.capabilities, MethodName::domains());
    }

    #[test]
    fn incompatible_client_is_rejected_with_the_stable_code() {
        for incompatible in [
            request(PROTOCOL_VERSION.major + 1, 0),
            request(PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor + 1),
            request(PROTOCOL_VERSION.major, 16),
        ] {
            let error = negotiate(&incompatible).unwrap_err();
            assert_eq!(error.code, ErrorCode::IncompatibleProtocol.code());
            assert_eq!(error.code, 2000, "rejection code is part of the contract");
            let data = error.data.unwrap();
            assert_eq!(
                data["serverProtocolVersion"],
                serde_json::to_value(PROTOCOL_VERSION).unwrap()
            );
            assert!(data["clientProtocolVersion"].is_object());
        }
    }

    #[test]
    fn persistent_terminal_clients_reject_daemons_without_snapshot_recovery() {
        let before_terminal_history = ProtocolVersion { major: 1, minor: 7 };
        assert!(!before_terminal_history.accepts(PROTOCOL_VERSION));
    }

    #[test]
    fn prompt_mutation_clients_cannot_pair_with_daemons_that_discard_worker_grants() {
        let daemon_before_worker_grants = ProtocolVersion { major: 1, minor: 6 };
        assert!(
            !daemon_before_worker_grants.accepts(PROTOCOL_VERSION),
            "a stale daemon would silently discard workerPromptProposalRoles on save"
        );
    }

    #[test]
    fn protocol_0_clients_are_refused_rather_than_served_values_they_cannot_decode() {
        // The regression this major bump exists for: a 0.8 client's generated
        // `HarnessId` is a closed enum over the four built-ins. A session can
        // now report `acp:<agent>`, reachable through `sessions/create_chat`
        // with no installer, so such a client must be turned away at the
        // handshake rather than failing later inside `state/get_state`.
        for stale in [request(0, 9), request(0, 8), request(0, 0)] {
            let error = negotiate(&stale).unwrap_err();
            assert_eq!(error.code, ErrorCode::IncompatibleProtocol.code());
            let data = error.data.unwrap();
            assert_eq!(
                data["serverProtocolVersion"],
                serde_json::to_value(PROTOCOL_VERSION).unwrap(),
                "the rejection tells the client what to upgrade to"
            );
        }
        assert!(
            !PROTOCOL_VERSION.accepts(ProtocolVersion { major: 0, minor: 9 }),
            "opening a result value domain is a breaking change"
        );
    }

    #[test]
    fn handshake_shapes_round_trip() {
        let request = request(PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor);
        let encoded = serde_json::to_string(&request).unwrap();
        assert_eq!(
            serde_json::from_str::<HandshakeRequest>(&encoded).unwrap(),
            request
        );
        assert!(
            encoded.contains("protocolVersion"),
            "wire fields are camelCase"
        );
        assert!(
            !encoded.contains("authToken"),
            "an absent token stays off the wire"
        );
        let response = negotiate(&request).unwrap();
        let encoded = serde_json::to_string(&response).unwrap();
        assert_eq!(
            serde_json::from_str::<HandshakeResponse>(&encoded).unwrap(),
            response
        );
    }

    #[test]
    fn the_auth_token_rides_the_request_and_never_the_response() {
        let mut authenticated = request(PROTOCOL_VERSION.major, PROTOCOL_VERSION.minor);
        authenticated.auth_token = Some("secret-token".into());
        let encoded = serde_json::to_string(&authenticated).unwrap();
        assert!(encoded.contains("\"authToken\":\"secret-token\""));
        assert_eq!(
            serde_json::from_str::<HandshakeRequest>(&encoded).unwrap(),
            authenticated
        );
        // Negotiation ignores the token entirely — hosts enforce it — and no
        // response field can ever echo it.
        let response = negotiate(&authenticated).unwrap();
        assert!(!serde_json::to_string(&response)
            .unwrap()
            .contains("secret-token"));
    }

    #[test]
    fn orgs_teams_and_sharing_are_additive_over_1_80() {
        let before = ProtocolVersion { major: 1, minor: 80 };
        let orgs = ProtocolVersion { major: 1, minor: 81 };
        assert!(orgs.accepts(before), "a 1.80 client ignores optional shared markers and never calls org/share methods");
        assert!(!before.accepts(orgs), "a 1.81 client needs sync/list_cloud_owners, sync/leave_cloud_owner, and sync/share_taste_rule");
        assert!(orgs.accepts(orgs));
        for method in [
            "sync/list_cloud_owners",
            "sync/leave_cloud_owner",
            "sync/share_taste_rule",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn the_managed_notice_is_additive_over_1_81() {
        let before = ProtocolVersion { major: 1, minor: 81 };
        let managed = ProtocolVersion { major: 1, minor: 82 };
        assert!(managed.accepts(before), "a 1.81 client ignores the optional managed notice");
        assert!(!before.accepts(managed), "a 1.82 client needs sync/acknowledge_managed_notice");
        assert!(MethodName::parse("sync/acknowledge_managed_notice").is_some());
    }

    #[test]
    fn the_policy_reason_is_additive_over_1_82() {
        let before = ProtocolVersion { major: 1, minor: 82 };
        let policy = ProtocolVersion { major: 1, minor: 83 };
        assert!(policy.accepts(before), "a 1.82 client ignores the optional policyReason");
        assert!(!before.accepts(policy), "a 1.83 client reads policyReason to disable a switch");
        let status: crate::messages::SyncCollectionStatus =
            serde_json::from_value(serde_json::json!({ "collection": "memory", "enabled": false, "pending": 0 })).unwrap();
        assert_eq!(status.policy_reason, None, "a 1.82 daemon's status still reads");
        let held = crate::messages::SyncCollectionStatus { policy_reason: Some("Set by Acme, which manages this account.".into()), ..status };
        assert_eq!(serde_json::to_value(&held).unwrap()["policyReason"], "Set by Acme, which manages this account.");
    }

    #[test]
    fn the_factory_methods_are_additive_over_1_84() {
        let before = ProtocolVersion { major: 1, minor: WORKFLOW_IMPORT_MINOR };
        let factory = ProtocolVersion { major: 1, minor: FACTORY_MINOR };
        assert!(factory.accepts(before), "a 1.84 client never calls the factory methods");
        assert!(!before.accepts(factory), "a 1.85 client needs them");
        for method in ["factory/run_start", "factory/blueprint_approve", "factory/decision_resolve", "factory/initiative_get"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn sandbox_preflight_is_additive_over_1_85() {
        let before = ProtocolVersion { major: 1, minor: FACTORY_MINOR };
        let sandboxes = ProtocolVersion { major: 1, minor: FACTORY_SANDBOX_MINOR };
        assert!(sandboxes.accepts(before), "a 1.85 client never calls the preflight");
        assert!(!before.accepts(sandboxes), "a 1.86 client needs it");
        assert!(MethodName::parse("factory/sandbox_preflight").is_some());
    }

    #[test]
    fn per_person_workflow_approvals_are_additive_over_1_89() {
        let before = ProtocolVersion { major: 1, minor: AUTO_SANDBOX_RUNNER_MINOR };
        let people = ProtocolVersion { major: 1, minor: WORKFLOW_PEOPLE_MINOR };
        assert_eq!(WORKFLOW_PEOPLE_MINOR, AUTO_SANDBOX_RUNNER_MINOR + 1);
        assert!(people.accepts(before), "a 1.89 client ignores approvedByMe and myAlwaysAllow");
        assert!(!before.accepts(people), "a 1.90 client reads approvals per person");
    }

    #[test]
    fn team_shared_workflows_are_additive_over_1_90() {
        let before = ProtocolVersion { major: 1, minor: WORKFLOW_PEOPLE_MINOR };
        let shared = ProtocolVersion { major: 1, minor: TEAM_SHARED_WORKFLOWS_MINOR };
        assert_eq!(TEAM_SHARED_WORKFLOWS_MINOR, WORKFLOW_PEOPLE_MINOR + 1);
        assert!(shared.accepts(before), "a 1.90 client ignores owner and readOnly and never shares a workflow");
        assert!(!before.accepts(shared), "a 1.91 client needs workflows/share_workflow");
        for method in ["workflows/share_workflow", "workflows/copy_workflow_to_personal", "workflows/revoke_always_allow"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn telemetry_policy_is_additive_over_1_91() {
        let before = ProtocolVersion { major: 1, minor: TEAM_SHARED_WORKFLOWS_MINOR };
        let telemetry = ProtocolVersion { major: 1, minor: TELEMETRY_POLICY_MINOR };
        assert_eq!(TELEMETRY_POLICY_MINOR, TEAM_SHARED_WORKFLOWS_MINOR + 1);
        assert!(telemetry.accepts(before), "a 1.91 client ignores telemetry on SyncStatus");
        assert!(!before.accepts(telemetry), "a 1.92 client needs sync/acknowledge_telemetry_notice");
        assert!(MethodName::parse("sync/acknowledge_telemetry_notice").is_some());
    }

    #[test]
    fn team_telemetry_status_is_additive_over_1_92() {
        let before = ProtocolVersion { major: 1, minor: TELEMETRY_POLICY_MINOR };
        let status = ProtocolVersion { major: 1, minor: TEAM_TELEMETRY_STATUS_MINOR };
        assert_eq!(TEAM_TELEMETRY_STATUS_MINOR, TELEMETRY_POLICY_MINOR + 1);
        assert!(status.accepts(before), "a 1.92 client never asks for the telemetry status");
        assert!(!before.accepts(status), "a 1.93 client needs account/telemetry_status");
        assert!(MethodName::parse("account/telemetry_status").is_some());
    }

    #[test]
    fn terminal_history_is_additive_over_1_93() {
        let before = ProtocolVersion { major: 1, minor: TEAM_TELEMETRY_STATUS_MINOR };
        let history = ProtocolVersion { major: 1, minor: TERMINAL_HISTORY_MINOR };
        assert_eq!(TERMINAL_HISTORY_MINOR, TEAM_TELEMETRY_STATUS_MINOR + 1);
        assert!(history.accepts(before), "a 1.93 client never asks for terminal history");
        assert!(!before.accepts(history), "a 1.94 client needs terminal/list_terminal_history");
        for method in ["list_terminal_history", "reopen_terminal", "delete_terminal_history", "search_terminal_history"] {
            assert!(MethodName::parse(&format!("terminal/{method}")).is_some(), "{method}");
        }
    }

    #[test]
    fn github_admin_merge_is_additive_over_1_95() {
        let before = ProtocolVersion { major: 1, minor: PREWARM_CHAT_MINOR };
        let admin = ProtocolVersion { major: 1, minor: GITHUB_ADMIN_MERGE_MINOR };
        assert_eq!(GITHUB_ADMIN_MERGE_MINOR, PREWARM_CHAT_MINOR + 1);
        assert!(admin.accepts(before), "a 1.95 client never sends admin and ignores viewerCanBypass");
        assert!(!before.accepts(admin), "a 1.96 client may send admin, which a 1.95 daemon refuses at decode");
    }

    #[test]
    fn artifacts_are_additive_over_1_96() {
        let before = ProtocolVersion { major: 1, minor: GITHUB_ADMIN_MERGE_MINOR };
        let artifacts = ProtocolVersion { major: 1, minor: ARTIFACTS_MINOR };
        assert_eq!(ARTIFACTS_MINOR, GITHUB_ADMIN_MERGE_MINOR + 1);
        assert!(artifacts.accepts(before), "a 1.96 client never calls artifacts/*");
        assert!(!before.accepts(artifacts), "a 1.97 client needs the artifacts/* methods");
        for method in [
            "artifacts/publish_artifact",
            "artifacts/share_artifact",
            "artifacts/open_artifact_link",
            "artifacts/duplicate_artifact",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn account_sign_in_identity_is_additive_over_1_97() {
        let before = ProtocolVersion { major: 1, minor: ARTIFACTS_MINOR };
        let identity = ProtocolVersion { major: 1, minor: ACCOUNT_SIGN_IN_IDENTITY_MINOR };
        assert_eq!(ACCOUNT_SIGN_IN_IDENTITY_MINOR, ARTIFACTS_MINOR + 1);
        assert!(identity.accepts(before), "a 1.97 client ignores signedInAs and usage account");
        assert!(!before.accepts(identity), "a 1.98 client reads signedInAs and usage account");
    }

    #[test]
    fn app_state_delta_is_additive_over_1_98() {
        let before = ProtocolVersion { major: 1, minor: ACCOUNT_SIGN_IN_IDENTITY_MINOR };
        let delta = ProtocolVersion { major: 1, minor: APP_STATE_DELTA_MINOR };
        assert_eq!(APP_STATE_DELTA_MINOR, ACCOUNT_SIGN_IN_IDENTITY_MINOR + 1);
        assert!(delta.accepts(before), "a 1.98 client still reads state/get_app_state");
        assert!(!before.accepts(delta), "a 1.99 client reads state/get_app_state_delta");
    }

    #[test]
    fn artifact_sharing_is_additive_over_1_99() {
        let before = ProtocolVersion { major: 1, minor: APP_STATE_DELTA_MINOR };
        let sharing = ProtocolVersion { major: 1, minor: ARTIFACT_SHARING_MINOR };
        assert_eq!(ARTIFACT_SHARING_MINOR, APP_STATE_DELTA_MINOR + 1);
        assert!(sharing.accepts(before), "a 1.99 client ignores accessRequests and inviteUrl");
        assert!(!before.accepts(sharing), "a 1.100 client calls artifacts/decide_artifact_access_request");
        assert!(MethodName::parse("artifacts/decide_artifact_access_request").is_some());
    }

    #[test]
    fn chat_layout_is_additive_over_1_100() {
        let before = ProtocolVersion { major: 1, minor: ARTIFACT_SHARING_MINOR };
        let layout = ProtocolVersion { major: 1, minor: CHAT_LAYOUT_MINOR };
        assert_eq!(CHAT_LAYOUT_MINOR, ARTIFACT_SHARING_MINOR + 1);
        assert!(layout.accepts(before), "a 1.100 client never calls the chat layout methods");
        assert!(!before.accepts(layout), "a 1.101 client reads sessions/get_chat_layout");
    }

    #[test]
    fn the_phone_link_is_additive_over_1_112() {
        let before = ProtocolVersion { major: 1, minor: BENCH_MINOR };
        let phone = ProtocolVersion { major: 1, minor: PHONE_LINK_MINOR };
        assert_eq!(PHONE_LINK_MINOR, BENCH_MINOR + 1);
        assert!(phone.accepts(before), "a 1.112 client never calls phone/*");
        assert!(!before.accepts(phone), "a 1.113 client needs phone/phone_link_status");
        for method in [
            "phone/phone_link_status",
            "phone/save_phone_link_settings",
            "phone/create_phone_offer",
            "phone/cancel_phone_offer",
            "phone/rename_phone_device",
            "phone/revoke_phone_device",
            "phone/reset_phone_link",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn artifact_reading_is_additive_over_1_101() {
        let before = ProtocolVersion { major: 1, minor: CHAT_LAYOUT_MINOR };
        let reading = ProtocolVersion { major: 1, minor: ARTIFACT_READING_MINOR };
        assert_eq!(ARTIFACT_READING_MINOR, CHAT_LAYOUT_MINOR + 1);
        assert!(reading.accepts(before), "a 1.101 client never calls artifacts/read_artifact");
        assert!(!before.accepts(reading), "a 1.102 client reads artifacts/read_artifact");
        assert!(MethodName::parse("artifacts/read_artifact").is_some());
        assert!(MethodName::parse("artifacts/read_artifact_image").is_some());
    }

    #[test]
    fn shared_editing_is_additive_over_1_102() {
        let before = ProtocolVersion { major: 1, minor: ARTIFACT_READING_MINOR };
        let editing = ProtocolVersion { major: 1, minor: SHARED_EDITING_MINOR };
        assert_eq!(SHARED_EDITING_MINOR, ARTIFACT_READING_MINOR + 1);
        assert!(editing.accepts(before), "a 1.102 client never calls artifacts/sync_shared_page");
        assert!(!before.accepts(editing), "a 1.103 client edits shared pages");
        for method in ["sync_shared_page", "pin_shared_page", "remove_shared_page", "copy_shared_page"] {
            assert!(MethodName::parse(&format!("artifacts/{method}")).is_some(), "{method}");
        }
    }

    #[test]
    fn org_insights_are_additive_over_1_103() {
        let before = ProtocolVersion { major: 1, minor: SHARED_EDITING_MINOR };
        let insights = ProtocolVersion { major: 1, minor: ORG_INSIGHTS_MINOR };
        assert_eq!(ORG_INSIGHTS_MINOR, SHARED_EDITING_MINOR + 1);
        assert!(insights.accepts(before), "a 1.103 client never calls the org insight methods");
        assert!(!before.accepts(insights), "a 1.104 client calls usage/run_org_insight");
        assert!(MethodName::parse("usage/run_org_insight").is_some());
        assert!(MethodName::parse("usage/list_org_insights").is_some());
    }

    #[test]
    fn shell_commands_are_additive_over_1_104() {
        let before = ProtocolVersion { major: 1, minor: ORG_INSIGHTS_MINOR };
        let shell = ProtocolVersion { major: 1, minor: SHELL_COMMAND_MINOR };
        assert_eq!(SHELL_COMMAND_MINOR, ORG_INSIGHTS_MINOR + 1);
        assert!(shell.accepts(before), "a 1.104 client never calls sessions/run_shell_command");
        assert!(!before.accepts(shell), "a 1.105 client runs sessions/run_shell_command");
        assert!(MethodName::parse("sessions/run_shell_command").is_some());
        assert!(MethodName::parse("sessions/stop_shell_command").is_some());
    }

    #[test]
    fn agent_terminals_are_additive_over_1_105() {
        let before = ProtocolVersion { major: 1, minor: SHELL_COMMAND_MINOR };
        let named = ProtocolVersion { major: 1, minor: AGENT_TERMINAL_MINOR };
        assert_eq!(AGENT_TERMINAL_MINOR, SHELL_COMMAND_MINOR + 1);
        assert!(named.accepts(before), "a 1.105 client ignores the new record fields");
        assert!(!before.accepts(named), "a 1.106 client waits for terminal-changed");
    }

    #[test]
    fn agent_sharing_is_additive_over_1_106() {
        let before = ProtocolVersion { major: 1, minor: AGENT_TERMINAL_MINOR };
        let sharing = ProtocolVersion { major: 1, minor: AGENT_SHARING_MINOR };
        assert_eq!(AGENT_SHARING_MINOR, AGENT_TERMINAL_MINOR + 1);
        assert!(sharing.accepts(before), "a 1.106 client never calls artifacts/decide_agent_artifact_change");
        assert!(!before.accepts(sharing), "a 1.107 client decides agent changes");
        assert!(MethodName::parse("artifacts/get_agent_artifact_change").is_some());
        assert!(MethodName::parse("artifacts/decide_agent_artifact_change").is_some());
    }

    #[test]
    fn background_stop_is_additive_over_1_107() {
        let before = ProtocolVersion { major: 1, minor: AGENT_SHARING_MINOR };
        let stop = ProtocolVersion { major: 1, minor: BACKGROUND_STOP_MINOR };
        assert_eq!(BACKGROUND_STOP_MINOR, AGENT_SHARING_MINOR + 1);
        assert!(stop.accepts(before), "a 1.107 client never calls sessions/stop_background_task");
        assert!(!before.accepts(stop), "a 1.108 client stops background processes");
        assert!(MethodName::parse("sessions/stop_background_task").is_some());
    }

    #[test]
    fn live_pages_are_additive_over_1_113() {
        let before = ProtocolVersion { major: 1, minor: PHONE_LINK_MINOR };
        let live = ProtocolVersion { major: 1, minor: LIVE_PAGES_MINOR };
        assert_eq!(LIVE_PAGES_MINOR, PHONE_LINK_MINOR + 1);
        assert!(live.accepts(before), "a 1.113 client never calls the live page or comment methods");
        assert!(!before.accepts(live), "a 1.114 client opens live pages and comments");
        for method in [
            "notes/set_active_page",
            "notes/list_page_comments",
            "notes/add_page_comment",
            "notes/resolve_page_comment",
            "notes/dispatch_comment_to_agent",
            "notes/decide_comment_dispatch",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn playbook_drafts_are_additive_over_1_116() {
        let before = ProtocolVersion { major: 1, minor: PLAYBOOK_PROPOSALS_MINOR };
        let drafts = ProtocolVersion { major: 1, minor: PLAYBOOK_DRAFTS_MINOR };
        assert_eq!(PLAYBOOK_DRAFTS_MINOR, PLAYBOOK_PROPOSALS_MINOR + 1);
        assert!(drafts.accepts(before), "a 1.116 client never drafts playbooks");
        assert!(!before.accepts(drafts), "a 1.117 client drafts playbooks");
        assert!(MethodName::parse("usage/draft_org_playbook").is_some());
        let params: crate::messages::DraftOrgPlaybookParams =
            serde_json::from_value(serde_json::json!({ "orgId": "org_1", "targetOwnerId": "own_team", "findingId": "fnd_1" })).unwrap();
        assert_eq!(params.finding_id.as_deref(), Some("fnd_1"));
        assert_eq!(serde_json::to_value(&params).unwrap()["targetOwnerId"], "own_team");
        let bare: crate::messages::DraftOrgPlaybookParams = serde_json::from_value(serde_json::json!({ "orgId": "org_1", "targetOwnerId": "own_team" })).unwrap();
        assert_eq!(bare.finding_id, None);
        assert!(serde_json::from_value::<crate::messages::DraftOrgPlaybookParams>(serde_json::json!({ "orgId": "o", "targetOwnerId": "t", "extra": 1 })).is_err());
        let nothing = crate::messages::UsageDraftOrgPlaybookResult { status: crate::messages::OrgPlaybookDraftStatus::Nothing, playbook: None, detail: Some("quiet".into()) };
        assert_eq!(serde_json::to_value(&nothing).unwrap(), serde_json::json!({ "status": "nothing", "detail": "quiet" }));
    }

    #[test]
    fn playbook_proposals_are_additive_over_1_115() {
        let before = ProtocolVersion { major: 1, minor: MEMORY_TOPICS_MINOR };
        let proposals = ProtocolVersion { major: 1, minor: PLAYBOOK_PROPOSALS_MINOR };
        assert_eq!(PLAYBOOK_PROPOSALS_MINOR, MEMORY_TOPICS_MINOR + 1);
        assert!(proposals.accepts(before), "a 1.115 client never calls the playbook methods");
        assert!(!before.accepts(proposals), "a 1.116 client proposes playbooks");
        for method in ["sync/propose_playbook", "sync/list_my_playbooks", "sync/list_playbook_drafts", "sync/resolve_playbook_draft"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn devices_are_additive_over_1_118() {
        let before = ProtocolVersion { major: 1, minor: BLOCK_STORAGE_MINOR };
        let devices = ProtocolVersion { major: 1, minor: DEVICES_MINOR };
        assert_eq!(DEVICES_MINOR, BLOCK_STORAGE_MINOR + 1);
        assert!(devices.accepts(before), "a 1.118 client never calls the device methods");
        assert!(!before.accepts(devices), "a 1.119 client calls methods a 1.118 daemon does not have");
    }

    #[test]
    fn bench_is_additive_over_1_111() {
        let before = ProtocolVersion { major: 1, minor: CONNECT_HISTORY_MINOR };
        let bench = ProtocolVersion { major: 1, minor: BENCH_MINOR };
        assert_eq!(BENCH_MINOR, CONNECT_HISTORY_MINOR + 1);
        assert!(bench.accepts(before), "a 1.111 client never calls the bench methods");
        assert!(!before.accepts(bench), "a 1.112 client calls methods a 1.111 daemon does not have");
    }

    #[test]
    fn tool_calls_in_chat_is_additive_over_1_109() {
        let before = ProtocolVersion { major: 1, minor: PROJECT_LAYOUT_MINOR };
        let preference = ProtocolVersion { major: 1, minor: TOOL_CALLS_IN_CHAT_MINOR };
        assert_eq!(TOOL_CALLS_IN_CHAT_MINOR, PROJECT_LAYOUT_MINOR + 1);
        assert!(preference.accepts(before), "a 1.109 client still pairs with a 1.110 daemon");
        assert!(!before.accepts(preference), "a 1.110 client saves a field a 1.109 daemon refuses");
    }

    #[test]
    fn connect_history_is_additive_over_1_110() {
        let before = ProtocolVersion { major: 1, minor: TOOL_CALLS_IN_CHAT_MINOR };
        let history = ProtocolVersion { major: 1, minor: CONNECT_HISTORY_MINOR };
        assert_eq!(CONNECT_HISTORY_MINOR, TOOL_CALLS_IN_CHAT_MINOR + 1);
        assert!(history.accepts(before), "a 1.110 client ignores the field");
    }

    #[test]
    fn block_storage_is_additive_over_1_117() {
        let before = ProtocolVersion { major: 1, minor: PLAYBOOK_DRAFTS_MINOR };
        let storage = ProtocolVersion { major: 1, minor: BLOCK_STORAGE_MINOR };
        assert_eq!(BLOCK_STORAGE_MINOR, PLAYBOOK_DRAFTS_MINOR + 1);
        assert!(storage.accepts(before), "a 1.117 client never calls the block storage methods");
        assert!(!before.accepts(storage), "a 1.118 client calls artifacts/get_artifact_storage");
        for method in [
            "artifacts/get_artifact_storage",
            "artifacts/set_artifact_storage",
            "artifacts/delete_artifact_storage",
            "artifacts/list_artifact_storage",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn source_control_is_additive_over_1_121() {
        let before = ProtocolVersion { major: 1, minor: EXPORT_PAGE_MINOR };
        let reads = ProtocolVersion { major: 1, minor: SOURCE_CONTROL_MINOR };
        assert_eq!(SOURCE_CONTROL_MINOR, EXPORT_PAGE_MINOR + 1);
        assert!(reads.accepts(before), "a 1.121 client never calls the source control reads");
        assert!(!before.accepts(reads), "a 1.122 client calls workspaces/workspace_source_control");
        for method in ["workspaces/workspace_source_control", "workspaces/workspace_file_diff"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn review_memory_is_additive_over_1_126() {
        let before = ProtocolVersion { major: 1, minor: ORG_CHANGES_MINOR };
        let memory = ProtocolVersion { major: 1, minor: REVIEW_MEMORY_MINOR };
        assert_eq!(REVIEW_MEMORY_MINOR, ORG_CHANGES_MINOR + 1);
        assert!(memory.accepts(before), "a 1.126 client never sends `fresh`");
        assert!(!before.accepts(memory), "a 1.126 daemon refuses `fresh`");
        let old: crate::messages::StartReviewParams = serde_json::from_value(json!({"workspaceId": "w", "number": 7})).unwrap();
        assert_eq!(old.fresh, None);
    }

    #[test]
    fn org_changes_are_additive_over_1_125() {
        let before = ProtocolVersion { major: 1, minor: SHARED_SKILLS_MINOR };
        let changes = ProtocolVersion { major: 1, minor: ORG_CHANGES_MINOR };
        assert_eq!(ORG_CHANGES_MINOR, SHARED_SKILLS_MINOR + 1);
        assert!(changes.accepts(before), "a 1.125 client never calls the org change methods");
        assert!(!before.accepts(changes), "a 1.126 client calls sync/decide_org_change");
        for method in ["sync/get_org_change", "sync/decide_org_change"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn shared_skills_are_additive_over_1_124() {
        let before = ProtocolVersion { major: 1, minor: SESSION_HISTORY_MINOR };
        let shared = ProtocolVersion { major: 1, minor: SHARED_SKILLS_MINOR };
        assert_eq!(SHARED_SKILLS_MINOR, SESSION_HISTORY_MINOR + 1);
        assert!(shared.accepts(before), "a 1.124 client never calls the shared skill methods");
        assert!(!before.accepts(shared), "a 1.125 client calls skills/list_shared_skills");
        for method in [
            "skills/list_shared_skills",
            "skills/preview_shared_skill_publish",
            "skills/publish_shared_skill",
            "skills/remove_shared_skill",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn session_history_is_additive_over_1_123() {
        let before = ProtocolVersion { major: 1, minor: OG_IMAGE_MINOR };
        let history = ProtocolVersion { major: 1, minor: SESSION_HISTORY_MINOR };
        assert_eq!(SESSION_HISTORY_MINOR, OG_IMAGE_MINOR + 1);
        assert!(history.accepts(before), "a 1.123 client never calls sessions/get_session_history");
        assert!(!before.accepts(history), "a 1.124 client calls sessions/get_session_history");
        assert!(MethodName::parse("sessions/get_session_history").is_some());
    }

    #[test]
    fn og_image_is_additive_over_1_122() {
        let before = ProtocolVersion { major: 1, minor: SOURCE_CONTROL_MINOR };
        let og = ProtocolVersion { major: 1, minor: OG_IMAGE_MINOR };
        assert_eq!(OG_IMAGE_MINOR, SOURCE_CONTROL_MINOR + 1);
        assert!(og.accepts(before), "a 1.122 client never calls artifacts/put_artifact_og_image");
        assert!(!before.accepts(og), "a 1.123 client calls artifacts/put_artifact_og_image");
        assert!(MethodName::parse("artifacts/put_artifact_og_image").is_some());
    }

    #[test]
    fn export_page_is_additive_over_1_120() {
        let before = ProtocolVersion { major: 1, minor: APP_BLOCKS_MINOR };
        let export = ProtocolVersion { major: 1, minor: EXPORT_PAGE_MINOR };
        assert_eq!(EXPORT_PAGE_MINOR, APP_BLOCKS_MINOR + 1);
        assert!(export.accepts(before), "a 1.120 client never calls notes/export_page");
        assert!(!before.accepts(export), "a 1.121 client calls notes/export_page");
        assert!(MethodName::parse("notes/export_page").is_some());
    }

    #[test]
    fn app_blocks_are_additive_over_1_119() {
        let before = ProtocolVersion { major: 1, minor: DEVICES_MINOR };
        let apps = ProtocolVersion { major: 1, minor: APP_BLOCKS_MINOR };
        assert_eq!(APP_BLOCKS_MINOR, DEVICES_MINOR + 1);
        assert!(apps.accepts(before), "a 1.119 client never calls the app block methods");
        assert!(!before.accepts(apps), "a 1.120 client calls artifacts/get_artifact_app_connection");
        for method in [
            "apps/open_page_app_block",
            "artifacts/get_artifact_app_connection",
            "artifacts/approve_artifact_app_connection",
            "artifacts/call_artifact_app_tool",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn memory_topics_is_additive_over_1_114() {
        let before = ProtocolVersion { major: 1, minor: LIVE_PAGES_MINOR };
        let topics = ProtocolVersion { major: 1, minor: MEMORY_TOPICS_MINOR };
        assert_eq!(MEMORY_TOPICS_MINOR, LIVE_PAGES_MINOR + 1);
        assert!(topics.accepts(before), "a 1.114 client never calls the clean-up or topic methods");
        assert!(!before.accepts(topics), "a 1.115 client reads memory/get_cleanup_suggestions");
        for method in ["memory/get_cleanup_suggestions", "memory/clean_up", "memory/get_topics"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn project_layout_is_additive_over_1_108() {
        let before = ProtocolVersion { major: 1, minor: BACKGROUND_STOP_MINOR };
        let layout = ProtocolVersion { major: 1, minor: PROJECT_LAYOUT_MINOR };
        assert_eq!(PROJECT_LAYOUT_MINOR, BACKGROUND_STOP_MINOR + 1);
        assert!(layout.accepts(before), "a 1.108 client never calls the project layout methods");
        assert!(!before.accepts(layout), "a 1.109 client reads workspaces/get_project_layout");
        for method in [
            "workspaces/get_project_layout",
            "workspaces/create_project_group",
            "workspaces/update_project_group",
            "workspaces/delete_project_group",
            "workspaces/arrange_projects",
            "workspaces/set_project_collapsed",
        ] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn themes_are_additive_over_1_127() {
        let before = ProtocolVersion { major: 1, minor: REVIEW_MEMORY_MINOR };
        let themes = ProtocolVersion { major: 1, minor: THEMES_MINOR };
        assert_eq!(THEMES_MINOR, REVIEW_MEMORY_MINOR + 1);
        assert!(themes.accepts(before), "a 1.127 client never calls the theme methods");
        assert!(!before.accepts(themes), "a 1.128 client reads config/list_themes");
        for method in ["config/list_themes", "config/save_theme", "config/remove_theme", "config/select_themes"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn warm_chat_is_additive_over_1_131() {
        let before = ProtocolVersion { major: 1, minor: SHARED_THEMES_MINOR };
        let warm = ProtocolVersion { major: 1, minor: WARM_CHAT_MINOR };
        assert_eq!(WARM_CHAT_MINOR, SHARED_THEMES_MINOR + 1);
        assert!(warm.accepts(before), "a 1.131 client starts its agent on send");
        assert!(!before.accepts(warm), "a 1.132 client calls sessions/warm_chat");
        assert!(MethodName::parse("sessions/warm_chat").is_some());
    }

    #[test]
    fn theme_drafts_are_additive_over_1_129() {
        let before = ProtocolVersion { major: 1, minor: OPEN_VSX_MINOR };
        let drafts = ProtocolVersion { major: 1, minor: THEME_DRAFTS_MINOR };
        assert_eq!(THEME_DRAFTS_MINOR, OPEN_VSX_MINOR + 1);
        assert!(drafts.accepts(before), "a 1.129 client never reads a draft");
        assert!(!before.accepts(drafts), "a 1.130 client calls config/get_theme_draft");
        assert!(MethodName::parse("config/get_theme_draft").is_some());
    }

    #[test]
    fn theme_lists_are_additive_over_1_132() {
        let before = ProtocolVersion { major: 1, minor: WARM_CHAT_MINOR };
        let lists = ProtocolVersion { major: 1, minor: THEME_LISTS_MINOR };
        assert_eq!(THEME_LISTS_MINOR, WARM_CHAT_MINOR + 1);
        assert!(lists.accepts(before), "a 1.132 client never opens a list");
        assert!(!before.accepts(lists), "a 1.133 client calls config/browse_theme_list");
        for method in ["browse_theme_list", "take_listed_theme", "publish_theme", "list_my_listed_themes", "list_waiting_themes", "act_on_listed_theme"] {
            assert!(MethodName::parse(&format!("config/{method}")).is_some(), "{method}");
        }
    }

    #[test]
    fn shared_themes_are_additive_over_1_130() {
        let before = ProtocolVersion { major: 1, minor: THEME_DRAFTS_MINOR };
        let shared = ProtocolVersion { major: 1, minor: SHARED_THEMES_MINOR };
        assert_eq!(SHARED_THEMES_MINOR, THEME_DRAFTS_MINOR + 1);
        assert!(shared.accepts(before), "a 1.130 client never shares a theme");
        assert!(!before.accepts(shared), "a 1.131 client calls config/share_theme");
        assert!(MethodName::parse("config/share_theme").is_some());
    }

    #[test]
    fn open_vsx_themes_are_additive_over_1_128() {
        let before = ProtocolVersion { major: 1, minor: THEMES_MINOR };
        let open_vsx = ProtocolVersion { major: 1, minor: OPEN_VSX_MINOR };
        assert_eq!(OPEN_VSX_MINOR, THEMES_MINOR + 1);
        assert!(open_vsx.accepts(before), "a 1.128 client never looks for themes");
        assert!(!before.accepts(open_vsx), "a 1.129 client calls config/search_open_vsx");
        for method in ["config/search_open_vsx", "config/download_open_vsx_pack", "config/save_theme_pack"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn learning_from_a_chat_is_additive_over_1_135() {
        let before = ProtocolVersion { major: 1, minor: THEME_PICTURES_MINOR };
        let learning = ProtocolVersion { major: 1, minor: LEARN_FROM_CHAT_MINOR };
        assert_eq!(LEARN_FROM_CHAT_MINOR, THEME_PICTURES_MINOR + 1);
        assert!(learning.accepts(before), "a 1.135 client never asks for a chat to be read");
        assert!(!before.accepts(learning), "a 1.136 client calls memory/learn_from_chat");
        for method in ["memory/learn_from_chat", "memory/get_chat_learning"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn project_knowledge_is_additive_over_1_133() {
        let before = ProtocolVersion { major: 1, minor: THEME_LISTS_MINOR };
        let knowledge = ProtocolVersion { major: 1, minor: PROJECT_KNOWLEDGE_MINOR };
        assert_eq!(PROJECT_KNOWLEDGE_MINOR, THEME_LISTS_MINOR + 1);
        assert!(knowledge.accepts(before), "a 1.133 client never moves a memory");
        assert!(!before.accepts(knowledge), "a 1.134 client calls memory/list_memory_projects");
        for method in ["memory/list_memory_projects", "memory/move_memory_record"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn theme_pictures_are_additive_over_1_134() {
        let before = ProtocolVersion { major: 1, minor: PROJECT_KNOWLEDGE_MINOR };
        let pictures = ProtocolVersion { major: 1, minor: THEME_PICTURES_MINOR };
        assert_eq!(THEME_PICTURES_MINOR, PROJECT_KNOWLEDGE_MINOR + 1);
        assert!(pictures.accepts(before), "a 1.134 client shows the colors of a theme with a picture");
        assert!(!before.accepts(pictures), "a 1.134 daemon would save a theme without its picture");
    }

    #[test]
    fn theme_css_pairs_only_with_a_client_that_keeps_it() {
        let before = ProtocolVersion { major: 1, minor: LEARN_FROM_CHAT_MINOR };
        let css = ProtocolVersion { major: 1, minor: THEME_CSS_MINOR };
        assert_eq!(THEME_CSS_MINOR, LEARN_FROM_CHAT_MINOR + 1);
        assert!(PROTOCOL_VERSION.accepts(css));
        assert!(!css.accepts(before) && !PROTOCOL_VERSION.accepts(before), "a 1.136 client would save a theme without its CSS");
        assert!(!before.accepts(css), "a 1.136 daemon refuses a theme with CSS");
        assert!(MethodName::parse("config/read_listed_picture").is_some());
    }

    #[test]
    fn a_theme_by_its_link_is_additive_over_1_137() {
        let before = ProtocolVersion { major: 1, minor: THEME_CSS_MINOR };
        let linked = ProtocolVersion { major: 1, minor: LINKED_THEMES_MINOR };
        assert_eq!(LINKED_THEMES_MINOR, THEME_CSS_MINOR + 1);
        assert!(linked.accepts(before), "a 1.137 client never opens a theme by its link");
        assert!(!before.accepts(linked), "a 1.138 client calls config/take_linked_theme");
        assert!(MethodName::parse("config/take_linked_theme").is_some());
    }

    #[test]
    fn attaching_any_file_is_additive_over_1_138() {
        let before = ProtocolVersion { major: 1, minor: LINKED_THEMES_MINOR };
        let attach = ProtocolVersion { major: 1, minor: ATTACH_FILES_MINOR };
        assert_eq!(ATTACH_FILES_MINOR, LINKED_THEMES_MINOR + 1);
        assert!(attach.accepts(before), "a 1.138 client never reads a picked image");
        assert!(!before.accepts(attach), "a 1.139 client calls workspaces/read_image_file");
        assert!(MethodName::parse("workspaces/read_image_file").is_some());
    }

    #[test]
    fn auto_sandboxes_are_additive_over_1_139() {
        let before = ProtocolVersion { major: 1, minor: ATTACH_FILES_MINOR };
        let sandboxes = ProtocolVersion { major: 1, minor: AUTO_SANDBOX_MINOR };
        assert_eq!(AUTO_SANDBOX_MINOR, ATTACH_FILES_MINOR + 1);
        assert!(sandboxes.accepts(before), "a 1.139 client approves plans for this computer");
        assert!(!before.accepts(sandboxes), "a 1.139 daemon cannot run a plan in a sandbox");
    }

    #[test]
    fn auto_sandbox_setups_are_additive_over_1_140() {
        let before = ProtocolVersion { major: 1, minor: AUTO_SANDBOX_MINOR };
        let setups = ProtocolVersion { major: 1, minor: AUTO_SANDBOX_SETUP_MINOR };
        assert_eq!(AUTO_SANDBOX_SETUP_MINOR, AUTO_SANDBOX_MINOR + 1);
        assert!(setups.accepts(before), "a 1.140 client writes its own setup");
        assert!(!before.accepts(setups), "a 1.140 daemon has nothing to propose");
        assert!(MethodName::parse("sessions/get_auto_sandbox").is_some());
    }

    #[test]
    fn the_caret_preference_is_additive_over_1_141() {
        let before = ProtocolVersion { major: 1, minor: AUTO_SANDBOX_SETUP_MINOR };
        let caret = ProtocolVersion { major: 1, minor: CARET_MINOR };
        assert_eq!(CARET_MINOR, AUTO_SANDBOX_SETUP_MINOR + 1);
        assert!(caret.accepts(before), "a 1.141 client still pairs with a 1.142 daemon");
        assert!(!before.accepts(caret), "a 1.142 client saves a field a 1.141 daemon refuses");
    }

    #[test]
    fn appshots_are_additive_over_1_142() {
        let before = ProtocolVersion { major: 1, minor: CARET_MINOR };
        let appshots = ProtocolVersion { major: 1, minor: APPSHOTS_MINOR };
        assert_eq!(APPSHOTS_MINOR, CARET_MINOR + 1);
        assert!(appshots.accepts(before), "a 1.142 client sends no windows");
        assert!(!before.accepts(appshots), "a 1.142 daemon would refuse a turn with windows");
    }

    #[test]
    fn folder_trust_is_additive_over_1_143() {
        let before = ProtocolVersion { major: 1, minor: APPSHOTS_MINOR };
        let trust = ProtocolVersion { major: 1, minor: FOLDER_TRUST_MINOR };
        assert_eq!(FOLDER_TRUST_MINOR, APPSHOTS_MINOR + 1);
        assert!(trust.accepts(before), "a 1.143 client never asks");
        assert!(!before.accepts(trust), "a 1.144 client calls config/get_folder_trust");
        assert!(MethodName::parse("config/get_folder_trust").is_some());
    }

    #[test]
    fn trail_grouping_is_additive_over_1_144() {
        let before = ProtocolVersion { major: 1, minor: FOLDER_TRUST_MINOR };
        let grouping = ProtocolVersion { major: 1, minor: TRAIL_GROUPING_MINOR };
        assert_eq!(TRAIL_GROUPING_MINOR, FOLDER_TRUST_MINOR + 1);
        assert!(grouping.accepts(before), "a 1.144 client never asks for grouping");
        assert!(!before.accepts(grouping), "a 1.145 client would turn on what a 1.144 daemon lacks");
    }

    #[test]
    fn queued_follow_up_actions_are_additive_over_1_149() {
        let before = ProtocolVersion { major: 1, minor: CLOUD_PROJECTS_MINOR };
        let actions = ProtocolVersion { major: 1, minor: QUEUED_FOLLOW_UP_MINOR };
        assert_eq!(QUEUED_FOLLOW_UP_MINOR, CLOUD_PROJECTS_MINOR + 1);
        assert!(actions.accepts(before), "a 1.149 client never names a queued row");
        assert!(!before.accepts(actions), "a 1.150 client calls sessions/discard_queued_input");
        assert!(MethodName::parse("sessions/discard_queued_input").is_some());
    }

    #[test]
    fn a_chat_window_is_additive_over_1_152() {
        let before = ProtocolVersion { major: 1, minor: CONTINUE_NATIVE_MINOR };
        let window = ProtocolVersion { major: 1, minor: CHAT_WINDOW_MINOR };
        assert_eq!(CHAT_WINDOW_MINOR, CONTINUE_NATIVE_MINOR + 1);
        assert!(window.accepts(before), "a 1.152 client never sends settledLimit");
        assert!(!before.accepts(window), "a 1.153 client sends settledLimit");
    }

    #[test]
    fn continuing_a_native_session_is_additive_over_1_151() {
        let before = ProtocolVersion { major: 1, minor: REVIEW_REPOSITORIES_MINOR };
        let continues = ProtocolVersion { major: 1, minor: CONTINUE_NATIVE_MINOR };
        assert_eq!(CONTINUE_NATIVE_MINOR, REVIEW_REPOSITORIES_MINOR + 1);
        assert!(continues.accepts(before), "a 1.151 client never names another agent's chat");
        assert!(!before.accepts(continues), "a 1.152 client calls imports/continue_native_session");
        assert!(MethodName::parse("imports/continue_native_session").is_some());
    }

    #[test]
    fn memory_stories_are_additive_over_1_145() {
        let before = ProtocolVersion { major: 1, minor: TRAIL_GROUPING_MINOR };
        let stories = ProtocolVersion { major: 1, minor: MEMORY_STORY_MINOR };
        assert_eq!(MEMORY_STORY_MINOR, TRAIL_GROUPING_MINOR + 1);
        assert!(stories.accepts(before), "a 1.145 client never asks for a story");
        assert!(!before.accepts(stories), "a 1.146 client reads memory/get_memory_story");
        for method in ["memory/get_memory_sources", "memory/get_memory_story", "memory/get_new_chat_memories"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn the_slack_bot_is_additive_over_1_146() {
        let before = ProtocolVersion { major: 1, minor: MEMORY_STORY_MINOR };
        let slack = ProtocolVersion { major: 1, minor: SLACK_BOT_MINOR };
        assert_eq!(SLACK_BOT_MINOR, MEMORY_STORY_MINOR + 1);
        assert!(slack.accepts(before), "a 1.146 client never calls the Slack methods");
        assert!(!before.accepts(slack), "a 1.147 client calls slack/slack_status");
        for method in ["slack/slack_status", "slack/connect_slack", "slack/disconnect_slack", "slack/slack_directory", "slack/set_slack_channel", "slack/set_slack_person", "slack/set_slack_team_key"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn the_bench_search_is_additive_over_1_147() {
        let before = ProtocolVersion { major: 1, minor: SLACK_BOT_MINOR };
        let search = ProtocolVersion { major: 1, minor: BENCH_PROOF_MINOR };
        assert_eq!(BENCH_PROOF_MINOR, SLACK_BOT_MINOR + 1);
        assert!(search.accepts(before), "a 1.147 client never asks for the tier");
        assert!(!before.accepts(search), "a 1.147 daemon would refuse the tier and the preference");
    }

    #[test]
    fn cloud_projects_are_additive_over_1_148() {
        let before = ProtocolVersion { major: 1, minor: BENCH_PROOF_MINOR };
        let projects = ProtocolVersion { major: 1, minor: CLOUD_PROJECTS_MINOR };
        assert_eq!(CLOUD_PROJECTS_MINOR, BENCH_PROOF_MINOR + 1);
        assert!(projects.accepts(before), "a 1.148 client never starts a cloud chat");
        assert!(!before.accepts(projects), "a 1.149 client calls sync/call_cloud_projects");
        for method in ["sync/call_cloud_projects", "sync/sign_in_cloud_agent"] {
            assert!(MethodName::parse(method).is_some(), "{method}");
        }
    }

    #[test]
    fn review_repositories_are_additive_over_1_150() {
        let before = ProtocolVersion { major: 1, minor: QUEUED_FOLLOW_UP_MINOR };
        let picking = ProtocolVersion { major: 1, minor: REVIEW_REPOSITORIES_MINOR };
        assert_eq!(REVIEW_REPOSITORIES_MINOR, QUEUED_FOLLOW_UP_MINOR + 1);
        assert!(picking.accepts(before), "a 1.150 client never lists them");
        assert!(!before.accepts(picking), "a 1.150 daemon would review repositories left out");
        assert!(MethodName::parse("reviews/list_review_repositories").is_some());
    }
}
