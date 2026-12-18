macro_rules! notifications {
    ($(($variant:ident, $name:literal, $class:ident)),* $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum NotificationName {
            $($variant),*
        }

        impl NotificationName {
            pub const ALL: &'static [NotificationName] = &[$(NotificationName::$variant),*];

            pub const fn as_str(self) -> &'static str {
                match self { $(NotificationName::$variant => $name),* }
            }

            pub const fn delivery(self) -> DeliveryClass {
                match self { $(NotificationName::$variant => DeliveryClass::$class),* }
            }
        }
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryClass {
    Durable,
    Mixed,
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
    (AgentEvent, "agent-event", Mixed),
    (StateChanged, "state-changed", Transient),
    (AdaptersChanged, "adapters-changed", Transient),
    (ManagedAgentChanged, "managed-agent-changed", Transient),
    (LearningJobChanged, "learning-job-changed", Transient),
    (MemoryChanged, "memory-changed", Transient),
    (SessionOutput, "session-output", Transient),
    (TerminalFrame, "terminal-frame", Transient),
    (TerminalExited, "terminal-exited", Transient),
    (TerminalChanged, "terminal-changed", Transient),
    (AccountUsage, "account-usage", Transient),
    (ImportProgress, "imports/progress", Transient),
    (VoiceTranscript, "voice-transcript", Transient),
    (SessionStartup, "session-startup", Transient),
    (GithubChecksChanged, "github/checks_changed", Transient),
    (GithubCiFinished, "github/ci_finished", Transient),
    (GithubSessionPrsChanged, "github/session_prs_changed", Transient),
    (ConnectorItemArrived, "connectors/item_arrived", Transient),
    (ConnectorCardReady, "connectors/card_ready", Transient),
    (ConnectorItemResolved, "connectors/item_resolved", Transient),
    (ConnectorInboxChanged, "connectors/inbox_changed", Transient),
    (NotesPageChanged, "notes/page_changed", Transient),
    (NotesPassProgress, "notes/pass_progress", Transient),
    (NotesPresenceChanged, "notes/presence_changed", Transient),
    (NotesCommentsChanged, "notes/comments_changed", Transient),
    (ArtifactsChanged, "artifacts/changed", Transient),
    (AttentionChanged, "attention/changed", Transient),
    (OutgoingChanged, "outgoing/changed", Transient),
    (TrailsChanged, "trails/changed", Transient),
    (FactoryRunChanged, "factory/run_changed", Transient),
    (FactoryDecisionCreated, "factory/decision_created", Transient),
    (AppsChanged, "apps/changed", Transient),
    (ChatLayoutChanged, "sessions/chat_layout_changed", Transient),
    (ProjectLayoutChanged, "workspaces/project_layout_changed", Transient),
    (AppPreferencesChanged, "config/app_preferences_changed", Transient),
    (AccountChanged, "account/changed", Transient),
    (SyncChanged, "sync/changed", Transient),
    (WorkflowsChanged, "workflows/changed", Transient),
    (WorkflowRunChanged, "workflows/run_changed", Transient),
    (ReviewJobUpdated, "reviews/job_updated", Transient),
    (ReviewActivity, "reviews/activity", Transient),
    (BenchProgress, "bench/progress", Transient),
    (StreamLagged, "stream-lagged", Transient),
];

impl NotificationName {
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
