//! The notification namespace: every event a Bridge host pushes to clients,
//! with its delivery class.
//!
//! **Durable** notifications are backed by the session forest (SQLite), carry
//! a per-session sequence cursor, and are replayable after a disconnect or a
//! lagged live channel. **Mixed** notifications share a wire name between
//! durable records and transient streaming frames; the positive cursor is the
//! discriminator. **Transient** notifications are delivered live only.
//!
//! Wire names are the Tauri event names, so the migration compatibility
//! adapter forwards them unchanged.

macro_rules! notifications {
    ($(($variant:ident, $name:literal, $class:ident)),* $(,)?) => {
        /// A notification kind in the registry.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum NotificationName {
            $($variant),*
        }

        impl NotificationName {
            pub const ALL: &'static [NotificationName] = &[$(NotificationName::$variant),*];

            /// The wire name (today: the Tauri event name).
            pub const fn as_str(self) -> &'static str {
                match self { $(NotificationName::$variant => $name),* }
            }

            pub const fn delivery(self) -> DeliveryClass {
                match self { $(NotificationName::$variant => DeliveryClass::$class),* }
            }
        }
    };
}

/// How a notification is delivered and recovered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryClass {
    /// Backed by durable history with a sequence cursor; replayable with no
    /// gaps or duplicates after a disconnect or a lagged live channel.
    Durable,
    /// A wire name carries both persisted events (positive cursor) and
    /// transient frames (cursor zero). Clients replay only persisted events.
    Mixed,
    /// Live-only; never replayed. Either a refetch hint or data that is
    /// worthless once stale (terminal bytes, usage ticks).
    Transient,
}

impl DeliveryClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            DeliveryClass::Durable => "durable",
            DeliveryClass::Mixed => "mixed",
            DeliveryClass::Transient => "transient",
        }
    }
}

notifications![
    // Persisted conversation history has a positive session-forest cursor;
    // streaming deltas/progress use sequence zero and are transient.
    (AgentEvent, "agent-event", Mixed),
    // Refetch hints: the payload carries no state; clients re-read snapshots.
    (StateChanged, "state-changed", Transient),
    (AdaptersChanged, "adapters-changed", Transient),
    // Managed-runtime lifecycle: a refetch hint, like its neighbours above. The
    // payload carries the agent id only, and authoritative state comes from
    // `agents/list_managed_agents`. There is no progress stream, because the
    // operations complete before their method returns.
    (ManagedAgentChanged, "managed-agent-changed", Transient),
    (LearningJobChanged, "learning-job-changed", Transient),
    // Explicit memory pins changed. A refetch hint like the ones above: the
    // payload names the affected scope only, and the records themselves come
    // from `memory/list_memory_records`. Never the record — a pin the client
    // rebuilt from a notification would outlive the tombstone that removed it.
    (MemoryChanged, "memory-changed", Transient),
    // Explicitly transient streams: worthless once stale, never replayed.
    (SessionOutput, "session-output", Transient),
    (TerminalFrame, "terminal-frame", Transient),
    // One shell ended — by exit, by kill, or by close. Transient like the
    // bytes: a client that missed it re-lists the workspace's terminals.
    (TerminalExited, "terminal-exited", Transient),
    // A terminal became an agent session, or its conversation got a title. A
    // refetch hint: clients re-read `terminal/list_terminal_history`.
    (TerminalChanged, "terminal-changed", Transient),
    (AccountUsage, "account-usage", Transient),
    // A background import's progress, after every batch and when it ends. A
    // client that missed one asks `imports/import_status`.
    (ImportProgress, "imports/progress", Transient),
    (VoiceTranscript, "voice-transcript", Transient),
    // Cold-start narration: a phase observed at a real adapter launch
    // boundary (spawning/handshake/session_open). Live-only on purpose — a
    // client that missed one simply never shows that phase, unlike the
    // refetch hints above there is no "latest state" worth resending.
    (SessionStartup, "session-startup", Transient),
    (GithubChecksChanged, "github/checks_changed", Transient),
    // A watched PR's check rollup reached a terminal state. Transient: the
    // poller's own dedup guarantees at-most-once per terminal check set, and a
    // client that missed it still sees the final rollup on its next refetch —
    // replaying a stale "CI finished" toast would be worse than dropping it.
    (GithubCiFinished, "github/ci_finished", Transient),
    // A chat's attached pull-request set changed. Transient like the CI
    // rollup above: the card list refetches on the hint, and a client that
    // missed it sees the same rows on its next `github/github_session_prs`.
    (GithubSessionPrsChanged, "github/session_prs_changed", Transient),
    // A connector message Bridge had not seen before. Transient, like the CI
    // rollup above, and for the same reason: at-most-once is guaranteed by the
    // inbox ledger's unique insert rather than by replay, and a client that
    // missed the live frame still sees the item on its next `connectors/inbox`
    // read. Replaying yesterday's arrival as a fresh toast would be worse than
    // dropping it.
    (ConnectorItemArrived, "connectors/item_arrived", Transient),
    // The rendered card for one already-announced item landed. The toast
    // upgrades in place; the authoritative card comes from `connectors/inbox`.
    (ConnectorCardReady, "connectors/card_ready", Transient),
    // An approved reply or reaction finished. Carries whether it succeeded,
    // because the item was claimed before the send and a failure is the user's
    // cue to redo it.
    (ConnectorItemResolved, "connectors/item_resolved", Transient),
    // Refetch hint: something in one family's inbox changed.
    (ConnectorInboxChanged, "connectors/inbox_changed", Transient),
    // A notes page changed: who changed it and its new sequence. Transient: a
    // client that missed it rereads the page, whose `seq` is authoritative.
    (NotesPageChanged, "notes/page_changed", Transient),
    // A Structure or Turn into tasks reply so far, while it streams. Transient:
    // the settled job and its stored result are the truth.
    (NotesPassProgress, "notes/pass_progress", Transient),
    // Who else is editing the open page and where their carets are, and the
    // page's live lane. Transient: presence is only ever now.
    (NotesPresenceChanged, "notes/presence_changed", Transient),
    // Refetch hint: a page's comment threads or agent requests moved. A
    // client that missed it rereads `notes/list_page_comments`.
    (NotesCommentsChanged, "notes/comments_changed", Transient),
    // Refetch hint: an artifact was published, shared, unpublished, deleted or
    // taken down, or a version changed. Transient: a client that missed it
    // rereads `artifacts/get_artifact`, whose answer is the truth.
    (ArtifactsChanged, "artifacts/changed", Transient),
    // Refetch hint: the attention ledger may have moved. No rows ride along,
    // for the same reason `memory-changed` carries no records: a client that
    // rebuilt state from the hint would keep what the ledger already closed.
    // Clients reread `attention/list_attention` from their cursor.
    (AttentionChanged, "attention/changed", Transient),
    // Refetch hint: one drafted message in a chat changed. Transient: a client
    // that missed it sees the same item on its next `outgoing/list_outgoing`.
    (OutgoingChanged, "outgoing/changed", Transient),
    // Refetch hint: a trail or its members changed. Carries what the automatic
    // sweep added, once, for the "Added to a trail" toast. Transient: a client
    // that missed it sees the members on its next `trails/read_trail`.
    (TrailsChanged, "trails/changed", Transient),
    // Refetch hints for Bridge Factory: a run changed, or a run asks a person
    // to decide. Transient: a client that missed one rereads
    // `factory/run_get`; the outbox publishes each at least once.
    (FactoryRunChanged, "factory/run_changed", Transient),
    (FactoryDecisionCreated, "factory/decision_created", Transient),
    // Refetch hint: an app was turned on or off, pinned or unpinned, or one of
    // its badges may have moved. Empty payload; clients reread
    // `apps/list_apps`, whose answer is the truth.
    (AppsChanged, "apps/changed", Transient),
    // Refetch hint: a chat was pinned, unpinned or moved in the chat list.
    // Empty payload; clients reread `sessions/get_chat_layout`, whose answer
    // is the truth.
    (ChatLayoutChanged, "sessions/chat_layout_changed", Transient),
    // Refetch hint: a project group was made, renamed or deleted, or a
    // project, folder or worktree moved or folded. Empty payload; clients
    // reread `workspaces/get_project_layout`, whose answer is the truth.
    (ProjectLayoutChanged, "workspaces/project_layout_changed", Transient),
    // Refetch hint: the app preferences record moved (theme, skin, transcript
    // display), whether a person or a chat changed it. Transient: a client that
    // missed it rereads `config/get_app_preferences`, whose revision is the truth.
    (AppPreferencesChanged, "config/app_preferences_changed", Transient),
    // Refetch hint: a theme was saved or removed, or another one was chosen.
    // Empty payload; clients reread `config/list_themes`, whose revision is
    // the truth.
    (ThemesChanged, "config/themes_changed", Transient),
    // Refetch hint: who is signed in to Bridge changed, or a sign-in started
    // or ended. Empty payload on purpose: the status comes from
    // `account/account_status`, and a hint that carried it would be one more
    // place a token could one day be put by mistake.
    (AccountChanged, "account/changed", Transient),
    // Refetch hint: something `sync/sync_status` reports moved (a pass ran,
    // a collection was switched, an error came or went). Empty payload: the
    // status is the truth.
    (SyncChanged, "sync/changed", Transient),
    // Refetch hint: one workflow was saved, approved, enabled, disabled or
    // deleted. Payload `{"workflowId": "<id>"}`.
    (WorkflowsChanged, "workflows/changed", Transient),
    // A workflow run changed status. Payload `{"run": WorkflowRun}`.
    (WorkflowRunChanged, "workflows/run_changed", Transient),
    // A review job changed status or one of its passes moved. Payload
    // `{"job": ReviewJob}`. Transient: a client that missed it rereads
    // `reviews/list_reviews`, whose rows are the truth.
    (ReviewJobUpdated, "reviews/job_updated", Transient),
    // A reviewer pass did something: said something, used a tool, was
    // refused. Payload `{"jobId": "...", "entry": ReviewActivityEntry}`.
    // Transient: a client that missed it rereads `reviews/review_activity`.
    (ReviewActivity, "reviews/activity", Transient),
    // A benchmark run or one of its tasks moved. Payload `BenchProgress`.
    // Transient: a client that missed it rereads `bench/bench_run`.
    (BenchProgress, "bench/progress", Transient),
    // Host-synthesized: the live channel dropped events for this connection.
    // Durable history is intact — replay every watched session from its last
    // cursor via `sessions/replay_session_events`; refetch hints are resent
    // alongside this marker. The payload carries `{"missed": n}` when the
    // host knows how many frames were dropped, `{}` when it does not.
    (StreamLagged, "stream-lagged", Transient),
];

impl NotificationName {
    /// Parse a wire name.
    pub fn parse(name: &str) -> Option<NotificationName> {
        NotificationName::ALL
            .iter()
            .copied()
            .find(|candidate| candidate.as_str() == name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn wire_names_are_unique_and_parse_back() {
        let mut seen = HashSet::new();
        for notification in NotificationName::ALL.iter().copied() {
            assert!(
                seen.insert(notification.as_str()),
                "duplicate {}",
                notification.as_str()
            );
            assert_eq!(
                NotificationName::parse(notification.as_str()),
                Some(notification)
            );
        }
        assert_eq!(NotificationName::parse("no-such-event"), None);
    }

    #[test]
    fn delivery_classes_are_pinned() {
        // Delivery class is contract: durable events promise replay, and
        // transient streams promise they will never be replayed. Changing a
        // class is a breaking protocol change — this test makes it loud.
        assert_eq!(
            NotificationName::AgentEvent.delivery(),
            DeliveryClass::Mixed
        );
        for transient in [
            NotificationName::StateChanged,
            NotificationName::AdaptersChanged,
            NotificationName::LearningJobChanged,
            NotificationName::MemoryChanged,
            NotificationName::SessionOutput,
            NotificationName::AccountUsage,
            NotificationName::VoiceTranscript,
            NotificationName::SessionStartup,
            NotificationName::StreamLagged,
            NotificationName::AttentionChanged,
            NotificationName::AppsChanged,
            NotificationName::ChatLayoutChanged,
            NotificationName::ProjectLayoutChanged,
            NotificationName::AccountChanged,
            NotificationName::SyncChanged,
            NotificationName::ReviewJobUpdated,
            NotificationName::ReviewActivity,
            NotificationName::BenchProgress,
        ] {
            assert_eq!(
                transient.delivery(),
                DeliveryClass::Transient,
                "{}",
                transient.as_str()
            );
        }
    }
}
