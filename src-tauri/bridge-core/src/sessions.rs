//! Sessions domain, management and control surfaces: creating chats and
//! workspace sessions, switching models, reading/rewinding the session forest,
//! interrupting turns, starting manual compaction, and refreshing account usage
//! as [`BridgeCore`] methods.
//!
//! Host shells keep only transport concerns: blocking-pool placement for Git
//! scans and worktree creation, and event emission after mutations. Methods
//! that surround a host-run blocking step are split into a `plan_*` /
//! `persist_*`(or `commit_*`) pair; everything in between is the host's
//! scheduling choice, not domain logic.
//!
//! Starting adapters, sending turns, and delivering checkpoint prompts remain
//! host-run live-turn orchestration until that slice moves behind the core seam.

use crate::model::*;
use crate::runtime::BridgeCore;
use crate::{
    adapters, agent, agent_config, binary, claude_adapter, compaction_controller, completion,
    git, handoff, model_profiles, orchestrator, restoration,
    session_forest, session_supervisor, store, BridgeError,
};
pub use bridge_protocol::messages::WorkspaceSessionKind;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// Whether a new aside may open as a native Codex thread fork of its source:
/// same harness (the fork verb belongs to the thread's owner), a stored
/// non-empty provider thread id to fork from, no turn in flight on the source
/// (forking a live turn is a race), and an installed Codex that exposes
/// `thread/fork`. Pure so every caller — and every test — gets the same answer.
fn aside_fork_eligible(
    aside_harness: &str,
    source_harness: &str,
    source_thread: Option<&str>,
    source_turn_active: bool,
    codex_supports_fork: bool,
) -> bool {
    aside_harness == "codex"
        && source_harness == "codex"
        && source_thread.is_some_and(|thread| !thread.trim().is_empty())
        && !source_turn_active
        && codex_supports_fork
}

/// Below this many tokens on the active branch, a model switch asks for no
/// handoff summary.
///
/// The summary exists to *compress* context the incoming model could not
/// otherwise carry. Under the floor there is nothing to compress —
/// `start_chat`'s mechanical projection replays the whole branch verbatim — so
/// the round trip buys nothing and can only cost: a visible pause, and an agent
/// asked to checkpoint a conversation that has barely started.
pub const SWITCH_SUMMARY_MIN_TOKENS: i64 = 1_500;

/// A pending request for the outgoing provider to summarise the conversation
/// before a model switch tears it down. Delivery and settlement are host-side
/// live-turn orchestration; this is the durable, validated part.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwitchSummaryRequest {
    pub session_id: String,
    pub prompt: String,
    /// The sequence of this request's own `compaction.requested` entry.
    /// Outcome reads only consider terminal entries with a greater sequence,
    /// so a stale terminal from an earlier checkpoint can never answer for
    /// this request.
    pub after_sequence: i64,
}

/// What became of a [`SwitchSummaryRequest`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwitchSummaryOutcome {
    /// A valid typed summary landed in the forest (a `checkpoint` entry).
    Summarised,
    /// The pipeline recorded a failure (`compaction.failed`) — parse errors,
    /// repair exhaustion, or a cancelled request.
    Failed,
    /// Still awaiting the provider (including its single repair retry).
    Pending,
}

/// What a switched chat will actually inherit from its previous turns, as
/// reported by the `session.model_changed` transcript event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CarriedContext {
    pub summary: bool,
    pub decisions: usize,
    pub files_touched: usize,
    /// Conversation entries that fit the incoming model's handoff budget.
    pub recent_entries: usize,
    /// Conversation entries the stored history holds, carried or not.
    pub stored_entries: usize,
    /// Pull request and issue links Bridge found in the branch and carried.
    pub links: usize,
}

impl CarriedContext {
    fn describe(&self) -> String {
        let messages = if self.recent_entries >= self.stored_entries {
            format!("all {} messages", self.recent_entries)
        } else {
            format!("the latest {} of {} messages", self.recent_entries, self.stored_entries)
        };
        let count = |n: usize, one: &str, many: &str| format!("{n} {}", if n == 1 { one } else { many });
        if self.summary {
            let links = if self.links > 0 { format!(" + {}", count(self.links, "link", "links")) } else { String::new() };
            format!(
                "carried forward: summary + {} decisions + {} files{links}, and {messages}",
                self.decisions, self.files_touched
            )
        } else {
            // No model wrote a summary; say what Bridge carried from the
            // stored history itself.
            let facts = [
                (self.files_touched > 0).then(|| count(self.files_touched, "file", "files")),
                (self.links > 0).then(|| count(self.links, "link", "links")),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
            let carried = match facts.as_slice() {
                [] => messages,
                [one] => format!("{messages} and {one}"),
                [files, links] => format!("{messages}, {files} and {links}"),
                _ => unreachable!("two facts at most"),
            };
            format!("carried forward: {carried} (no model summary)")
        }
    }
}

/// What the next provider would receive from stored history, sized for the
/// model the session row now names. `None` means nothing can be carried: an
/// empty branch projects to nothing.
fn carried_context(db: &Connection, session_id: &str) -> Option<CarriedContext> {
    let window = restoration::session_context_window_tokens(db, session_id).ok()?;
    let handoff = restoration::restoration_handoff(db, session_id, window).ok()??;
    let header = handoff.header.as_ref();
    Some(CarriedContext {
        summary: header.is_some(),
        decisions: header.map_or(0, |header| header.decisions.len()),
        // Bridge's own list includes the newest checkpoint's; an older
        // compaction's list can still be the longer one.
        files_touched: header
            .map_or(0, |header| header.files_touched.len())
            .max(handoff.facts.file_count()),
        recent_entries: handoff.carried_entries,
        stored_entries: handoff.eligible_entries,
        links: handoff.facts.links.len(),
    })
}

#[derive(Debug, Clone)]
pub struct OrchestratorSelection {
    pub adapter_id: String,
    /// None leaves model selection to the provider when its catalog is not yet available.
    pub model: Option<String>,
    pub tier: CapabilityTier,
    pub effort: Option<crate::delegation::Effort>,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorWorktree {
    pub path: PathBuf,
    pub branch: String,
}

/// Everything resolved up front for a new workspace session, so the host can
/// run worktree creation on its blocking pool between planning and
/// persistence.
/// Fields are private on purpose: a plan is an opaque, single-use token
/// bound to the workspace it was planned for, consumed by
/// [`BridgeCore::persist_workspace_session`]. Hosts read what they need for
/// the blocking step through the accessors.
#[derive(Debug)]
pub struct WorkspaceSessionPlan {
    workspace_id: String,
    session_id: String,
    kind: WorkspaceSessionKind,
    selection: OrchestratorSelection,
    workspace_title: String,
    workspace_path: Option<String>,
    worktree_source: Option<String>,
    auto_mode: bool,
}

impl WorkspaceSessionPlan {
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn workspace_title(&self) -> &str {
        &self.workspace_title
    }

    /// Repository to create the isolated worktree from; `Some` exactly when
    /// isolation was requested (validated to have a connected repository).
    pub fn worktree_source(&self) -> Option<&str> {
        self.worktree_source.as_deref()
    }
}

/// A validated, not-yet-applied chat model switch: an opaque, single-use
/// token bound to the session it was planned for and carrying the planned
/// revision (the previous harness/model), which the commit re-verifies.
#[derive(Debug)]
pub struct ChatModelChange {
    session_id: String,
    adapter_id: String,
    kind: String,
    previous_harness: String,
    previous_model: Option<String>,
    selected: Option<ModelOption>,
    tier: CapabilityTier,
    /// Whether the next turn can resume the stored provider thread under the
    /// new model. Decided at plan time, when the session row and the adapter
    /// registry are both in hand: the harness must be unchanged, the adapter
    /// must support native resume, and a thread must actually be stored.
    /// Harness equality alone is not enough — an adapter without native
    /// resume, or a chat that never started, still needs the summary and the
    /// projection path, or the switch would promise a continuation the next
    /// start cannot deliver.
    native_continuation: bool,
    previous_account: Option<String>,
    /// The account the chat signs in with after the switch; `None` is the
    /// user's own login.
    account: Option<String>,
    /// An unstarted aside: its stored thread id is its source's, held only so
    /// the first launch can fork it. A switch that keeps the thread must keep
    /// that instruction too, or the next launch resumes the source instead.
    pending_fork: bool,
    /// The provider thread this switch leaves, remembered so a later switch
    /// back to the same app and account resumes it. See `provider_threads`.
    leaving: Option<RememberedThread>,
    /// A thread this chat ran earlier on the target app and account. The
    /// switch goes back to it instead of starting fresh.
    returning_to: Option<RememberedThread>,
    /// An account change on the same app whose thread moves with it: the
    /// transcript is copied into the new account's home before the commit
    /// ([`Self::carry_thread`]) and the next turn resumes the same thread.
    carry: Option<PlannedCarry>,
    /// Why a planned carry did not happen, recorded by the commit.
    carry_failure: Option<String>,
}

/// A thread carry a switch planned, and whether its copy has run.
#[derive(Debug, Clone)]
struct PlannedCarry {
    carry: crate::thread_carry::Carry,
    copied: bool,
}

/// A provider thread under its continuation key.
#[derive(Debug, Clone)]
struct RememberedThread {
    continuation_key: String,
    provider_session_id: String,
}

/// What a switch does with the chat's account (`provider_accounts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountRequest<'a> {
    /// The chat's account on the same harness, the user's own login on
    /// another one.
    Keep,
    /// This account. The harness id, or blank, is the user's own login.
    Choose(&'a str),
}

impl ChatModelChange {
    /// The model the plan selected (visible for logging and tests).
    pub fn selected_model(&self) -> Option<&str> {
        self.selected.as_ref().map(|model| model.id.as_str())
    }

    /// Whether this change resumes the stored provider thread under the new
    /// model instead of handing over a summary and starting fresh.
    pub fn resumes_natively(&self) -> bool {
        self.native_continuation || self.returning_to.is_some() || self.carried()
    }

    /// Whether this change plans to carry the thread to the new account.
    pub fn carries_thread(&self) -> bool {
        self.carry.is_some()
    }

    fn carried(&self) -> bool {
        self.carry.as_ref().is_some_and(|planned| planned.copied)
    }

    /// Copy the thread's transcript into the new account's home, when this
    /// change carries one. Blocking file IO: hosts call it after stopping the
    /// chat's runtime (so nothing is appending to the transcript) and before
    /// the commit, never under the database lock. A failed copy turns the
    /// change into an ordinary handover, and the commit records why.
    pub fn carry_thread(&mut self) {
        let Some(planned) = self.carry.as_mut() else {
            return;
        };
        if planned.copied {
            return;
        }
        match crate::thread_carry::copy(&planned.carry) {
            Ok(_) => planned.copied = true,
            Err(error) => {
                self.carry_failure = Some(error.to_string());
                self.carry = None;
            }
        }
    }

    /// Whether this change goes back to a thread the chat ran earlier on the
    /// target app and account, rather than continuing the current one.
    pub fn returns_to_thread(&self) -> bool {
        self.returning_to.is_some()
    }
}

impl BridgeCore {
    /// Scratch working directory for a chat that has no connected folder/repo.
    pub fn chat_scratch_dir(&self, session_id: &str) -> PathBuf {
        self.chats_dir().join(session_id)
    }

    /// The folder every chat scratch directory lives in.
    pub fn chats_dir(&self) -> PathBuf {
        self.database_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."))
            .join("chats")
    }

    /// Create a standalone direct chat (no workspace). Runs in a private
    /// scratch dir.
    pub fn create_chat(
        &self,
        harness: &Harness,
        model: Option<&str>,
        title: Option<&str>,
    ) -> Result<BridgeState, BridgeError> {
        self.create_chat_id(harness, model, title)?;
        self.state_snapshot()
    }

    /// A direct chat created for one job, which compiles that job's brief
    /// into its system prompt (see `storage_agent`).
    pub fn create_purposed_chat(
        &self,
        harness: &Harness,
        model: Option<&str>,
        title: Option<&str>,
        purpose: Option<&str>,
    ) -> Result<BridgeState, BridgeError> {
        self.create_purposed_chat_with_auto(harness, model, title, purpose, false)
    }

    pub fn create_purposed_chat_with_auto(
        &self,
        harness: &Harness,
        model: Option<&str>,
        title: Option<&str>,
        purpose: Option<&str>,
        auto_mode: bool,
    ) -> Result<BridgeState, BridgeError> {
        if let Some(purpose) = purpose {
            if !crate::storage_agent::is_known_purpose(purpose) && !crate::notes::agent::is_known_purpose(purpose) {
                return Err(BridgeError::Invalid(format!("unknown chat purpose {purpose:?}")));
            }
        }
        let id = self.create_chat_id(harness, model, title)?;
        if purpose.is_some() || auto_mode {
            let auto_state = auto_mode.then_some(crate::auto_run::state_to_storage(
                crate::auto_run::AutoRunState::Planning,
            ));
            self.db.lock().unwrap().execute(
                "UPDATE sessions SET purpose=COALESCE(?2, purpose), auto_mode=?3, auto_run_state=?4, auto_non_interactive=0 WHERE id=?1",
                params![id, purpose, if auto_mode { 1 } else { 0 }, auto_state],
            )?;
        }
        self.state_snapshot()
    }

    /// Create a direct chat and return the UUID used for that exact insert.
    pub fn create_chat_id(
        &self,
        harness: &Harness,
        model: Option<&str>,
        title: Option<&str>,
    ) -> Result<String, BridgeError> {
        let adapter_id = store::harness_name(harness);
        let id = Uuid::new_v4().to_string();
        let cwd = self.chat_scratch_dir(&id);
        let label = chat_label(title);
        let mut db = self.db.lock().unwrap();
        let transaction = db.transaction()?;
        transaction.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,kind,title,cwd,depth) VALUES(?1,NULL,?2,?3,'idle','estimated',?4,'direct',?5,?6,0)",
            params![id, adapter_id, label, model, title, cwd.to_string_lossy()],
        )?;
        store::event(
            &transaction,
            "chat",
            "chat.created",
            &id,
            &format!("Created chat {label}"),
        )?;
        transaction.commit()?;
        Ok(id)
    }

    /// Create a source-scoped aside and carry its handoff in the same
    /// transaction. The exact inserted id is returned to prevent races.
    ///
    /// Context rides the best channel available. When the aside targets the
    /// same Codex harness as its source, the source has a stored provider
    /// thread, that thread is not mid-turn, and the installed Codex exposes
    /// `thread/fork`, the aside is created already pointed at a NATIVE FORK of
    /// the source thread: its first cold start forks the source into a new
    /// thread, so the aside reads the parent conversation's full provider
    /// history and every write lands on the fork — the parent conversation is
    /// never appended to, provider-side or forest-side. Anything else falls
    /// back to the projected handoff brief (stored checkpoint context), which
    /// is also the fallback ladder's first stop when a fork fails at start
    /// time.
    pub fn create_aside_chat_id(
        &self,
        source_session_id: &str,
        harness: &Harness,
        model: Option<&str>,
        title: Option<&str>,
    ) -> Result<(String, bool, bool), BridgeError> {
        let adapter_id = store::harness_name(harness);
        let id = Uuid::new_v4().to_string();
        let label = chat_label(title);
        // Discovered before the database lock: the first call may shell out to
        // the Codex binary to read its schema, and holding the core lock under
        // a subprocess would stall every other session operation.
        let codex_can_fork = adapter_id.as_ref() == "codex" && crate::codex_adapter::supports_native_fork();
        let mut db = self.db.lock().unwrap();
        crate::incognito::refuse_carry(&db, source_session_id)?;
        let transaction = db.transaction()?;
        let (workspace_id, source_cwd, source_harness, source_thread, source_turn, source_account): (
            Option<String>,
            Option<String>,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = transaction.query_row(
            "SELECT workspace_id,cwd,harness,provider_session_id,active_turn_id,account FROM sessions WHERE id=?1",
            params![source_session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
        ).optional()?.ok_or_else(|| BridgeError::Invalid("Aside source session does not exist".into()))?;
        // An aside on the source's agent signs in as the same account, which is
        // also the only home its forked thread can be read from.
        let account = (source_harness == adapter_id.as_ref()).then_some(source_account).flatten();
        let cwd = source_cwd.unwrap_or_else(|| self.chat_scratch_dir(&id).to_string_lossy().into_owned());
        // A fork must target the same harness that owns the thread, on a
        // source with a resumable thread id and no turn in flight.
        let native_fork = aside_fork_eligible(
            adapter_id.as_ref(),
            &source_harness,
            source_thread.as_deref(),
            source_turn.is_some(),
            codex_can_fork,
        );
        let insert_thread = native_fork.then(|| source_thread.clone()).flatten();
        match insert_thread.as_deref() {
            Some(thread) => {
                transaction.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,kind,title,cwd,depth,provider_session_id,continuation_fidelity,account) VALUES(?1,?2,?3,?4,'idle','estimated',?5,'direct',?6,?7,0,?8,'native',?9)",
                    params![id, workspace_id, adapter_id, label, model, title, cwd, thread, account],
                )?;
            }
            None => {
                transaction.execute(
                    "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,kind,title,cwd,depth,account) VALUES(?1,?2,?3,?4,'idle','estimated',?5,'direct',?6,?7,0,?8)",
                    params![id, workspace_id, adapter_id, label, model, title, cwd, account],
                )?;
            }
        }
        store::event(&transaction, "chat", "aside.created", &id, &format!("Created aside {label} from {source_session_id}"))?;
        if native_fork {
            restoration::set_head_state(
                &transaction,
                &id,
                RestorationMode::NativeFork,
                ResumeEligibility::Native,
                source_thread.as_deref(),
            )?;
            store::event(
                &transaction,
                "chat",
                "aside.native_fork",
                &id,
                &format!("Aside {label} will fork Codex thread {thread} on its first turn", thread = source_thread.as_deref().unwrap_or_default()),
            )?;
        }
        let carried = handoff::carry_brief_in_transaction(&transaction, &id, source_session_id)?;
        // The brief is carried either way: it is the fork's checkpoint
        // fallback if the native fork fails at start time, and the whole
        // context channel when no fork applies.
        if !native_fork {
            transaction.execute(
                "UPDATE sessions SET continuation_fidelity=?2 WHERE id=?1",
                params![id, if carried { "projected_at_boundary" } else { "native" }],
            )?;
        }
        crate::chat_defaults::inherit_session_settings(&transaction, source_session_id, &id)?;
        transaction.commit()?;
        Ok((id, carried, native_fork))
    }

    /// Move a session's conversation head. Publishes the state-changed
    /// refetch hint once the move is recorded.
    pub fn activate_session_entry(
        &self,
        session_id: &str,
        entry_id: &str,
    ) -> Result<SessionForestSnapshot, BridgeError> {
        let prepared = crate::repo_stamp::Prepared::for_session(&self.db, session_id)?;
        let (db, prepared) = prepared.lock_current(&self.db, session_id)?;
        let snapshot = activate_session_entry_with_repository_state(
            &db, session_id, entry_id, prepared.value().clone(),
        )?;
        self.events.publish(crate::events::CoreEvent::StateChanged);
        Ok(snapshot)
    }

    /// Fork a session's conversation branch at an entry into a new,
    /// independent session whose forest begins with the parent's history up
    /// to the fork point. The parent is never modified: no parent row, entry,
    /// or head is written. Publishes a state-changed refetch hint once the
    /// fork is recorded.
    pub fn fork_session(
        &self,
        session_id: &str,
        entry_id: &str,
        title: Option<&str>,
        harness: Option<&Harness>,
        model: Option<&str>,
        worktree_policy: &str,
    ) -> Result<(String, SessionForestSnapshot, String), BridgeError> {
        {
            let db = self.db.lock().unwrap();
            crate::harness_subagents::require_process_session(&db, session_id)?;
            crate::incognito::refuse_carry(&db, session_id)?;
        }
        // A "new" worktree is a git operation: prepare it before the database
        // lock so a slow repository never stalls every other session op, and
        // remove it if the durable fork fails so a retry starts clean.
        let worktree_path = if worktree_policy == "new" {
            let repo = self.session_repository_path(session_id)?.ok_or_else(|| {
                BridgeError::Invalid(
                    "The session has no repository to fork a worktree from".into(),
                )
            })?;
            let id_hint = short_id();
            let path = self.worktrees.join("forks").join(&id_hint);
            let branch = format!("bridge/fork/{id_hint}");
            git::validate_repo(&repo)?;
            git::create_worktree(&repo, &path, &branch)?;
            Some(ForkWorktree { path, branch, repo_root: repo })
        } else {
            None
        };
        let (db, current_state) = if let Some(worktree) = &worktree_path {
            let current_state = store::repository_state_for_path(&worktree.path);
            (self.db.lock().unwrap(), current_state)
        } else {
            let prepared = crate::repo_stamp::Prepared::for_session(&self.db, session_id)?;
            let (db, prepared) = prepared.lock_current(&self.db, session_id)?;
            (db, prepared.value().clone())
        };
        let fork_id = match fork_session_records(
            &db,
            session_id,
            entry_id,
            title,
            harness,
            model,
            worktree_policy,
            worktree_path.as_ref(),
        ) {
            Ok(id) => id,
            Err(error) => {
                drop(db);
                if let Some(worktree) = worktree_path {
                    let _ = git::remove_worktree(&worktree.repo_root, &worktree.path);
                }
                return Err(error);
            }
        };
        let snapshot = session_forest_snapshot_with_repository_state(&db, &fork_id, current_state)?;
        drop(db);
        self.events.publish(crate::events::CoreEvent::StateChanged);
        Ok((fork_id, snapshot, ContinuationFidelity::ProjectedAtBoundary.as_str().into()))
    }

    /// Resolve a session id, entry id, or `brio_…` alias into a typed
    /// descriptor for the composer chip. Never leaks existence.
    pub fn resolve_reference(
        &self,
        id: &str,
    ) -> Result<bridge_protocol::messages::ResolveReferenceResult, BridgeError> {
        let db = self.db.lock().unwrap();
        resolve_reference_records(&db, id)
    }

    /// The session's repository path, if any. Hosts resolve this under the
    /// lock, then compute the repository state outside it — Git may be slow
    /// on large repositories or during index contention.
    pub fn session_repository_path(
        &self,
        session_id: &str,
    ) -> Result<Option<PathBuf>, BridgeError> {
        let location = store::repository_location_for_session(&self.db.lock().unwrap(), session_id)?;
        Ok(location.and_then(|location| location.resolve()))
    }

    pub fn session_forest_snapshot_with_repository_state(
        &self,
        session_id: &str,
        repository_state: serde_json::Value,
    ) -> Result<SessionForestSnapshot, BridgeError> {
        self.session_forest_page_with_repository_state(
            session_id,
            repository_state,
            store::SNAPSHOT_ENTRY_WINDOW,
        )
    }

    /// The snapshot with at most `entry_limit` of the active branch's newest
    /// entries.
    pub fn session_forest_page_with_repository_state(
        &self,
        session_id: &str,
        repository_state: serde_json::Value,
        entry_limit: usize,
    ) -> Result<SessionForestSnapshot, BridgeError> {
        self.with_read(|db| session_forest_page_with_repository_state(db, session_id, repository_state, entry_limit))
    }

    /// The page of the chat just older than `before_entry_id`, on that
    /// entry's own branch. `limit` defaults to 400 and is clamped to 1..=1500.
    pub fn earlier_session_entries(
        &self,
        session_id: &str,
        before_entry_id: &str,
        limit: Option<u32>,
    ) -> Result<crate::model::EarlierSessionEntries, BridgeError> {
        let limit = limit.map_or(store::EARLIER_PAGE_DEFAULT_ENTRIES, |limit| limit as usize);
        let db = self.db.lock().unwrap();
        let page = store::session_entries_before(&db, session_id, before_entry_id, limit)?;
        Ok(crate::model::EarlierSessionEntries {
            entries: page.entries,
            has_more: page.has_more,
            trimmed_payloads: page.trimmed_payloads,
        })
    }

    /// One page of the chat's history, on a read connection, with no Git and
    /// no workspace rows: what a chat paints from first. See
    /// [`session_history_page`].
    pub fn session_history(
        &self,
        session_id: &str,
        cursor: Option<&str>,
        max_entries: Option<u32>,
        max_bytes: Option<u32>,
    ) -> Result<SessionHistoryPage, BridgeError> {
        let before = cursor.map(decode_history_cursor).transpose()?;
        self.with_read(|db| session_history_page(db, session_id, before.as_deref(), max_entries, max_bytes))
    }

    /// Resolve the orchestrator selection and workspace facts for a new
    /// session; validates isolation requirements when `isolated` is set.
    pub fn plan_workspace_session(
        &self,
        workspace_id: &str,
        isolated: bool,
    ) -> Result<WorkspaceSessionPlan, BridgeError> {
        self.plan_workspace_session_with_model(
            workspace_id, isolated, WorkspaceSessionKind::Orchestrator, None, None,
        )
    }

    pub fn plan_workspace_session_with_model(
        &self,
        workspace_id: &str,
        isolated: bool,
        kind: WorkspaceSessionKind,
        direct_harness: Option<&Harness>,
        direct_model: Option<&str>,
    ) -> Result<WorkspaceSessionPlan, BridgeError> {
        self.plan_workspace_session_with_options(
            workspace_id,
            isolated,
            kind,
            direct_harness,
            direct_model,
            false,
        )
    }

    pub fn plan_workspace_session_with_options(
        &self,
        workspace_id: &str,
        isolated: bool,
        kind: WorkspaceSessionKind,
        direct_harness: Option<&Harness>,
        direct_model: Option<&str>,
        auto_mode: bool,
    ) -> Result<WorkspaceSessionPlan, BridgeError> {
        let (selection, workspace_title, workspace_path, project_id) = {
            let db = self.db.lock().unwrap();
            crate::project_archive::refuse_if_archived(&db, workspace_id)?;
            let selection = match kind {
                WorkspaceSessionKind::Orchestrator => resolve_orchestrator_selection(&db, &self.adapter_registry)?,
                WorkspaceSessionKind::Direct => resolve_direct_selection(&self.adapter_registry, direct_harness, direct_model)?,
            };
            let (title, path, project_id): (String, Option<String>, Option<String>) = db
                .query_row(
                    "SELECT title,path,project_id FROM workspaces WHERE id=?1",
                    params![workspace_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
            (selection, title, path, project_id)
        };
        let worktree_source = if isolated {
            if project_id.is_none() {
                return Err(BridgeError::Invalid(
                    "Connect a Git repository before creating an isolated worktree".into(),
                ));
            }
            Some(
                workspace_path
                    .as_deref()
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        BridgeError::Invalid(
                            "Connect a Git repository before creating an isolated worktree".into(),
                        )
                    })?
                    .to_owned(),
            )
        } else {
            None
        };
        Ok(WorkspaceSessionPlan {
            workspace_id: workspace_id.to_owned(),
            session_id: Uuid::new_v4().to_string(),
            kind,
            selection,
            workspace_title,
            workspace_path,
            worktree_source,
            auto_mode,
        })
    }

    /// Persist the planned session (and its worktree evidence) in one
    /// transaction. A persistence failure removes the just-created worktree
    /// so a retry starts clean.
    pub fn persist_workspace_session(
        &self,
        plan: WorkspaceSessionPlan,
        worktree: Option<OrchestratorWorktree>,
    ) -> Result<BridgeState, BridgeError> {
        let cwd = worktree
            .as_ref()
            .map(|value| value.path.to_string_lossy().into_owned())
            .or_else(|| plan.workspace_path.clone())
            .unwrap_or_else(|| {
                self.chat_scratch_dir(&plan.session_id)
                    .to_string_lossy()
                    .to_string()
            });
        let (kind, label) = match plan.kind {
            WorkspaceSessionKind::Orchestrator => ("orchestrator", plan.selection.label.as_str()),
            WorkspaceSessionKind::Direct => ("direct", "Chat"),
        };
        let auto_run_state = plan.auto_mode.then_some(crate::auto_run::state_to_storage(
            crate::auto_run::AutoRunState::Planning,
        ));
        let persisted = (|| -> Result<BridgeState, BridgeError> {
            let db = self.db.lock().unwrap();
            let transaction = db.unchecked_transaction()?;
            transaction.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,requested_tier,effort,kind,cwd,depth,auto_mode,auto_run_state,auto_non_interactive) VALUES(?1,?2,?3,?4,'idle','estimated',?5,?6,?7,?8,?9,0,?10,?11,0)",
                params![plan.session_id, plan.workspace_id, plan.selection.adapter_id, label, plan.selection.model, plan.selection.tier.as_str(), plan.selection.effort.map(|effort| effort.as_str()), kind, cwd, if plan.auto_mode { 1 } else { 0 }, auto_run_state],
            )?;
            store::event(
                &transaction,
                "supervisor",
                "session.created",
                &plan.session_id,
                "New agent session",
            )?;
            if let Some(created) = &worktree {
                // The inventory kind follows the stored chat mode, while both
                // root chat checkouts use the same ownership lifecycle.
                crate::worktree_registry::register(
                    &transaction,
                    &crate::worktree_registry::NewWorktree {
                        kind: match plan.kind {
                            WorkspaceSessionKind::Orchestrator => crate::worktree_registry::KIND_ORCHESTRATOR,
                            WorkspaceSessionKind::Direct => crate::worktree_registry::KIND_DIRECT,
                        }.to_owned(),
                        repo_root: plan.workspace_path.clone().unwrap_or_default(),
                        path: created.path.to_string_lossy().to_string(),
                        branch: Some(created.branch.clone()),
                        owner_session_id: Some(plan.session_id.clone()),
                        owner_workspace_id: Some(plan.workspace_id.clone()),
                        base_commit: None,
                    },
                )?;
                store::event(
                    &transaction,
                    "worktree",
                    "session.worktree_created",
                    &plan.session_id,
                    &format!(
                        "Created isolated worktree {} on branch {}",
                        created.path.display(),
                        created.branch
                    ),
                )?;
            }
            let next = store::state(&transaction)?;
            transaction.commit()?;
            Ok(next)
        })();
        if persisted.is_err() {
            if let Some(created) = &worktree {
                let _ = git::remove_worktree(
                    Path::new(plan.workspace_path.as_deref().unwrap_or("")),
                    &created.path,
                );
            }
        }
        persisted
    }

    /// Validate a chat model switch, allowing provider defaults before discovery. Returns
    /// `None` when the chat already runs the requested harness/model.
    pub fn plan_chat_model_change(
        &self,
        session_id: &str,
        harness: &Harness,
        model: Option<&str>,
    ) -> Result<Option<ChatModelChange>, BridgeError> {
        self.plan_chat_selection_change(session_id, harness, model, AccountRequest::Keep)
    }

    /// [`Self::plan_chat_model_change`] with an account choice. A change of
    /// account alone is a change: it keeps the provider thread only when both
    /// accounts share a continuation key (T3 Code's continuation group), and
    /// otherwise hands over like a change of harness.
    pub fn plan_chat_selection_change(
        &self,
        session_id: &str,
        harness: &Harness,
        model: Option<&str>,
        account: AccountRequest<'_>,
    ) -> Result<Option<ChatModelChange>, BridgeError> {
        let adapter_id = store::harness_name(harness);
        if !agent_config::is_harness_enabled(&self.db.lock().unwrap(), &adapter_id) {
            return Err(BridgeError::Invalid(format!(
                "{} is disabled in Settings",
                harness.label()
            )));
        }
        let (kind, previous_harness, previous_model, provider_session_id, active_turn_id, parent_session_id, previous_account, head_mode, cwd): (
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        ) = self.db.lock().unwrap().query_row(
            "SELECT s.kind,s.harness,s.model,s.provider_session_id,s.active_turn_id,s.parent_session_id,s.account,h.restoration_mode,s.cwd FROM sessions s LEFT JOIN session_heads h ON h.session_id=s.id WHERE s.id=?1",
            params![session_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                ))
            },
        )?;
        if parent_session_id.is_some() || !matches!(kind.as_str(), "direct" | "orchestrator") {
            return Err(BridgeError::Invalid(
                "Only root chats and orchestrators can change models".into(),
            ));
        }
        if active_turn_id.is_some() {
            return Err(BridgeError::Invalid(
                "Wait for the current response before switching models".into(),
            ));
        }
        let descriptor = self
            .adapter_registry
            .launch_descriptor(&adapter_id)
            .ok_or_else(|| {
                BridgeError::Invalid(format!("No model adapter is registered for {adapter_id}"))
            })?;
        if !descriptor.available {
            return Err(BridgeError::Invalid(
                descriptor
                    .unavailable_reason
                    .unwrap_or_else(|| format!("{} is unavailable", descriptor.label)),
            ));
        }
        let default_tier = if kind == "orchestrator" {
            CapabilityTier::Standard
        } else {
            CapabilityTier::Fast
        };
        let selected = if let Some(requested) = model.filter(|value| !value.trim().is_empty()) {
            descriptor
                .models
                .iter()
                .find(|option| option.id.eq_ignore_ascii_case(requested.trim()))
                .cloned()
                .map(Some)
                .ok_or_else(|| {
                    BridgeError::Invalid(format!(
                        "{} does not offer model {requested}",
                        descriptor.label
                    ))
                })?
        } else if descriptor.models.is_empty() || crate::cloud_pack::is_carried(&self.db.lock().unwrap()) {
            // The first user-owned session may be what publishes the catalog,
            // and a cloud chat without a model runs on the one its sign-in names.
            None
        } else {
            descriptor
                .models
                .iter()
                .find(|option| Some(&option.id) == descriptor.default_model.as_ref())
                .or_else(|| descriptor.models.iter().find(|option| option.tier == default_tier && option.default_for_tier))
                .or_else(|| {
                    descriptor
                        .models
                        .iter()
                        .find(|option| option.tier == default_tier)
                })
                .cloned()
                .map(Some)
                .ok_or_else(|| {
                    BridgeError::Invalid(format!(
                        "{} has no {} model",
                        descriptor.label,
                        default_tier.as_str()
                    ))
                })?
        };
        if let Some(selected) = &selected {
            if !selected.available || !selected.compatible {
                return Err(BridgeError::Invalid(format!("{} is not available for this session", selected.label)));
            }
        }
        let account = match account {
            AccountRequest::Keep if previous_harness == adapter_id => previous_account.clone(),
            AccountRequest::Keep => None,
            AccountRequest::Choose(id) => crate::provider_accounts::normalize_choice(&adapter_id, Some(id)),
        };
        let env_label = (!crate::provider_accounts::supports_accounts(&adapter_id))
            .then(|| self.adapter_registry.env_var_account_driver(&adapter_id).map(|(label, _, _)| label))
            .flatten();
        let lookup_account = |db: &rusqlite::Connection, id: &str| match &env_label {
            Some(label) => agent_config::account_with_env_var(db, &adapter_id, label, id),
            None => agent_config::account(db, &adapter_id, id),
        };
        let account_record = {
            let db = self.db.lock().unwrap();
            account.as_deref().map(|id| lookup_account(&db, id)).transpose()?
        };
        if previous_harness == adapter_id
            && previous_model.as_deref() == selected.as_ref().map(|model| model.id.as_str())
            && previous_account == account
        {
            return Ok(None);
        }
        // Two accounts continue one provider thread only when they read it from
        // the same home. One that was removed from Settings shares nothing.
        let host = crate::provider_accounts::HostHomes::from_env();
        let previous_record = if previous_harness == adapter_id {
            let db = self.db.lock().unwrap();
            previous_account
                .as_deref()
                .map(|id| lookup_account(&db, id))
                .transpose()
                .ok()
        } else {
            None
        };
        let same_home = previous_account == account || {
            let key = |record: Option<&crate::provider_accounts::ProviderAccount>| {
                crate::provider_accounts::continuation_key(&adapter_id, record, &host)
            };
            previous_record.as_ref().is_some_and(|previous| {
                key(previous.as_ref()).is_some_and(|prev| Some(prev) == key(account_record.as_ref()))
            })
        };
        // Native continuation is an eligibility check, not a harness
        // comparison: `start_chat` gates `RestorationPlan::Native` on the
        // adapter's resume support and a stored thread id, so the switch must
        // apply the same gate before skipping the summary and claiming the
        // conversation continues. Anything else takes the handover path.
        let native_continuation = previous_harness == adapter_id
            && same_home
            && self.adapter_registry.supports_native_resume(adapter_id.as_ref())
            && provider_session_id.is_some();
        let pending_fork = head_mode.as_deref() == Some(RestorationMode::NativeFork.as_str());
        // An account change on the same app, between homes: the thread moves
        // with the chat when its transcript is a file the old home still has.
        // A removed old account shares nothing, so it carries nothing.
        let carry = (previous_harness == adapter_id
            && !same_home
            && !pending_fork
            && self.adapter_registry.supports_native_resume(adapter_id.as_ref())
            && self.adapter_registry.supports_cross_account_continuation(adapter_id.as_ref()))
        .then_some(())
        .and(provider_session_id.as_deref())
        .zip(previous_record.as_ref())
        .and_then(|(thread, previous)| {
            let from = crate::thread_carry::home(&adapter_id, previous.as_ref(), &host)?;
            let to = crate::thread_carry::home(&adapter_id, account_record.as_ref(), &host)?;
            crate::thread_carry::locate(&adapter_id, thread, &from, &to, cwd.as_deref())
        })
        .map(|carry| PlannedCarry { carry, copied: false });
        // A switch that leaves the current thread remembers it, and one that
        // reaches an app and account this chat already ran on goes back to
        // that thread. An unstarted aside's stored id is its source's thread,
        // so it neither leaves nor finds one.
        let (leaving, returning_to) = if native_continuation || pending_fork {
            (None, None)
        } else {
            let db = self.try_db()?;
            let leaving = provider_session_id.as_deref().and_then(|thread| {
                crate::provider_threads::continuation_key(&db, &previous_harness, previous_account.as_deref())
                    .map(|continuation_key| RememberedThread {
                        continuation_key,
                        provider_session_id: thread.to_owned(),
                    })
            });
            let returning_to = self
                .adapter_registry
                .supports_native_resume(adapter_id.as_ref())
                .then(|| crate::provider_threads::continuation_key(&db, &adapter_id, account.as_deref()))
                .flatten()
                .and_then(|continuation_key| {
                    let thread = crate::provider_threads::find(&db, session_id, &continuation_key).ok()??;
                    (Some(thread.provider_session_id.as_str()) != provider_session_id.as_deref()).then_some(
                        RememberedThread {
                            continuation_key,
                            provider_session_id: thread.provider_session_id,
                        },
                    )
                });
            (leaving, returning_to)
        };
        Ok(Some(ChatModelChange {
            session_id: session_id.to_owned(),
            adapter_id: adapter_id.into_owned(),
            kind,
            previous_harness,
            previous_model,
            tier: selected.as_ref().map_or(default_tier, |model| model.tier),
            selected,
            native_continuation,
            previous_account,
            account,
            pending_fork,
            leaving,
            returning_to,
            carry,
            carry_failure: None,
        }))
    }

    /// Remove and stop a session's live adapter runtime, if any. Blocking —
    /// hosts place this on their blocking pool.
    pub fn stop_session_adapter(&self, session_id: &str, reason: adapters::ShutdownReason) {
        self.deactivate_reader_launch(session_id);
        let runtime = { self.adapters.lock().unwrap().remove(session_id) };
        if let Some(mut runtime) = runtime {
            runtime.stop(reason);
            // The reader no longer counts as current, so its exit will not
            // close the subagents and background tasks that died with it.
            let closed = match self.try_db() {
                Ok(db) => crate::harness_subagents::close_with_process(&db, session_id),
                Err(error) => {
                    eprintln!("[sessions] cleanup for {session_id}: {error}");
                    Vec::new()
                }
            };
            for event in closed {
                self.events.publish(crate::events::CoreEvent::Agent(event));
            }
        }
        // A model switch's outgoing runtime lives outside the adapter map while
        // it summarises; stopping the session must not leave it running.
        crate::switch_summary::stop_for_session(self, session_id, reason);
    }

    /// Stop an adapter for a clean host exit and durably retire its process
    /// claim. A reader whose runtime has been removed skips its usual exit
    /// cleanup, so the host must finish it here; otherwise an idle, completed
    /// turn is misreported as an orphan failure at the next launch.
    pub fn shutdown_session_adapter(&self, session_id: &str) -> Result<(), BridgeError> {
        let _lifecycle = self.claim_session_lifecycle(session_id, "app shutdown")?;
        self.deactivate_reader_launch(session_id);
        // A model switch can leave only an outgoing summary, with no attached
        // runtime or durable process claim. Cancel and stop it before any early
        // return, while retaining its launch identity until the reader exits.
        let had_detached_summary = crate::switch_summary::is_detached(self, session_id);
        crate::switch_summary::stop_for_session(
            self,
            session_id,
            adapters::ShutdownReason::AppShutdown,
        );
        let runtime = self.adapters.lock().unwrap().remove(session_id);
        // Its agent works on without this computer, so the chat stays as it is
        // for the next start to follow (`crate::cloud_chat`).
        if crate::cloud_chat::is_cloud(&self.db.lock().unwrap(), session_id)? {
            self.deactivate_reader_launch(session_id);
            return Ok(());
        }
        // Provider shutdown can block and its reader may need the adapter map.
        // Hold neither the map nor the database while waiting for the process.
        if let Some(mut runtime) = runtime {
            runtime.stop(adapters::ShutdownReason::AppShutdown);
        } else {
            // A reader removes its runtime before retiring the durable claim.
            // Let that exit cleanup finish if its process is still alive; if
            // the process has already exited, the host can settle the claim.
            // Never discard ownership of a process still known to be running.
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
            loop {
                let claim: Option<(u32, Option<String>)> = self.db.lock().unwrap().query_row(
                    "SELECT adapter_pid,adapter_process_identity FROM sessions WHERE id=?1 AND adapter_pid IS NOT NULL",
                    params![session_id], |row| Ok((row.get(0)?, row.get(1)?)),
                ).optional()?;
                let Some((pid, expected_identity)) = claim else {
                    if had_detached_summary {
                        break;
                    }
                    return Ok(());
                };
                let live_identity = adapters::process_identity(pid);
                if live_identity.is_none() || (expected_identity.is_some() && live_identity != expected_identity) {
                    break;
                }
                if std::time::Instant::now() >= deadline {
                    return Err(BridgeError::Adapter(format!(
                        "provider {pid} still has a live process claim after its runtime exited"
                    )));
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }

        let db = self.db.lock().unwrap();
        let transaction = db.unchecked_transaction()?;
        let (previous_status, active_turn): (String, bool) = transaction.query_row(
            "SELECT status,active_turn_id IS NOT NULL FROM sessions WHERE id=?1",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let status = match previous_status.as_str() {
            "completed" | "cancelled" | "failed" | "stopped" => previous_status.as_str(),
            _ => "stopped",
        };
        session_supervisor::SessionSupervisor::clear_adapter_process_in_transaction(&transaction, session_id)?;
        // A chat this exit stops mid-turn was cut off as surely as by a crash,
        // and the next open will not find it working to mark: mark it here.
        let cut_off = crate::session_interruption::turn_was_open(&previous_status);
        transaction.execute(
            "UPDATE sessions SET status=?2,active_turn_id=NULL,
             ended_at=CASE WHEN status=?2 THEN ended_at ELSE ?3 END,
             stop_reason=CASE WHEN ?4 THEN ?5 ELSE stop_reason END WHERE id=?1",
            params![
                session_id,
                status,
                chrono::Utc::now().to_rfc3339(),
                cut_off,
                crate::session_interruption::ServedStopReason::Interrupted.as_str(),
            ],
        )?;
        session_forest::append_in_transaction(
            &transaction,
            session_id,
            session_forest::EntryKind::SessionStatus,
            serde_json::json!({
                "status": status,
                "reason": adapters::ShutdownReason::AppShutdown.as_str(),
                "interrupted": active_turn,
            }),
        ).map_err(|error| BridgeError::Invalid(error.to_string()))?;
        store::event(
            &transaction,
            "adapter",
            "session.shutdown",
            session_id,
            adapters::ShutdownReason::AppShutdown.as_str(),
        )?;
        // Worker lifecycle/result recovery remains separate: shutting down an
        // unfinished worker must never manufacture a successful result.
        session_supervisor::SessionSupervisor::reconcile_workspace_statuses(&transaction)?;
        transaction.commit()?;
        self.events.publish(crate::events::CoreEvent::StateChanged);
        Ok(())
    }

    /// Replay durable session events with a sequence greater than the
    /// cursor. This is the recovery path of the notify-then-replay contract:
    /// after a disconnect or a lagged live channel, a client calls this with
    /// its last seen cursor and receives the missed durable history with no
    /// gaps and no duplicates. Transient frames are never replayed.
    pub fn replay_session_events(
        &self,
        session_id: &str,
        after_sequence: i64,
        limit: Option<u32>,
        tail: Option<bool>,
    ) -> Result<Vec<AgentEvent>, BridgeError> {
        if after_sequence < 0 {
            return Err(BridgeError::Invalid(
                "afterSequence must be non-negative".into(),
            ));
        }
        if tail == Some(true) && after_sequence != 0 {
            return Err(BridgeError::Invalid(
                "tail replay requires afterSequence=0".into(),
            ));
        }
        let limit = limit.unwrap_or(bridge_protocol::messages::DEFAULT_REPLAY_EVENT_LIMIT);
        if !(1..=bridge_protocol::messages::MAX_REPLAY_EVENT_LIMIT).contains(&limit) {
            return Err(BridgeError::Invalid(format!(
                "limit must be between 1 and {}",
                bridge_protocol::messages::MAX_REPLAY_EVENT_LIMIT
            )));
        }
        self.with_read(|db| {
            if tail == Some(true) {
                store::session_events_tail(db, session_id, limit)
            } else {
                store::session_events_after(db, session_id, after_sequence, limit)
            }
        })
    }

    /// The change token for one session's forest: a handful of indexed
    /// lookups on a read connection, so every open chat can poll it without
    /// queueing behind the writer.
    pub fn session_forest_digest(&self, session_id: &str) -> Result<String, BridgeError> {
        self.with_read(|db| session_forest_digest(db, session_id))
    }

    /// Both halves of the forest digest: the full session+workspace token and
    /// the session-only history token.
    pub fn session_forest_digest_parts(
        &self,
        session_id: &str,
    ) -> Result<SessionForestDigestParts, BridgeError> {
        self.with_read(|db| session_forest_digest_parts(db, session_id))
    }

    /// The bounded, source-labelled context breakdown for one session. Live
    /// adapter observations are gathered under the adapter lock, then merged
    /// with store-derived sources without holding the store lock.
    pub fn context_breakdown(
        &self,
        session_id: &str,
    ) -> Result<bridge_protocol::messages::ContextBreakdownResult, BridgeError> {
        let inventories = self.session_context_inventories(session_id);
        let db = self.db.lock().unwrap();
        crate::context_breakdown::context_breakdown(&db, session_id, &inventories)
    }

    /// Live context windows for a chat and its agents.
    pub fn context_windows(
        &self,
        session_id: &str,
    ) -> Result<bridge_protocol::messages::ContextWindowsResult, BridgeError> {
        let db = self.db.lock().unwrap();
        crate::context_windows::context_windows(&db, session_id)
    }

    /// The cheap half of breakdown polling; same inputs as
    /// [`BridgeCore::context_breakdown`], including the live observations —
    /// the digest reads this session's own inventories so a turn elsewhere
    /// never invalidates it.
    pub fn context_breakdown_digest(
        &self,
        session_id: &str,
    ) -> Result<bridge_protocol::messages::ContextBreakdownDigestResult, BridgeError> {
        let inventories = self.session_context_inventories(session_id);
        let db = self.db.lock().unwrap();
        crate::context_breakdown::context_breakdown_digest_result(
            &db,
            session_id,
            &inventories,
        )
    }

    /// One session's live adapter observations, read under the adapter lock
    /// and released before any store work.
    fn session_context_inventories(
        &self,
        session_id: &str,
    ) -> Vec<crate::context_inventory::AdapterContextInventory> {
        let adapters = self.adapters.lock().unwrap();
        adapters
            .get(session_id)
            .map(|runtime| runtime.context_inventory())
            .unwrap_or_default()
    }

    /// Interrupt the session's active turn on its live adapter runtime.
    pub fn interrupt_turn(&self, session_id: &str) -> Result<(), BridgeError> {
        let adapters = self.adapters.lock().unwrap();
        let runtime = adapters.get(session_id).ok_or_else(|| {
            BridgeError::Invalid("Structured adapter session is not running".into())
        })?;
        runtime.interrupt()
    }

    /// Validate and begin a manual compaction, returning the checkpoint
    /// prompt. Delivering that prompt as an internal turn is still shell
    /// machinery until the live-turn slice lands.
    pub fn begin_manual_compaction(&self, session_id: &str) -> Result<String, BridgeError> {
        let db = self.db.lock().unwrap();
        crate::harness_subagents::require_process_session(&db, session_id)?;
        let status: String = db.query_row(
            "SELECT status FROM sessions WHERE id=?1",
            params![session_id],
            |row| row.get(0),
        )?;
        if matches!(status.as_str(), "working" | "waiting" | "checkpointing") {
            return Err(BridgeError::Invalid(
                "Compaction waits until the active tool, approval, or turn finishes".into(),
            ));
        }
        let branch = session_forest::SessionForest::new(&db)
            .active_branch(session_id)
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        let meaningful = branch.iter().any(|entry| {
            compaction_controller::CONVERSATION_KINDS.contains(&entry.kind.as_str())
        });
        compaction_controller::decide(&compaction_controller::TriggerState {
            reason: compaction_controller::CompactionReason::Manual,
            context_percent: None,
            projected_tokens_with_reserve: None,
            context_window_tokens: None,
            has_valid_typed_result: false,
            one_shot_worker: false,
            tool_call_active: false,
            approval_active: false,
            has_meaningful_new_work: meaningful,
            wall_clock_only: false,
        })
        .map_err(|reason| BridgeError::Invalid(format!("Compaction suppressed: {reason:?}")))?;
        let tokens = compaction_controller::active_token_estimate(&db, session_id)?;
        match compaction_controller::CompactionController::begin(
            &db,
            session_id,
            compaction_controller::CompactionReason::Manual,
            tokens,
        )? {
            compaction_controller::CompactionStart::Ready(prompt) => Ok(prompt),
            compaction_controller::CompactionStart::AlreadyPending => Err(BridgeError::Invalid(
                "Compaction is already pending".into(),
            )),
            // Reporting this as "already pending" sent the user looking for a
            // checkpoint that was never requested.
            compaction_controller::CompactionStart::ProviderLimited { harness, until } => {
                Err(BridgeError::Invalid(format!(
                    "{harness} is out of quota until {until}. Compaction needs a provider turn, so it cannot run until then; your conversation history is intact."
                )))
            }
        }
    }

    /// Ask the outgoing provider to summarise the conversation before a model
    /// switch tears it down. The request rides the existing validated
    /// compaction pipeline: `compaction.requested` entry, one internal turn,
    /// typed parse/validate with a single repair retry. Only a hot, idle chat
    /// with meaningful history *and* enough of it to be worth compressing can be
    /// asked; anything else — cold process, active turn, in-flight compaction,
    /// empty conversation, or a branch under
    /// [`SWITCH_SUMMARY_MIN_TOKENS`] — returns `None` and the switch falls back
    /// to the mechanical projection, which loses nothing at that size.
    pub fn plan_switch_summary(
        &self,
        session_id: &str,
    ) -> Result<Option<SwitchSummaryRequest>, BridgeError> {
        if self.adapters.lock().unwrap().get(session_id).is_none() {
            return Ok(None);
        }
        let db = self.db.lock().unwrap();
        let status: String = db.query_row(
            "SELECT status FROM sessions WHERE id=?1",
            params![session_id],
            |row| row.get(0),
        )?;
        if matches!(status.as_str(), "working" | "waiting" | "checkpointing") {
            return Ok(None);
        }
        let branch = session_forest::SessionForest::new(&db)
            .active_branch(session_id)
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        let meaningful = branch.iter().any(|entry| {
            compaction_controller::CONVERSATION_KINDS.contains(&entry.kind.as_str())
        });
        if !meaningful {
            return Ok(None);
        }
        // Never disturb an in-flight compaction; its outcome is already owned.
        if compaction_controller::CompactionController::pending(&db, session_id)?.is_some() {
            return Ok(None);
        }
        // The floor reads the *conversation* estimate, not the full branch: a
        // fresh chat's compiled prompt alone measures thousands of tokens, and
        // a greeting was clearing the floor on the strength of context it did
        // not write. The checkpoint request below still records the full
        // estimate, because `tokensBefore` describes context pressure, not
        // conversation size. A floor under the "meaningful work" gate above,
        // not a replacement for it.
        if compaction_controller::conversation_token_estimate(&db, session_id)?
            < SWITCH_SUMMARY_MIN_TOKENS
        {
            return Ok(None);
        }
        let tokens =
            compaction_controller::active_token_estimate(&db, session_id)?;
        // Background: the request is answered by the outgoing runtime *after*
        // the switch commits, on a reader that shares this session id with the
        // incoming model, so the live reader must never treat it as its own.
        let Some(prompt) = compaction_controller::CompactionController::begin_background(
            &db,
            session_id,
            compaction_controller::CompactionReason::BeforeDowngrade,
            tokens,
        )?
        .prompt()
        else {
            return Ok(None);
        };
        // The request's own sequence scopes outcome reads to THIS request, so
        // a terminal from an older checkpoint is never mistaken for its answer.
        let after_sequence: i64 = db.query_row(
            "SELECT COALESCE(MAX(sequence),0) FROM session_entries WHERE session_id=?1 AND kind='compaction.requested'",
            params![session_id],
            |row| row.get(0),
        )?;
        Ok(Some(SwitchSummaryRequest {
            session_id: session_id.to_owned(),
            prompt,
            after_sequence,
        }))
    }

    /// Cancel an outstanding summary request so normal replies are never
    /// misparsed as checkpoint output. This is the timeout path's cleanup and
    /// the delivery-failure path's cleanup.
    pub fn cancel_switch_summary(
        &self,
        session_id: &str,
        reason: &str,
        attempt: u8,
    ) -> Result<(), BridgeError> {
        compaction_controller::CompactionController::record_failure(
            &self.db.lock().unwrap(),
            session_id,
            reason,
            attempt,
        )
    }

    /// Read what became of a summary request without blocking. Terminal
    /// entries are scoped to sequences after this request's own
    /// `compaction.requested` row, so the verdict always describes *this*
    /// request — never a previous checkpoint's leftover.
    pub fn switch_summary_outcome(
        &self,
        request: &SwitchSummaryRequest,
    ) -> Result<SwitchSummaryOutcome, BridgeError> {
        let db = self.db.lock().unwrap();
        if compaction_controller::CompactionController::pending(&db, &request.session_id)?.is_some()
        {
            return Ok(SwitchSummaryOutcome::Pending);
        }
        let kind: Option<String> = db
            .query_row(
                "SELECT kind FROM session_entries WHERE session_id=?1 AND sequence > ?2 AND kind IN ('compaction','compaction.failed','checkpoint') ORDER BY sequence DESC LIMIT 1",
                params![request.session_id, request.after_sequence],
                |row| row.get(0),
            )
            .optional()?;
        match kind.as_deref() {
            // A switch summary lands as a lone `checkpoint`. A `compaction` here
            // is a boundary some other request committed after this one (or an
            // entry written before switch summaries stopped moving the boundary);
            // either way the request was answered.
            Some("compaction") | Some("checkpoint") => Ok(SwitchSummaryOutcome::Summarised),
            _ => Ok(SwitchSummaryOutcome::Failed),
        }
    }

    /// Wait for a torn-down session's turn bookkeeping to settle, clearing it
    /// if the dead reader never will. The switch's own summary turn writes
    /// `active_turn_id` asynchronously when the provider acknowledges the
    /// turn; once the adapter is stopped, `turn.completed` can never arrive,
    /// and the reader's exit sweep races the commit. Left alone, that residue
    /// trips the commit's `active_turn_id IS NULL` revision check and the
    /// switch fails against its own machinery.
    ///
    /// Only a session with **no live runtime** is ever touched: with the
    /// process alive a turn may still finish on its own, and the commit guard
    /// keeps its full pessimism. With the process dead, any recorded turn is
    /// unfinishable by construction, so clearing it restores the idle row the
    /// plan verified.
    pub fn settle_adapterless_turn_state(
        &self,
        session_id: &str,
        budget: std::time::Duration,
    ) -> Result<(), BridgeError> {
        let deadline = std::time::Instant::now() + budget;
        loop {
            let active: Option<String> = self.db.lock().unwrap().query_row(
                "SELECT active_turn_id FROM sessions WHERE id=?1",
                params![session_id],
                |row| row.get(0),
            )?;
            if active.is_none() {
                return Ok(());
            }
            if self.adapters.lock().unwrap().contains_key(session_id) {
                return Ok(());
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        self.db.lock().unwrap().execute(
            "UPDATE sessions SET active_turn_id=NULL WHERE id=?1",
            params![session_id],
        )?;
        Ok(())
    }

    /// Publish one provider's subscription usage tick to the ambient meter.
    pub fn publish_account_usage(&self, provider: &str, rate_limits: serde_json::Value) {
        self.events.publish(crate::events::CoreEvent::AccountUsage {
            provider: provider.to_owned(),
            rate_limits,
        });
    }

    /// Ask one live Codex session for account-wide rate limits; the reply
    /// arrives asynchronously on its event stream.
    ///
    /// Returns whether a live session was asked. When none was, the caller
    /// falls back to Codex's own on-disk record, because "no chat is open" is
    /// not the same as "no limits exist".
    pub fn request_codex_usage(&self) -> Result<bool, BridgeError> {
        // Every session row is walked; never under the writer's lock.
        let codex_sessions: Vec<String> = self.with_read(|db| -> Result<_, BridgeError> {
            let mut statement =
                db.prepare("SELECT id FROM sessions WHERE harness='codex' AND ended_at IS NULL")?;
            let ids = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .filter_map(Result::ok)
                .collect::<Vec<_>>();
            Ok(ids)
        })?;
        let adapters = self.adapters.lock().unwrap();
        for session_id in codex_sessions {
            if let Some(runtime) = adapters.get(&session_id) {
                // Reaching a registered runtime is not the same as it
                // answering: a session whose request writer has closed rejects
                // here. Reporting that as asked would suppress the disk
                // fallback in exactly the case that needs it, so only a
                // successful request counts, and anything else tries the next
                // session before falling through.
                if runtime.read_usage().is_ok() {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Publish Codex's rate limits from its rollout history, off-thread. Used
    /// when no live session can be asked: the numbers are account-wide, so the
    /// last ones Codex wrote are still the current ones until they reset.
    fn spawn_codex_usage_from_disk(&self) {
        let events = self.events.clone();
        std::thread::spawn(move || {
            let sessions_dir = crate::usage_import::SourceEnv::from_process().codex_sessions_dir();
            publish_codex_usage_from_disk(&events, &sessions_dir, chrono::Utc::now().timestamp());
        });
    }

    /// Refresh subscription usage for every provider, independent of which
    /// session is on screen. Claude is queried out-of-band via its headless
    /// `/usage` command; Codex is asked on a live session and answers on its
    /// event stream. Both results ride the `account-usage` channel.
    pub fn refresh_account_usage(&self) -> Result<(), BridgeError> {
        // Claude: a global, read-only account query — no running session
        // required. The probe shells out and can be slow; it runs on its own
        // thread and publishes when it returns. A request that arrives during
        // a check is answered by that check.
        if let Some(check) = binary::resolve("claude").and_then(|_| claude_adapter::begin_usage_check()) {
            let events = self.events.clone();
            std::thread::spawn(move || {
                let _check = check;
                let cwd = std::env::temp_dir();
                let cwd = cwd.to_string_lossy();
                if let Some(data) = claude_adapter::read_usage_snapshot(cwd.as_ref()) {
                    if let Some(rate_limits) = data.get("rateLimits") {
                        events.publish(crate::events::CoreEvent::AccountUsage {
                            provider: "claude".into(),
                            rate_limits: rate_limits.clone(),
                        });
                    }
                }
            });
        }
        // Codex: rate limits are account-wide, so a single running session
        // answers for the whole account. With no session running, read the
        // same numbers from Codex's rollouts rather than showing nothing —
        // waiting for the user to open a chat before admitting a limit exists
        // is what made the meter look broken on a cold start.
        if !self.request_codex_usage()? {
            self.spawn_codex_usage_from_disk();
        }
        Ok(())
    }

    /// Apply a planned model change: clear the tracked provider process,
    /// persist the selection, reset restoration state, record both audit
    /// events, and publish the durable agent event. Also returns it.
    pub fn commit_chat_model_change(
        &self,
        change: ChatModelChange,
    ) -> Result<AgentEvent, BridgeError> {
        let mut change = change;
        // A carry whose copy never ran has no transcript in the new home to
        // resume: it takes the handover like any other account change.
        if change.carry.as_ref().is_some_and(|planned| !planned.copied) {
            change.carry = None;
            change.carry_failure = Some("the transcript was not copied before the switch committed".into());
        }
        let thread_carried = change.carried();
        let session_id = change.session_id.as_str();
        let db = self.db.lock().unwrap();
        let transaction = db.unchecked_transaction()?;
        session_supervisor::SessionSupervisor::clear_adapter_process_in_transaction(&transaction, session_id)?;
        if let Some(reason) = &change.carry_failure {
            store::event(&transaction, "restoration", "session.thread_carry_failed", session_id, reason)?;
        }
        // A carried thread is not left: it continues under the new account.
        if let Some(leaving) = change.leaving.as_ref().filter(|_| !thread_carried) {
            crate::provider_threads::record_left(
                &transaction,
                session_id,
                &change.previous_harness,
                change.previous_account.as_deref(),
                &leaving.continuation_key,
                &leaving.provider_session_id,
            )?;
        }
        if persist_chat_model_selection(
            &transaction,
            session_id,
            &change.adapter_id,
            change.selected_model(),
            change.tier,
            (&change.previous_harness, change.previous_model.as_deref()),
            change.native_continuation || thread_carried,
            change
                .returning_to
                .as_ref()
                .filter(|_| !thread_carried)
                .map(|thread| thread.provider_session_id.as_str()),
        )? != 1
        {
            return Err(BridgeError::Invalid(
                "The chat could not be updated because it changed while the switch was in flight"
                    .into(),
            ));
        }
        transaction.execute(
            "UPDATE sessions SET account=?2 WHERE id=?1",
            params![session_id, change.account],
        )?;
        let resumes_natively = change.resumes_natively();
        // What the returned thread missed while the chat ran elsewhere: owed
        // once, beside the next message, by its first native start.
        let mut returned_entries = None;
        if thread_carried {
            // The same thread, now under the new account's home: the next turn
            // resumes it. `set_head_state` coalesces the `None`, which keeps
            // the id.
            restoration::set_head_state(
                &transaction,
                session_id,
                RestorationMode::Native,
                ResumeEligibility::Native,
                None,
            )?;
        } else if let Some(thread) = &change.returning_to {
            let left_at = crate::provider_threads::find(&transaction, session_id, &thread.continuation_key)?
                .map_or(0, |found| found.left_at_sequence);
            crate::provider_threads::mark_returned(&transaction, session_id, &thread.continuation_key)?;
            // The head names the returned thread outright: `set_head_state`
            // would otherwise coalesce onto whatever id the head held.
            restoration::set_head_state(
                &transaction,
                session_id,
                RestorationMode::Native,
                ResumeEligibility::Native,
                Some(&thread.provider_session_id),
            )?;
            returned_entries = Some(crate::provider_threads::entries_since(&transaction, session_id, left_at)?);
        } else if resumes_natively {
            // The stored thread is still this agent's own, so the next turn
            // resumes it under the new model. `set_head_state` coalesces a
            // `None` id, which is what keeps the identity here. An unstarted
            // aside's id is its source's thread: it keeps the instruction to
            // fork it, never to resume it.
            restoration::set_head_state(
                &transaction,
                session_id,
                if change.pending_fork { RestorationMode::NativeFork } else { RestorationMode::Native },
                ResumeEligibility::Native,
                None,
            )?;
        } else {
            // A different agent cannot resume this thread, and leaving the id
            // on the head surfaced a dead thread in the forest snapshot long
            // after `sessions.provider_session_id` was cleared.
            restoration::clear_head_state_for_new_provider(
                &transaction,
                session_id,
                RestorationMode::Fresh,
                ResumeEligibility::Fresh,
            )?;
        }
        // Say what the next provider will actually inherit. The projection is
        // read before any switch bookkeeping appends, so it describes exactly
        // what start_chat's cold path will inject. A natively resumed change
        // inherits everything through the provider thread, so there is nothing
        // to project and nothing to claim.
        let carried = (!resumes_natively)
            .then(|| carried_context(&transaction, session_id))
            .flatten();
        let subject = if change.kind == "orchestrator" {
            "Orchestrator"
        } else {
            "Chat"
        };
        let detail = if thread_carried {
            format!(
                "{subject} model changed from {} to {}. The conversation continues on the same {} session, carried to the new account.",
                change.previous_model.as_deref().unwrap_or("automatic"),
                change.selected_model().unwrap_or("default"),
                change.adapter_id,
            )
        } else if let Some(added) = returned_entries {
            let since = match added {
                0 => "nothing was said since then".to_owned(),
                1 => "1 message since then is added".to_owned(),
                count => format!("{count} messages since then are added"),
            };
            format!(
                "{subject} runtime changed from {}/{} to {}/{}. The conversation goes back to its earlier {} session; {since}.",
                change.previous_harness,
                change.previous_model.as_deref().unwrap_or("automatic"),
                change.adapter_id,
                change.selected_model().unwrap_or("default"),
                change.adapter_id,
            )
        } else if resumes_natively && change.pending_fork {
            format!(
                "{subject} model changed from {} to {}. The first message still branches from the source conversation.",
                change.previous_model.as_deref().unwrap_or("automatic"),
                change.selected_model().unwrap_or("default"),
            )
        } else if resumes_natively {
            format!(
                "{subject} model changed from {} to {}. The conversation continues on the same {} session.",
                change.previous_model.as_deref().unwrap_or("automatic"),
                change.selected_model().unwrap_or("default"),
                change.adapter_id,
            )
        } else {
            let mut carry_note = carried
                .as_ref()
                .map(CarriedContext::describe)
                .unwrap_or_else(|| "no context carried (summary unavailable)".to_owned());
            // `is_detached` asks for a *live* summary: a retired entry (its
            // runtime already stopped, only its reader still draining) is no
            // longer preparing anything and must not be claimed as such.
            if crate::switch_summary::is_detached(self, session_id) {
                // A background summary from the outgoing model is on its way; the
                // mechanical projection above is what the new model inherits now.
                carry_note.push_str("; a handoff summary from the previous model is being prepared in the background");
            }
            format!(
                "{subject} runtime changed from {}/{} to {}/{}. The next message starts a fresh provider session; {}.",
                change.previous_harness,
                change.previous_model.as_deref().unwrap_or("automatic"),
                change.adapter_id,
                change.selected_model().unwrap_or("default"),
                carry_note,
            )
        };
        let detail = if change.previous_account == change.account {
            detail
        } else {
            let name = |account: &Option<String>| account.clone().unwrap_or_else(|| "your own login".into());
            format!(
                "{detail} Account changed from {} to {}.",
                name(&change.previous_account),
                name(&change.account),
            )
        };
        store::event(
            &transaction,
            "chat",
            "session.model_changed",
            session_id,
            &detail,
        )?;
        let event = store::session_event_in_transaction(
            &transaction,
            session_id,
            &agent::NormalizedEvent {
                kind: "session.model_changed".into(),
                item_id: Some(format!("model-change-{}", Uuid::new_v4())),
                role: Some("system".into()),
                status: Some("ready".into()),
                title: Some(format!("{subject} model changed")),
                text: Some(detail),
                data: {
                    let mut obj = serde_json::json!({
                        "previousHarness": change.previous_harness,
                        "previousModel": change.previous_model,
                        "harness": change.adapter_id,
                        "model": change.selected_model(),
                        "modelLabel": change.selected.as_ref().map(|model| model.label.as_str()).unwrap_or("Provider default"),
                        "tier": change.tier,
                        // The milestone marker every model change carries, and
                        // the separate claim about whether the provider session
                        // survived it. They used to be the same field, so making
                        // the claim truthful would have hidden the row.
                        "modelChanged": true,
                        "freshProviderSession": !resumes_natively,
                        // Back on a thread this chat ran earlier on that app.
                        "returnedToThread": returned_entries.is_some(),
                        // The same thread, moved to the new account's home.
                        "carriedThread": thread_carried,
                        // Catalog window sizes, so the divider can say how
                        // much room the incoming model has.
                        "previousWindowTokens": crate::model_catalog::context_window_tokens(
                            &change.previous_harness,
                            change.previous_model.as_deref(),
                        ),
                        "windowTokens": crate::model_catalog::context_window_tokens(
                            &change.adapter_id,
                            change.selected_model(),
                        ),
                    });
                    if let Some(added) = returned_entries {
                        obj["addedEntries"] = serde_json::json!(added);
                    }
                    if let Some(carried) = carried {
                        obj["carriedContext"] = serde_json::json!({
                            "summary": carried.summary,
                            "decisions": carried.decisions,
                            "filesTouched": carried.files_touched,
                            "recentEntries": carried.recent_entries,
                            "storedEntries": carried.stored_entries,
                            "links": carried.links,
                        });
                    }
                    obj
                },
            },
            &serde_json::json!({"source": "user-selection"}),
        )?;
        transaction.commit()?;
        self.events
            .publish(crate::events::CoreEvent::Agent(event.clone()));
        Ok(event)
    }
}

/// Read Codex's rate limits from `sessions_dir` and publish them on the
/// account-usage channel. Returns whether any live window was found.
///
/// A frame is published either way. When nothing current is on disk the
/// payload is empty, which clears the provider rather than leaving whatever
/// was last shown in place: a session that reported 95% and then ended would
/// otherwise keep that 95% on screen forever once its window reset, which is
/// the same stale reading the reset rule exists to prevent.
///
/// Split out from the spawning caller so the fallback is testable against a
/// fixture directory rather than the real `CODEX_HOME`.
pub(crate) fn publish_codex_usage_from_disk(
    events: &crate::events::EventBus,
    sessions_dir: &Path,
    now_unix: i64,
) -> bool {
    let found = crate::meter_sources::codex_rate_limits(sessions_dir, now_unix);
    let live = found.is_some();
    events.publish(crate::events::CoreEvent::AccountUsage {
        provider: "codex".into(),
        rate_limits: found.unwrap_or_else(|| serde_json::json!({})),
    });
    live
}

fn chat_label(title: Option<&str>) -> String {
    title
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("New chat")
        .to_string()
}

/// A checkout cut for a fork, carried from the Git half of the operation into
/// the durable half so the inventory row and the session row commit together.
pub(crate) struct ForkWorktree {
    pub path: PathBuf,
    pub branch: String,
    pub repo_root: PathBuf,
}

/// A short, greppable id fragment for fork branches and worktree paths.
fn short_id() -> String {
    Uuid::new_v4().to_string().chars().take(8).collect()
}

/// An opaque change token composed from the monotonic columns behind every
/// store-derived field of [`SessionForestSnapshot`]. Equal tokens mean the
/// snapshot would be byte-identical except for repository divergence, which
/// lives outside the store. Entries never need loading: the forest is
/// append-only, so the max sequence plus the head row cover it.
///
/// Every part is scoped to what this chat's snapshot actually reads: its own
/// entries, head, status, turn usage, completion and adoptions, plus its own
/// workspace's leases, runtimes, queue and reason events. It used to fold in
/// the newest event and usage row of the whole database, so any busy chat
/// anywhere made the open chat download its entire snapshot again on the next
/// poll.
/// Both halves of a session's forest digest. `history_digest` covers only this
/// session's rows (entries, head, status, active turn, adoptions, eval
/// attempt); `digest` adds the workspace rows (turn usage, leases, runtime,
/// queue, workspace/sibling events).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionForestDigestParts {
    pub digest: String,
    pub history_digest: String,
}

pub fn session_forest_digest(db: &Connection, session_id: &str) -> Result<String, BridgeError> {
    session_forest_digest_parts(db, session_id).map(|parts| parts.digest)
}

pub fn session_forest_digest_parts(
    db: &Connection,
    session_id: &str,
) -> Result<SessionForestDigestParts, BridgeError> {
    // The same existence check the snapshot performs, so both surfaces agree
    // on unknown sessions.
    let workspace_id: Option<String> = db.query_row(
        "SELECT workspace_id FROM sessions WHERE id=?1",
        params![session_id],
        |row| row.get(0),
    )?;
    let session: String = db.query_row(
        "SELECT 'v2'
            ||':'||COALESCE((SELECT MAX(sequence) FROM session_entries WHERE session_id=?1),0)
            ||':'||COALESCE((SELECT updated_at FROM session_heads WHERE session_id=?1),'')
            ||':'||COALESCE((SELECT active_entry_id FROM session_heads WHERE session_id=?1),'')
            ||':'||(SELECT status||'/'||COALESCE(active_turn_id,'') FROM sessions WHERE id=?1)
            ||':'||(SELECT COUNT(*)||'/'||COALESCE(MAX(updated_at),'') FROM worker_worktree_adoptions WHERE parent_session_id=?1)
            ||':'||COALESCE((SELECT rowid||'/'||status FROM eval_attempts WHERE session_id=?1 ORDER BY started_at DESC,rowid DESC LIMIT 1),'')",
        params![session_id],
        |row| row.get(0),
    )?;
    // Direct chats carry no workspace, and their snapshot's workspace-scoped
    // fields are empty, so there is nothing more to cover.
    let Some(workspace_id) = workspace_id.filter(|id| !id.is_empty()) else {
        return Ok(SessionForestDigestParts {
            history_digest: session.clone(),
            digest: session,
        });
    };
    let workspace: String = db.query_row(
        // The usage part matches `store::latest_turn_usage` row for row.
        "SELECT COALESCE((SELECT MAX(id) FROM usage_ledger
                          WHERE workspace_id=?2
                            AND turn_id=COALESCE(
                              (SELECT active_turn_id FROM sessions WHERE id=?1),
                              (SELECT turn_id FROM usage_ledger
                               WHERE workspace_id=?2 AND session_id=?1 AND turn_id IS NOT NULL
                               ORDER BY id DESC LIMIT 1))),0)
            ||':'||(SELECT COUNT(*)||'/'||COALESCE(MAX(updated_at),'') FROM worker_leases WHERE workspace_id=?2)
            ||':'||(SELECT COUNT(*)||'/'||COALESCE(MAX(runtime.updated_at),'')
                    FROM worker_runtime runtime JOIN sessions owner ON owner.id=runtime.session_id
                    WHERE owner.workspace_id=?2)
            ||':'||(SELECT COUNT(*)||'/'||COALESCE(MAX(sequence),0)||'/'||COALESCE(MAX(updated_at),'') FROM worker_queue WHERE workspace_id=?2)
            ||':'||COALESCE((SELECT id FROM events
                             WHERE entity_id=?2
                                OR entity_id IN (SELECT id FROM sessions WHERE workspace_id=?2)
                                OR entity_id IN (SELECT id FROM worker_queue WHERE workspace_id=?2)
                             ORDER BY id DESC LIMIT 1),0)",
        params![session_id, workspace_id],
        |row| row.get(0),
    )?;
    Ok(SessionForestDigestParts {
        digest: format!("{session}:{workspace}"),
        history_digest: session,
    })
}

/// What every history cursor starts with: a version, so a later daemon can
/// change the encoding and still tell an old cursor apart.
const HISTORY_CURSOR_PREFIX: &str = "h1.";

/// The cursor for the page just older than `entry_id`. Clients treat it as
/// opaque; it names the oldest entry of the page that returned it.
pub fn encode_history_cursor(entry_id: &str) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    format!("{HISTORY_CURSOR_PREFIX}{}", URL_SAFE_NO_PAD.encode(entry_id))
}

/// The entry a history cursor names, or `invalid` for anything this daemon
/// did not issue.
pub fn decode_history_cursor(cursor: &str) -> Result<String, BridgeError> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    cursor
        .strip_prefix(HISTORY_CURSOR_PREFIX)
        .and_then(|encoded| URL_SAFE_NO_PAD.decode(encoded).ok())
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| BridgeError::Invalid("history cursor is not one this daemon issued".into()))
}

/// One page of a chat's history: its head, its history revision and whole
/// turns of one branch, read in one snapshot of the database.
///
/// Without `before_entry_id`, the newest turns of the active branch. With
/// one, the turns just older than that entry on its own branch: an entry's
/// parents never change, so a cursor stays good across a rewind and pages
/// back through exactly the branch it was issued on.
pub fn session_history_page(
    db: &Connection,
    session_id: &str,
    before_entry_id: Option<&str>,
    max_entries: Option<u32>,
    max_bytes: Option<u32>,
) -> Result<SessionHistoryPage, BridgeError> {
    // One read transaction: the head, the revision and the entries describe
    // the same moment even while a turn appends.
    let read = db.unchecked_transaction()?;
    let revision = store::session_history_revision(&read, session_id)?;
    if let Some(entry_id) = before_entry_id {
        if !store::session_entry_exists(&read, session_id, entry_id)? {
            return Err(BridgeError::Invalid(
                "history cursor names an entry this chat does not have".into(),
            ));
        }
    }
    let head = store::session_head(&read, session_id)?;
    let page = store::session_history_page(
        &read,
        session_id,
        before_entry_id,
        max_entries.map_or(store::HISTORY_PAGE_DEFAULT_ENTRIES, |limit| limit as usize),
        max_bytes.map_or(store::HISTORY_PAGE_DEFAULT_BYTES, |limit| limit as usize),
    )?;
    read.finish()?;
    let older_cursor = page
        .entries
        .first()
        .filter(|_| page.has_more)
        .map(|oldest| encode_history_cursor(&oldest.id));
    Ok(SessionHistoryPage {
        session_id: session_id.to_owned(),
        head,
        revision,
        entries: page.entries,
        older_cursor,
        trimmed_payloads: page.trimmed_payloads,
    })
}

pub fn session_forest_snapshot(
    db: &Connection,
    session_id: &str,
) -> Result<SessionForestSnapshot, BridgeError> {
    let current_state = store::repository_state_for_session(db, session_id)?;
    session_forest_snapshot_with_repository_state(db, session_id, current_state)
}

/// The entry count a `get_session_forest` caller asked for, clamped to the
/// snapshot window. Omitted means the full window.
pub fn snapshot_entry_limit(requested: Option<u32>) -> usize {
    requested.map_or(store::SNAPSHOT_ENTRY_WINDOW, |limit| {
        (limit as usize).clamp(1, store::SNAPSHOT_ENTRY_WINDOW)
    })
}

pub fn session_forest_snapshot_with_repository_state(
    db: &Connection,
    session_id: &str,
    current_state: serde_json::Value,
) -> Result<SessionForestSnapshot, BridgeError> {
    session_forest_page_with_repository_state(db, session_id, current_state, store::SNAPSHOT_ENTRY_WINDOW)
}

/// [`session_forest_snapshot_with_repository_state`] with at most
/// `entry_limit` entries. Every other field is the same as the full snapshot.
pub fn session_forest_page_with_repository_state(
    db: &Connection,
    session_id: &str,
    current_state: serde_json::Value,
    entry_limit: usize,
) -> Result<SessionForestSnapshot, BridgeError> {
    // Imported and other workspace-less direct chats carry a NULL
    // workspace_id; the workspace-scoped queries below simply return empty
    // results for a key that matches no real workspace row.
    let workspace_id: Option<String> = db.query_row(
        "SELECT workspace_id FROM sessions WHERE id=?1",
        params![session_id],
        |row| row.get(0),
    )?;
    let workspace_id = workspace_id.unwrap_or_default();
    let config = crate::worker_settings::policy(db, &workspace_id)?;
    // Non-entry fields ride in the same 64 MiB frame as the entries. Budget
    // only the payloads and a heavy workspace (usage/queue rows) could push
    // the assembled snapshot over the ceiling — Codex P1 on this fix. So load
    // the non-entry side first, measure it, and tighten the entry budget to
    // whatever the frame has left. Ordinary workspaces measure in kilobytes,
    // leaving the default 24 MiB entry budget untouched.
    let head = store::session_head(db, session_id)?;
    let leaves = session_forest::SessionForest::new(db)
        .branch_leaves(session_id)
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let worker_leases = store::worker_leases(db, &workspace_id)?;
    let worker_runtimes = store::worker_runtimes(db, &workspace_id)?;
    let worker_queue = store::worker_queue_requests(db, &workspace_id)?;
    let usage = store::latest_turn_usage(db, &workspace_id, session_id)?;
    let reasons =
        store::workspace_reason_events(db, &workspace_id, store::SNAPSHOT_REASON_WINDOW)?;
    let completion = completion::latest_summary(db, session_id)?;
    let active_process_entries = crate::background_activity::current(db, session_id)?;
    let overhead_bytes = serde_json::to_vec(&(
        &head,
        &leaves,
        &worker_leases,
        &worker_runtimes,
        &worker_queue,
        &usage,
        &reasons,
        &completion,
        &active_process_entries,
    ))
    .map(|bytes| bytes.len())
    .unwrap_or(store::SNAPSHOT_PAYLOAD_BUDGET_BYTES);
    let entry_budget = store::snapshot_entry_budget(overhead_bytes);
    // Bounded on purpose. The untrimmed read of a long chat reached 129 MB of
    // payload, which is both slow to parse twice (here and in the renderer)
    // and past the daemon's frame ceiling, so it failed the open outright.
    let window =
        store::session_entry_window_with_budget(db, session_id, entry_limit, entry_budget)?;
    let entries = window.entries;
    // A current boundary owns its observation. A streaming row's cache
    // value may describe a different moment; walk only its own parent chain.
    let selected_state = match head.as_ref().and_then(|head| head.active_entry_id.as_deref()) {
        Some(id) => repository_stamp_for_head(db, session_id, id)?,
        None => None,
    };
    let comparable = |value: &serde_json::Value| {
        value.get("status").and_then(serde_json::Value::as_str) != Some("unavailable")
    };
    let divergence_status = match selected_state.as_ref() {
        Some(selected)
            if comparable(selected) && comparable(&current_state) && selected == &current_state =>
        {
            "aligned"
        }
        Some(selected) if comparable(selected) && comparable(&current_state) => "diverged",
        _ => "unknown",
    };
    let entries_returned = entries.len() as i64;
    Ok(SessionForestSnapshot {
        session_id: session_id.to_owned(),
        entries,
        active_process_entries,
        head,
        leaves,
        worker_leases,
        worker_runtimes,
        worker_queue,
        usage,
        reasons,
        policy_limits: PolicyLimits {
            // 0 is "no limit" on the wire; `usize::MAX` does not fit a JS number.
            max_workers_per_turn: wire_limit(config.max_workers_per_turn as u128),
            max_strong_workers_per_turn: wire_limit(config.max_strong_workers_per_turn as u128),
            max_capability_units_per_turn: wire_limit(config.max_capability_units_per_turn.max(0) as u128),
        },
        repository_divergence: RepositoryDivergence {
            status: divergence_status.into(),
            selected_state,
            current_state,
        },
        completion,
        entry_window: crate::model::SessionEntryWindowSummary {
            returned: entries_returned,
            total: window.total,
            trimmed_payloads: window.trimmed_payloads,
        },
    })
}

fn repository_stamp_for_head(
    db: &Connection,
    session_id: &str,
    entry_id: &str,
) -> Result<Option<serde_json::Value>, BridgeError> {
    let mut links = db.prepare_cached(
        "SELECT parent_entry_id,kind FROM session_entries WHERE session_id=?1 AND id=?2",
    )?;
    let mut stamps = db.prepare_cached(
        "SELECT CASE WHEN json_valid(payload) THEN
             CASE WHEN json_type(payload,'$._bridgeRepoState')='object'
                  THEN json_extract(payload,'$._bridgeRepoState') END
         END
         FROM session_entries WHERE session_id=?1 AND id=?2",
    )?;
    let mut next = Some(entry_id.to_owned());
    let mut visited = std::collections::HashSet::new();
    while let Some(id) = next {
        if !visited.insert(id.clone()) {
            break;
        }
        let Some((parent, kind)) = links.query_row(params![session_id, id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?)),
        ).optional()? else {
            break;
        };
        if crate::repo_stamp::exact_kind(&kind) {
            let raw = stamps.query_row(params![session_id, id],
                |row| row.get::<_, Option<String>>(0))?;
            let stamp = raw.and_then(|value| serde_json::from_str::<serde_json::Value>(&value).ok())
                .filter(serde_json::Value::is_object);
            if id == entry_id || stamp.is_some() {
                return Ok(stamp);
            }
        }
        next = parent;
    }
    Ok(None)
}

pub fn activate_session_entry_records(
    db: &Connection,
    session_id: &str,
    entry_id: &str,
) -> Result<SessionForestSnapshot, BridgeError> {
    let current_state = store::repository_state_for_session(db, session_id)?;
    activate_session_entry_with_repository_state(db, session_id, entry_id, current_state)
}

fn activate_session_entry_with_repository_state(
    db: &Connection,
    session_id: &str,
    entry_id: &str,
    current_state: serde_json::Value,
) -> Result<SessionForestSnapshot, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    session_forest::SessionForest::new(&transaction)
        .move_head(session_id, Some(entry_id))
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    store::event(
        &transaction,
        "session-forest",
        "session.head_moved",
        session_id,
        &format!("Conversation head moved to {entry_id}; files were not changed"),
    )?;
    let snapshot = session_forest_snapshot_with_repository_state(&transaction, session_id, current_state)?;
    transaction.commit()?;
    Ok(snapshot)
}

/// Resolve a session id, a forest entry id, or a public alias into a typed,
/// renderable descriptor. The single `Unknown` shape covers both ids that
/// exist nowhere and ids a caller may not see, so resolution never leaks
/// existence; malformed input is a typed error, not an `Unknown`.
pub(crate) fn resolve_reference_records(
    db: &Connection,
    id: &str,
) -> Result<bridge_protocol::messages::ResolveReferenceResult, BridgeError> {
    use bridge_protocol::messages::ResolveReferenceResult;
    let raw = id.trim();
    if raw.is_empty() {
        return Err(BridgeError::Invalid("Reference id must not be empty".into()));
    }
    // `@session:` mentions and `brio_` aliases both resolve through the alias
    // parser; everything else is treated as a raw uuid-shaped id.
    let candidate = raw.strip_prefix("@session:").unwrap_or(raw);
    let candidate = candidate
        .strip_prefix("brio_")
        .map(str::to_string)
        .unwrap_or_else(|| candidate.to_string());
    if candidate.is_empty() || !candidate.chars().all(|character| character.is_ascii_hexdigit() || character == '-') {
        return Err(BridgeError::Invalid(format!(
            "Malformed reference {id:?}; expected a session id, entry id, or brio_ alias"
        )));
    }
    // Public aliases are the first 8 hex chars of the uuid. A prefix that
    // matches more than one session resolves to `Unknown` rather than picking
    // silently — ambiguity must never guess.
    let alias_query = if candidate.len() == 8 && !candidate.contains('-') {
        format!("{}%", candidate)
    } else {
        String::new()
    };
    let session_id: Option<String> = if !alias_query.is_empty() {
        // Take two: `query_row` would hand back whichever row the planner
        // reached first and say nothing about the second, which is exactly the
        // silent guess this must not make.
        let matches: Vec<String> = db
            .prepare("SELECT id FROM sessions WHERE id LIKE ?1 ORDER BY id LIMIT 2")?
            .query_map(params![alias_query], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        match matches.len() {
            1 => Some(matches.into_iter().next().expect("one match")),
            _ => None,
        }
    } else if candidate.contains('-') {
        db.query_row(
            "SELECT id FROM sessions WHERE id=?1",
            params![candidate],
            |row| row.get(0),
        )
        .optional()?
    } else {
        None
    };
    if let Some(session_id) = session_id {
        let row: (String, String, Option<String>, Option<String>, i64, String, String, Option<String>, Option<String>) = db.query_row(
            // LEFT JOIN: a chat that has not appended an entry yet has no
            // `session_heads` row, and an inner join turned resolving it into
            // a hard error instead of a descriptor.
            // `depth` is nullable on older rows; a NULL must not turn a
            // resolvable chat into a type error the caller reads as unknown.
            "SELECT label,harness,workspace_id,parent_session_id,COALESCE(depth,0),
                    COALESCE(session_heads.restoration_mode,'fresh'),continuation_fidelity,
                    session_heads.active_entry_id,session_heads.updated_at
             FROM sessions LEFT JOIN session_heads ON session_heads.session_id = sessions.id WHERE sessions.id=?1",
            params![session_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                ))
            },
        )?;
        let (label, harness, workspace_id, parent_session_id, depth, restoration_mode, continuation_fidelity, active_entry_id, updated_at) = row;
        let latest_checkpoint_entry_id: Option<String> = db
            .query_row(
                "SELECT id FROM session_entries WHERE session_id=?1 AND kind='checkpoint' ORDER BY sequence DESC LIMIT 1",
                params![session_id],
                |row| row.get(0),
            )
            .optional()?;
        return Ok(ResolveReferenceResult::Session {
            session_id,
            label,
            harness,
            workspace_id,
            parent_session_id,
            depth,
            restoration_mode,
            continuation_fidelity,
            active_entry_id,
            latest_checkpoint_entry_id,
            updated_at,
            authorized: true,
        });
    }
    // Entry ids are raw uuids (globally unique, unaliased).
    if candidate.contains('-') {
        let row: Option<(String, String, String, i64, String, String)> = db
            .query_row(
                "SELECT s.id, s.session_id, s.kind, s.sequence, s.payload, s.created_at
                 FROM session_entries s WHERE s.id=?1",
                params![candidate],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .optional()?;
        if let Some((_entry_id, session_id, kind, sequence, payload, created_at)) = row {
            let payload_value = serde_json::from_str::<serde_json::Value>(&payload).unwrap_or_default();
            let summary = payload_value
                .get("summary")
                .or_else(|| payload_value.get("title"))
                .or_else(|| payload_value.get("text"))
                .and_then(serde_json::Value::as_str)
                .map(|text| {
                    let trimmed = text.trim();
                    if trimmed.chars().count() > 80 {
                        let mut out = trimmed.chars().take(77).collect::<String>();
                        out.push_str("…");
                        out
                    } else {
                        trimmed.to_string()
                    }
                })
                .unwrap_or_default();
            return Ok(ResolveReferenceResult::Entry {
                session_id,
                entry_id: candidate,
                entry_kind: kind,
                sequence,
                summary,
                created_at,
                authorized: true,
            });
        }
    }
    Ok(ResolveReferenceResult::Unknown { authorized: false })
}

/// Copy a session branch in one transaction and return the new session id.
/// Read the parent rows, entries and head. Make a new id for each copy.
/// Remap the parent chain and the head to the copies. Keep payloads, kinds
/// and timestamps. Number the copies from 1 in branch order.
/// Clear `provider_event_id` because the fork has no provider events yet.
/// A `fork.created` event names the parent and fork point.
/// A `session.forked` event on the parent names the fork.
pub(crate) fn fork_session_records(
    db: &Connection,
    session_id: &str,
    entry_id: &str,
    title: Option<&str>,
    harness: Option<&Harness>,
    model: Option<&str>,
    worktree_policy: &str,
    worktree: Option<&ForkWorktree>,
) -> Result<String, BridgeError> {
    crate::harness_subagents::require_process_session(db, session_id)?;
    if !matches!(worktree_policy, "shared" | "new") {
        return Err(BridgeError::Invalid(format!(
            "Unsupported worktree policy {worktree_policy:?}; expected \"shared\" or \"new\""
        )));
    }
    if (worktree_policy == "new") != worktree.is_some() {
        return Err(BridgeError::Invalid(
            "A prepared worktree must accompany exactly the \"new\" policy".into(),
        ));
    }
    let transaction = db.unchecked_transaction()?;
    let (parent_harness, parent_workspace_id, parent_depth, kind, cwd, parent_model, parent_title, parent_account): (
        String,
        Option<String>,
        i64,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = transaction
        .query_row(
            "SELECT harness,workspace_id,depth,kind,cwd,model,title,account FROM sessions WHERE id=?1",
            params![session_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| BridgeError::Invalid("Session to fork does not exist".into()))?;
    if kind == "workspace" {
        return Err(BridgeError::Invalid(
            "Worker sessions cannot be forked; fork an orchestrator or direct chat".into(),
        ));
    }
    if model.is_some_and(|value| value.trim().is_empty()) {
        return Err(BridgeError::Invalid("Model override must not be empty".into()));
    }
    // Continue in chat: a workflow run's conversation goes on as an ordinary
    // chat. The run itself stays hidden and refuses user turns; its fork must
    // do neither. An imported chat is the same: it is history that never
    // starts, and a fork of it is an ordinary chat that can.
    let from_import = kind == "imported";
    let kind = if kind == crate::workflow_run::WORKFLOW_SESSION_KIND || kind == crate::slack_bot::chats::SLACK_SESSION_KIND || from_import { "direct".to_owned() } else { kind };
    let fork_harness = harness.map(|value| store::harness_name(value).into_owned());
    let child_harness = fork_harness.as_deref().unwrap_or(&parent_harness);
    let child_model = match (model, parent_model.as_deref()) {
        (Some(value), _) => Some(value.to_owned()),
        (None, Some(value)) => Some(value.to_owned()),
        (None, None) => None,
    };
    // A fork on the same agent keeps signing in as the same account; another
    // agent starts on the user's own login.
    let child_account = (child_harness == parent_harness).then_some(parent_account).flatten();
    // The prefix is the parent's branch up to and including the fork point.
    // `branch_to_leaf` validates that the entry exists and belongs to the
    // session and that it sits on a leaf branch (the rendered branch or any
    // inactive leaf — forking an alternate path is honest, the fork merely
    // labels itself checkpoint_restored).
    let prefix = session_forest::SessionForest::new(&transaction)
        .branch_to_leaf(session_id, entry_id)
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    let _fork_point = prefix
        .last()
        .ok_or_else(|| BridgeError::Invalid("Session has no entries to fork".into()))?;
    let id = Uuid::new_v4().to_string();
    let label = chat_label(Some(
        title.unwrap_or(&format!(
            "Fork of {}",
            parent_title.as_deref().unwrap_or("session")
        )),
    ));
    let cwd = match worktree {
        Some(worktree) => Some(worktree.path.to_string_lossy().into_owned()),
        None => cwd,
    };
    // A fork is a conversation-tree relation, not an agent-tree one. Writing
    // it into `parent_session_id`/`depth` would file the fork as a delegated
    // worker: the delegation depth gate (`policy::max_depth`, default 1) would
    // refuse every worker it tried to spawn, `runtime_budget::maintain` would
    // never release its idle provider process, `list_archived_chats` would
    // sweep it under its source, and the sidebar — which excludes anything
    // with a `parent_session_id` so workers stay out of the chat list — would
    // hide it entirely. So the fork stays top-level and records its origin in
    // its own columns.
    transaction.execute(
        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,kind,title,cwd,depth,parent_session_id,continuation_fidelity,fork_parent_session_id,fork_parent_entry_id,fork_worktree_policy,account)
         VALUES(?1,?2,?3,?4,'idle','estimated',?5,?6,?7,?8,?9,NULL,'projected_at_boundary',?10,?11,?12,?13)",
        params![
            id,
            parent_workspace_id,
            child_harness,
            label,
            child_model,
            kind,
            title,
            cwd,
            parent_depth,
            session_id,
            entry_id,
            worktree_policy,
            child_account,
        ],
    )?;
    let mut copied_parent: Option<String> = None;
    let mut fork_point_copy: Option<String> = None;
    let mut checkpoint_copy: Option<String> = None;
    for (index, entry) in prefix.iter().enumerate() {
        // Entry ids are unique across sessions. Make a new id for each copy
        // and remap the parent chain and the head to the copies.
        // Keep the payload, kind and timestamp. Number the copies from 1 in
        // branch order. Clear `provider_event_id` for each copy.
        let entry_copy_id = Uuid::new_v4().to_string();
        // Imported history is stored for display only (`visible`), so it
        // never enters a model's context. The chat that continues it is a
        // conversation with that history, and gives it to the model.
        let context_visibility = if from_import && entry.context_visibility == "visible" {
            "eligible"
        } else {
            entry.context_visibility.as_str()
        };
        transaction.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,semantic_schema_version,kind,payload,provider_event_id,context_visibility,token_estimate,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,NULL,?8,?9,?10)",
            params![
                entry_copy_id,
                id,
                copied_parent,
                (index + 1) as i64,
                entry.semantic_schema_version,
                entry.kind,
                entry.payload.to_string(),
                context_visibility,
                entry.token_estimate,
                entry.created_at,
            ],
        )?;
        if entry.kind == session_forest::EntryKind::Checkpoint.as_str() {
            checkpoint_copy = Some(entry_copy_id.clone());
        }
        copied_parent = Some(entry_copy_id.clone());
        fork_point_copy = Some(entry_copy_id);
    }
    let fork_point_copy = fork_point_copy.ok_or_else(|| {
        BridgeError::Invalid("Session has no entries to fork".into())
    })?;
    // A copied row that drafted a message still names the draft's id; the
    // fork gets its own copy of each such draft so its cards can load them.
    let copied_payloads: Vec<String> = prefix.iter().map(|entry| entry.payload.to_string()).collect();
    crate::outgoing::clone_for_fork(&transaction, session_id, &id, &copied_payloads, &chrono::Utc::now().to_rfc3339())?;
    transaction.execute(
        "INSERT INTO session_heads(session_id,active_entry_id,native_provider_session_id,restoration_mode,resume_eligibility,latest_checkpoint_entry_id,updated_at)
         VALUES(?1,?2,NULL,'checkpoint_restored','checkpoint_restored',?3,?4)",
        params![
            id,
            fork_point_copy,
            checkpoint_copy,
            chrono::Utc::now().to_rfc3339(),
        ],
    )?;
    if let Some(worktree) = worktree {
        // Same class of leak the orchestrator path already closed: a checkout
        // named only by `sessions.cwd` is invisible to capacity accounting and
        // to every reclaim path, so nothing could ever find it again. Give it
        // an owned inventory row in the transaction that creates its session.
        crate::worktree_registry::register(
            &transaction,
            &crate::worktree_registry::NewWorktree {
                kind: crate::worktree_registry::KIND_ORCHESTRATOR.to_owned(),
                repo_root: worktree.repo_root.to_string_lossy().into_owned(),
                path: worktree.path.to_string_lossy().into_owned(),
                branch: Some(worktree.branch.clone()),
                owner_session_id: Some(id.clone()),
                owner_workspace_id: parent_workspace_id.clone(),
                base_commit: None,
            },
        )?;
    }
    store::event(
        &transaction,
        "session-forest",
        "fork.created",
        &id,
        &format!("Forked from {session_id} at {entry_id}"),
    )?;
    store::event(
        &transaction,
        "session-forest",
        "session.forked",
        session_id,
        &format!("Fork {id} created at {entry_id}"),
    )?;
    crate::chat_defaults::inherit_session_settings(&transaction, session_id, &id)?;
    transaction.commit()?;
    Ok(id)
}

/// Crate-private on purpose: callers must go through the plan/commit pair so
/// validation cannot be bypassed. The WHERE clause re-verifies the planned
/// revision (previous harness/model) and that no turn started meanwhile, so a
/// stale plan updates zero rows instead of clobbering a changed session.
pub(crate) fn persist_chat_model_selection(
    db: &Connection,
    session_id: &str,
    adapter_id: &str,
    model: Option<&str>,
    tier: CapabilityTier,
    (previous_harness, previous_model): (&str, Option<&str>),
    resumes_natively: bool,
    returning_to: Option<&str>,
) -> Result<usize, BridgeError> {
    // A new selection invalidates the old context gauge even when the provider
    // thread resumes natively: the new model may have a different window. The
    // ledger watermark preserves history and does not depend on wall-clock
    // ordering or on a rerouted request having the same model as its session.
    // A harness change is a different agent, so the backend binding goes the
    // way of the provider session id: `read_binding` composes the binding's
    // agent from the harness column, and a stale backend id left under the new
    // harness reads as "codex was served by claude.agent-sdk" and refuses
    // every later launch. A same-harness model change keeps the binding — the
    // same agent resumes under the same backend, and the recorded version and
    // installation stay true.
    //
    // `returning_to` is a thread this chat ran earlier on the target app and
    // account: it takes the place of the cleared id, so the next start resumes
    // it rather than projecting stored history into a new one.
    if previous_harness != adapter_id {
        if crate::cloud_chat::is_cloud(db, session_id)? && !crate::cloud_chat::runs(adapter_id) {
            return Err(BridgeError::Invalid(crate::cloud_chat::OTHER_AGENT.into()));
        }
        return Ok(db.execute(
            "UPDATE sessions SET context_usage_after_id=COALESCE((SELECT MAX(id) FROM usage_ledger WHERE session_id=?1),0),context_percent=NULL,harness=?2,model=?3,requested_tier=?4,provider_session_id=?7,backend_id=NULL,backend_version=NULL,backend_installation_id=NULL,status='idle',active_turn_id=NULL,ended_at=NULL WHERE id=?1 AND parent_session_id IS NULL AND kind IN ('direct','orchestrator') AND harness=?5 AND model IS ?6 AND active_turn_id IS NULL",
            params![session_id, adapter_id, model, tier.as_str(), previous_harness, previous_model, returning_to],
        )?);
    }
    if resumes_natively {
        // The provider session survives a model change the next turn can
        // actually resume. The cache miss is unavoidable — provider caches are
        // per model — but the conversation is not: the Claude Agent SDK sets
        // `resume` and `model` independently, and Codex `thread/resume`
        // carries `model`. Clearing the id here is what forced a Sonnet→Opus
        // switch to restart from an 8 KB projection as if it had crossed
        // harnesses.
        return Ok(db.execute(
            "UPDATE sessions SET context_usage_after_id=COALESCE((SELECT MAX(id) FROM usage_ledger WHERE session_id=?1),0),context_percent=NULL,harness=?2,model=?3,requested_tier=?4,status='idle',active_turn_id=NULL,ended_at=NULL WHERE id=?1 AND parent_session_id IS NULL AND kind IN ('direct','orchestrator') AND harness=?5 AND model IS ?6 AND active_turn_id IS NULL",
            params![session_id, adapter_id, model, tier.as_str(), previous_harness, previous_model],
        )?);
    }
    // Same harness, but nothing the next turn can resume — an adapter without
    // native resume, or a chat that never started a thread. The dead id is
    // cleared exactly as a harness change clears it, so nothing later mistakes
    // it for a resumable session; the backend binding stays, since the same
    // agent still serves the session.
    Ok(db.execute(
        "UPDATE sessions SET context_usage_after_id=COALESCE((SELECT MAX(id) FROM usage_ledger WHERE session_id=?1),0),context_percent=NULL,harness=?2,model=?3,requested_tier=?4,provider_session_id=?7,status='idle',active_turn_id=NULL,ended_at=NULL WHERE id=?1 AND parent_session_id IS NULL AND kind IN ('direct','orchestrator') AND harness=?5 AND model IS ?6 AND active_turn_id IS NULL",
        params![session_id, adapter_id, model, tier.as_str(), previous_harness, previous_model, returning_to],
    )?)
}

pub fn prepare_orchestrator_worktree(
    namespace_root: &Path,
    workspace_title: &str,
    workspace_path: &Path,
    session_id: &str,
) -> Result<OrchestratorWorktree, BridgeError> {
    prepare_workspace_worktree(namespace_root, workspace_title, workspace_path, session_id, WorkspaceSessionKind::Orchestrator)
}

pub fn prepare_workspace_worktree(
    namespace_root: &Path,
    workspace_title: &str,
    workspace_path: &Path,
    session_id: &str,
    kind: WorkspaceSessionKind,
) -> Result<OrchestratorWorktree, BridgeError> {
    git::validate_repo(workspace_path).map_err(|_| {
        BridgeError::Invalid("Connect a Git repository before creating an isolated worktree".into())
    })?;
    if !git::has_commits(workspace_path) {
        return Err(BridgeError::Invalid(
            "This repository has no commits yet, so an isolated worktree would have nothing to start from. Make a first commit, or use Work on branch".into(),
        ));
    }
    let workspace_slug = {
        let value = git::slug(workspace_title);
        if value.is_empty() {
            "workspace".to_owned()
        } else {
            value
        }
    };
    let session_slug = git::slug(session_id);
    let short_session = session_slug.chars().take(8).collect::<String>();
    let branch = format!("bridge/{workspace_slug}-{short_session}");
    let directory = match kind {
        WorkspaceSessionKind::Orchestrator => "orchestrators",
        WorkspaceSessionKind::Direct => "direct",
    };
    let path = namespace_root
        .join(directory)
        .join(&workspace_slug)
        .join(session_id);
    git::create_worktree(workspace_path, &path, &branch)?;
    Ok(OrchestratorWorktree { path, branch })
}

fn resolve_direct_selection(
    registry: &adapters::AdapterRegistry,
    harness: Option<&Harness>,
    model: Option<&str>,
) -> Result<OrchestratorSelection, BridgeError> {
    let descriptors = registry.launch_descriptors();
    let selected_id = harness.map(store::harness_name);
    let descriptor = descriptors
        .iter()
        .find(|descriptor| selected_id.as_deref().is_some_and(|id| descriptor.id == id))
        .or_else(|| selected_id.is_none().then(|| descriptors.iter().find(|descriptor| descriptor.available)).flatten())
        .ok_or_else(|| BridgeError::Invalid("No model adapter is available for a direct chat".into()))?;
    if !descriptor.available {
        return Err(BridgeError::Invalid(descriptor.unavailable_reason.clone()
            .unwrap_or_else(|| format!("{} is unavailable", descriptor.label))));
    }
    let requested = model.filter(|value| !value.trim().is_empty());
    let selected = requested
        .or(descriptor.default_model.as_deref())
        .or_else(|| crate::model_catalog::cheapest(descriptor.models.iter().filter(|option| option.available && option.compatible)).map(|option| option.id.as_str()));
    let advertised = selected.and_then(|id| descriptor.models.iter().find(|option| option.id.eq_ignore_ascii_case(id)));
    if let Some(option) = advertised {
        if !option.available || !option.compatible {
            return Err(BridgeError::Invalid(format!("{} is not available for this session", option.label)));
        }
    } else if requested.is_some() && !descriptor.models.is_empty() {
        return Err(BridgeError::Invalid(format!("{} does not offer model {}", descriptor.label, requested.unwrap())));
    }
    Ok(OrchestratorSelection {
        adapter_id: descriptor.id.clone(),
        model: selected.map(str::to_owned),
        tier: advertised.map(|option| option.tier).unwrap_or(CapabilityTier::Fast),
        effort: None,
        label: "Chat".into(),
    })
}

pub fn resolve_orchestrator_selection(
    db: &Connection,
    registry: &adapters::AdapterRegistry,
) -> Result<OrchestratorSelection, BridgeError> {
    let descriptors = registry.launch_descriptors();
    let configured_agent = agent_config::default_orchestrator(db);
    if let Some(agent) = configured_agent.as_ref() {
        // Any harness the registry actually runs may be the configured
        // orchestrator, rather than a list that has to be edited every time an
        // adapter is added — a named harness with no adapter behind it (the
        // `bridge` pseudo-harness) has nothing to resolve a model against, and
        // an adapter that is registered but unavailable falls through on
        // `resolve_model` below exactly as it did before.
        if agent.enabled
            && descriptors
                .iter()
                .any(|descriptor| descriptor.id == agent.harness)
        {
            let harness_config = agent_config::harness_config(db, &agent.harness);
            let preferred_model = agent
                .model
                .as_deref()
                .filter(|value| !value.trim().is_empty())
                .or_else(|| {
                    harness_config
                        .as_ref()
                        .and_then(|config| config.default_model.as_deref())
                        .filter(|value| !value.trim().is_empty())
                });
            if harness_config.is_some() {
                if let Ok(resolution) = registry.resolve_model(
                    &agent.harness,
                    CapabilityTier::Standard,
                    preferred_model,
                ) {
                    return Ok(OrchestratorSelection {
                        adapter_id: agent.harness.clone(),
                        model: Some(resolution.actual_model),
                        tier: CapabilityTier::Standard,
                        effort: harness_config
                            .and_then(|config| config.effort)
                            .or(Some(agent.effort)),
                        label: agent.name.clone(),
                    });
                }
            }
        }
    }
    if let Some(profile) = model_profiles::resolve_profile(
        db,
        &descriptors,
        model_profiles::ProfilePurpose::StandardOrchestrator,
    )?
    .filter(|profile| agent_config::is_harness_enabled(db, &profile.provider))
    {
        let resolution =
            registry.resolve_model(&profile.provider, profile.tier, Some(&profile.model))?;
        return Ok(OrchestratorSelection {
            adapter_id: profile.provider,
            model: Some(resolution.actual_model),
            tier: profile.tier,
            effort: configured_agent
                .as_ref()
                .filter(|agent| !agent.is_built_in || !agent.updated_at.is_empty())
                .map(|agent| agent.effort)
                .or(Some(profile.effort)),
            label: configured_agent
                .as_ref()
                .map(|agent| agent.name.clone())
                .unwrap_or_else(|| orchestrator::SESSION_LABEL.into()),
        });
    }
    for descriptor in descriptors.iter().filter(|descriptor| {
        descriptor.available && agent_config::is_harness_enabled(db, &descriptor.id)
    }) {
        if let Ok(resolution) = registry.resolve_model(&descriptor.id, orchestrator::TIER, None) {
            return Ok(OrchestratorSelection {
                adapter_id: descriptor.id.clone(),
                model: Some(resolution.actual_model),
                tier: orchestrator::TIER,
                effort: None,
                label: orchestrator::SESSION_LABEL.into(),
            });
        }
    }
    Err(BridgeError::Invalid(
        "no available adapter can resolve the Standard orchestrator profile".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// A registered, available harness with Standard and Fast models, so
    /// selection logic can run without real provider binaries.
    struct StubAdapter {
        catalog_empty: bool,
        expected_model: Option<&'static str>,
    }
    impl adapters::HarnessAdapter for StubAdapter {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            let mut descriptor = AdapterDescriptor {
                sandbox_modes: crate::model::SandboxMode::ALL.to_vec(),
                id: "codex".into(),
                label: "Codex".into(),
                available: true,
                auth_state: crate::model::AuthState::Unknown,
                version: None,
                capabilities: Vec::new(),
                unavailable_kind: None,
                unavailable_reason: None,
                models: vec![
                    ModelOption {
                        id: "stub-standard".into(),
                        label: "Stub Standard".into(),
                        tier: CapabilityTier::Standard,
                        available: true,
                        compatible: true,
                        lifecycle: crate::model::ModelLifecycle::Stable,
                        source: crate::model::ModelCatalogSource::CuratedFallback,
                        supported_effort_levels: vec!["high".into(), "ultra".into()],
                        speed_tiers: vec![crate::model::SpeedTier { id: "priority".into(), label: "Fast".into(), description: None }],
                        default_for_tier: true,
                    },
                    ModelOption {
                        id: "stub-fast".into(),
                        label: "Stub Fast".into(),
                        tier: CapabilityTier::Fast,
                        available: true,
                        compatible: true,
                        lifecycle: crate::model::ModelLifecycle::Stable,
                        source: crate::model::ModelCatalogSource::CuratedFallback,
                        supported_effort_levels: Vec::new(),
                        speed_tiers: Vec::new(),
                        default_for_tier: true,
                    },
                ],
                default_model: None,
                model_catalog: crate::model::ModelCatalogDiagnostics::curated(),
            };
            if self.catalog_empty {
                descriptor.id = "cursor".into();
                descriptor.label = "Cursor".into();
                descriptor.models.clear();
            }
            descriptor
        }
        fn start(
            &self,
            request: adapters::StartRequest<'_>,
        ) -> Result<adapters::StartedAdapter, BridgeError> {
            if self.catalog_empty {
                assert_eq!(request.model, None, "the provider must choose its own default");
                assert_eq!(request.effort, None, "do not carry another provider's effort");
            } else if let Some(expected) = self.expected_model {
                assert_eq!(request.model, Some(expected));
            }
            Err(BridgeError::Adapter("stub adapter cannot start".into()))
        }
        fn resume(
            &self,
            _: adapters::ResumeRequest<'_>,
        ) -> Result<adapters::StartedAdapter, BridgeError> {
            Err(BridgeError::Adapter("stub adapter cannot resume".into()))
        }
        fn supports_native_resume(&self) -> bool {
            false
        }
        fn normalize(&self, _: &Value) -> Vec<agent::NormalizedEvent> {
            Vec::new()
        }
    }

    #[test]
    fn forest_repository_divergence_tracks_edits_and_commits() {
        let repo = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(repo.path())
                .output()
                .unwrap();
            assert!(output.status.success(), "{args:?}: {:?}", output.stderr);
        };
        git(&["init", "-q"]);
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,harness,label,status,metric_source,cwd) VALUES('repo','codex','Chat','idle','reported',?1)",
            [repo.path().to_str().unwrap()],
        ).unwrap();
        let append = || {
            let sample = store::repository_state_for_path(repo.path());
            session_forest::SessionForest::with_repository_state(&db, &sample).append(
                "repo", session_forest::EntryKind::UserMessage, serde_json::json!({"text": "check"}),
            ).unwrap()
        };
        let divergence = || session_forest_snapshot(&db, "repo").unwrap().repository_divergence.status;
        let commit = |message: &str| git(&[
            "-c", "user.name=Bridge Test", "-c", "user.email=bridge@example.invalid",
            "-c", "commit.gpgsign=false", "commit", "-qm", message,
        ]);
        append();
        assert_eq!(divergence(), "unknown");

        let tracked = repo.path().join("tracked");
        std::fs::write(&tracked, "first").unwrap();
        git(&["add", "tracked"]);
        commit("first");
        crate::repo_stamp::invalidate_containing(&tracked);
        append();
        assert_eq!(divergence(), "aligned");

        std::fs::write(&tracked, "second").unwrap();
        assert_eq!(divergence(), "diverged");
        git(&["add", "tracked"]);
        commit("second");
        assert_eq!(divergence(), "diverged");
        crate::repo_stamp::invalidate_containing(&tracked);
        append();
        assert_eq!(divergence(), "aligned");
    }

    #[test]
    fn mid_turn_divergence_uses_the_stamped_ancestor_outside_the_page() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('s','codex','Chat','idle','reported')",
            [],
        ).unwrap();
        let clean = serde_json::json!({"status": "clean", "head": "old", "dirtyHash": "empty"});
        let dirty = serde_json::json!({"status": "dirty", "head": "old", "dirtyHash": "modified"});
        for (id, parent, sequence, kind, stamp) in [
            ("root", None, 1, "user.message", &clean),
            ("active", Some("root"), 2, "command.started", &dirty),
            ("sibling", Some("root"), 3, "assistant.message", &dirty),
        ] {
            db.execute(
                "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,semantic_schema_version,kind,payload,context_visibility,created_at)
                 VALUES(?1,'s',?2,?3,1,?4,?5,'eligible','now')",
                params![id, parent, sequence, kind, serde_json::json!({"_bridgeRepoState": stamp}).to_string()],
            ).unwrap();
        }
        session_forest::SessionForest::new(&db).move_head("s", Some("active")).unwrap();
        let snapshot = session_forest_page_with_repository_state(&db, "s", dirty, 1).unwrap();
        assert_eq!(snapshot.entries.len(), 1);
        assert_eq!(snapshot.entries[0].id, "active");
        assert_eq!(snapshot.repository_divergence.selected_state, Some(clean));
        assert_eq!(snapshot.repository_divergence.status, "diverged");
    }

    fn fixture() -> (tempfile::TempDir, BridgeCore) {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let mut registry = adapters::AdapterRegistry::empty();
        registry
            .register(Box::new(StubAdapter {
                catalog_empty: false,
                expected_model: None,
            }))
            .unwrap();
        registry
            .register(Box::new(StubAdapter {
                catalog_empty: true,
                expected_model: None,
            }))
            .unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        (scratch, core)
    }

    /// The codex stub, plus a resume-capable harness, so a switch that can
    /// natively resume has somewhere to run. `StubAdapter` deliberately
    /// reports no resume support — production Cursor and Grok do the same —
    /// which is what makes the fallback path testable beside the native one.
    struct ResumableStubAdapter;
    impl adapters::HarnessAdapter for ResumableStubAdapter {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            AdapterDescriptor {
                sandbox_modes: crate::model::SandboxMode::ALL.to_vec(),
                id: "claude".into(),
                label: "Claude".into(),
                available: true,
                auth_state: crate::model::AuthState::Unknown,
                version: None,
                capabilities: Vec::new(),
                unavailable_kind: None,
                unavailable_reason: None,
                models: vec![
                    ModelOption {
                        id: "stub-sonnet".into(),
                        label: "Stub Sonnet".into(),
                        tier: CapabilityTier::Fast,
                        available: true,
                        compatible: true,
                        lifecycle: crate::model::ModelLifecycle::Stable,
                        source: crate::model::ModelCatalogSource::CuratedFallback,
                        supported_effort_levels: Vec::new(),
                        speed_tiers: Vec::new(),
                        default_for_tier: true,
                    },
                    ModelOption {
                        id: "stub-opus".into(),
                        label: "Stub Opus".into(),
                        tier: CapabilityTier::Standard,
                        available: true,
                        compatible: true,
                        lifecycle: crate::model::ModelLifecycle::Stable,
                        source: crate::model::ModelCatalogSource::CuratedFallback,
                        supported_effort_levels: Vec::new(),
                        speed_tiers: Vec::new(),
                        default_for_tier: true,
                    },
                ],
                default_model: None,
                model_catalog: crate::model::ModelCatalogDiagnostics::curated(),
            }
        }
        fn start(
            &self,
            _: adapters::StartRequest<'_>,
        ) -> Result<adapters::StartedAdapter, BridgeError> {
            Err(BridgeError::Adapter("stub adapter cannot start".into()))
        }
        fn resume(
            &self,
            _: adapters::ResumeRequest<'_>,
        ) -> Result<adapters::StartedAdapter, BridgeError> {
            Err(BridgeError::Adapter("stub adapter cannot resume".into()))
        }
        fn supports_native_resume(&self) -> bool {
            true
        }
        fn normalize(&self, _: &Value) -> Vec<agent::NormalizedEvent> {
            Vec::new()
        }
    }

    fn resume_fixture() -> (tempfile::TempDir, BridgeCore) {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let mut registry = adapters::AdapterRegistry::empty();
        registry
            .register(Box::new(StubAdapter {
                catalog_empty: false,
                expected_model: None,
            }))
            .unwrap();
        registry.register(Box::new(ResumableStubAdapter)).unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        (scratch, core)
    }

    fn seed_workspace(core: &BridgeCore, with_project: bool) {
        let db = core.db.lock().unwrap();
        if with_project {
            db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo','/tmp/sessions-demo','now')", []).unwrap();
        }
        db.execute(
            "INSERT INTO workspaces(id,project_id,title,path,status,created_at) VALUES('w',?1,'Payments API','/tmp/sessions-demo','idle','now')",
            params![with_project.then_some("p")],
        )
        .unwrap();
    }

    fn only_session_id(core: &BridgeCore) -> String {
        core.db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn the_notice_says_what_bridge_carried_without_a_model_summary() {
        let carried = |summary, files_touched, links, recent_entries, stored_entries| CarriedContext {
            summary,
            decisions: usize::from(summary),
            files_touched,
            recent_entries,
            stored_entries,
            links,
        };
        assert_eq!(carried(false, 3, 2, 12, 12).describe(), "carried forward: all 12 messages, 3 files and 2 links (no model summary)");
        assert_eq!(carried(false, 1, 0, 40, 147).describe(), "carried forward: the latest 40 of 147 messages and 1 file (no model summary)");
        assert_eq!(carried(false, 0, 1, 2, 2).describe(), "carried forward: all 2 messages and 1 link (no model summary)");
        assert_eq!(carried(false, 0, 0, 2, 2).describe(), "carried forward: all 2 messages (no model summary)");
        assert_eq!(carried(true, 3, 2, 12, 12).describe(), "carried forward: summary + 1 decisions + 3 files + 2 links, and all 12 messages");
        assert_eq!(carried(true, 0, 0, 1, 1).describe(), "carried forward: summary + 1 decisions + 0 files, and all 1 messages");
    }

    #[test]
    fn welcome_chat_can_switch_to_an_undiscovered_provider_default_then_start() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        let plan = core.plan_workspace_session("w", false).unwrap();
        core.persist_workspace_session(plan, None).unwrap();
        let id = only_session_id(&core);
        let core = std::sync::Arc::new(core);

        // The welcome composer creates the configured orchestrator first, then
        // applies the user's Cursor/Default choice before starting any provider.
        crate::api::update_chat_model(&core, &id, &Harness::Cursor, None, None).unwrap();
        let stored: (String, Option<String>, Option<String>) = core.db.lock().unwrap()
            .query_row("SELECT harness,model,effort FROM sessions WHERE id=?1", params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        assert_eq!(stored, ("cursor".into(), None, None));
        // Re-selecting Default is a no-op even before the catalog is discovered.
        crate::api::update_chat_model(&core, &id, &Harness::Cursor, None, None).unwrap();
        let error = crate::live_turn::start_chat(&core, id).unwrap_err();
        assert!(error.to_string().contains("stub adapter cannot start"), "{error}");
    }

    #[test]
    fn configured_model_does_not_override_an_undiscovered_provider_default() {
        for orchestrator in [false, true] {
            let (_scratch, core) = fixture();
            let id = if orchestrator {
                seed_workspace(&core, false);
                let plan = core.plan_workspace_session("w", false).unwrap();
                core.persist_workspace_session(plan, None).unwrap();
                only_session_id(&core)
            } else {
                core.create_chat_id(&Harness::Codex, Some("stub-fast"), None)
                    .unwrap()
            };
            {
                let db = core.db.lock().unwrap();
                let mut config = agent_config::harness_config(&db, "cursor").unwrap();
                config.default_model = Some("retired-cursor-model".into());
                agent_config::save_harness(&db, config).unwrap();
            }
            let core = std::sync::Arc::new(core);
            crate::api::update_chat_model(&core, &id, &Harness::Cursor, None, None).unwrap();
            // The stub asserts that the adapter receives None, despite the
            // saved setting, for both a direct chat and the welcome composer.
            let error = crate::live_turn::start_chat(&core, id).unwrap_err();
            assert!(
                error.to_string().contains("stub adapter cannot start"),
                "{error}"
            );
        }
    }

    #[test]
    fn configured_model_resolves_against_a_known_catalog_unless_the_session_has_a_pin() {
        for (stored, configured, expected) in [
            (None, "stub-fast", "stub-fast"),
            (Some("stub-standard"), "stub-fast", "stub-standard"),
            (None, "retired-model", "stub-standard"),
        ] {
            let (_scratch, mut core) = fixture();
            let mut registry = adapters::AdapterRegistry::empty();
            registry
                .register(Box::new(StubAdapter {
                    catalog_empty: false,
                    expected_model: Some(expected),
                }))
                .unwrap();
            core.adapter_registry = std::sync::Arc::new(registry);
            {
                let db = core.db.lock().unwrap();
                let mut config = agent_config::harness_config(&db, "codex").unwrap();
                config.default_model = Some(configured.into());
                agent_config::save_harness(&db, config).unwrap();
            }
            let id = core.create_chat_id(&Harness::Codex, stored, None).unwrap();
            let error = crate::live_turn::start_chat(&std::sync::Arc::new(core), id).unwrap_err();
            assert!(
                error.to_string().contains("stub adapter cannot start"),
                "{error}"
            );
        }
    }

    #[test]
    fn undiscovered_catalog_does_not_accept_unverified_model_or_effort_choices() {
        let (_scratch, core) = fixture();
        let id = core.create_chat_id(&Harness::Claude, None, None).unwrap();
        let core = std::sync::Arc::new(core);
        assert!(crate::api::update_chat_model(&core, &id, &Harness::Cursor, Some("invented"), None).is_err());
        assert!(crate::api::update_chat_model(&core, &id, &Harness::Cursor, None, Some("high")).is_err());
        let harness: String = core.db.lock().unwrap()
            .query_row("SELECT harness FROM sessions WHERE id=?1", params![id], |row| row.get(0)).unwrap();
        assert_eq!(harness, "claude", "a refused switch must leave the chat intact");
    }

    #[test]
    fn aside_creation_returns_exact_id_and_inherits_source_scope_atomically() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, true);
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd,kind,depth) VALUES('source','w','codex','Source','idle','estimated','/tmp/sessions-demo','orchestrator',0)", [],
            ).unwrap();
            session_forest::SessionForest::new(&db).append(
                "source", session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"Keep the repository context"}),
            ).unwrap();
        }
        let (aside_id, carried, native_fork) = core.create_aside_chat_id(
            "source", &Harness::Codex, Some("stub-standard"), Some("Check"),
        ).unwrap();
        // The stub codex adapter cannot fork (no app-server schema on the test
        // path), so the aside falls back to the projected handoff brief.
        assert!(carried);
        assert!(!native_fork);
        let db = core.db.lock().unwrap();
        let (workspace_id, cwd): (Option<String>, Option<String>) = db.query_row(
            "SELECT workspace_id,cwd FROM sessions WHERE id=?1", params![aside_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(workspace_id.as_deref(), Some("w"));
        assert_eq!(cwd.as_deref(), Some("/tmp/sessions-demo"));
        let handoffs: i64 = db.query_row(
            "SELECT COUNT(*) FROM session_entries WHERE session_id=?1 AND kind='handoff.brief'",
            params![aside_id], |row| row.get(0),
        ).unwrap();
        assert_eq!(handoffs, 1);
    }

    #[test]
    fn fork_eligibility_belongs_to_codex_on_a_stored_idle_thread() {
        assert!(aside_fork_eligible(
            "codex", "codex", Some("parent-thread"), false, true,
        ));
        // The fork verb belongs to the thread's owner: a Claude aside from a
        // Codex chat reads the projected brief instead.
        assert!(!aside_fork_eligible(
            "claude", "codex", Some("parent-thread"), false, true,
        ));
        assert!(!aside_fork_eligible(
            "codex", "claude", Some("parent-thread"), false, true,
        ));
        // No stored thread, nothing to fork.
        assert!(!aside_fork_eligible("codex", "codex", None, false, true));
        assert!(!aside_fork_eligible("codex", "codex", Some("  "), false, true));
        // A turn in flight is a fork race: wait for the boundary.
        assert!(!aside_fork_eligible(
            "codex", "codex", Some("parent-thread"), true, true,
        ));
        // An installed Codex without thread/fork cannot fork.
        assert!(!aside_fork_eligible(
            "codex", "codex", Some("parent-thread"), false, false,
        ));
    }

    #[test]
    fn aside_fork_points_the_head_at_the_source_thread_for_a_native_start() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, true);
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,cwd,kind,depth,provider_session_id) VALUES('forksource','w','codex','Source','idle','estimated','/tmp/sessions-demo','orchestrator',0,'parent-thread')",
                [],
            ).unwrap();
            session_forest::SessionForest::new(&db).append(
                "forksource", session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"Keep the repository context"}),
            ).unwrap();
        }
        let (aside_id, _carried, native_fork) = core.create_aside_chat_id(
            "forksource", &Harness::Codex, Some("stub-standard"), Some("Check"),
        ).unwrap();
        let can_fork_here = aside_fork_eligible(
            "codex", "codex", Some("parent-thread"), false,
            crate::codex_adapter::supports_native_fork(),
        );
        assert_eq!(native_fork, can_fork_here, "eligibility is decided by the installed codex, not the test");
        let db = core.db.lock().unwrap();
        let (provider_id, head_mode, fidelity): (Option<String>, String, String) = db.query_row(
            "SELECT s.provider_session_id, COALESCE(h.restoration_mode,'fresh'), s.continuation_fidelity FROM sessions s LEFT JOIN session_heads h ON h.session_id=s.id WHERE s.id=?1",
            params![aside_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        if native_fork {
            assert_eq!(provider_id.as_deref(), Some("parent-thread"));
            assert_eq!(head_mode, "native_fork");
            assert_eq!(fidelity, "native");
        } else {
            // No fork support on this machine: the aside still carries the
            // projected brief and nothing claims a native thread.
            assert_eq!(provider_id, None);
            assert_ne!(head_mode, "native_fork");
        }
        // Either way the parent session was never written to.
        let source_entries: i64 = db.query_row(
            "SELECT COUNT(*) FROM session_entries WHERE session_id='forksource'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(source_entries, 1, "the source conversation must not gain entries from an aside");
    }

    #[test]
    fn forest_digest_is_stable_until_a_store_input_changes() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        let plan = core.plan_workspace_session("w", false).unwrap();
        core.persist_workspace_session(plan, None).unwrap();
        let session_id = only_session_id(&core);
        // A worker and a sibling chat in this workspace, and a chat in another.
        core.db
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO workspaces(id,project_id,title,path,status,created_at) VALUES('w2',NULL,'Other','/tmp/sessions-other','idle','now');
                 INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('worker-1','w','codex','Worker','working','reported');
                 INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('sibling','w','codex','Sibling','working','reported');
                 INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('elsewhere','w2','codex','Elsewhere','working','reported');",
            )
            .unwrap();
        let baseline = core.session_forest_digest(&session_id).unwrap();
        assert_eq!(
            baseline,
            core.session_forest_digest(&session_id).unwrap(),
            "an unchanged session yields an unchanged digest"
        );
        let exec = |sql: &str| {
            core.db.lock().unwrap().execute(sql, params![session_id]).unwrap();
        };
        let plain = |sql: &str| core.db.lock().unwrap().execute_batch(sql).unwrap();
        let digest = || core.session_forest_digest(&session_id).unwrap();

        // An appended forest entry.
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::SessionStatus,
                    serde_json::json!({"status":"working"}),
                )
                .unwrap();
        }
        let after_entry = digest();
        assert_ne!(baseline, after_entry, "entry appends invalidate");

        // A head move.
        exec(
            "INSERT INTO session_heads(session_id,restoration_mode,resume_eligibility,updated_at)
             VALUES(?1,'fresh','fresh','2026-08-20T10:00:00Z')
             ON CONFLICT(session_id) DO UPDATE SET updated_at='2026-08-20T10:00:00Z'",
        );
        let after_head = digest();
        assert_ne!(after_entry, after_head, "head updates invalidate");

        // This chat's turn usage, and a worker's spawn charge on the same turn
        // recorded under the worker's own session id.
        exec("INSERT INTO usage_ledger(workspace_id,session_id,turn_id,source,created_at) VALUES('w',?1,'turn-1','test','now')");
        let after_usage = digest();
        assert_ne!(after_head, after_usage, "this chat's usage invalidates");
        plain("INSERT INTO usage_ledger(workspace_id,session_id,turn_id,source,created_at) VALUES('w','worker-1','turn-1','policy.spawn.standard','now')");
        let after_spawn = digest();
        assert_ne!(after_usage, after_spawn, "a spawn charge on this chat's turn invalidates");

        // A reason event on the workspace.
        plain("INSERT INTO events(source,kind,entity_id,body,created_at) VALUES('supervisor','test.reason','w','because','now')");
        let after_event = digest();
        assert_ne!(after_spawn, after_event, "workspace events invalidate");

        // A lease and a queued request in this workspace.
        plain("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,owned_paths,write_mode,lease_status,expires_at,created_at,updated_at)
              VALUES('worker-1','w','implementation','standard','code','[]','isolated','active','later','now','now')");
        let after_lease = digest();
        assert_ne!(after_event, after_lease, "workspace leases invalidate");

        assert_eq!(after_lease, digest(), "quiescence is stable again");

        // Activity that this chat's snapshot never reads: another workspace's
        // usage, events and leases, another chat's usage on its own turn, and
        // another chat's entries.
        {
            let db = core.db.lock().unwrap();
            db.execute_batch(
                "INSERT INTO usage_ledger(workspace_id,session_id,turn_id,source,created_at) VALUES('w2','elsewhere','turn-9','test','now');
                 INSERT INTO usage_ledger(workspace_id,session_id,turn_id,source,created_at) VALUES('w','sibling','turn-2','test','now');
                 INSERT INTO events(source,kind,entity_id,body,created_at) VALUES('supervisor','test.reason','w2','elsewhere','now');
                 INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,owned_paths,write_mode,lease_status,expires_at,created_at,updated_at)
                   VALUES('elsewhere','w2','implementation','standard','code','[]','isolated','active','later','now','now');",
            )
            .unwrap();
        }
        core.create_chat(&Harness::Codex, Some("stub-standard"), Some("Elsewhere"))
            .unwrap();
        let other: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM sessions WHERE workspace_id IS NULL", [], |row| row.get(0))
            .unwrap();
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &other,
                    session_forest::EntryKind::SessionStatus,
                    serde_json::json!({"status":"working"}),
                )
                .unwrap();
        }
        assert_eq!(
            after_lease,
            digest(),
            "work this chat's snapshot does not read must not force a refetch"
        );
    }

    #[test]
    fn a_snapshot_carries_its_latest_turn_usage_and_honours_a_page_limit() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        let plan = core.plan_workspace_session("w", false).unwrap();
        core.persist_workspace_session(plan, None).unwrap();
        let session_id = only_session_id(&core);
        {
            let db = core.db.lock().unwrap();
            db.execute_batch(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('worker-1','w','codex','Worker','working','reported');
                 INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('sibling','w','codex','Sibling','working','reported');",
            )
            .unwrap();
            for (row_session, turn, source) in [
                (session_id.as_str(), "turn-0", "provider.codex"),
                (session_id.as_str(), "turn-1", "provider.codex"),
                ("worker-1", "turn-1", "policy.spawn.standard"),
                ("sibling", "turn-2", "provider.codex"),
            ] {
                db.execute(
                    "INSERT INTO usage_ledger(workspace_id,session_id,turn_id,capability_units,source,created_at) VALUES('w',?1,?2,2,?3,'now')",
                    params![row_session, turn, source],
                )
                .unwrap();
            }
            let forest = session_forest::SessionForest::new(&db);
            for index in 0..30 {
                forest
                    .append(
                        &session_id,
                        session_forest::EntryKind::SessionStatus,
                        serde_json::json!({"status":"working","detail":format!("step {index}")}),
                    )
                    .unwrap();
            }
        }
        let unavailable = || serde_json::json!({"status":"unavailable"});
        let full = core
            .session_forest_snapshot_with_repository_state(&session_id, unavailable())
            .unwrap();
        // The newest turn this chat recorded, including a worker's spawn
        // charge on it, and nothing from older turns or other chats.
        let turns: Vec<(&str, &str)> = full
            .usage
            .iter()
            .map(|row| (row.turn_id.as_deref().unwrap_or(""), row.source.as_str()))
            .collect();
        assert_eq!(turns, vec![("turn-1", "provider.codex"), ("turn-1", "policy.spawn.standard")]);

        // An active turn wins over the newest recorded one.
        core.db
            .lock()
            .unwrap()
            .execute("UPDATE sessions SET active_turn_id='turn-0' WHERE id=?1", params![session_id])
            .unwrap();
        let active = core
            .session_forest_snapshot_with_repository_state(&session_id, unavailable())
            .unwrap();
        assert_eq!(active.usage.len(), 1);
        assert_eq!(active.usage[0].turn_id.as_deref(), Some("turn-0"));

        let page = core
            .session_forest_page_with_repository_state(&session_id, unavailable(), snapshot_entry_limit(Some(8)))
            .unwrap();
        assert_eq!(page.entry_window.returned, 8);
        assert_eq!(page.entry_window.total, full.entry_window.total);
        assert_eq!(page.entries[..], full.entries[full.entries.len() - 8..]);
        assert_eq!(page.leaves, full.leaves);
        assert_eq!(snapshot_entry_limit(None), store::SNAPSHOT_ENTRY_WINDOW);
        assert_eq!(snapshot_entry_limit(Some(0)), 1);
        assert_eq!(snapshot_entry_limit(Some(50_000)), store::SNAPSHOT_ENTRY_WINDOW);
    }

    #[test]
    fn a_direct_chat_digest_ignores_every_workspace() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        core.create_chat(&Harness::Codex, Some("stub-standard"), Some("Direct"))
            .unwrap();
        let session_id = only_session_id(&core);
        let baseline = core.session_forest_digest(&session_id).unwrap();
        core.db
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO usage_ledger(workspace_id,session_id,turn_id,source,created_at) VALUES('w','someone','turn-1','test','now');
                 INSERT INTO events(source,kind,entity_id,body,created_at) VALUES('supervisor','test.reason','w','because','now');",
            )
            .unwrap();
        assert_eq!(baseline, core.session_forest_digest(&session_id).unwrap());
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::SessionStatus,
                    serde_json::json!({"status":"working"}),
                )
                .unwrap();
        }
        assert_ne!(baseline, core.session_forest_digest(&session_id).unwrap());
    }

    #[test]
    fn history_digest_ignores_sibling_workspace_activity_while_full_digest_moves() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        let plan = core.plan_workspace_session("w", false).unwrap();
        core.persist_workspace_session(plan, None).unwrap();
        let session_id = only_session_id(&core);
        core.db
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('sibling','w','codex','Sibling','working','reported');
                 INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('worker-1','w','codex','Worker','working','reported');",
            )
            .unwrap();
        let parts = || core.session_forest_digest_parts(&session_id).unwrap();
        let plain = |sql: &str| core.db.lock().unwrap().execute_batch(sql).unwrap();

        let baseline = parts();
        // Sibling session event in the same workspace: full digest moves, history_digest holds.
        plain("INSERT INTO events(source,kind,entity_id,body,created_at) VALUES('user','session.archived','sibling','archived','now')");
        let after_event = parts();
        assert_ne!(baseline.digest, after_event.digest, "sibling event moves full digest");
        assert_eq!(baseline.history_digest, after_event.history_digest, "sibling event leaves history_digest unchanged");

        // Workspace lease: full digest moves, history_digest holds.
        plain("INSERT INTO worker_leases(session_id,workspace_id,role,capability_tier,task_family,owned_paths,write_mode,lease_status,expires_at,created_at,updated_at)
               VALUES('worker-1','w','implementation','standard','code','[]','isolated','active','later','now','now')");
        let after_lease = parts();
        assert_ne!(after_event.digest, after_lease.digest, "workspace lease moves full digest");
        assert_eq!(baseline.history_digest, after_lease.history_digest, "workspace lease leaves history_digest unchanged");

        // Worker runtime in the same workspace: full digest moves, history_digest holds.
        plain("INSERT INTO worker_runtime(session_id,parent_session_id,lifecycle_state,task_family,compatibility_key,updated_at)
               VALUES('worker-1','sibling','running','code','k','now')");
        let after_runtime = parts();
        assert_ne!(after_lease.digest, after_runtime.digest, "workspace runtime moves full digest");
        assert_eq!(baseline.history_digest, after_runtime.history_digest, "workspace runtime leaves history_digest unchanged");

        // Worker queue row in the same workspace: full digest moves, history_digest holds.
        plain("INSERT INTO worker_queue(id,parent_session_id,workspace_id,turn_id,request,actual_model,created_at,updated_at)
               VALUES('q-1','sibling','w','turn-1','{}','stub-standard','now','now')");
        let after_queue = parts();
        assert_ne!(after_runtime.digest, after_queue.digest, "workspace queue moves full digest");
        assert_eq!(baseline.history_digest, after_queue.history_digest, "workspace queue leaves history_digest unchanged");

        // This session's own entry append moves both.
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::SessionStatus,
                    serde_json::json!({"status":"working"}),
                )
                .unwrap();
        }
        let after_own_entry = parts();
        assert_ne!(after_queue.digest, after_own_entry.digest, "own entry moves full digest");
        assert_ne!(after_queue.history_digest, after_own_entry.history_digest, "own entry moves history_digest");

        // This session's own head move moves both.
        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO session_heads(session_id,restoration_mode,resume_eligibility,updated_at)
                 VALUES(?1,'fresh','fresh','2026-12-22T00:00:00Z')
                 ON CONFLICT(session_id) DO UPDATE SET updated_at='2026-12-22T00:00:00Z'",
                params![session_id],
            )
            .unwrap();
        let after_own_head = parts();
        assert_ne!(after_own_entry.digest, after_own_head.digest, "own head moves full digest");
        assert_ne!(after_own_entry.history_digest, after_own_head.history_digest, "own head moves history_digest");
    }

    #[test]
    fn forest_digest_rejects_unknown_sessions_like_the_snapshot_does() {
        let (_scratch, core) = fixture();
        assert!(core.session_forest_digest("no-such-session").is_err());
    }

    /// The measurable half of the polling fix: per-poll cost of the digest
    /// versus building and serializing the full snapshot for a 5k-entry
    /// session. Run with:
    /// `cargo test -p bridge-core forest_digest_poll_cost -- --ignored --nocapture`
    #[test]
    #[ignore = "benchmark: prints poll-cost numbers, no assertions beyond sanity"]
    fn forest_digest_poll_cost() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('bench-s','w','codex','Bench','working','reported')",
                [],
            )
            .unwrap();
        let session_id = only_session_id(&core);
        {
            let db = core.db.lock().unwrap();
            let forest = session_forest::SessionForest::new(&db);
            for index in 0..5_000 {
                forest
                    .append(
                        &session_id,
                        session_forest::EntryKind::SessionStatus,
                        serde_json::json!({"status":"working","detail":format!("turn {index} of a long conversation with realistic payload text")}),
                    )
                    .unwrap();
            }
        }
        let iterations = 100u32;
        let db = core.db.lock().unwrap();

        let start = std::time::Instant::now();
        let mut snapshot_bytes = 0usize;
        for _ in 0..iterations {
            let snapshot = session_forest_snapshot_with_repository_state(
                &db,
                &session_id,
                serde_json::json!({"status":"unavailable"}),
            )
            .unwrap();
            snapshot_bytes = serde_json::to_string(&snapshot).unwrap().len();
        }
        let full_elapsed = start.elapsed();

        let start = std::time::Instant::now();
        let mut digest_bytes = 0usize;
        for _ in 0..iterations {
            digest_bytes = session_forest_digest(&db, &session_id).unwrap().len();
        }
        let digest_elapsed = start.elapsed();

        println!(
            "full-snapshot poll: {:?}/iter, {snapshot_bytes} bytes/iter",
            full_elapsed / iterations
        );
        println!(
            "digest poll:        {:?}/iter, {digest_bytes} bytes/iter",
            digest_elapsed / iterations
        );
        assert!(digest_bytes < 512);
        assert!(snapshot_bytes > 100_000);
    }

    #[test]
    fn create_chat_persists_a_scratch_dir_direct_session() {
        let (_scratch, core) = fixture();
        let snapshot = core
            .create_chat(&Harness::Codex, Some("stub-fast"), Some("  Billing  "))
            .unwrap();
        assert_eq!(snapshot.sessions.len(), 1);
        let db = core.db.lock().unwrap();
        let (kind, label, model, cwd): (String, String, Option<String>, String) = db
            .query_row("SELECT kind,label,model,cwd FROM sessions", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .unwrap();
        assert_eq!(kind, "direct");
        assert_eq!(label, "Billing");
        assert_eq!(model.as_deref(), Some("stub-fast"));
        assert!(
            cwd.contains("chats"),
            "direct chats run in a private scratch dir: {cwd}"
        );
    }

    #[test]
    fn a_purposed_chat_records_its_purpose_and_refuses_unknown_ones() {
        let (_scratch, core) = fixture();
        core.create_purposed_chat(&Harness::Claude, None, Some("Storage"), Some("storage"))
            .unwrap();
        let purpose: Option<String> = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT purpose FROM sessions WHERE title='Storage'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(purpose.as_deref(), Some("storage"));
        core.create_purposed_chat(&Harness::Claude, None, Some("Notes"), Some("notes")).unwrap();
        assert!(core
            .create_purposed_chat(&Harness::Claude, None, None, Some("anything"))
            .is_err());
    }

    #[test]
    fn create_chat_defaults_the_label_when_the_title_is_blank() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, Some("   "))
            .unwrap();
        let db = core.db.lock().unwrap();
        let label: String = db
            .query_row("SELECT label FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(label, "New chat");
    }

    #[test]
    fn create_chat_rolls_back_the_session_when_its_event_cannot_be_recorded() {
        let (_scratch, core) = fixture();
        core.db
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER reject_chat_created
                 BEFORE INSERT ON events
                 WHEN NEW.kind='chat.created'
                 BEGIN SELECT RAISE(ABORT, 'event rejected'); END;",
            )
            .unwrap();

        assert!(core.create_chat_id(&Harness::Codex, None, None).is_err());
        let db = core.db.lock().unwrap();
        let sessions: i64 = db
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(sessions, 0, "the failed audit event must not leave a ghost chat");
    }

    #[test]
    fn activate_session_entry_moves_the_head_and_records_the_event() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('s','w','codex','S','idle','reported')", []).unwrap();
            db.execute("INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at) VALUES('e1','s',NULL,1,'user.message','{}','now'),('e2','s','e1',2,'assistant.message','{}','now')", []).unwrap();
            db.execute("INSERT INTO session_heads(session_id,active_entry_id,restoration_mode,updated_at) VALUES('s','e2','fresh','now')", []).unwrap();
        }
        let mut events = core.events.subscribe();
        let snapshot = core.activate_session_entry("s", "e1").unwrap();
        assert_eq!(
            snapshot.head.unwrap().active_entry_id.as_deref(),
            Some("e1")
        );
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::StateChanged
        ));
        let db = core.db.lock().unwrap();
        assert!(db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE kind='session.head_moved' AND entity_id='s')",
                [],
                |row| row.get::<_, bool>(0),
            )
            .unwrap());
    }

    #[test]
    fn activate_session_entry_rolls_back_and_publishes_nothing_when_audit_fails() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('s','w','codex','S','idle','reported')", []).unwrap();
            db.execute("INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at) VALUES('e1','s',NULL,1,'user.message','{}','now'),('e2','s','e1',2,'assistant.message','{}','now')", []).unwrap();
            db.execute("INSERT INTO session_heads(session_id,active_entry_id,restoration_mode,updated_at) VALUES('s','e2','fresh','now')", []).unwrap();
            db.execute_batch(
                "CREATE TRIGGER fail_head_audit BEFORE INSERT ON events
                 WHEN NEW.kind='session.head_moved'
                 BEGIN SELECT RAISE(FAIL, 'injected audit failure'); END;",
            )
            .unwrap();
        }
        let mut events = core.events.subscribe();
        assert!(core.activate_session_entry("s", "e1").is_err());
        assert!(
            events.try_recv().is_err(),
            "a rolled-back head move must publish nothing"
        );
        let active: String = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT active_entry_id FROM session_heads WHERE session_id='s'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            active, "e2",
            "the head move and audit must roll back together"
        );
    }

    #[test]
    fn plan_workspace_session_validates_isolation_and_resolves_a_selection() {
        let (_scratch, core) = fixture();
        assert!(matches!(
            core.plan_workspace_session("missing", false),
            Err(BridgeError::Db(_))
        ));

        seed_workspace(&core, false);
        let error = core.plan_workspace_session("w", true).unwrap_err();
        assert!(
            error.to_string().contains("Connect a Git repository"),
            "{error}"
        );

        let plan = core.plan_workspace_session("w", false).unwrap();
        assert_eq!(plan.selection.adapter_id, "codex");
        assert!(
            plan.selection.model.as_deref()
                .is_some_and(|model| model.starts_with("stub-")),
            "selection must come from the registered adapter, got {}",
            plan.selection.model.as_deref().unwrap_or("default")
        );
        assert_eq!(plan.workspace_title, "Payments API");
        assert!(plan.worktree_source.is_none());
    }

    #[test]
    fn a_worktree_in_a_repository_with_no_commits_is_refused_in_plain_words() {
        let scratch = tempfile::tempdir().unwrap();
        let repo = std::fs::canonicalize(scratch.path()).unwrap().join("new");
        std::fs::create_dir(&repo).unwrap();
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success());
        let worktrees = scratch.path().join("worktrees");
        let error = prepare_workspace_worktree(&worktrees, "New", &repo, "session-1", WorkspaceSessionKind::Direct).unwrap_err();
        assert!(error.to_string().contains("no commits yet"), "{error}");
        assert!(!worktrees.exists(), "nothing is left behind");
    }

    #[test]
    fn plan_workspace_session_requires_a_registered_adapter() {
        let scratch = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(scratch.path());
        seed_workspace(&core, false);
        let error = core.plan_workspace_session("w", false).unwrap_err();
        assert!(
            error.to_string().contains("no available adapter"),
            "{error}"
        );
    }

    #[test]
    fn persist_workspace_session_records_the_orchestrator_row() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        let plan = core.plan_workspace_session("w", false).unwrap();
        let snapshot = core.persist_workspace_session(plan, None).unwrap();
        assert_eq!(snapshot.sessions.len(), 1);
        let db = core.db.lock().unwrap();
        let (kind, cwd, harness): (String, String, String) = db
            .query_row("SELECT kind,cwd,harness FROM sessions", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap();
        assert_eq!(kind, "orchestrator");
        assert_eq!(
            cwd, "/tmp/sessions-demo",
            "cwd falls back to the workspace path"
        );
        assert_eq!(harness, "codex");
        assert!(db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE kind='session.created')",
                [],
                |row| row.get::<_, bool>(0),
            )
            .unwrap());
    }

    #[test]
    fn direct_workspace_session_persists_direct_kind_in_workspace() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        let plan = core
            .plan_workspace_session_with_model("w", false, WorkspaceSessionKind::Direct, None, None)
            .unwrap();
        core.persist_workspace_session(plan, None).unwrap();
        let row: (String, Option<String>, String, String, i64) = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT kind,workspace_id,cwd,label,depth FROM sessions",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            row,
            (
                "direct".into(),
                Some("w".into()),
                "/tmp/sessions-demo".into(),
                "Chat".into(),
                0
            )
        );
    }

    #[test]
    fn direct_workspace_checkout_is_inventoried_as_direct() {
        let (scratch, core) = fixture();
        seed_workspace(&core, false);
        let plan = core.plan_workspace_session_with_model(
            "w", false, WorkspaceSessionKind::Direct, Some(&Harness::Codex), Some("stub-fast"),
        ).unwrap();
        let worktree = OrchestratorWorktree {
            path: scratch.path().join("direct-checkout"),
            branch: "bridge/direct-test".into(),
        };
        std::fs::create_dir(&worktree.path).unwrap();
        core.persist_workspace_session(plan, Some(worktree)).unwrap();
        let kind: String = core.db.lock().unwrap().query_row(
            "SELECT kind FROM worktrees", [], |row| row.get(0),
        ).unwrap();
        assert_eq!(kind, crate::worktree_registry::KIND_DIRECT);
    }

    #[test]
    fn direct_workspace_uses_selected_model_at_creation() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);

        let plan = core
            .plan_workspace_session_with_model(
                "w",
                false,
                WorkspaceSessionKind::Direct,
                Some(&Harness::Codex),
                Some("stub-fast"),
            )
            .unwrap();
        core.persist_workspace_session(plan, None).unwrap();
        let row: (String, String, String) = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT kind,harness,model FROM sessions", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap();
        assert_eq!(row, ("direct".into(), "codex".into(), "stub-fast".into()));
    }

    #[test]
    fn direct_workspace_needs_no_orchestrator_model_catalog() {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let mut registry = adapters::AdapterRegistry::empty();
        registry.register(Box::new(StubAdapter {
            catalog_empty: true,
            expected_model: None,
        })).unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        seed_workspace(&core, false);
        assert!(core.plan_workspace_session("w", false).is_err());
        let plan = core.plan_workspace_session_with_model(
            "w", false, WorkspaceSessionKind::Direct, Some(&Harness::Cursor), None,
        ).unwrap();
        core.persist_workspace_session(plan, None).unwrap();
        let row: (String, String, Option<String>) = core.db.lock().unwrap().query_row(
            "SELECT kind,harness,model FROM sessions", [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!(row, ("direct".into(), "cursor".into(), None));
    }

    /// Records every launch's instructions, then refuses to start, so a test
    /// can read exactly what Bridge would have handed the provider.
    struct CapturingAdapter {
        instructions: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    }
    impl adapters::HarnessAdapter for CapturingAdapter {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            adapters::HarnessAdapter::descriptor(&StubAdapter {
                catalog_empty: false,
                expected_model: None,
            })
        }
        fn start(
            &self,
            request: adapters::StartRequest<'_>,
        ) -> Result<adapters::StartedAdapter, BridgeError> {
            self.instructions
                .lock()
                .unwrap()
                .push(request.instructions.unwrap_or_default().to_owned());
            Err(BridgeError::Adapter(
                "capturing adapter cannot start".into(),
            ))
        }
        fn resume(
            &self,
            _: adapters::ResumeRequest<'_>,
        ) -> Result<adapters::StartedAdapter, BridgeError> {
            Err(BridgeError::Adapter(
                "capturing adapter cannot resume".into(),
            ))
        }
        fn supports_native_resume(&self) -> bool {
            false
        }
        fn normalize(&self, _: &Value) -> Vec<agent::NormalizedEvent> {
            Vec::new()
        }
    }

    fn launched_instructions(kind: WorkspaceSessionKind) -> Vec<String> {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut registry = adapters::AdapterRegistry::empty();
        registry
            .register(Box::new(CapturingAdapter {
                instructions: captured.clone(),
            }))
            .unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        seed_workspace(&core, false);
        let plan = core.plan_workspace_session_with_model("w", false, kind, None, None).unwrap();
        core.persist_workspace_session(plan, None).unwrap();
        let id = only_session_id(&core);
        let core = std::sync::Arc::new(core);
        // Twice: the first turn and a later one both read the stored kind.
        for _ in 0..2 {
            let error = crate::live_turn::start_chat(&core, id.clone()).unwrap_err();
            assert!(
                error.to_string().contains("capturing adapter cannot start"),
                "{error}"
            );
        }
        let launches = captured.lock().unwrap().clone();
        assert_eq!(launches.len(), 2);
        launches
    }

    #[test]
    fn direct_workspace_session_launches_without_bridge_briefing() {
        for instructions in launched_instructions(WorkspaceSessionKind::Direct) {
            assert!(
                !instructions.contains("starter orchestrator"),
                "{instructions}"
            );
            assert!(!instructions.contains("bridge_role"), "{instructions}");
            assert!(
                !instructions.contains("delegation_protocol"),
                "{instructions}"
            );
        }
        // The same launch path in orchestrator mode still carries both, so the
        // absence above is the mode's doing, not the fixture's.
        for instructions in launched_instructions(WorkspaceSessionKind::Orchestrator) {
            assert!(
                instructions.contains("starter orchestrator"),
                "{instructions}"
            );
            assert!(
                instructions.contains("delegation_protocol"),
                "{instructions}"
            );
        }
    }

    #[test]
    fn failed_persistence_removes_the_created_worktree() {
        let (scratch, core) = fixture();
        // Real repository + worktree so the compensating removal is real.
        let repo = scratch.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "bridge-test@example.invalid"],
            vec!["config", "user.name", "Bridge Test"],
            vec!["config", "commit.gpgsign", "false"],
        ] {
            assert!(std::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(repo.join("base.txt"), "base\n").unwrap();
        for args in [vec!["add", "."], vec!["commit", "-m", "fixture", "-q"]] {
            assert!(std::process::Command::new("git")
                .args(&args)
                .current_dir(&repo)
                .status()
                .unwrap()
                .success());
        }
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO projects(id,name,path,created_at) VALUES('p','Demo',?1,'now')",
                params![repo.to_string_lossy()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO workspaces(id,project_id,title,path,status,created_at) VALUES('w','p','Payments API',?1,'idle','now')",
                params![repo.to_string_lossy()],
            )
            .unwrap();
        }
        let plan = core.plan_workspace_session("w", true).unwrap();
        let worktree = prepare_orchestrator_worktree(
            &core.worktrees,
            plan.workspace_title(),
            Path::new(plan.worktree_source().unwrap()),
            plan.session_id(),
        )
        .unwrap();
        assert!(worktree.path.exists());
        // Force the insert to fail: a session with the planned id already exists.
        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES(?1,'w','codex','占','idle','reported')",
                params![plan.session_id()],
            )
            .unwrap();
        let result = core.persist_workspace_session(plan, Some(worktree.clone()));
        assert!(result.is_err());
        assert!(
            !worktree.path.exists(),
            "failed persistence must remove the worktree"
        );
    }

    /// A harness change clears the backend binding with the provider session
    /// id; a same-harness model change keeps it. The binding's agent is read
    /// from the harness column, so a stale backend id under a new harness
    /// bricks every later launch.
    #[test]
    fn switching_harness_clears_the_backend_binding_and_model_alone_keeps_it() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id = only_session_id(&core);
        let read_backend = || -> Option<String> {
            core.db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT backend_id FROM sessions WHERE id=?1",
                    params![session_id],
                    |row| row.get(0),
                )
                .unwrap()
        };
        let set_backend = |value: &str| {
            core.db
                .lock()
                .unwrap()
                .execute(
                    "UPDATE sessions SET backend_id=?2,backend_version='1.0.0' WHERE id=?1",
                    params![session_id, value],
                )
                .unwrap();
        };
        set_backend("claude.agent-sdk");

        // Same harness, different model: the binding survives.
        persist_chat_model_selection(
            &core.db.lock().unwrap(),
            &session_id,
            "claude",
            Some("opus"),
            CapabilityTier::Fast,
            ("claude", None),
            true,
            None,
        )
        .unwrap();
        assert_eq!(read_backend().as_deref(), Some("claude.agent-sdk"));

        // Different harness: binding and provider session id both go.
        persist_chat_model_selection(
            &core.db.lock().unwrap(),
            &session_id,
            "codex",
            Some("gpt-5.3-codex"),
            CapabilityTier::Fast,
            ("claude", Some("opus")),
            false,
            None,
        )
        .unwrap();
        assert_eq!(read_backend(), None, "a different agent has nothing to continue");
    }

    #[test]
    fn switch_summary_is_skipped_without_a_hot_provider() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id = only_session_id(&core);
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text":"we decided to change src/app.ts"}),
                )
                .unwrap();
        }
        // No adapter runtime is registered for this chat, so there is nobody
        // to ask: the plan must decline without touching the forest.
        assert!(core.plan_switch_summary(&session_id).unwrap().is_none());
        let db = core.db.lock().unwrap();
        let kinds: Vec<String> = db
            .prepare("SELECT kind FROM session_entries WHERE session_id=?1 AND kind LIKE 'compaction%'")
            .unwrap()
            .query_map(params![session_id], |row| row.get(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(kinds.is_empty(), "no compaction traffic was appended");
    }

    /// The floor is a magic number, so what needs pinning is that it lands
    /// between the two cases it exists to separate: the "hi" that produced a
    /// refusal in the transcript, and a session with real work in it.
    #[test]
    fn the_switch_summary_floor_separates_a_greeting_from_real_work() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id = only_session_id(&core);
        core.adapters.lock().unwrap().insert(
            session_id.clone(),
            Box::new(RecordingRuntime {
                interrupted: Default::default(),
                usage_requested: Default::default(),
            }),
        );
        let append = |kind: session_forest::EntryKind, payload: serde_json::Value| {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(&session_id, kind, payload)
                .unwrap();
        };

        // The field failure this floor missed the first time: a greeting-only
        // chat measured 13k tokens because the *branch* estimate counts the
        // injected instructions. Reproduce that shape — one bulky machine
        // entry dwarfing a two-line conversation — and require the floor to
        // read only the conversation.
        append(
            session_forest::EntryKind::SessionStatus,
            serde_json::json!({"status": "ready", "detail": "Compiled orchestration prompt. ".repeat(700)}),
        );
        append(session_forest::EntryKind::UserMessage, serde_json::json!({"text":"hi"}));
        append(
            session_forest::EntryKind::AssistantMessage,
            serde_json::json!({"role":"assistant","text":"Hey! What are we building?"}),
        );
        let db_estimates = || {
            let db = core.db.lock().unwrap();
            (
                compaction_controller::active_token_estimate(&db, &session_id).unwrap(),
                compaction_controller::conversation_token_estimate(&db, &session_id).unwrap(),
            )
        };
        let (branch_tokens, conversation_tokens) = db_estimates();
        assert!(
            branch_tokens >= SWITCH_SUMMARY_MIN_TOKENS,
            "the trap: the full branch already clears the floor, estimated {branch_tokens}"
        );
        assert!(
            conversation_tokens < SWITCH_SUMMARY_MIN_TOKENS,
            "the conversation itself sits under it, estimated {conversation_tokens}"
        );
        assert!(
            core.plan_switch_summary(&session_id).unwrap().is_none(),
            "the hot-path planner must apply the floor, not only compute an estimate below it"
        );
        let compaction_requests = || {
            core.db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM session_entries WHERE session_id=?1 AND kind='compaction.requested'",
                    params![session_id],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap()
        };
        assert_eq!(compaction_requests(), 0, "the skipped summary must not touch the forest");

        // Now the same session with actual work in it. Sizes are the point, so
        // the payloads carry real bulk rather than a token_estimate override.
        for index in 0..8 {
            append(
                session_forest::EntryKind::AssistantMessage,
                serde_json::json!({
                    "role": "assistant",
                    "text": format!("Refactored the token store for the {index}th time. {}", "Details of what changed and why, at the length a real turn runs to. ".repeat(12)),
                }),
            );
        }
        let (_, working_tokens) = db_estimates();
        assert!(
            working_tokens >= SWITCH_SUMMARY_MIN_TOKENS,
            "a session with real history must clear the floor, estimated {working_tokens}"
        );
        assert!(
            core.plan_switch_summary(&session_id).unwrap().is_some(),
            "real history must still produce a checkpoint request"
        );
        assert_eq!(compaction_requests(), 1);
    }

    #[test]
    fn switch_summary_outcome_tracks_the_pipeline_and_timeout_cancels_it() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Codex, None, None).unwrap();
        let session_id = only_session_id(&core);
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text":"history worth summarising"}),
                )
                .unwrap();
        }
        // A cold session declines to plan a summary at all.
        assert!(core.plan_switch_summary(&session_id).unwrap().is_none());

        // Simulate what a hot session's pipeline does: begin() appends the
        // request; the reader resolves it with a terminal entry.
        let request = {
            let db = core.db.lock().unwrap();
            let prompt = compaction_controller::CompactionController::begin(
                &db,
                &session_id,
                compaction_controller::CompactionReason::BeforeDowngrade,
                100,
            )
            .unwrap().prompt()
            .expect("no compaction is in flight");
            let after_sequence: i64 = db
                .query_row(
                    "SELECT COALESCE(MAX(sequence),0) FROM session_entries WHERE session_id=?1 AND kind='compaction.requested'",
                    params![session_id],
                    |row| row.get(0),
                )
                .unwrap();
            super::SwitchSummaryRequest {
                session_id: session_id.clone(),
                prompt,
                after_sequence,
            }
        };
        assert_eq!(
            core.switch_summary_outcome(&request).unwrap(),
            super::SwitchSummaryOutcome::Pending
        );
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::Compaction,
                    serde_json::json!({"schemaVersion":1,"summary":"the typed summary"}),
                )
                .unwrap();
        }
        assert_eq!(
            core.switch_summary_outcome(&request).unwrap(),
            super::SwitchSummaryOutcome::Summarised
        );

        // A second request that times out must be cancelled, so later normal
        // replies are never misread as checkpoint output.
        {
            let db = core.db.lock().unwrap();
            compaction_controller::CompactionController::begin(
                &db,
                &session_id,
                compaction_controller::CompactionReason::BeforeDowngrade,
                120,
            )
            .unwrap().prompt()
            .expect("previous terminal cleared the way");
        }
        core.cancel_switch_summary(
            &session_id,
            "model-switch summary timed out; switch continued",
            1,
        )
        .unwrap();
        assert_eq!(
            core.switch_summary_outcome(&request).unwrap(),
            super::SwitchSummaryOutcome::Failed
        );
        let db = core.db.lock().unwrap();
        assert!(compaction_controller::CompactionController::pending(&db, &session_id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn switch_summary_outcome_ignores_terminals_older_than_the_request() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Codex, None, None).unwrap();
        let session_id = only_session_id(&core);
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text":"history worth summarising"}),
                )
                .unwrap();
        }
        // A terminal from a PREVIOUS checkpoint exists before this request.
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::Compaction,
                    serde_json::json!({"schemaVersion":1,"summary":"an older summary"}),
                )
                .unwrap();
        }
        let request = {
            let db = core.db.lock().unwrap();
            compaction_controller::CompactionController::begin(
                &db,
                &session_id,
                compaction_controller::CompactionReason::BeforeDowngrade,
                100,
            )
            .unwrap().prompt()
            .expect("the older terminal cleared the way");
            let after_sequence: i64 = db
                .query_row(
                    "SELECT COALESCE(MAX(sequence),0) FROM session_entries WHERE session_id=?1 AND kind='compaction.requested'",
                    params![session_id],
                    |row| row.get(0),
                )
                .unwrap();
            super::SwitchSummaryRequest {
                session_id: session_id.clone(),
                prompt: "summarise".into(),
                after_sequence,
            }
        };
        // The stale terminal must not answer for this request.
        assert_eq!(
            core.switch_summary_outcome(&request).unwrap(),
            super::SwitchSummaryOutcome::Pending
        );
    }

    #[test]
    fn commit_reports_what_the_next_provider_will_inherit() {
        let (_scratch, core) = fixture();

        // An empty chat carries nothing, and says so plainly.
        let empty_id = core.create_chat_id(&Harness::Claude, None, None).unwrap();
        let change = core
            .plan_chat_model_change(&empty_id, &Harness::Codex, None)
            .unwrap()
            .unwrap();
        let event = core.commit_chat_model_change(change).unwrap();
        assert_eq!(event.data["carriedContext"], serde_json::Value::Null);
        assert!(event.text.as_deref().unwrap().contains("no context carried"));

        // A chat whose branch holds a validated summary reports it. Seeded
        // through the real reconstruction path so the boundary trio
        // (checkpoint + compaction + branch.summary) matches production.
        let rich_id = core.create_chat_id(&Harness::Claude, None, None).unwrap();
        {
            let db = core.db.lock().unwrap();
            let forest = session_forest::SessionForest::new(&db);
            forest
                .append(
                    &rich_id,
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text":"we decided to change src/app.ts"}),
                )
                .unwrap();
            compaction_controller::CompactionController::record_reconstructed(
                &db,
                &rich_id,
                "chose src/app.ts".to_owned(),
                vec!["change src/app.ts".to_owned()],
                Vec::new(),
                compaction_controller::CompactionReason::BeforeDowngrade,
            )
            .unwrap();
        }
        let change = core
            .plan_chat_model_change(&rich_id, &Harness::Codex, None)
            .unwrap()
            .unwrap();
        let event = core.commit_chat_model_change(change).unwrap();
        assert_eq!(event.data["carriedContext"]["summary"], true);
        assert_eq!(event.data["carriedContext"]["decisions"], 1);
        assert_eq!(event.data["carriedContext"]["filesTouched"], 0);
        let text = event.text.as_deref().unwrap();
        assert!(text.contains("carried forward: summary + 1 decisions"), "{text}");
    }

    #[test]
    fn failed_switch_summary_commits_new_model_with_mechanical_history_only() {
        let (_scratch, core) = fixture();
        let session_id = core.create_chat_id(&Harness::Claude, None, None).unwrap();
        {
            let db = core.db.lock().unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text":"Keep this original history"}),
                )
                .unwrap();
        }
        let change = core
            .plan_chat_model_change(&session_id, &Harness::Codex, None)
            .unwrap()
            .expect("claude to codex changes the runtime");
        {
            let db = core.db.lock().unwrap();
            compaction_controller::CompactionController::begin(
                &db,
                &session_id,
                compaction_controller::CompactionReason::BeforeDowngrade,
                120,
            )
            .unwrap().prompt()
            .unwrap();
            compaction_controller::CompactionController::record_failure(
                &db,
                &session_id,
                "checkpoint metadata does not match its controller request",
                1,
            )
            .unwrap();
        }

        let event = core.commit_chat_model_change(change).unwrap();
        assert_eq!(event.data["harness"], "codex");
        assert_eq!(event.data["model"], "stub-fast");
        assert_eq!(event.data["carriedContext"]["summary"], false);
        assert_eq!(event.data["carriedContext"]["recentEntries"], 1);
        let entries = store::session_entries(&core.db.lock().unwrap(), &session_id).unwrap();
        let failure = entries
            .iter()
            .find(|entry| entry.kind == "compaction.failed")
            .unwrap();
        assert_eq!(failure.payload["trigger"], "before_downgrade");
        assert!(failure.payload["message"]
            .as_str()
            .unwrap()
            .contains("model switch continued"));
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.kind == "compaction")
                .count(),
            0,
            "a failed outgoing summary cannot create a reconstructed boundary"
        );
    }

    /// The codex stub with native resume, so switches between Codex accounts
    /// can show which of them keep the provider thread.
    struct ResumableCodexStub(StubAdapter);
    impl adapters::HarnessAdapter for ResumableCodexStub {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            self.0.descriptor()
        }
        fn start(&self, request: adapters::StartRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
            self.0.start(request)
        }
        fn resume(&self, request: adapters::ResumeRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
            self.0.resume(request)
        }
        fn supports_native_resume(&self) -> bool {
            true
        }
        fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent> {
            self.0.normalize(value)
        }
    }

    /// Codex with a shadow account (same shared home as the user's own login)
    /// and a separate one, plus Claude with one extra account.
    fn account_fixture() -> (tempfile::TempDir, BridgeCore) {
        let scratch = tempfile::tempdir().unwrap();
        let mut core = BridgeCore::for_tests(scratch.path());
        let mut registry = adapters::AdapterRegistry::empty();
        registry
            .register(Box::new(ResumableCodexStub(StubAdapter { catalog_empty: false, expected_model: None })))
            .unwrap();
        registry.register(Box::new(ResumableStubAdapter)).unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        {
            let db = core.db.lock().unwrap();
            let harnesses = agent_config::state(&db).unwrap().harnesses;
            for (id, accounts) in [
                ("codex", serde_json::json!([
                    {"id": "shadow", "label": "Shadow", "shadowHomePath": "~/.codex_shadow_test"},
                    {"id": "separate", "label": "Separate", "homePath": "~/.codex_separate_test"},
                ])),
                ("claude", serde_json::json!([
                    {"id": "personal", "label": "Personal", "homePath": "~/.claude_personal_test"},
                ])),
            ] {
                let mut config = harnesses.iter().find(|item| item.id == id).unwrap().clone();
                config.advanced = serde_json::json!({"accounts": accounts});
                agent_config::save_harness(&db, config).unwrap();
            }
        }
        (scratch, core)
    }

    fn with_thread(core: &BridgeCore, session_id: &str) {
        let db = core.db.lock().unwrap();
        db.execute("UPDATE sessions SET provider_session_id='thread-1' WHERE id=?1", params![session_id]).unwrap();
        restoration::set_head_state(&db, session_id, RestorationMode::Native, ResumeEligibility::Native, Some("thread-1")).unwrap();
    }

    fn account_and_thread(core: &BridgeCore, session_id: &str) -> (Option<String>, Option<String>) {
        core.db.lock().unwrap()
            .query_row("SELECT account,provider_session_id FROM sessions WHERE id=?1", params![session_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
    }

    #[test]
    fn account_only_switch_is_a_change() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let session_id = only_session_id(&core);
        assert!(core.plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Keep).unwrap().is_none());
        assert!(core.plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("codex")).unwrap().is_none(), "the harness id is the user's own login");
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("separate"))
            .unwrap()
            .expect("a different account is a change");
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id).0.as_deref(), Some("separate"));
        let body: String = core.db.lock().unwrap()
            .query_row("SELECT body FROM events WHERE kind='session.model_changed' ORDER BY id DESC LIMIT 1", [], |row| row.get(0))
            .unwrap();
        assert!(body.contains("Account changed from your own login to separate"), "{body}");
        let state = store::state(&core.db.lock().unwrap()).unwrap();
        assert_eq!(state.sessions[0].account.as_deref(), Some("separate"));
    }

    #[test]
    fn account_switch_across_homes_clears_the_thread() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let session_id = only_session_id(&core);
        with_thread(&core, &session_id);
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("separate"))
            .unwrap()
            .unwrap();
        assert!(!change.resumes_natively(), "a separate CODEX_HOME cannot read this thread");
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id), (Some("separate".into()), None));
    }

    #[test]
    fn account_switch_inside_a_codex_shadow_group_resumes_natively() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let session_id = only_session_id(&core);
        with_thread(&core, &session_id);
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("shadow"))
            .unwrap()
            .unwrap();
        assert!(change.resumes_natively(), "a shadow home shares the user's sessions");
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id), (Some("shadow".into()), Some("thread-1".into())));

        let back = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("codex"))
            .unwrap()
            .unwrap();
        assert!(back.resumes_natively());
        core.commit_chat_model_change(back).unwrap();
        assert_eq!(account_and_thread(&core, &session_id), (None, Some("thread-1".into())));
    }

    #[test]
    fn absent_account_keeps_the_chat_account_on_same_harness() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let session_id = only_session_id(&core);
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("shadow"))
            .unwrap()
            .unwrap();
        core.commit_chat_model_change(change).unwrap();
        // A model change alone keeps the account.
        let change = core.plan_chat_model_change(&session_id, &Harness::Codex, Some("stub-standard")).unwrap().unwrap();
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id).0.as_deref(), Some("shadow"));
        // Another harness cannot use a Codex account.
        let change = core.plan_chat_model_change(&session_id, &Harness::Claude, Some("stub-opus")).unwrap().unwrap();
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id).0, None);
        // Claude has its own.
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Claude, Some("stub-opus"), AccountRequest::Choose("personal"))
            .unwrap()
            .unwrap();
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id).0.as_deref(), Some("personal"));
    }

    /// A stub that can carry its threads across accounts, optionally under
    /// another harness id.
    struct Carrying<A> {
        inner: A,
        id: Option<&'static str>,
    }
    impl<A: adapters::HarnessAdapter + 'static> adapters::HarnessAdapter for Carrying<A> {
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
        fn descriptor(&self) -> AdapterDescriptor {
            let mut descriptor = self.inner.descriptor();
            if let Some(id) = self.id {
                descriptor.id = id.into();
            }
            descriptor
        }
        fn start(&self, request: adapters::StartRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
            self.inner.start(request)
        }
        fn resume(&self, request: adapters::ResumeRequest<'_>) -> Result<adapters::StartedAdapter, BridgeError> {
            self.inner.resume(request)
        }
        fn supports_native_resume(&self) -> bool {
            true
        }
        fn supports_cross_account_continuation(&self) -> bool {
            true
        }
        fn normalize(&self, value: &Value) -> Vec<agent::NormalizedEvent> {
            self.inner.normalize(value)
        }
    }

    /// Claude, Codex and an OpenCode-shaped stub that all claim the carry
    /// capability, each with two accounts whose homes are under the scratch
    /// folder, so nothing reads or writes a real provider home.
    fn carry_fixture() -> (tempfile::TempDir, BridgeCore, std::path::PathBuf) {
        let scratch = tempfile::tempdir().unwrap();
        let homes = scratch.path().join("homes");
        let mut core = BridgeCore::for_tests(scratch.path());
        let mut registry = adapters::AdapterRegistry::empty();
        registry.register(Box::new(Carrying { inner: ResumableStubAdapter, id: None })).unwrap();
        registry
            .register(Box::new(Carrying { inner: ResumableCodexStub(StubAdapter { catalog_empty: false, expected_model: None }), id: None }))
            .unwrap();
        registry
            .register(Box::new(Carrying { inner: ResumableCodexStub(StubAdapter { catalog_empty: false, expected_model: None }), id: Some("opencode") }))
            .unwrap();
        core.adapter_registry = std::sync::Arc::new(registry);
        {
            let db = core.db.lock().unwrap();
            let harnesses = agent_config::state(&db).unwrap().harnesses;
            for id in ["claude", "codex", "opencode"] {
                let home = |name: &str| homes.join(format!("{id}-{name}")).display().to_string();
                let accounts = serde_json::json!([
                    {"id": "work", "label": "Work", "homePath": home("work")},
                    {"id": "personal", "label": "Personal", "homePath": home("personal")},
                ]);
                let mut config = harnesses.iter().find(|item| item.id == id).unwrap().clone();
                config.advanced = serde_json::json!({"accounts": accounts});
                config.enabled = true;
                agent_config::save_harness(&db, config).unwrap();
            }
        }
        (scratch, core, homes)
    }

    /// A chat on `harness`'s `work` account, in `/w/app`, with `thread-1`.
    fn carry_chat(core: &BridgeCore, harness: Harness, model: &str) -> String {
        core.create_chat(&harness, Some(model), None).unwrap();
        let session_id = only_session_id(core);
        core.db
            .lock()
            .unwrap()
            .execute("UPDATE sessions SET account='work', cwd='/w/app' WHERE id=?1", params![session_id])
            .unwrap();
        set_thread(core, &session_id, "thread-1");
        session_forest::SessionForest::new(&core.db.lock().unwrap())
            .append(&session_id, session_forest::EntryKind::UserMessage, serde_json::json!({"text": "remember the code word heliotrope"}))
            .unwrap();
        session_id
    }

    fn last_event(core: &BridgeCore, kind: &str) -> Option<String> {
        core.db
            .lock()
            .unwrap()
            .query_row("SELECT body FROM events WHERE kind=?1 ORDER BY id DESC LIMIT 1", params![kind], |row| row.get(0))
            .optional()
            .unwrap()
    }

    fn remembered_threads(core: &BridgeCore, session_id: &str) -> i64 {
        core.db
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM session_provider_threads WHERE session_id=?1", params![session_id], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn an_account_change_on_claude_carries_the_thread_and_resumes_natively() {
        let (_scratch, core, homes) = carry_fixture();
        let session_id = carry_chat(&core, Harness::Claude, "stub-sonnet");
        let work = homes.join("claude-work/projects/-w-app/thread-1.jsonl");
        let personal = homes.join("claude-personal/projects/-w-app/thread-1.jsonl");
        std::fs::create_dir_all(work.parent().unwrap()).unwrap();
        std::fs::write(&work, "{\"turn\":1}\n").unwrap();

        let mut change = core
            .plan_chat_selection_change(&session_id, &Harness::Claude, Some("stub-sonnet"), AccountRequest::Choose("personal"))
            .unwrap()
            .unwrap();
        assert!(change.carries_thread());
        assert!(!change.resumes_natively(), "not until the transcript is copied");
        change.carry_thread();
        assert!(change.resumes_natively());
        let event = core.commit_chat_model_change(change).unwrap();
        assert_eq!(std::fs::read_to_string(&personal).unwrap(), "{\"turn\":1}\n");
        assert_eq!(account_and_thread(&core, &session_id), (Some("personal".into()), Some("thread-1".into())));
        let (mode, head_thread): (String, Option<String>) = core.db.lock().unwrap()
            .query_row("SELECT restoration_mode,native_provider_session_id FROM session_heads WHERE session_id=?1", params![session_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap();
        assert_eq!((mode.as_str(), head_thread.as_deref()), ("native", Some("thread-1")));
        assert_eq!(event.data["carriedThread"], true);
        assert_eq!(event.data["freshProviderSession"], false);
        assert!(event.data["carriedContext"].is_null(), "nothing is projected");
        let body = last_event(&core, "session.model_changed").unwrap();
        assert!(body.contains("continues on the same claude session, carried to the new account"), "{body}");
        assert!(body.contains("Account changed from work to personal"), "{body}");
        assert_eq!(remembered_threads(&core, &session_id), 0, "a carried thread is not left behind");
        assert!(last_event(&core, "session.thread_carry_failed").is_none());

        // The thread grows under the new account; going back carries it home.
        std::fs::write(&personal, "{\"turn\":1}\n{\"turn\":2}\n").unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        std::fs::File::options().write(true).open(&work).unwrap().set_modified(past).unwrap();
        let mut back = core
            .plan_chat_selection_change(&session_id, &Harness::Claude, Some("stub-opus"), AccountRequest::Choose("work"))
            .unwrap()
            .unwrap();
        back.carry_thread();
        core.commit_chat_model_change(back).unwrap();
        assert_eq!(std::fs::read_to_string(&work).unwrap(), "{\"turn\":1}\n{\"turn\":2}\n");
        assert_eq!(account_and_thread(&core, &session_id), (Some("work".into()), Some("thread-1".into())));
    }

    #[test]
    fn a_codex_account_change_carries_the_rollout() {
        let (_scratch, core, homes) = carry_fixture();
        let session_id = carry_chat(&core, Harness::Codex, "stub-fast");
        let rollout = "sessions/2026/11/20/rollout-2026-11-20T09-00-00-thread-1.jsonl";
        let source = homes.join("codex-work").join(rollout);
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, "{}\n").unwrap();
        let mut change = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("personal"))
            .unwrap()
            .unwrap();
        change.carry_thread();
        core.commit_chat_model_change(change).unwrap();
        assert!(homes.join("codex-personal").join(rollout).is_file());
        assert_eq!(account_and_thread(&core, &session_id), (Some("personal".into()), Some("thread-1".into())));
    }

    #[test]
    fn a_carry_that_fails_falls_back_to_the_handover_and_is_recorded() {
        let (_scratch, core, homes) = carry_fixture();
        let session_id = carry_chat(&core, Harness::Claude, "stub-sonnet");
        let work = homes.join("claude-work/projects/-w-app/thread-1.jsonl");
        std::fs::create_dir_all(work.parent().unwrap()).unwrap();
        std::fs::write(&work, "{}\n").unwrap();
        let mut change = core
            .plan_chat_selection_change(&session_id, &Harness::Claude, Some("stub-sonnet"), AccountRequest::Choose("personal"))
            .unwrap()
            .unwrap();
        assert!(change.carries_thread());
        std::fs::remove_file(&work).unwrap();
        change.carry_thread();
        assert!(!change.carries_thread() && !change.resumes_natively(), "a failed copy is a handover");
        let event = core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id), (Some("personal".into()), None));
        assert_eq!(event.data["freshProviderSession"], true);
        assert_eq!(event.data["carriedThread"], false);
        assert!(event.data["carriedContext"].is_object(), "the stored history is projected");
        let failure = last_event(&core, "session.thread_carry_failed").expect("the failure is recorded");
        assert!(failure.contains("thread-1.jsonl"), "{failure}");
        assert_eq!(remembered_threads(&core, &session_id), 1, "the thread is remembered like any handover");
    }

    #[test]
    fn a_commit_with_an_uncopied_carry_takes_the_handover() {
        let (_scratch, core, homes) = carry_fixture();
        let session_id = carry_chat(&core, Harness::Claude, "stub-sonnet");
        let work = homes.join("claude-work/projects/-w-app/thread-1.jsonl");
        std::fs::create_dir_all(work.parent().unwrap()).unwrap();
        std::fs::write(&work, "{}\n").unwrap();
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Claude, Some("stub-sonnet"), AccountRequest::Choose("personal"))
            .unwrap()
            .unwrap();
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id), (Some("personal".into()), None));
        assert!(!homes.join("claude-personal/projects/-w-app/thread-1.jsonl").exists());
        assert!(last_event(&core, "session.thread_carry_failed").unwrap().contains("not copied"));
    }

    #[test]
    fn opencode_account_changes_never_carry() {
        let (_scratch, core, homes) = carry_fixture();
        let session_id = carry_chat(&core, Harness::OpenCode, "stub-fast");
        // Even a file where a transcript would be is not a thread OpenCode reads.
        let fake = homes.join("opencode-work/projects/-w-app/thread-1.jsonl");
        std::fs::create_dir_all(fake.parent().unwrap()).unwrap();
        std::fs::write(&fake, "{}\n").unwrap();
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::OpenCode, Some("stub-fast"), AccountRequest::Choose("personal"))
            .unwrap()
            .unwrap();
        assert!(!change.carries_thread());
        assert!(!change.resumes_natively());
    }

    #[test]
    fn a_missing_transcript_or_a_removed_account_is_not_carried() {
        let (_scratch, core, _homes) = carry_fixture();
        let session_id = carry_chat(&core, Harness::Claude, "stub-sonnet");
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Claude, Some("stub-sonnet"), AccountRequest::Choose("personal"))
            .unwrap()
            .unwrap();
        assert!(!change.carries_thread(), "no transcript in the old home");
        core.db.lock().unwrap().execute("UPDATE sessions SET account='removed' WHERE id=?1", params![session_id]).unwrap();
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Claude, Some("stub-sonnet"), AccountRequest::Choose("personal"))
            .unwrap()
            .unwrap();
        assert!(!change.carries_thread(), "a removed account shares nothing");
    }

    fn set_thread(core: &BridgeCore, session_id: &str, thread: &str) {
        let db = core.db.lock().unwrap();
        db.execute("UPDATE sessions SET provider_session_id=?2 WHERE id=?1", params![session_id, thread]).unwrap();
        restoration::set_head_state(&db, session_id, RestorationMode::Native, ResumeEligibility::Native, Some(thread)).unwrap();
    }

    fn say(core: &BridgeCore, session_id: &str, kind: session_forest::EntryKind, text: &str) {
        session_forest::SessionForest::new(&core.db.lock().unwrap())
            .append(session_id, kind, serde_json::json!({"text": text}))
            .unwrap();
    }

    fn switch(core: &BridgeCore, session_id: &str, harness: Harness, model: &str, account: AccountRequest<'_>) -> (bool, AgentEvent) {
        let change = core
            .plan_chat_selection_change(session_id, &harness, Some(model), account)
            .unwrap()
            .expect("a change");
        let returns = change.returns_to_thread();
        (returns, core.commit_chat_model_change(change).unwrap())
    }

    #[test]
    fn switching_back_to_an_app_resumes_the_thread_it_left() {
        use session_forest::EntryKind;
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Claude, Some("stub-opus"), None).unwrap();
        let session_id = only_session_id(&core);
        say(&core, &session_id, EntryKind::UserMessage, "run the experiment");
        say(&core, &session_id, EntryKind::AssistantMessage, "the experiment is running");
        set_thread(&core, &session_id, "claude-thread");

        // Away to Codex: a fresh thread there, the Claude one remembered.
        let (returns, _) = switch(&core, &session_id, Harness::Codex, "stub-fast", AccountRequest::Keep);
        assert!(!returns, "Codex never ran in this chat");
        assert_eq!(account_and_thread(&core, &session_id), (None, None));
        say(&core, &session_id, EntryKind::UserMessage, "asked codex");
        say(&core, &session_id, EntryKind::AssistantMessage, "codex answered");
        set_thread(&core, &session_id, "codex-thread");

        // Back to Claude: the thread it left, not a projection into a new one.
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Claude, Some("stub-opus"), AccountRequest::Keep)
            .unwrap()
            .unwrap();
        assert!(change.resumes_natively() && change.returns_to_thread());
        let event = core.commit_chat_model_change(change).unwrap();
        assert_eq!(account_and_thread(&core, &session_id), (None, Some("claude-thread".into())));
        assert_eq!(event.data["freshProviderSession"], false);
        assert_eq!(event.data["returnedToThread"], true);
        assert_eq!(event.data["addedEntries"], 2);
        assert_eq!(event.data["carriedContext"], serde_json::Value::Null, "nothing is projected");
        let text = event.text.as_deref().unwrap();
        assert!(text.contains("goes back to its earlier claude session; 2 messages since then are added"), "{text}");
        {
            let db = core.db.lock().unwrap();
            let (mode, head_thread): (String, Option<String>) = db
                .query_row("SELECT restoration_mode,native_provider_session_id FROM session_heads WHERE session_id=?1", params![session_id], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap();
            assert_eq!((mode.as_str(), head_thread.as_deref()), ("native", Some("claude-thread")));
            // Owed exactly what it missed, once, by its next native start.
            let delta = crate::provider_threads::owed_delta(&db, &session_id, "claude-thread", 200_000).unwrap().unwrap();
            assert!(delta.contains("asked codex") && delta.contains("codex answered"), "{delta}");
            assert!(!delta.contains("run the experiment"), "the thread already holds it: {delta}");
        }

        // The Codex thread was remembered on the way out, so going there again
        // resumes it too, owed only what Claude said in between.
        say(&core, &session_id, EntryKind::UserMessage, "back on claude");
        let (returns, event) = switch(&core, &session_id, Harness::Codex, "stub-fast", AccountRequest::Keep);
        assert!(returns);
        assert_eq!(account_and_thread(&core, &session_id), (None, Some("codex-thread".into())));
        assert_eq!(event.data["addedEntries"], 1);
    }

    #[test]
    fn a_return_needs_the_same_account_home() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Claude, Some("stub-opus"), None).unwrap();
        let session_id = only_session_id(&core);
        set_thread(&core, &session_id, "own-thread");
        switch(&core, &session_id, Harness::Codex, "stub-fast", AccountRequest::Keep);

        // Claude again, but on an account that reads threads from another home.
        let (returns, _) = switch(&core, &session_id, Harness::Claude, "stub-opus", AccountRequest::Choose("personal"));
        assert!(!returns, "another home cannot read the own-login thread");
        assert_eq!(account_and_thread(&core, &session_id), (Some("personal".into()), None));
        set_thread(&core, &session_id, "personal-thread");

        // Same app, back to the own login: its thread, and the personal one is kept.
        let (returns, _) = switch(&core, &session_id, Harness::Claude, "stub-opus", AccountRequest::Choose("claude"));
        assert!(returns);
        assert_eq!(account_and_thread(&core, &session_id), (None, Some("own-thread".into())));
        let (returns, _) = switch(&core, &session_id, Harness::Claude, "stub-opus", AccountRequest::Choose("personal"));
        assert!(returns);
        assert_eq!(account_and_thread(&core, &session_id), (Some("personal".into()), Some("personal-thread".into())));
    }

    #[test]
    fn a_same_app_model_change_keeps_its_thread_and_remembers_nothing() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Claude, Some("stub-opus"), None).unwrap();
        let session_id = only_session_id(&core);
        set_thread(&core, &session_id, "claude-thread");
        let (returns, event) = switch(&core, &session_id, Harness::Claude, "stub-sonnet", AccountRequest::Keep);
        assert!(!returns);
        assert_eq!(event.data["returnedToThread"], false);
        assert_eq!(account_and_thread(&core, &session_id).1.as_deref(), Some("claude-thread"));
        let remembered: i64 = core.db.lock().unwrap()
            .query_row("SELECT COUNT(*) FROM session_provider_threads", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remembered, 0, "the thread was never left");
    }

    #[test]
    fn an_app_without_native_resume_is_never_returned_to() {
        // `resume_fixture`: Claude resumes natively, its Codex stub does not.
        let (_scratch, core) = resume_fixture();
        let session_id = core.create_chat_id(&Harness::Claude, Some("stub-opus"), None).unwrap();
        set_thread(&core, &session_id, "claude-thread");
        let change = core.plan_chat_model_change(&session_id, &Harness::Codex, None).unwrap().unwrap();
        core.commit_chat_model_change(change).unwrap();
        set_thread(&core, &session_id, "codex-thread");
        let change = core.plan_chat_model_change(&session_id, &Harness::Claude, Some("stub-opus")).unwrap().unwrap();
        assert!(change.returns_to_thread(), "Claude resumes natively");
        core.commit_chat_model_change(change).unwrap();
        // Codex left a thread too, but its adapter cannot resume it.
        let back = core.plan_chat_model_change(&session_id, &Harness::Codex, None).unwrap().unwrap();
        assert!(!back.returns_to_thread() && !back.resumes_natively());
        core.commit_chat_model_change(back).unwrap();
        let thread: Option<String> = core.db.lock().unwrap()
            .query_row("SELECT provider_session_id FROM sessions WHERE id=?1", params![session_id], |row| row.get(0))
            .unwrap();
        assert_eq!(thread, None);
    }

    #[test]
    fn asides_on_the_same_agent_keep_the_account() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let source = only_session_id(&core);
        let change = core
            .plan_chat_selection_change(&source, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("separate"))
            .unwrap()
            .unwrap();
        core.commit_chat_model_change(change).unwrap();
        let (same, _, _) = core.create_aside_chat_id(&source, &Harness::Codex, Some("stub-fast"), None).unwrap();
        let (other, _, _) = core.create_aside_chat_id(&source, &Harness::Claude, Some("stub-opus"), None).unwrap();
        assert_eq!(account_and_thread(&core, &same).0.as_deref(), Some("separate"));
        assert_eq!(account_and_thread(&core, &other).0, None);
    }

    /// What `create_aside_chat_id` writes for a Codex aside that will fork its
    /// source on first launch, built directly because that path asks the
    /// installed Codex whether it can fork at all.
    fn pending_aside(core: &BridgeCore, session_id: &str) {
        let db = core.db.lock().unwrap();
        db.execute("UPDATE sessions SET provider_session_id='source-thread' WHERE id=?1", params![session_id]).unwrap();
        restoration::set_head_state(&db, session_id, RestorationMode::NativeFork, ResumeEligibility::Native, Some("source-thread")).unwrap();
    }

    fn head_and_next_plan(core: &BridgeCore, session_id: &str) -> (String, Option<String>, restoration::RestorationPlan) {
        let (mode, provider): (String, Option<String>) = core.db.lock().unwrap()
            .query_row(
                "SELECT h.restoration_mode,s.provider_session_id FROM sessions s JOIN session_heads h ON h.session_id=s.id WHERE s.id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        // The same ladder `start_chat` climbs, for a Codex that can fork.
        let plan = restoration::select_plan(false, provider.as_deref(), true, true, false, mode == RestorationMode::NativeFork.as_str());
        (mode, provider, plan)
    }

    #[test]
    fn a_pending_aside_still_forks_its_source_after_a_same_home_switch() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let session_id = only_session_id(&core);
        pending_aside(&core, &session_id);

        // Account only, inside the shared home: the thread is reachable, so the
        // switch keeps it, and keeps forking it rather than resuming it.
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("shadow"))
            .unwrap()
            .unwrap();
        assert!(change.resumes_natively());
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(
            head_and_next_plan(&core, &session_id),
            ("native_fork".into(), Some("source-thread".into()), restoration::RestorationPlan::NativeFork),
        );

        // A model change alone keeps it too.
        let change = core.plan_chat_model_change(&session_id, &Harness::Codex, Some("stub-standard")).unwrap().unwrap();
        core.commit_chat_model_change(change).unwrap();
        assert_eq!(head_and_next_plan(&core, &session_id).2, restoration::RestorationPlan::NativeFork);

        // A separate home cannot read the source thread: the id goes, and
        // nothing can resume the source.
        let change = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-standard"), AccountRequest::Choose("separate"))
            .unwrap()
            .unwrap();
        assert!(!change.resumes_natively());
        core.commit_chat_model_change(change).unwrap();
        let (_, provider, plan) = head_and_next_plan(&core, &session_id);
        assert_eq!(provider, None);
        assert_ne!(plan, restoration::RestorationPlan::Native);
    }

    #[test]
    fn unknown_account_is_rejected() {
        let (_scratch, core) = account_fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let session_id = only_session_id(&core);
        let error = core
            .plan_chat_selection_change(&session_id, &Harness::Codex, Some("stub-fast"), AccountRequest::Choose("personal"))
            .unwrap_err()
            .to_string();
        assert!(error.contains("Codex account \"personal\" is no longer in Settings"), "{error}");
        assert_eq!(account_and_thread(&core, &session_id).0, None);
    }

    #[test]
    fn a_resumable_same_harness_change_keeps_the_provider_session() {
        let (_scratch, core) = resume_fixture();
        core.create_chat(&Harness::Claude, Some("stub-sonnet"), None).unwrap();
        let session_id = only_session_id(&core);
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "UPDATE sessions SET provider_session_id='thread-1',backend_id='claude.agent-sdk',backend_version='1.2.3' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
            restoration::set_head_state(
                &db,
                &session_id,
                RestorationMode::Native,
                ResumeEligibility::Native,
                Some("thread-1"),
            )
            .unwrap();
            // Something worth summarising, so a skipped summary is a decision
            // rather than an empty-conversation no-op.
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text":"we decided to change src/app.ts"}),
                )
                .unwrap();
        }

        let change = core
            .plan_chat_model_change(&session_id, &Harness::Claude, Some("stub-opus"))
            .unwrap()
            .expect("stub-sonnet -> stub-opus is a real change");
        assert!(change.resumes_natively());
        let event = core.commit_chat_model_change(change).unwrap();

        let db = core.db.lock().unwrap();
        let (provider, backend, model): (Option<String>, Option<String>, Option<String>) = db
            .query_row(
                "SELECT provider_session_id,backend_id,model FROM sessions WHERE id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        // The whole point: the thread survives so the next turn resumes it.
        assert_eq!(provider.as_deref(), Some("thread-1"));
        assert_eq!(backend.as_deref(), Some("claude.agent-sdk"));
        assert_eq!(model.as_deref(), Some("stub-opus"));

        let (mode, eligibility, native): (String, String, Option<String>) = db
            .query_row(
                "SELECT restoration_mode,resume_eligibility,native_provider_session_id FROM session_heads WHERE session_id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(mode, "native");
        assert_eq!(eligibility, "native");
        assert_eq!(native.as_deref(), Some("thread-1"));

        // And a plan built on that state resumes rather than projecting.
        assert_eq!(
            restoration::select_plan(false, provider.as_deref(), true, false, true, false),
            restoration::RestorationPlan::Native
        );

        // The milestone still renders, and it no longer claims a fresh session.
        assert_eq!(event.data["modelChanged"], true);
        assert_eq!(event.data["freshProviderSession"], false);
        assert!(event.data["carriedContext"].is_null());
        let text = event.text.unwrap_or_default();
        assert!(text.contains("continues on the same claude session"), "{text}");
        assert!(!text.contains("fresh provider session"), "{text}");
    }

    #[test]
    fn a_same_harness_change_without_resume_support_takes_the_handover_path() {
        // The codex stub reports no native resume — production Cursor and
        // Grok do the same — so a model change there must summarise and start
        // fresh, exactly as a harness change does, rather than promise a
        // continuation the next start cannot deliver.
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let session_id = only_session_id(&core);
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "UPDATE sessions SET provider_session_id='thread-1',backend_id='codex.app-server' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
            restoration::set_head_state(
                &db,
                &session_id,
                RestorationMode::Native,
                ResumeEligibility::Native,
                Some("thread-1"),
            )
            .unwrap();
            session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text":"we decided to change src/app.ts"}),
                )
                .unwrap();
        }

        let change = core
            .plan_chat_model_change(&session_id, &Harness::Codex, Some("stub-standard"))
            .unwrap()
            .expect("stub-fast -> stub-standard is a real change");
        assert!(!change.resumes_natively());
        let event = core.commit_chat_model_change(change).unwrap();

        let db = core.db.lock().unwrap();
        let (provider, backend): (Option<String>, Option<String>) = db
            .query_row(
                "SELECT provider_session_id,backend_id FROM sessions WHERE id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        // Nobody can resume this thread, so it is cleared; the backend
        // binding stays, since the same agent still serves the session.
        assert_eq!(provider, None);
        assert_eq!(backend.as_deref(), Some("codex.app-server"));

        let (mode, native): (String, Option<String>) = db
            .query_row(
                "SELECT restoration_mode,native_provider_session_id FROM session_heads WHERE session_id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(mode, "fresh");
        assert_eq!(native, None);

        // And the transcript says fresh, with the projection to show for it.
        assert_eq!(event.data["modelChanged"], true);
        assert_eq!(event.data["freshProviderSession"], true);
        assert!(event.data["carriedContext"].is_object());
        let text = event.text.unwrap_or_default();
        assert!(text.contains("fresh provider session"), "{text}");
    }

    #[test]
    fn a_same_harness_change_with_no_stored_thread_takes_the_handover_path() {
        // A chat that never started has no thread to resume, even on a
        // resume-capable harness: the switch still hands over the projection.
        let (_scratch, core) = resume_fixture();
        core.create_chat(&Harness::Claude, Some("stub-sonnet"), None).unwrap();
        let session_id = only_session_id(&core);

        let change = core
            .plan_chat_model_change(&session_id, &Harness::Claude, Some("stub-opus"))
            .unwrap()
            .expect("stub-sonnet -> stub-opus is a real change");
        assert!(!change.resumes_natively());
        let event = core.commit_chat_model_change(change).unwrap();
        assert_eq!(event.data["freshProviderSession"], true);
        let text = event.text.unwrap_or_default();
        assert!(text.contains("fresh provider session"), "{text}");
    }

    #[test]
    fn a_cross_harness_change_clears_the_provider_session_and_the_stale_native_id() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id = only_session_id(&core);
        {
            let db = core.db.lock().unwrap();
            db.execute(
                "UPDATE sessions SET provider_session_id='claude-session',backend_id='claude.agent-sdk' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
            restoration::set_head_state(
                &db,
                &session_id,
                RestorationMode::Native,
                ResumeEligibility::Native,
                Some("claude-session"),
            )
            .unwrap();
        }

        let change = core
            .plan_chat_model_change(&session_id, &Harness::Codex, None)
            .unwrap()
            .expect("claude -> codex is a real change");
        assert!(!change.resumes_natively());
        let event = core.commit_chat_model_change(change).unwrap();

        let db = core.db.lock().unwrap();
        let (provider, backend): (Option<String>, Option<String>) = db
            .query_row(
                "SELECT provider_session_id,backend_id FROM sessions WHERE id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(provider, None);
        assert_eq!(backend, None);

        let (mode, native): (String, Option<String>) = db
            .query_row(
                "SELECT restoration_mode,native_provider_session_id FROM session_heads WHERE session_id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(mode, "fresh");
        // G10: this used to keep pointing at a thread nothing would ever resume.
        assert_eq!(native, None);
        assert_eq!(event.data["modelChanged"], true);
        assert_eq!(event.data["freshProviderSession"], true);
    }

    #[test]
    fn persist_chat_model_selection_still_guards_against_a_row_that_moved() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Codex, Some("stub-fast"), None).unwrap();
        let session_id = only_session_id(&core);
        let db = core.db.lock().unwrap();
        db.execute(
            "UPDATE sessions SET provider_session_id='thread-1' WHERE id=?1",
            params![session_id],
        )
        .unwrap();
        // The guard reads the model the plan saw; a different one means the row
        // changed underneath and the switch must not clobber it.
        assert_eq!(
            persist_chat_model_selection(
                &db,
                &session_id,
                "codex",
                Some("stub-standard"),
                CapabilityTier::Standard,
                ("codex", Some("someone-else-switched")),
                true,
                None,
            )
            .unwrap(),
            0
        );
        let provider: Option<String> = db
            .query_row(
                "SELECT provider_session_id FROM sessions WHERE id=?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(provider.as_deref(), Some("thread-1"));
    }

    #[test]
    fn model_switches_ignore_old_pressure_until_the_new_selection_reports_a_gauge() {
        for (next_harness, resumes_natively) in [("codex", true), ("codex", false), ("claude", false)] {
            let (_scratch, core) = fixture();
            seed_workspace(&core, false);
            let db = core.db.lock().unwrap();
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,model,label,status,kind,context_percent,provider_session_id)
                 VALUES('pressure','w','codex','requested-old','Pressure','ready','orchestrator',90,'thread-old')",
                [],
            ).unwrap();
            session_forest::SessionForest::new(&db).append(
                "pressure", session_forest::EntryKind::UserMessage,
                serde_json::json!({"text":"Keep working on the outstanding task"}),
            ).unwrap();
            // The serving model can differ from the session's requested model.
            // Identical timestamps deliberately rule out a wall-clock boundary.
            db.execute(
                "INSERT INTO usage_ledger(workspace_id,session_id,context_percent,model,source,created_at)
                 VALUES('w','pressure',90,'rerouted-old','provider.codex','2026-01-01T12:00:00Z')",
                [],
            ).unwrap();
            let old_usage_id = db.last_insert_rowid();
            assert!(crate::live_turn::begin_pressure_compaction(&db, "pressure").unwrap().is_some());
            compaction_controller::CompactionController::record_failure(&db, "pressure", "test reset", 0).unwrap();

            let switch = |db: &Connection, previous: &str| persist_chat_model_selection(
                db, "pressure", next_harness, Some("requested-new"), CapabilityTier::Standard,
                ("codex", Some(previous)), resumes_natively, None,
            ).unwrap();
            assert_eq!(switch(&db, "stale-plan"), 0);
            let gauge = |db: &Connection| db.query_row(
                "SELECT context_usage_after_id,context_percent FROM sessions WHERE id='pressure'",
                [], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?)),
            ).unwrap();
            assert_eq!(gauge(&db), (0, Some(90)), "a rejected plan must not reset pressure");
            {
                let transaction = db.unchecked_transaction().unwrap();
                assert_eq!(switch(&transaction, "requested-old"), 1);
                assert_eq!(gauge(&transaction), (old_usage_id, None));
                transaction.rollback().unwrap();
            }
            assert_eq!(gauge(&db), (0, Some(90)), "the reset rolls back with the switch");

            assert_eq!(switch(&db, "requested-old"), 1);
            assert_eq!(gauge(&db), (old_usage_id, None));
            assert!(crate::live_turn::begin_pressure_compaction(&db, "pressure").unwrap().is_none());
            assert_eq!(db.query_row(
                "SELECT context_percent FROM usage_ledger WHERE id=?1", params![old_usage_id],
                |row| row.get::<_, i64>(0),
            ).unwrap(), 90, "historical usage remains intact");

            for (percent, should_compact) in [(None, false), (Some(10), false), (Some(90), true)] {
                db.execute(
                    "INSERT INTO usage_ledger(workspace_id,session_id,context_percent,model,source,created_at)
                     VALUES('w','pressure',?1,'rerouted-new','provider.codex','2026-01-01T12:00:00Z')",
                    params![percent],
                ).unwrap();
                assert_eq!(
                    crate::live_turn::begin_pressure_compaction(&db, "pressure").unwrap().is_some(),
                    should_compact,
                    "new gauge {percent:?}, harness={next_harness}, native={resumes_natively}",
                );
            }
        }
    }

    #[test]
    fn chat_model_changes_are_validated_planned_and_committed() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();

        // Unknown adapter (claude has no stub registered).
        let error = core
            .plan_chat_model_change(&session_id, &Harness::Claude, None)
            .unwrap_err();
        assert!(error.to_string().contains("No model adapter"), "{error}");
        // Unknown model on a registered adapter.
        let error = core
            .plan_chat_model_change(&session_id, &Harness::Codex, Some("no-such-model"))
            .unwrap_err();
        assert!(
            error.to_string().contains("does not offer model"),
            "{error}"
        );
        // Busy chats cannot switch.
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET active_turn_id='turn' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
        let error = core
            .plan_chat_model_change(&session_id, &Harness::Codex, None)
            .unwrap_err();
        assert!(
            error.to_string().contains("Wait for the current response"),
            "{error}"
        );
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET active_turn_id=NULL WHERE id=?1",
                params![session_id],
            )
            .unwrap();

        // Plan + commit: direct chats default to the Fast tier.
        let change = core
            .plan_chat_model_change(&session_id, &Harness::Codex, None)
            .unwrap()
            .expect("switching claude -> codex is a real change");
        assert_eq!(change.selected_model(), Some("stub-fast"));
        let mut events = core.events.subscribe();
        let event = core.commit_chat_model_change(change).unwrap();
        assert_eq!(event.kind, "session.model_changed");
        assert!(event.data["previousWindowTokens"].as_i64().is_some_and(|tokens| tokens > 0));
        assert_eq!(event.data["windowTokens"], crate::model_catalog::context_window_tokens("codex", Some("stub-fast")));
        // The durable agent event rides the bus with its replay cursor.
        match events.try_recv().unwrap() {
            crate::events::CoreEvent::Agent(published) => {
                assert_eq!(published.id, event.id);
                assert_eq!(published.sequence, event.sequence);
            }
            other => panic!("expected the agent event, got {:?}", other.kind()),
        }
        let db = core.db.lock().unwrap();
        let (harness, model): (String, Option<String>) = db
            .query_row(
                "SELECT harness,model FROM sessions WHERE id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(harness, "codex");
        assert_eq!(model.as_deref(), Some("stub-fast"));
        drop(db);

        // Re-planning the same harness/model is a no-op.
        assert!(core
            .plan_chat_model_change(&session_id, &Harness::Codex, Some("stub-fast"))
            .unwrap()
            .is_none());
    }

    #[test]
    fn chat_model_change_rolls_back_and_publishes_nothing_when_history_fails() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();
        let change = core
            .plan_chat_model_change(&session_id, &Harness::Codex, None)
            .unwrap()
            .unwrap();
        core.db
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER fail_model_history BEFORE INSERT ON session_entries
                 WHEN NEW.kind='session.model_changed'
                 BEGIN SELECT RAISE(FAIL, 'injected history failure'); END;",
            )
            .unwrap();

        let mut events = core.events.subscribe();
        assert!(core.commit_chat_model_change(change).is_err());
        assert!(
            events.try_recv().is_err(),
            "a rolled-back model change must publish nothing"
        );
        let (harness, model): (String, Option<String>) = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT harness,model FROM sessions WHERE id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(harness, "claude");
        assert_eq!(
            model, None,
            "session state and durable history must commit together"
        );
    }

    #[test]
    fn user_model_selection_updates_an_orchestrator_session() {
        let db = crate::store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,model,requested_tier,kind,depth) VALUES('orchestrator',NULL,'codex','Orchestrator','ready','reported','old-model','standard','orchestrator',0)",
            [],
        )
        .unwrap();
        let changed = persist_chat_model_selection(
            &db,
            "orchestrator",
            "claude",
            Some("opus"),
            CapabilityTier::Strong,
            ("codex", Some("old-model")),
            false,
            None,
        )
        .unwrap();
        assert_eq!(changed, 1);
        let actual: (String, String, String, String, Option<String>) = db
            .query_row(
                "SELECT harness,model,requested_tier,status,provider_session_id FROM sessions WHERE id='orchestrator'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .unwrap();
        assert_eq!(
            actual,
            (
                "claude".into(),
                "opus".into(),
                "strong".into(),
                "idle".into(),
                None
            )
        );

        // A stale revision (the session changed since planning) updates nothing.
        let stale = persist_chat_model_selection(
            &db,
            "orchestrator",
            "codex",
            Some("other"),
            CapabilityTier::Standard,
            ("codex", Some("old-model")),
            false,
            None,
        )
        .unwrap();
        assert_eq!(stale, 0, "a stale plan must not clobber a changed session");
    }

    #[test]
    fn lifecycle_claims_serialize_starts_against_model_switches() {
        let (_scratch, core) = fixture();
        let claim = core.claim_session_lifecycle("s", "model switch").unwrap();
        let error = core
            .claim_session_lifecycle("s", "session start")
            .unwrap_err();
        assert!(
            error.to_string().contains("model switch"),
            "the conflict names the operation in flight: {error}"
        );
        // Other sessions are unaffected; releasing the claim reopens the session.
        core.claim_session_lifecycle("other", "session start")
            .unwrap();
        drop(claim);
        core.claim_session_lifecycle("s", "session start").unwrap();
    }

    #[test]
    fn app_shutdown_settles_a_detached_summary_with_or_without_an_incoming_runtime() {
        for incoming_runtime in [false, true] {
            let (_scratch, core) = fixture();
            let session_id = core
                .create_chat_id(&Harness::Codex, Some("stub-fast"), None)
                .unwrap();
            core.adapters.lock().unwrap().insert(
                session_id.clone(),
                Box::new(RecordingRuntime {
                    interrupted: Default::default(),
                    usage_requested: Default::default(),
                }),
            );
            let request = {
                let db = core.db.lock().unwrap();
                let prompt = compaction_controller::CompactionController::begin_background(
                    &db,
                    &session_id,
                    compaction_controller::CompactionReason::BeforeDowngrade,
                    100,
                )
                .unwrap()
                .prompt()
                .unwrap();
                SwitchSummaryRequest {
                    session_id: session_id.clone(),
                    prompt,
                    after_sequence: 0,
                }
            };
            assert!(crate::switch_summary::detach(&core, &session_id, request));
            if incoming_runtime {
                core.adapters.lock().unwrap().insert(
                    session_id.clone(),
                    Box::new(RecordingRuntime {
                        interrupted: Default::default(),
                        usage_requested: Default::default(),
                    }),
                );
            }
            core.db.lock().unwrap().execute(
                "UPDATE sessions SET status=?2,active_turn_id=?3,
                 provider_session_id='incoming-thread',adapter_pid=?4,
                 adapter_process_identity=?5 WHERE id=?1",
                params![
                    session_id,
                    if incoming_runtime { "working" } else { "ready" },
                    incoming_runtime.then_some("incoming-turn"),
                    incoming_runtime.then_some(0),
                    incoming_runtime.then_some("fixture"),
                ],
            ).unwrap();
            let mut events = core.events.subscribe();

            core.shutdown_session_adapter(&session_id).unwrap();

            assert!(!core.adapters.lock().unwrap().contains_key(&session_id));
            assert!(!crate::switch_summary::is_detached(&core, &session_id));
            assert!(crate::switch_summary::is_detached_launch(&core, &session_id, 0, "recording"),
                "the outgoing reader must remain recognisable while its final frames drain");
            let db = core.db.lock().unwrap();
            assert!(compaction_controller::CompactionController::pending(&db, &session_id)
                .unwrap().is_none());
            let saved: (String, Option<String>, Option<i64>, Option<String>, String) = db.query_row(
                "SELECT status,active_turn_id,adapter_pid,adapter_process_identity,provider_session_id
                 FROM sessions WHERE id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            ).unwrap();
            assert_eq!(saved, ("stopped".into(), None, None, None, "incoming-thread".into()));
            let entries = store::session_entries(&db, &session_id).unwrap();
            assert!(entries.iter().any(|entry| entry.kind == "compaction.failed"
                && entry.payload["reason"].as_str().is_some_and(|reason| reason.contains("app_shutdown"))));
            assert_eq!(entries.last().unwrap().payload["interrupted"], incoming_runtime);
            assert!(matches!(events.try_recv().unwrap(), crate::events::CoreEvent::StateChanged));
        }
    }

    #[test]
    fn app_shutdown_marks_a_chat_it_stops_mid_turn_as_cut_off() {
        for (status, turn, cut_off) in [
            ("working", Some("turn-1"), true),
            ("waiting", Some("turn-1"), true),
            ("ready", None, false),
            ("idle", None, false),
        ] {
            let (_scratch, core) = fixture();
            let session_id = core
                .create_chat_id(&Harness::Codex, Some("stub-fast"), None)
                .unwrap();
            core.adapters.lock().unwrap().insert(
                session_id.clone(),
                Box::new(RecordingRuntime {
                    interrupted: Default::default(),
                    usage_requested: Default::default(),
                }),
            );
            core.db.lock().unwrap().execute(
                "UPDATE sessions SET status=?2,active_turn_id=?3 WHERE id=?1",
                params![session_id, status, turn],
            ).unwrap();

            core.shutdown_session_adapter(&session_id).unwrap();

            let db = core.db.lock().unwrap();
            let (saved_status, reason): (String, Option<String>) = db.query_row(
                "SELECT status,stop_reason FROM sessions WHERE id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            ).unwrap();
            assert_eq!(saved_status, "stopped", "{status}");
            assert_eq!(reason.as_deref(), cut_off.then_some("interrupted"), "{status}");
            // The history still says how the chat ended.
            let entries = store::session_entries(&db, &session_id).unwrap();
            assert_eq!(entries.last().unwrap().payload["reason"], "app_shutdown", "{status}");
        }
    }

    #[test]
    fn a_session_that_changed_after_planning_cannot_be_clobbered_by_the_commit() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();
        let change = core
            .plan_chat_model_change(&session_id, &Harness::Codex, None)
            .unwrap()
            .unwrap();
        // Simulate an interleaved switch landing first: the stored model no
        // longer matches the plan's revision.
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET model='switched-elsewhere' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
        let mut events = core.events.subscribe();
        let error = core.commit_chat_model_change(change).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("changed while the switch was in flight"),
            "{error}"
        );
        assert!(
            events.try_recv().is_err(),
            "a stale model-change plan must publish nothing"
        );
        let model: Option<String> = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT model FROM sessions WHERE id=?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            model.as_deref(),
            Some("switched-elsewhere"),
            "the interleaved state survives"
        );
    }

    #[test]
    fn commit_refuses_when_the_session_stopped_being_a_root_chat() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();
        let change = core
            .plan_chat_model_change(&session_id, &Harness::Codex, None)
            .unwrap()
            .unwrap();
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET parent_session_id='parent' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
        let error = core.commit_chat_model_change(change).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("changed while the switch was in flight"),
            "{error}"
        );
    }

    #[test]
    fn switch_commits_after_its_own_summary_turn_left_turn_state_behind() {
        // Regression for the "changed while the switch was in flight" failure:
        // the switch's own summary turn wrote `active_turn_id`, teardown killed
        // the adapter before `turn.completed`, and the commit refused. Settling
        // the adapterless residue must let the commit land.
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id = only_session_id(&core);
        let change = core
            .plan_chat_model_change(&session_id, &Harness::Codex, None)
            .unwrap()
            .unwrap();
        // What the reader thread does when the summary turn starts — and no
        // adapter survives to ever complete it.
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET active_turn_id='summary-turn',status='working' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
        core.settle_adapterless_turn_state(&session_id, std::time::Duration::ZERO)
            .unwrap();
        core.commit_chat_model_change(change).unwrap();
        let (harness, active_turn_id, status): (String, Option<String>, String) = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT harness,active_turn_id,status FROM sessions WHERE id=?1",
                params![session_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(harness, "codex", "the switch landed");
        assert!(active_turn_id.is_none(), "no dangling turn survives");
        assert_eq!(status, "idle", "the session is usable again");
    }

    #[test]
    fn settle_waits_for_a_natural_clear_before_touching_the_row() {
        // The reader's own cleanup (turn.completed or the exit sweep) may land
        // during the budget; settle must observe it rather than rewrite it.
        let (_scratch, core) = fixture();
        let core = std::sync::Arc::new(core);
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id = only_session_id(&core);
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET active_turn_id='summary-turn',status='working' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
        let clearer = {
            let core = std::sync::Arc::clone(&core);
            let session_id = session_id.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(60));
                core.db
                    .lock()
                    .unwrap()
                    .execute(
                        "UPDATE sessions SET active_turn_id=NULL,status='stopped' WHERE id=?1",
                        params![session_id],
                    )
                    .unwrap();
            })
        };
        core.settle_adapterless_turn_state(&session_id, std::time::Duration::from_secs(5))
            .unwrap();
        clearer.join().unwrap();
        let status: String = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT status FROM sessions WHERE id=?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "stopped", "the natural cleanup's write survives");
    }

    #[test]
    fn settle_leaves_a_live_runtime_alone() {
        // With the process alive a turn may still finish on its own; the
        // commit guard keeps its pessimism and settle must not interfere.
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Claude, None, None).unwrap();
        let session_id = only_session_id(&core);
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET active_turn_id='user-turn',status='working' WHERE id=?1",
                params![session_id],
            )
            .unwrap();
        core.adapters.lock().unwrap().insert(
            session_id.clone(),
            Box::new(RecordingRuntime {
                interrupted: Default::default(),
                usage_requested: Default::default(),
            }),
        );
        core.settle_adapterless_turn_state(&session_id, std::time::Duration::ZERO)
            .unwrap();
        let active: Option<String> = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT active_turn_id FROM sessions WHERE id=?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(active.as_deref(), Some("user-turn"), "a live turn is not cleared");
    }

    #[test]
    fn a_natively_resumable_switch_appends_no_handover_summary_through_the_api() {
        // The plan/commit halves are covered above; this drives the real
        // `update_chat_model` path, where skipping the summary is what keeps a
        // 20-second budget and a `compaction.failed` row out of every
        // same-harness switch.
        let (_scratch, core) = resume_fixture();
        seed_workspace(&core, false);
        let core = std::sync::Arc::new(core);
        core.db.lock().unwrap().execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,model,provider_session_id) VALUES('switch-chat','w','claude','Chat','idle','estimated','direct','stub-sonnet','thread-1')", [],
        ).unwrap();
        core.adapters.lock().unwrap().insert("switch-chat".into(), Box::new(RecordingRuntime {
            interrupted: Default::default(), usage_requested: Default::default(),
        }));
        {
            let db = core.db.lock().unwrap();
            let forest = session_forest::SessionForest::new(&db);
            for index in 0..8 {
                forest.append(
                    "switch-chat",
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text": format!("{index}: {}", "we decided to change src/app.ts. ".repeat(40))}),
                ).unwrap();
            }
        }
        // Control: every gate `plan_switch_summary` checks is satisfied, so a
        // zero below is a decision and not an empty-conversation no-op.
        assert!(core.plan_switch_summary("switch-chat").unwrap().is_some());
        core.cancel_switch_summary("switch-chat", "control", 1).unwrap();
        let before: i64 = core.db.lock().unwrap().query_row(
            "SELECT COUNT(*) FROM session_entries WHERE session_id='switch-chat' AND kind='compaction.requested'",
            [], |row| row.get(0),
        ).unwrap();

        crate::api::update_chat_model(&core, "switch-chat", &Harness::Claude, Some("stub-opus"), None).unwrap();

        let db = core.db.lock().unwrap();
        let after: i64 = db.query_row(
            "SELECT COUNT(*) FROM session_entries WHERE session_id='switch-chat' AND kind='compaction.requested'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(after, before, "a natively resumable switch must not ask for a handover summary");
        let (model, provider): (String, Option<String>) = db.query_row(
            "SELECT model,provider_session_id FROM sessions WHERE id='switch-chat'", [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(model, "stub-opus");
        assert_eq!(provider.as_deref(), Some("thread-1"), "the thread survives the switch");
    }

    #[test]
    fn a_cloud_chat_switched_without_a_model_runs_on_the_one_its_sign_in_names() {
        let (_scratch, core) = resume_fixture();
        seed_workspace(&core, false);
        let core = std::sync::Arc::new(core);
        let switched = |id: &str| {
            core.db.lock().unwrap().execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,model,effort) VALUES(?1,'w','claude','Chat','idle','estimated','direct','stub-sonnet','high')", [id],
            ).unwrap();
            crate::api::update_chat_model(&core, id, &Harness::Codex, None, None).unwrap();
            core.db.lock().unwrap().query_row("SELECT model,effort FROM sessions WHERE id=?1", [id], |row| Ok((row.get(0)?, row.get(1)?))).unwrap()
        };
        let here: (Option<String>, Option<String>) = switched("here");
        assert!(here.0.is_some(), "on the person's computer the agent's default is picked");
        crate::cloud_pack::apply(&core.db.lock().unwrap(), &Default::default()).unwrap();
        assert_eq!(switched("cloud"), (None, None));
    }

    #[test]
    fn a_cross_harness_switch_commits_before_the_summary_turn_starts() {
        // The whole point of #529: a cross-harness switch must return without
        // waiting on the outgoing model's checkpoint. It commits on the
        // mechanical projection and detaches the old runtime to summarise in
        // the background.
        let (_scratch, core) = resume_fixture();
        seed_workspace(&core, false);
        let core = std::sync::Arc::new(core);
        core.db.lock().unwrap().execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,model,provider_session_id) VALUES('x','w','claude','Chat','idle','estimated','direct','stub-sonnet','thread-1')", [],
        ).unwrap();
        core.adapters.lock().unwrap().insert("x".into(), Box::new(RecordingRuntime {
            interrupted: Default::default(), usage_requested: Default::default(),
        }));
        {
            let db = core.db.lock().unwrap();
            let forest = session_forest::SessionForest::new(&db);
            for index in 0..8 {
                forest.append(
                    "x",
                    session_forest::EntryKind::UserMessage,
                    serde_json::json!({"text": format!("{index}: {}", "we decided to change src/app.ts. ".repeat(40))}),
                ).unwrap();
            }
        }

        crate::api::update_chat_model(&core, "x", &Harness::Codex, Some("stub-standard"), None).unwrap();

        // The switch committed: the row is the incoming model, and the outgoing
        // runtime is detached (out of the adapter slot, in the summary map),
        // with a BACKGROUND pending request the incoming reader will ignore.
        let (harness, model): (String, String) = core.db.lock().unwrap().query_row(
            "SELECT harness,model FROM sessions WHERE id='x'", [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(harness, "codex");
        assert_eq!(model, "stub-standard");
        assert!(crate::switch_summary::is_detached(&core, "x"), "the outgoing runtime is detached");
        assert!(!core.adapters.lock().unwrap().contains_key("x"), "the adapter slot is free for the incoming model");
        let pending = compaction_controller::CompactionController::pending(&core.db.lock().unwrap(), "x")
            .unwrap()
            .expect("a summary request is pending");
        assert!(pending.background, "the request is a background one");
        assert_eq!(pending.reason, compaction_controller::CompactionReason::BeforeDowngrade);

        // The switch's own audit event is recorded; any checkpoint.turn_started
        // can only come after it, from the background thread post-commit.
        let events = store::state(&core.db.lock().unwrap()).unwrap().events;
        let model_changed = events.iter().find(|event| event.kind == "session.model_changed").expect("the switch committed its milestone");
        let model_changed_id = Some(model_changed.id);
        assert!(
            model_changed.body.contains("being prepared in the background"),
            "the milestone names the live background summary: {}",
            model_changed.body
        );
        for event in &events {
            if event.kind == "checkpoint.turn_started" {
                assert!(event.id > model_changed_id.unwrap(), "a summary turn never precedes the commit");
            }
        }

        // Settle the request so the background waiter exits promptly instead of
        // polling for its full budget.
        core.cancel_switch_summary("x", "test teardown", 1).unwrap();
        crate::switch_summary::abort(&core, "x");
    }

    #[test]
    fn chat_effort_changes_restart_warm_runtime_and_validate_before_teardown() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        let core = std::sync::Arc::new(core);
        core.db.lock().unwrap().execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,model,effort,provider_session_id) VALUES('effort-chat','w','codex','Chat','idle','estimated','direct','stub-standard','high','native-thread')", [],
        ).unwrap();
        core.adapters.lock().unwrap().insert("effort-chat".into(), Box::new(RecordingRuntime {
            interrupted: Default::default(), usage_requested: Default::default(),
        }));
        assert!(crate::api::update_chat_model(&core, "effort-chat", &Harness::Codex, Some("stub-standard"), Some("invalid")).is_err());
        assert!(core.adapters.lock().unwrap().contains_key("effort-chat"));
        crate::api::update_chat_model(&core, "effort-chat", &Harness::Codex, Some("stub-standard"), Some("high")).unwrap();
        assert!(core.adapters.lock().unwrap().contains_key("effort-chat"), "same effort must not restart");
        crate::api::update_chat_model(&core, "effort-chat", &Harness::Codex, Some("stub-standard"), Some("ultra")).unwrap();
        assert!(!core.adapters.lock().unwrap().contains_key("effort-chat"));
        let (effort, provider): (String, String) = core.db.lock().unwrap().query_row(
            "SELECT effort,provider_session_id FROM sessions WHERE id='effort-chat'", [], |row| Ok((row.get(0)?,row.get(1)?)),
        ).unwrap();
        assert_eq!(effort, "ultra");
        assert_eq!(provider, "native-thread");
        crate::api::update_chat_model(&core, "effort-chat", &Harness::Codex, Some("stub-fast"), None).unwrap();
        let effort: Option<String> = core.db.lock().unwrap().query_row("SELECT effort FROM sessions WHERE id='effort-chat'", [], |row| row.get(0)).unwrap();
        assert!(effort.is_none(), "switching to a model without thinking support clears effort");
    }

    #[test]
    fn chat_speed_is_validated_stored_and_restarts_the_warm_runtime() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        let core = std::sync::Arc::new(core);
        core.db.lock().unwrap().execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,model,provider_session_id) VALUES('speed-chat','w','codex','Chat','idle','estimated','direct','stub-standard','native-thread')", [],
        ).unwrap();
        let warm = |core: &std::sync::Arc<crate::runtime::BridgeCore>| core.adapters.lock().unwrap().insert("speed-chat".into(), Box::new(RecordingRuntime {
            interrupted: Default::default(), usage_requested: Default::default(),
        }));
        let speed = |core: &std::sync::Arc<crate::runtime::BridgeCore>| -> Option<String> {
            core.db.lock().unwrap().query_row("SELECT speed FROM sessions WHERE id='speed-chat'", [], |row| row.get(0)).unwrap()
        };
        warm(&core);
        assert!(crate::api::update_chat_selection(&core, "speed-chat", &Harness::Codex, Some("stub-standard"), None, None, Some("turbo")).is_err());
        assert!(core.adapters.lock().unwrap().contains_key("speed-chat"), "a refused speed changes nothing");
        crate::api::update_chat_selection(&core, "speed-chat", &Harness::Codex, Some("stub-standard"), None, None, Some("priority")).unwrap();
        assert!(!core.adapters.lock().unwrap().contains_key("speed-chat"), "speed is a launch option");
        assert_eq!(speed(&core).as_deref(), Some("priority"));
        // An effort-only change keeps the chosen speed.
        crate::api::update_chat_model(&core, "speed-chat", &Harness::Codex, Some("stub-standard"), Some("high")).unwrap();
        assert_eq!(speed(&core).as_deref(), Some("priority"));
        crate::api::update_chat_selection(&core, "speed-chat", &Harness::Codex, Some("stub-standard"), None, None, Some("standard")).unwrap();
        assert_eq!(speed(&core).as_deref(), Some("standard"));
        crate::api::update_chat_selection(&core, "speed-chat", &Harness::Codex, Some("stub-standard"), None, None, Some("priority")).unwrap();
        // A model without faster tiers drops the inherited speed.
        crate::api::update_chat_model(&core, "speed-chat", &Harness::Codex, Some("stub-fast"), None).unwrap();
        assert_eq!(speed(&core), None);
    }

    /// A runtime that is registered but can no longer answer — the shape of a
    /// session whose request writer has closed under it.
    struct RejectingUsageRuntime;
    impl adapters::AdapterRuntime for RejectingUsageRuntime {
        fn process_id(&self) -> u32 {
            0
        }
        fn provider_session_id(&self) -> &str {
            "rejecting"
        }
        fn current_turn(&self) -> std::sync::Arc<std::sync::Mutex<Option<String>>> {
            std::sync::Arc::new(std::sync::Mutex::new(None))
        }
        fn send_turn(&self, _: &str) -> Result<(), BridgeError> {
            Ok(())
        }
        fn interrupt(&self) -> Result<(), BridgeError> {
            Ok(())
        }
        fn respond(&self, _: serde_json::Value, _: &str) -> Result<(), BridgeError> {
            Ok(())
        }
        fn read_usage(&self) -> Result<(), BridgeError> {
            Err(BridgeError::Invalid("the request writer is closed".into()))
        }
        fn stop(&mut self, _: adapters::ShutdownReason) {}
    }

    /// A live adapter runtime that records control calls.
    struct RecordingRuntime {
        interrupted: std::sync::Arc<std::sync::atomic::AtomicBool>,
        usage_requested: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }
    impl adapters::AdapterRuntime for RecordingRuntime {
        fn process_id(&self) -> u32 {
            0
        }
        fn provider_session_id(&self) -> &str {
            "recording"
        }
        fn current_turn(&self) -> std::sync::Arc<std::sync::Mutex<Option<String>>> {
            std::sync::Arc::new(std::sync::Mutex::new(None))
        }
        fn send_turn(&self, _: &str) -> Result<(), BridgeError> {
            Ok(())
        }
        fn interrupt(&self) -> Result<(), BridgeError> {
            self.interrupted
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        fn respond(&self, _: serde_json::Value, _: &str) -> Result<(), BridgeError> {
            Ok(())
        }
        fn read_usage(&self) -> Result<(), BridgeError> {
            self.usage_requested
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        fn stop(&mut self, _: adapters::ShutdownReason) {}
    }

    #[test]
    fn interrupt_turn_requires_and_reaches_the_live_runtime() {
        let (_scratch, core) = fixture();
        let error = core.interrupt_turn("absent").unwrap_err();
        assert!(error.to_string().contains("not running"), "{error}");

        let interrupted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        core.adapters.lock().unwrap().insert(
            "live".into(),
            Box::new(RecordingRuntime {
                interrupted: interrupted.clone(),
                usage_requested: Default::default(),
            }),
        );
        core.interrupt_turn("live").unwrap();
        assert!(interrupted.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn manual_compaction_validates_status_and_meaningful_work() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('s','w','codex','S','working','reported')", []).unwrap();
        }
        let error = core.begin_manual_compaction("s").unwrap_err();
        assert!(error.to_string().contains("waits until"), "{error}");

        core.db
            .lock()
            .unwrap()
            .execute("UPDATE sessions SET status='idle' WHERE id='s'", [])
            .unwrap();
        // No meaningful conversation yet: the controller suppresses it.
        let error = core.begin_manual_compaction("s").unwrap_err();
        assert!(
            error.to_string().contains("Compaction suppressed"),
            "{error}"
        );

        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at) VALUES('e1','s',NULL,1,'assistant.message','{\"text\":\"work\"}','now')",
                [],
            )
            .unwrap();
        core.db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO session_heads(session_id,active_entry_id,restoration_mode,updated_at) VALUES('s','e1','fresh','now')",
                [],
            )
            .unwrap();
        let prompt = core.begin_manual_compaction("s").unwrap();
        assert!(!prompt.is_empty());
        let error = core.begin_manual_compaction("s").unwrap_err();
        assert!(error.to_string().contains("already pending"), "{error}");
    }

    #[test]
    fn codex_usage_is_requested_on_one_live_session() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('c1','w','codex','S','idle','reported')", []).unwrap();
        }
        // No live runtime: nothing is asked, and saying so is what lets the
        // caller fall back to Codex's on-disk limits instead of showing blank.
        assert!(!core.request_codex_usage().unwrap());

        let usage_requested = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        core.adapters.lock().unwrap().insert(
            "c1".into(),
            Box::new(RecordingRuntime {
                interrupted: Default::default(),
                usage_requested: usage_requested.clone(),
            }),
        );
        assert!(core.request_codex_usage().unwrap());
        assert!(usage_requested.load(std::sync::atomic::Ordering::SeqCst));
    }

    /// Writes a rollout carrying one live and one expired window.
    fn seed_codex_rollout(sessions_dir: &Path, now: i64) {
        let day = sessions_dir.join("2026").join("09").join("09");
        std::fs::create_dir_all(&day).unwrap();
        let line = serde_json::json!({
            "type": "event_msg",
            "payload": {
                "type": "token_count",
                "rate_limits": {
                    "limit_id": "codex",
                    "primary": { "used_percent": 44.0, "window_minutes": 300, "resets_at": now + 900 },
                    "secondary": { "used_percent": 91.0, "window_minutes": 10_080, "resets_at": now - 60 },
                    "plan_type": "plus"
                }
            }
        })
        .to_string();
        std::fs::write(day.join("rollout-a.jsonl"), format!("{line}\n")).unwrap();
    }

    #[test]
    fn codex_usage_falls_back_to_disk_when_no_session_is_live() {
        let (_scratch, core) = fixture();
        let mut events = core.events.subscribe();
        let temp = tempfile::tempdir().unwrap();
        let now = chrono::Utc::now().timestamp();
        seed_codex_rollout(temp.path(), now);

        assert!(super::publish_codex_usage_from_disk(
            &core.events,
            temp.path(),
            now
        ));

        match events.try_recv().unwrap() {
            crate::events::CoreEvent::AccountUsage {
                provider,
                rate_limits,
            } => {
                assert_eq!(provider, "codex");
                // The live 5h window is reported as recorded...
                assert_eq!(rate_limits["primary"]["used_percent"], serde_json::json!(44.0));
                // ...and the window that already reset is reported fresh at
                // zero, however alarming its last recorded percentage was.
                assert_eq!(rate_limits["secondary"]["used_percent"], serde_json::json!(0.0));
                assert_eq!(rate_limits["secondary"]["fresh"], serde_json::json!(true));
                assert!(rate_limits["secondary"].get("resets_at").is_none());
            }
            other => panic!("unexpected event: {other:?}"),
        }
        // Exactly one frame, not one per rollout examined.
        assert!(events.try_recv().is_err());
    }

    #[test]
    fn codex_disk_fallback_reports_reset_windows_fresh_rather_than_going_silent() {
        let (_scratch, core) = fixture();
        let mut events = core.events.subscribe();
        let temp = tempfile::tempdir().unwrap();
        // Every window already reset. Nothing has been spent since, so both
        // limits still exist and both are at zero.
        seed_codex_rollout(temp.path(), 0);

        assert!(super::publish_codex_usage_from_disk(
            &core.events,
            temp.path(),
            chrono::Utc::now().timestamp()
        ));
        match events.try_recv().unwrap() {
            crate::events::CoreEvent::AccountUsage {
                provider,
                rate_limits,
            } => {
                assert_eq!(provider, "codex");
                assert_eq!(rate_limits["primary"]["used_percent"], serde_json::json!(0.0));
                assert_eq!(rate_limits["primary"]["fresh"], serde_json::json!(true));
                assert_eq!(rate_limits["secondary"]["used_percent"], serde_json::json!(0.0));
                assert_eq!(rate_limits["plan_type"], serde_json::json!("plus"));
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn codex_disk_fallback_clears_the_provider_without_any_rollout() {
        let (_scratch, core) = fixture();
        let mut events = core.events.subscribe();
        let temp = tempfile::tempdir().unwrap();

        assert!(!super::publish_codex_usage_from_disk(
            &core.events,
            temp.path(),
            chrono::Utc::now().timestamp()
        ));
        // Silence would strand whatever a since-ended session last reported.
        // An empty payload is how the panel is told to drop it.
        match events.try_recv().unwrap() {
            crate::events::CoreEvent::AccountUsage {
                provider,
                rate_limits,
            } => {
                assert_eq!(provider, "codex");
                assert_eq!(rate_limits, serde_json::json!({}));
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }

    #[test]
    fn codex_usage_falls_through_to_disk_when_a_live_session_rejects() {
        let (_scratch, core) = fixture();
        seed_workspace(&core, false);
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES('c1','w','codex','S','idle','reported')", []).unwrap();
        }
        core.adapters
            .lock()
            .unwrap()
            .insert("c1".into(), Box::new(RejectingUsageRuntime));

        // The runtime is registered but cannot answer. Claiming it was asked
        // would suppress the fallback in the one case that most needs it.
        assert!(!core.request_codex_usage().unwrap());
    }

    #[test]
    fn account_usage_ticks_ride_the_bus_with_the_legacy_payload() {
        let (_scratch, core) = fixture();
        let mut events = core.events.subscribe();
        core.publish_account_usage("codex", serde_json::json!({"remaining": 5}));
        match events.try_recv().unwrap() {
            crate::events::CoreEvent::AccountUsage {
                provider,
                rate_limits,
            } => {
                assert_eq!(provider, "codex");
                assert_eq!(rate_limits, serde_json::json!({"remaining": 5}));
            }
            other => panic!("expected account usage, got {:?}", other.kind()),
        }
    }

    #[test]
    fn kill_and_reconnect_replays_missed_events_by_cursor_with_no_gaps_or_duplicates() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Codex, None, None).unwrap();
        let session_id: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();
        let persist = |text: &str| -> i64 {
            let db = core.db.lock().unwrap();
            let event = store::session_event(
                &db,
                &session_id,
                &agent::NormalizedEvent {
                    kind: "message.completed".into(),
                    item_id: Some(format!("item-{text}")),
                    role: Some("assistant".into()),
                    status: Some("completed".into()),
                    title: None,
                    text: Some(text.into()),
                    data: serde_json::json!({}),
                },
                &serde_json::json!({"adapter": "codex"}),
            )
            .unwrap();
            drop(db);
            core.events
                .publish(crate::events::CoreEvent::Agent(event.clone()));
            event.sequence
        };

        // The client is connected for the first two events...
        let mut live = core.events.subscribe();
        persist("one");
        let second = persist("two");
        let mut last_seen = 0;
        for _ in 0..2 {
            if let crate::events::CoreEvent::Agent(event) = live.try_recv().unwrap() {
                last_seen = event.sequence;
            }
        }
        assert_eq!(last_seen, second);
        // ...then dies. Three more events land while it is gone.
        drop(live);
        let third = persist("three");
        persist("four");
        let fifth = persist("five");

        // Reconnect: subscribe first, then replay from the last seen cursor.
        // An event committed in that window appears in both streams; the
        // client drops live cursors at or below the replay high-water mark.
        let mut reconnected = core.events.subscribe();
        let raced = persist("raced");
        let replayed = core
            .replay_session_events(&session_id, last_seen, None, None)
            .unwrap();
        let sequences: Vec<i64> = replayed.iter().map(|event| event.sequence).collect();
        assert_eq!(
            sequences,
            vec![third, third + 1, fifth, raced],
            "replay itself has no gaps or duplicates"
        );
        assert!(sequences.windows(2).all(|pair| pair[0] < pair[1]));
        assert_eq!(replayed[0].text.as_deref(), Some("three"));
        assert_eq!(
            replayed[0].kind, "assistant.message",
            "replay carries the durable forest kind"
        );
        assert!(
            replayed[0].sequence > 0,
            "durable events always carry a positive cursor"
        );
        let replay_high_water = *sequences.last().unwrap();
        let raced_live = match reconnected.try_recv().unwrap() {
            crate::events::CoreEvent::Agent(event) => event,
            other => panic!("expected raced agent event, got {:?}", other.kind()),
        };
        assert_eq!(raced_live.sequence, replay_high_water);
        let mut delivered = sequences.clone();
        if raced_live.sequence > replay_high_water {
            delivered.push(raced_live.sequence);
        }
        let after_replay = persist("after-replay");
        let newer_live = match reconnected.try_recv().unwrap() {
            crate::events::CoreEvent::Agent(event) => event,
            other => panic!("expected newer agent event, got {:?}", other.kind()),
        };
        if newer_live.sequence > replay_high_water {
            delivered.push(newer_live.sequence);
        }
        assert_eq!(
            delivered,
            vec![third, third + 1, fifth, raced, after_replay]
        );
        // Replaying from the newest cursor is empty; from zero is everything durable.
        assert!(core
            .replay_session_events(&session_id, after_replay, None, None)
            .unwrap()
            .is_empty());
        assert!(
            core.replay_session_events(&session_id, 0, None, None)
                .unwrap()
                .len()
                >= 5
        );
        // Unknown sessions replay nothing rather than erroring.
        assert!(core
            .replay_session_events("no-such-session", 0, None, None)
            .unwrap()
            .is_empty());
        assert!(core.replay_session_events(&session_id, -1, None, None).is_err());
        assert!(core.replay_session_events(&session_id, 0, Some(0), None).is_err());
        assert!(core
            .replay_session_events(
                &session_id,
                0,
                Some(bridge_protocol::messages::MAX_REPLAY_EVENT_LIMIT + 1),
                None,
            )
            .is_err());
        assert_eq!(
            core.replay_session_events(&session_id, 0, Some(2), None)
                .unwrap()
                .len(),
            2,
            "replay pages are bounded by the requested limit"
        );
        let tail = core
            .replay_session_events(&session_id, 0, Some(2), Some(true))
            .unwrap();
        assert_eq!(
            tail.iter().map(|event| event.sequence).collect::<Vec<_>>(),
            vec![raced, after_replay]
        );
    }

    #[test]
    fn replay_preserves_legacy_and_typed_forest_payloads() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Codex, None, None).unwrap();
        let session_id: String = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();
        let (stored, typed_payload) = {
            let db = core.db.lock().unwrap();
            let stored = store::session_event(
                &db,
                &session_id,
                &agent::NormalizedEvent {
                    kind: "message.completed".into(),
                    item_id: Some("item-1".into()),
                    role: Some("assistant".into()),
                    status: Some("completed".into()),
                    title: Some("Title".into()),
                    text: Some("Body".into()),
                    data: serde_json::json!([{"nested": 7}]),
                },
                &serde_json::json!({"adapter": "codex", "requestId": "r1"}),
            )
            .unwrap();
            let typed = session_forest::SessionForest::new(&db)
                .append(
                    &session_id,
                    session_forest::EntryKind::ArtifactCreated,
                    serde_json::json!({"path": "result.json", "protocolVersion": 99}),
                )
                .unwrap();
            (stored, typed.payload)
        };

        let replayed = core.replay_session_events(&session_id, 0, None, None).unwrap();
        assert_eq!(replayed[0].item_id.as_deref(), Some("item-1"));
        assert_eq!(replayed[0].title.as_deref(), Some("Title"));
        assert_eq!(replayed[0].data, serde_json::json!([{"nested": 7}]));
        assert_eq!(
            replayed[0].provider_meta,
            serde_json::json!({"adapter": "codex", "requestId": "r1"})
        );
        assert_eq!(replayed[0].created_at, stored.created_at);
        assert_eq!(replayed[1].kind, "artifact.created");
        assert_eq!(replayed[1].protocol_version, 1);
        assert_eq!(replayed[1].data, typed_payload);
    }

    #[test]
    fn replay_degrades_corrupt_or_future_schema_history() {
        let (_scratch, core) = fixture();
        core.create_chat(&Harness::Codex, None, None).unwrap();
        let db = core.db.lock().unwrap();
        let session_id: String = db
            .query_row("SELECT id FROM sessions", [], |row| row.get(0))
            .unwrap();
        session_forest::SessionForest::new(&db)
            .append(
                &session_id,
                session_forest::EntryKind::ArtifactCreated,
                serde_json::json!({"path": "result.json"}),
            )
            .unwrap();
        db.execute(
            "UPDATE session_entries SET payload='not-json' WHERE session_id=?1",
            params![session_id],
        )
        .unwrap();
        drop(db);
        let corrupt = core.replay_session_events(&session_id, 0, None, None).unwrap();
        assert_eq!(corrupt.len(), 1);
        assert_eq!(corrupt[0].kind, "entry.invalid");
        assert!(corrupt[0].data["reason"].as_str().unwrap().contains("JSON object"));

        let db = core.db.lock().unwrap();
        db.execute(
            "UPDATE session_entries SET payload='{\"path\":\"result.json\"}',semantic_schema_version=?2 WHERE session_id=?1",
            params![
                session_id,
                SEMANTIC_EVENT_SCHEMA_VERSION + 1,
            ],
        )
        .unwrap();
        drop(db);
        let future = core.replay_session_events(&session_id, 0, None, None).unwrap();
        assert_eq!(future.len(), 1);
        assert_eq!(future[0].kind, "entry.invalid");
        assert_eq!(future[0].sequence, corrupt[0].sequence);
        assert!(future[0].data["reason"].as_str().unwrap().contains("unsupported semantic event schema version"));
    }

    #[test]
    fn stopping_a_session_without_a_live_adapter_is_a_no_op() {
        let (_scratch, core) = fixture();
        core.stop_session_adapter("nothing-running", adapters::ShutdownReason::Replaced);
        assert!(core.adapters.lock().unwrap().is_empty());
    }
}
#[cfg(test)]
mod fork_tests {
    use super::*;
    use serde_json::json;

    fn seed_forkable_chat(db: &Connection) -> (String, String, String, String) {
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('parent',NULL,'codex','Parent','idle','estimated','direct',0)",
            [],
        )
        .unwrap();
        let forest = session_forest::SessionForest::new(db);
        let root = forest
            .append("parent", session_forest::EntryKind::UserMessage, json!({ "text": "root" }))
            .unwrap();
        let checkpoint = forest
            .append("parent", session_forest::EntryKind::Checkpoint, json!({ "schemaVersion": 1, "summary": "checkpoint" }))
            .unwrap();
        let fork_point = forest
            .append("parent", session_forest::EntryKind::AssistantMessage, json!({ "text": "common" }))
            .unwrap();
        let leaf = forest
            .append("parent", session_forest::EntryKind::AssistantMessage, json!({ "text": "leaf" }))
            .unwrap();
        (root.id, checkpoint.id, fork_point.id, leaf.id)
    }

    fn fork_ok(db: &Connection, entry: &str, policy: &str, worktree: Option<&ForkWorktree>) -> String {
        fork_session_records(db, "parent", entry, None, None, None, policy, worktree).unwrap()
    }

    #[test]
    fn fork_copies_the_branch_prefix_to_a_new_session() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let (_root, _checkpoint, fork_point, leaf) = seed_forkable_chat(&db);
        let id = fork_session_records(&db, "parent", &fork_point, None, None, None, "shared", None).unwrap();
        let entries = store::session_entries(&db, &id).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(
            entries.iter().map(|entry| entry.sequence).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(entries[0].payload["text"], "root");
        assert_eq!(entries[1].payload["summary"], "checkpoint");
        assert_eq!(entries[2].payload["text"], "common");
        let head = store::session_head(&db, &id).unwrap().unwrap();
        let copied_fork_point = entries.last().unwrap().clone();
        assert_eq!(head.active_entry_id.as_deref(), Some(copied_fork_point.id.as_str()));
        assert_eq!(head.restoration_mode, RestorationMode::CheckpointRestored);
        assert_eq!(head.resume_eligibility, ResumeEligibility::CheckpointRestored);
        let copied_checkpoint = entries[1].clone();
        assert_eq!(head.latest_checkpoint_entry_id.as_deref(), Some(copied_checkpoint.id.as_str()));
        let row: (Option<String>, i64, String, String, Option<String>, Option<String>, String) = db
            .query_row(
                "SELECT parent_session_id,depth,kind,continuation_fidelity,fork_parent_session_id,fork_parent_entry_id,fork_worktree_policy FROM sessions WHERE id=?1",
                params![id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                },
            )
            .unwrap();
        // The fork is top-level: the agent-tree columns stay exactly as the
        // source had them, and the lineage lives in the fork columns.
        assert_eq!(
            row,
            (
                None,
                0,
                "direct".into(),
                "projected_at_boundary".into(),
                Some("parent".into()),
                Some(fork_point.clone()),
                "shared".into(),
            )
        );
        // The untouched remaining branch of the parent is not part of the fork.
        assert!(!store::session_entries(&db, &id).unwrap().iter().any(|entry| entry.id == leaf));
    }

    /// A transcript row that drafted a message names the draft by id. The
    /// fork copies the row verbatim, so it must also get its own copy of the
    /// draft, or its card finds nothing.
    #[test]
    fn fork_clones_the_drafted_messages_its_copied_entries_reference() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let (_root, _checkpoint, _fork_point, _leaf) = seed_forkable_chat(&db);
        let destination = bridge_protocol::messages::OutgoingDestination::SlackChannel { channel: "#dev".into() };
        let kept = crate::outgoing::create_draft(&db, "parent", destination.clone(), "in the fork", "r", &[], "t1").unwrap();
        let later = crate::outgoing::create_draft(&db, "parent", destination, "after the fork point", "r", &[], "t2").unwrap();
        let forest = session_forest::SessionForest::new(&db);
        let drafted = forest
            .append("parent", session_forest::EntryKind::AssistantMessage, json!({ "text": "drafted", "data": { "aggregatedOutput": json!({ "id": kept.id, "state": "draft" }).to_string() } }))
            .unwrap();
        forest
            .append("parent", session_forest::EntryKind::AssistantMessage, json!({ "text": "drafted later", "data": { "aggregatedOutput": json!({ "id": later.id, "state": "draft" }).to_string() } }))
            .unwrap();

        let fork = fork_ok(&db, &drafted.id, "shared", None);
        let copies = crate::outgoing::list(&db, &fork).unwrap();
        assert_eq!(copies.len(), 1, "only drafts named inside the copied prefix");
        assert_ne!(copies[0].id, kept.id);
        assert_eq!(copies[0].source_id.as_deref(), Some(kept.id.as_str()));
        assert_eq!(copies[0].body, kept.body);

        // The copy is the fork's own: editing it leaves the original alone.
        crate::outgoing::update(&db, &copies[0].id, copies[0].revision, Some("changed in the fork"), false, None, "t3").unwrap();
        assert_eq!(crate::outgoing::get(&db, &kept.id).unwrap().unwrap().body, "in the fork");
    }

    /// A fork is a conversation, not a delegated worker. Every one of these
    /// gates reads an agent-tree column, and each was a real regression while
    /// the fork wrote its lineage into `parent_session_id`/`depth`.
    #[test]
    fn fork_stays_out_of_the_agent_tree() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let (_root, _checkpoint, fork_point, _leaf) = seed_forkable_chat(&db);
        let fork = fork_ok(&db, &fork_point, "shared", None);

        // 1. The delegation depth gate: a fork must be able to spawn workers
        //    exactly as freely as the chat it came from.
        let depth: i64 = db
            .query_row("SELECT depth FROM sessions WHERE id=?1", params![fork], |row| row.get(0))
            .unwrap();
        assert_eq!(depth, 0, "a fork inherits the source's depth, never depth + 1");
        assert!(
            depth < crate::delegation::DEFAULT_MAX_DEPTH,
            "a fork must sit below the delegation depth limit like any top-level chat",
        );

        // 2. `runtime_budget::maintain` only reclaims idle provider processes
        //    for parentless direct/orchestrator chats.
        let releasable: bool = db
            .query_row(
                "SELECT parent_session_id IS NULL AND kind IN ('direct','orchestrator')
                 AND status IN ('ready','idle','stopped') AND active_turn_id IS NULL
                 FROM sessions WHERE id=?1",
                params![fork],
                |row| row.get(0),
            )
            .unwrap();
        assert!(releasable, "a fork's idle provider process must be reclaimable");

        // 3. `list_archived_chats` walks `parent_session_id` as the family
        //    tree, so a fork must not hide under the chat it forked from.
        db.execute("UPDATE sessions SET archived_at='now' WHERE id IN ('parent',?1)", params![fork])
            .unwrap();
        let roots: Vec<String> = db
            .prepare(
                "WITH RECURSIVE family(root_id,id) AS (
                     SELECT id,id FROM sessions WHERE archived_at IS NOT NULL
                     UNION
                     SELECT f.root_id,s.id FROM sessions s JOIN family f ON s.parent_session_id=f.id
                 )
                 SELECT s.id FROM sessions s WHERE s.archived_at IS NOT NULL
                   AND NOT EXISTS(SELECT 1 FROM family f WHERE f.id=s.id AND f.root_id<>s.id)",
            )
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(roots.contains(&fork), "a fork must archive as its own conversation");
    }

    /// The lineage the UI needs has to survive to the row the client reads —
    /// otherwise the sidebar cannot tell a fork from any other chat.
    #[test]
    fn fork_lineage_reaches_the_client_session_row() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let (_root, _checkpoint, fork_point, _leaf) = seed_forkable_chat(&db);
        let fork = fork_ok(&db, &fork_point, "shared", None);
        let state = store::state(&db).unwrap();
        let row = state.sessions.iter().find(|session| session.id == fork).expect("fork is a session");
        assert_eq!(row.fork_parent_session_id.as_deref(), Some("parent"));
        assert_eq!(row.fork_parent_entry_id.as_deref(), Some(fork_point.as_str()));
        assert_eq!(row.parent_session_id, None, "a fork is not a worker");
        let source = state.sessions.iter().find(|session| session.id == "parent").unwrap();
        assert_eq!(source.fork_parent_session_id, None, "the source is not itself a fork");
    }

    #[test]
    fn fork_leaves_the_parent_byte_for_byte_unchanged() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let dump = |db: &Connection| -> String {
            let entries: String = db
                .query_row(
                    "SELECT group_concat(id||'|'||coalesce(parent_entry_id,'-')||'|'||sequence||'|'||kind||'|'||payload||'|'||coalesce(provider_event_id,'-')||'|'||context_visibility||'|'||coalesce(token_estimate,'-')||'|'||created_at , '\n') FROM session_entries WHERE session_id='parent' ORDER BY sequence",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let head: String = db
                .query_row(
                    "SELECT session_id||'|'||coalesce(active_entry_id,'-')||'|'||coalesce(native_provider_session_id,'-')||'|'||restoration_mode||'|'||resume_eligibility||'|'||coalesce(latest_checkpoint_entry_id,'-') FROM session_heads WHERE session_id='parent'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let session: String = db
                .query_row(
                    "SELECT id||'|'||harness||'|'||label||'|'||status||'|'||kind||'|'||coalesce(cwd,'-')||'|'||depth FROM sessions WHERE id='parent'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            format!("{session}\n{head}\n{entries}")
        };
        let (_root, _checkpoint, fork_point, _leaf) = seed_forkable_chat(&db);
        let before = dump(&db);
        let _ = fork_ok(&db, &fork_point, "shared", None);
        let after = dump(&db);
        assert_eq!(before, after, "the parent session must be byte-for-byte unchanged");
    }

    #[test]
    fn fork_of_an_inactive_leaf_is_allowed_and_honest() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let _ = seed_forkable_chat(&db);
        let forest = session_forest::SessionForest::new(&db);
        forest
            .append("parent", session_forest::EntryKind::UserMessage, json!({ "text": "alternate" }))
            .unwrap();
        // Now two leaves exist: the appended message is the active one, and the
        // seeded leaf is inactive. Fork from the inactive leaf.
        let inactive = store::session_entries(&db, "parent").unwrap()[2].clone();
        let id = fork_ok(&db, &inactive.id, "shared", None);
        let head = store::session_head(&db, &id).unwrap().unwrap();
        let copy = store::session_entries(&db, &id).unwrap()[2].clone();
        assert_eq!(head.active_entry_id.as_deref(), Some(copy.id.as_str()));
        assert_eq!(copy.payload["text"], inactive.payload["text"]);
        assert_eq!(head.restoration_mode, RestorationMode::CheckpointRestored);
    }

    #[test]
    fn fork_rejects_worker_sessions() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('worker',NULL,'claude','Worker','idle','estimated','workspace',1)",
            [],
        )
        .unwrap();
        let error = fork_session_records(&db, "worker", "entry-1", None, None, None, "shared", None).unwrap_err();
        assert!(error.to_string().contains("Worker sessions cannot be forked"), "got: {error}");
        let count: i64 = db.query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn a_fork_of_a_workflow_run_is_an_ordinary_chat() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let (_root, _checkpoint, fork_point, _leaf) = seed_forkable_chat(&db);
        db.execute("UPDATE sessions SET kind=?1 WHERE id='parent'", [crate::workflow_run::WORKFLOW_SESSION_KIND]).unwrap();
        let id = fork_ok(&db, &fork_point, "shared", None);
        let kind: String = db.query_row("SELECT kind FROM sessions WHERE id=?1", [&id], |row| row.get(0)).unwrap();
        assert_eq!(kind, "direct", "Continue in chat must be visible and take turns");
    }

    #[test]
    fn fork_rejects_foreign_or_missing_entries() {
        let db = store::open(Path::new(":memory:")).unwrap();
        seed_forkable_chat(&db);
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('other',NULL,'codex','Other','idle','estimated','direct',0)",
            [],
        )
        .unwrap();
        let other_forest = session_forest::SessionForest::new(&db);
        let foreign = other_forest
            .append("other", session_forest::EntryKind::UserMessage, json!({ "text": "foreign" }))
            .unwrap();
        assert!(fork_session_records(&db, "parent", &foreign.id, None, None, None, "shared", None).is_err());
        assert!(fork_session_records(&db, "parent", "does-not-exist", None, None, None, "shared", None).is_err());
        let count: i64 = db.query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 2, "no fork rows may exist after a rejected fork");
    }

    #[test]
    fn fork_clears_provider_event_ids_but_keeps_everything_else() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let (_root, _checkpoint, fork_point, _leaf) = seed_forkable_chat(&db);
        let root_id = store::session_entries(&db, "parent").unwrap()[0].id.clone();
        db.execute(
            "UPDATE session_entries SET provider_event_id='prov-1' WHERE id=?1",
            params![root_id],
        )
        .unwrap();
        let id = fork_ok(&db, &fork_point, "shared", None);
        let copied = store::session_entries(&db, &id).unwrap();
        assert_eq!(copied[0].provider_event_id, None);
        assert_eq!(copied[0].payload["text"], "root");
        assert_eq!(copied[0].kind, "user.message");
        assert_eq!(copied[0].context_visibility, "eligible");
        let parent_root = store::session_entries(&db, "parent").unwrap()[0].clone();
        assert_eq!(copied[0].payload, parent_root.payload, "only provider_event_id may differ");
    }

    #[test]
    fn fork_records_audit_events_on_both_sessions() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let (_root, _checkpoint, fork_point, _leaf) = seed_forkable_chat(&db);
        let id = fork_ok(&db, &fork_point, "shared", None);
        let events: Vec<(String, String, String)> = db
            .prepare("SELECT source,kind,entity_id FROM events WHERE kind IN ('fork.created','session.forked') ORDER BY kind")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(|value| value.unwrap())
            .collect();
        assert_eq!(
            events,
            vec![
                ("session-forest".into(), "fork.created".into(), id),
                ("session-forest".into(), "session.forked".into(), "parent".into()),
            ]
        );
    }

    #[test]
    fn fork_restores_checkpoint_entry_id_when_prefix_contains_one() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let (_root, _checkpoint, _fork_point, leaf) = seed_forkable_chat(&db);
        let id = fork_ok(&db, &leaf, "shared", None);
        let head = store::session_head(&db, &id).unwrap().unwrap();
        let checkpoints: Vec<String> = store::session_entries(&db, &id)
            .unwrap()
            .iter()
            .filter(|entry| entry.kind == "checkpoint")
            .map(|entry| entry.id.clone())
            .collect();
        assert_eq!(checkpoints.len(), 1);
        assert_eq!(
            head.latest_checkpoint_entry_id.as_deref(),
            Some(checkpoints[0].as_str())
        );
    }

    #[test]
    fn fork_with_new_worktree_creates_worktree_and_branch() {
        let scratch = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(scratch.path());
        let repo = tempfile::tempdir().unwrap();
        for args in [
            vec!["init", "-q"],
            vec!["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "seed"],
        ] {
            let status = std::process::Command::new("git")
                .current_dir(repo.path())
                .args(&args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        }
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth) VALUES('parent',NULL,'codex','Parent','idle','estimated','direct',?1,0)",
            params![repo.path().to_string_lossy()],
        )
        .unwrap();
        let forest = session_forest::SessionForest::new(&db);
        let fork_point = forest
            .append("parent", session_forest::EntryKind::AssistantMessage, json!({ "text": "common" }))
            .unwrap();
        drop(db);
        let (_id, _snapshot, fidelity) = core
            .fork_session("parent", &fork_point.id, None, None, None, "new")
            .unwrap();
        assert_eq!(fidelity, "projected_at_boundary");
        let (fork_id, cwd, policy): (String, Option<String>, String) = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT id,cwd,fork_worktree_policy FROM sessions WHERE fork_parent_session_id='parent'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        // The checkout must be in the inventory, or it counts against no
        // capacity budget and no reclaim path can ever find it again.
        let registered: (String, Option<String>) = core
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT path,branch FROM worktrees WHERE owner_session_id=?1",
                params![fork_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("the fork's worktree must be registered");
        drop(core);
        // The registry stores the canonical path; on macOS that resolves the
        // /var -> /private/var symlink, so compare canonicalized forms.
        let canonical = |path: &str| std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        assert_eq!(
            canonical(&registered.0),
            canonical(cwd.as_deref().unwrap()),
            "the registry names the fork's checkout",
        );
        assert!(
            registered.1.as_deref().is_some_and(|branch| branch.starts_with("bridge/fork/")),
            "the registry records the fork branch, got {:?}",
            registered.1,
        );
        assert_eq!(policy, "new", "the session must record the new-worktree policy");
        let cwd_owned = cwd.unwrap();
        let path = Path::new(&cwd_owned);
        assert!(path.exists(), "fork worktree directory must exist");
        let list = std::process::Command::new("git")
            .current_dir(repo.path())
            .args(["worktree", "list", "--porcelain"])
            .output()
            .unwrap();
        let output = String::from_utf8(list.stdout).unwrap();
        assert!(output.contains(&cwd_owned), "git worktree list must contain the fork path");
        std::process::Command::new("git")
            .current_dir(repo.path())
            .args(["worktree", "remove", &path.to_string_lossy()])
            .status()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(repo.path())
            .args(["branch", "-D", &format!("bridge/fork/{}", path.file_name().unwrap().to_string_lossy())])
            .status()
            .unwrap();
    }

    #[test]
    fn fork_rolls_back_when_worktree_creation_fails() {
        let scratch = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(scratch.path());
        let non_repo_dir = tempfile::tempdir().unwrap();
        let db = core.db.lock().unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,cwd,depth) VALUES('parent',NULL,'codex','Parent','idle','estimated','direct',?1,0)",
            params![non_repo_dir.path().to_string_lossy()],
        )
        .unwrap();
        let forest = session_forest::SessionForest::new(&db);
        let fork_point = forest
            .append("parent", session_forest::EntryKind::AssistantMessage, json!({ "text": "common" }))
            .unwrap();
        drop(db);
        let error = core.fork_session("parent", &fork_point.id, None, None, None, "new").unwrap_err();
        assert!(
            error.to_string().contains("repository") || error.to_string().contains("not a git"),
            "got: {error}"
        );
        let count: i64 = core
            .db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1, "a failed worktree fork must not write any rows");
    }
}
#[cfg(test)]
mod resolve_tests {
    use super::*;
    use serde_json::json;

    /// Resolve, then serialize exactly as the daemon does. Asserting on the
    /// serialized value rather than the Rust enum is the point: the defect
    /// this suite exists to catch was a field-casing mismatch that only ever
    /// appeared on the wire.
    fn wire(db: &Connection, id: &str) -> serde_json::Value {
        serde_json::to_value(resolve_reference_records(db, id).unwrap()).unwrap()
    }

    #[test]
    fn resolve_reference_resolves_a_session_id_to_its_descriptor() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',NULL,'codex','Orchestrator','idle','estimated','direct',0)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_heads(session_id,active_entry_id,restoration_mode,resume_eligibility,updated_at) VALUES('11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',NULL,'checkpoint_restored','checkpoint_restored','2026-09-19T00:00:00Z')",
            [],
        )
        .unwrap();
        let value = wire(&db, "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        assert_eq!(value["kind"], "session");
        assert_eq!(value["label"], "Orchestrator");
        assert_eq!(value["harness"], "codex");
        assert_eq!(value["depth"], 0);
        assert_eq!(value["restorationMode"], "checkpoint_restored");
        assert_eq!(value["authorized"], true);
    }

    #[test]
    fn resolve_reference_resolves_an_entry_id_to_its_entry_descriptor() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb',NULL,'codex','Chat','idle','estimated','direct',0)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_entries(id,session_id,parent_entry_id,sequence,kind,payload,created_at) VALUES('44444444-4444-4444-8444-444444444444','22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb',NULL,1,'user.message',?1,'now')",
            params![json!({ "text": "A question about the rail grouping layout decisions and their fallout." }).to_string()],
        )
        .unwrap();
        let value = wire(&db, "44444444-4444-4444-8444-444444444444");
        assert_eq!(value["kind"], "entry");
        assert_eq!(value["sessionId"], "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
        assert_eq!(value["entryKind"], "user.message");
        assert_eq!(value["sequence"], 1);
        assert!(value["summary"].as_str().unwrap().starts_with("A question about the rail"));
        assert_eq!(value["authorized"], true);
    }

    #[test]
    fn resolve_reference_accepts_the_public_alias_and_the_mention_spelling() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('33333333-cccc-4ccc-8ccc-cccccccccccc',NULL,'claude','Kyoto','idle','estimated','direct',1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_heads(session_id,restoration_mode,resume_eligibility,updated_at) VALUES('33333333-cccc-4ccc-8ccc-cccccccccccc','hot','native','now')",
            [],
        )
        .unwrap();
        for spelling in ["brio_33333333", "@session:brio_33333333", "@session:33333333-cccc-4ccc-8ccc-cccccccccccc"] {
            let value = wire(&db, spelling);
            assert_eq!(value["kind"], "session", "{spelling}");
            assert_eq!(value["sessionId"], "33333333-cccc-4ccc-8ccc-cccccccccccc", "{spelling}");
            assert_eq!(value["label"], "Kyoto", "{spelling}");
        }
    }

    /// The payload has to survive the conversion the daemon performs. This is
    /// the round trip that a direct-JSON assertion and a hand-written frontend
    /// mock both skip, and it is where the snake_case/camelCase split hid.
    #[test]
    fn resolve_reference_round_trips_through_the_wire_type() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('66666666-6666-4666-8666-666666666666',NULL,'codex','Orchestrator','idle','estimated','direct',0)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_heads(session_id,restoration_mode,resume_eligibility,updated_at) VALUES('66666666-6666-4666-8666-666666666666','fresh','fresh','now')",
            [],
        )
        .unwrap();
        for id in ["66666666-6666-4666-8666-666666666666", "brio_66666666", "0000000a-0000-4000-8000-00000000000a"] {
            let resolved = resolve_reference_records(&db, id).unwrap();
            let encoded = serde_json::to_value(&resolved).unwrap();
            let decoded: bridge_protocol::messages::ResolveReferenceResult =
                serde_json::from_value(encoded.clone())
                    .unwrap_or_else(|error| panic!("{id} does not survive the wire: {error} ({encoded})"));
            assert_eq!(decoded, resolved, "{id}");
        }
        // Every multi-word key is camelCase, like the rest of the wire.
        let value = wire(&db, "66666666-6666-4666-8666-666666666666");
        for key in ["sessionId", "workspaceId", "parentSessionId", "restorationMode", "continuationFidelity", "activeEntryId", "latestCheckpointEntryId", "updatedAt"] {
            assert!(value.get(key).is_some(), "missing {key} in {value}");
        }
        assert!(
            value.as_object().unwrap().keys().all(|key| !key.contains('_')),
            "no snake_case keys on the wire, got {value}",
        );
    }

    /// The alias is 8 hex characters, so two sessions can share one. Picking
    /// either would point the chip at a conversation the reader did not name.
    #[test]
    fn resolve_reference_refuses_an_ambiguous_alias_instead_of_guessing() {
        let db = store::open(Path::new(":memory:")).unwrap();
        for (id, label) in [
            ("abcd1234-1111-4111-8111-111111111111", "Kyoto"),
            ("abcd1234-2222-4222-8222-222222222222", "Osaka"),
        ] {
            db.execute(
                "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES(?1,NULL,'codex',?2,'idle','estimated','direct',0)",
                params![id, label],
            )
            .unwrap();
            db.execute(
                "INSERT INTO session_heads(session_id,restoration_mode,resume_eligibility,updated_at) VALUES(?1,'fresh','fresh','now')",
                params![id],
            )
            .unwrap();
        }
        assert_eq!(wire(&db, "brio_abcd1234"), json!({ "kind": "unknown", "authorized": false }));
        // An unambiguous alias still resolves, and to the right one.
        let only = wire(&db, "abcd1234-2222-4222-8222-222222222222");
        assert_eq!(only["label"], "Osaka");
    }

    /// A chat that has not appended an entry yet has no `session_heads` row.
    /// It is still a chat, and naming it must not be an error.
    #[test]
    fn resolve_reference_describes_a_chat_that_has_no_head_row_yet() {
        let db = store::open(Path::new(":memory:")).unwrap();
        db.execute(
            "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth) VALUES('55555555-5555-4555-8555-555555555555',NULL,'codex','Brand new','idle','estimated','direct',0)",
            [],
        )
        .unwrap();
        let value = wire(&db, "55555555-5555-4555-8555-555555555555");
        assert_eq!(value["kind"], "session");
        assert_eq!(value["label"], "Brand new");
        assert_eq!(value["restorationMode"], "fresh");
        assert_eq!(value["activeEntryId"], serde_json::Value::Null);
    }

    #[test]
    fn resolve_reference_does_not_leak_existence() {
        let db = store::open(Path::new(":memory:")).unwrap();
        let missing = wire(&db, "99999999-9999-4999-8999-999999999999");
        let never_was = wire(&db, "deadbeef-dead-4ead-8ead-deaddeaddead");
        assert_eq!(missing, json!({ "kind": "unknown", "authorized": false }));
        assert_eq!(never_was, json!({ "kind": "unknown", "authorized": false }));
    }

    #[test]
    fn resolve_reference_rejects_malformed_ids() {
        let db = store::open(Path::new(":memory:")).unwrap();
        for bad in ["", "   ", "brio_####", "@session:", "not an id!"] {
            assert!(resolve_reference_records(&db, bad).is_err(), "{bad:?} must be rejected");
        }
    }
}

/// A policy limit as the forest snapshot reports it: the cap, or `0` for no limit.
fn wire_limit(limit: u128) -> i64 {
    i64::try_from(limit).ok().filter(|limit| *limit <= (1_i64 << 53)).unwrap_or(0)
}
