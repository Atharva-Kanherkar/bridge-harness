use serde::{Deserialize, Serialize};

use crate::work_connectors::ConnectorFamily;

pub const MAX_BLOCK_TEXT: usize = 2_000;
pub const MAX_CARD_BLOCKS: usize = 24;
pub const MAX_SUGGESTED_REPLIES: usize = 3;
pub const MAX_REPLY_TEXT: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum UnavailableReason {
    AuthRequired,
    Unreachable,
    NotConfigured,
    NoResolver,
}

impl UnavailableReason {
    pub fn explanation(&self, family: ConnectorFamily) -> String {
        let name = family.display_name();
        match self {
            Self::AuthRequired => {
                format!("{name} is configured but signed out. Sign in from your harness — Bridge never holds the credential.")
            }
            Self::Unreachable => {
                format!("{name} is configured but its MCP server failed to connect.")
            }
            Self::NotConfigured => {
                format!("No {name} MCP server is configured in this harness.")
            }
            Self::NoResolver => profile(family)
                .no_inbox_reason
                .unwrap_or("This connector has no in-app inbox in this build.")
                .to_owned(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorAvailability {
    pub family: ConnectorFamily,
    pub server: Option<String>,
    pub harness: Option<String>,
    pub available: bool,
    pub reason: Option<UnavailableReason>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InboxProfile {
    pub attention_items: &'static str,
    pub direct_label: &'static str,
    pub mention_label: &'static str,
    pub thread_label: &'static str,
    pub container_noun: &'static str,
    pub reply_verb: &'static str,
    pub reaction: Option<ReactionProfile>,
    pub search_hint: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReactionProfile {
    pub noun: &'static str,
    pub default_token: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnectorProfile {
    pub family: ConnectorFamily,
    pub display_name: &'static str,
    pub inbox: Option<InboxProfile>,
    pub no_inbox_reason: Option<&'static str>,
}

pub fn profile(family: ConnectorFamily) -> ConnectorProfile {
    match family {
        ConnectorFamily::Slack => ConnectorProfile {
            family,
            display_name: "Slack",
            inbox: Some(InboxProfile {
                attention_items:
                    "direct messages, @-mentions of the account owner, and replies in threads the owner is part of",
                direct_label: "direct message",
                mention_label: "mention",
                thread_label: "thread reply",
                container_noun: "channel",
                reply_verb: "send",
                reaction: Some(ReactionProfile { noun: "reaction", default_token: "eyes" }),
                search_hint: "Search, do not read channels one by one: one search for messages sent to the owner \
                    (`to:me`), one for messages mentioning them, both newest first and limited to today and yesterday \
                    (`after:`), each with `include_context` false and `limit` 10. If an answer is too large to read, \
                    search again with a smaller `limit`; never give up on it. Read a thread only when a search result \
                    is a reply whose thread you cannot tell from the result. Four or five tool calls are enough.",
            }),
            no_inbox_reason: None,
        },
        ConnectorFamily::Gmail => ConnectorProfile {
            family,
            display_name: "Gmail",
            inbox: None,
            no_inbox_reason: Some("Gmail has no in-app inbox yet — its ingress query and card template are not written."),
        },
        ConnectorFamily::Linear => ConnectorProfile {
            family,
            display_name: "Linear",
            inbox: None,
            no_inbox_reason: Some("Linear has no in-app inbox yet — its ingress query and card template are not written."),
        },
        ConnectorFamily::Notion => ConnectorProfile {
            family,
            display_name: "Notion",
            inbox: None,
            no_inbox_reason: Some("Notion has no in-app inbox yet — its ingress query and card template are not written."),
        },
        ConnectorFamily::GitHub => ConnectorProfile {
            family,
            display_name: "GitHub",
            inbox: None,
            no_inbox_reason: Some("GitHub is served by Bridge's own pull-request surface, which needs no model turn."),
        },
    }
}

impl ConnectorFamily {
    pub fn display_name(self) -> &'static str {
        profile(self).display_name
    }

    pub fn inbox(self) -> Option<InboxProfile> {
        profile(self).inbox
    }

    pub fn has_inbox_support(self) -> bool {
        profile(self).inbox.is_some()
    }

    pub fn kind_label(self, kind: ItemKind) -> &'static str {
        match self.inbox() {
            Some(inbox) => match kind {
                ItemKind::DirectMessage => inbox.direct_label,
                ItemKind::Mention => inbox.mention_label,
                ItemKind::ThreadReply => inbox.thread_label,
            },
            None => "message",
        }
    }

    pub fn from_server_name(server: &str) -> Option<Self> {
        let lowered = server.to_ascii_lowercase();
        Self::ALL.into_iter().find(|family| {
            let needle = family.as_str();
            lowered.split(|c: char| !c.is_ascii_alphanumeric()).any(|word| word == needle)
        })
    }
}

#[derive(Debug, Clone)]
pub struct HarnessConnectors {
    pub harness: String,
    pub health: std::collections::BTreeMap<String, Option<bool>>,
}

pub fn resolve_availability(harnesses: &[HarnessConnectors]) -> Vec<ConnectorAvailability> {
    ConnectorFamily::ALL
        .into_iter()
        .map(|family| {
            if !family.has_inbox_support() {
                return ConnectorAvailability {
                    family,
                    server: None,
                    harness: None,
                    available: false,
                    reason: Some(UnavailableReason::NoResolver),
                };
            }
            let mut matched: Vec<(&str, &str, Option<bool>)> = harnesses
                .iter()
                .flat_map(|entry| {
                    entry.health.iter().map(move |(server, verdict)| {
                        (entry.harness.as_str(), server.as_str(), *verdict)
                    })
                })
                .filter(|(_, server, _)| ConnectorFamily::from_server_name(server) == Some(family))
                .collect();
            matched.sort_by_key(|(harness, server, verdict)| {
                (*verdict != Some(true), *harness, *server)
            });
            match matched.first() {
                Some((harness, server, verdict)) => ConnectorAvailability {
                    family,
                    server: Some((*server).to_owned()),
                    harness: Some((*harness).to_owned()),
                    available: *verdict == Some(true),
                    reason: match verdict {
                        Some(true) => None,
                        Some(false) => Some(UnavailableReason::AuthRequired),
                        None => Some(UnavailableReason::Unreachable),
                    },
                },
                None => ConnectorAvailability {
                    family,
                    server: None,
                    harness: None,
                    available: false,
                    reason: Some(UnavailableReason::NotConfigured),
                },
            }
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    DirectMessage,
    Mention,
    ThreadReply,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub family: ConnectorFamily,
    pub channel_id: String,
    pub channel_label: String,
    pub message_ts: String,
    pub author: String,
    pub kind: ItemKind,
    pub text: String,
    pub permalink: Option<String>,
    pub received_at: String,
}

impl InboxItem {
    pub fn key(&self) -> String {
        format!("{}:{}:{}", self.family.as_str(), self.channel_id, self.message_ts)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum CardBlock {
    Message { author: String, text: String, timestamp: Option<String> },
    Context { text: String },
    Summary { text: String },
    Fact { label: String, value: String },
}

impl CardBlock {
    fn validate(&self) -> Result<(), CardRejection> {
        let too_long = |text: &String| text.chars().count() > MAX_BLOCK_TEXT;
        match self {
            Self::Message { author, text, .. } => {
                if author.trim().is_empty() {
                    return Err(CardRejection::EmptyField { field: "message.author" });
                }
                if too_long(text) {
                    return Err(CardRejection::TooLong { field: "message.text" });
                }
            }
            Self::Context { text } | Self::Summary { text } => {
                if text.trim().is_empty() {
                    return Err(CardRejection::EmptyField { field: "text" });
                }
                if too_long(text) {
                    return Err(CardRejection::TooLong { field: "text" });
                }
            }
            Self::Fact { label, value } => {
                if label.trim().is_empty() {
                    return Err(CardRejection::EmptyField { field: "fact.label" });
                }
                if too_long(value) {
                    return Err(CardRejection::TooLong { field: "fact.value" });
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum CardRejection {
    NotJson,
    EmptyField { field: &'static str },
    TooLong { field: &'static str },
    TooManyBlocks { count: usize },
    NoBlocks,
    TooManyReplies { count: usize },
    WrongItem { expected: String, got: String },
}

impl CardRejection {
    pub fn detail(&self) -> String {
        match self {
            Self::NotJson => "the render run did not return a JSON card".into(),
            Self::EmptyField { field } => format!("`{field}` was empty"),
            Self::TooLong { field } => format!("`{field}` exceeded the card length budget"),
            Self::TooManyBlocks { count } => {
                format!("{count} blocks exceeds the {MAX_CARD_BLOCKS}-block budget")
            }
            Self::NoBlocks => "the card had no blocks".into(),
            Self::TooManyReplies { count } => {
                format!("{count} suggested replies exceeds the {MAX_SUGGESTED_REPLIES} allowed")
            }
            Self::WrongItem { expected, got } => {
                format!("the card was about `{got}`, not the requested `{expected}`")
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorCard {
    pub item_key: String,
    pub headline: String,
    pub blocks: Vec<CardBlock>,
    pub suggested_replies: Vec<String>,
    pub harness_rendered: bool,
}

impl ConnectorCard {
    pub fn validate(self, expected_key: &str) -> Result<Self, CardRejection> {
        if self.item_key != expected_key {
            return Err(CardRejection::WrongItem {
                expected: expected_key.to_owned(),
                got: self.item_key.clone(),
            });
        }
        if self.headline.trim().is_empty() {
            return Err(CardRejection::EmptyField { field: "headline" });
        }
        if self.headline.chars().count() > MAX_BLOCK_TEXT {
            return Err(CardRejection::TooLong { field: "headline" });
        }
        if self.blocks.is_empty() {
            return Err(CardRejection::NoBlocks);
        }
        if self.blocks.len() > MAX_CARD_BLOCKS {
            return Err(CardRejection::TooManyBlocks { count: self.blocks.len() });
        }
        for block in &self.blocks {
            block.validate()?;
        }
        if self.suggested_replies.len() > MAX_SUGGESTED_REPLIES {
            return Err(CardRejection::TooManyReplies { count: self.suggested_replies.len() });
        }
        for reply in &self.suggested_replies {
            if reply.trim().is_empty() {
                return Err(CardRejection::EmptyField { field: "suggestedReplies[]" });
            }
            if reply.chars().count() > MAX_REPLY_TEXT {
                return Err(CardRejection::TooLong { field: "suggestedReplies[]" });
            }
        }
        Ok(self)
    }

    pub fn fallback(item: &InboxItem) -> Self {
        let headline = match item.kind {
            ItemKind::DirectMessage => format!("{} sent you a direct message", item.author),
            ItemKind::Mention => format!("{} mentioned you in {}", item.author, item.channel_label),
            ItemKind::ThreadReply => format!("{} replied in {}", item.author, item.channel_label),
        };
        Self {
            item_key: item.key(),
            headline,
            blocks: vec![
                CardBlock::Message {
                    author: item.author.clone(),
                    text: truncate(&item.text, MAX_BLOCK_TEXT),
                    timestamp: Some(item.received_at.clone()),
                },
                CardBlock::Fact { label: "Channel".into(), value: item.channel_label.clone() },
            ],
            suggested_replies: Vec::new(),
            harness_rendered: false,
        }
    }
}

fn truncate(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_owned();
    }
    text.chars().take(limit.saturating_sub(1)).collect::<String>() + "…"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn health(entries: &[(&str, Option<bool>)]) -> Vec<HarnessConnectors> {
        vec![HarnessConnectors {
            harness: "claude".into(),
            health: entries.iter().map(|(name, verdict)| ((*name).to_owned(), *verdict)).collect(),
        }]
    }

    fn on(harness: &str, entries: &[(&str, Option<bool>)]) -> HarnessConnectors {
        HarnessConnectors {
            harness: harness.into(),
            health: entries.iter().map(|(name, verdict)| ((*name).to_owned(), *verdict)).collect(),
        }
    }

    fn slack(availability: &[ConnectorAvailability]) -> &ConnectorAvailability {
        availability.iter().find(|entry| entry.family == ConnectorFamily::Slack).unwrap()
    }

    fn item() -> InboxItem {
        InboxItem {
            family: ConnectorFamily::Slack,
            channel_id: "D0BV4LADFGB".into(),
            channel_label: "Nina Alvarez".into(),
            message_ts: "1757000000.000100".into(),
            author: "Nina Alvarez".into(),
            kind: ItemKind::DirectMessage,
            text: "can you take a look at the release checklist before standup?".into(),
            permalink: Some("https://app.slack.com/archives/D0BV4LADFGB/p1757000000000100".into()),
            received_at: "2026-09-13T09:14:00Z".into(),
        }
    }

    fn card() -> ConnectorCard {
        ConnectorCard {
            item_key: item().key(),
            headline: "Nina asked you to review the release checklist".into(),
            blocks: vec![CardBlock::Message {
                author: "Nina Alvarez".into(),
                text: "can you take a look at the release checklist before standup?".into(),
                timestamp: None,
            }],
            suggested_replies: vec!["On it — looking now.".into()],
            harness_rendered: true,
        }
    }

    #[test]
    fn slack_connected_in_mcp_list_is_an_available_family() {
        let resolved = resolve_availability(&health(&[("claude.ai Slack", Some(true))]));
        let slack = slack(&resolved);
        assert!(slack.available);
        assert_eq!(slack.server.as_deref(), Some("claude.ai Slack"));
        assert_eq!(slack.harness.as_deref(), Some("claude"));
        assert_eq!(slack.reason, None);
    }

    #[test]
    fn needs_authentication_is_unavailable_with_auth_required() {
        let resolved = resolve_availability(&health(&[("claude.ai Slack", Some(false))]));
        let slack = slack(&resolved);
        assert!(!slack.available);
        assert_eq!(slack.reason, Some(UnavailableReason::AuthRequired));
        assert!(slack.reason.as_ref().unwrap().explanation(ConnectorFamily::Slack).contains("harness"));
    }

    #[test]
    fn a_family_without_a_resolver_is_never_offered() {
        let resolved = resolve_availability(&health(&[("claude.ai Linear", Some(true))]));
        let linear = resolved.iter().find(|entry| entry.family == ConnectorFamily::Linear).unwrap();
        assert!(!linear.available);
        assert_eq!(linear.reason, Some(UnavailableReason::NoResolver));
        let explanation = linear.reason.as_ref().unwrap().explanation(ConnectorFamily::Linear);
        assert!(explanation.contains("not written"), "{explanation}");
    }

    #[test]
    fn a_connector_run_is_sent_to_the_harness_that_owns_the_connection() {
        let resolved = resolve_availability(&[
            on("codex", &[("acme-slack", Some(true))]),
            on("claude", &[]),
        ]);
        let slack = slack(&resolved);
        assert!(slack.available);
        assert_eq!(slack.harness.as_deref(), Some("codex"));
    }

    #[test]
    fn a_connected_harness_wins_over_one_that_is_signed_out() {
        let resolved = resolve_availability(&[
            on("claude", &[("claude.ai Slack", Some(false))]),
            on("codex", &[("acme-slack", Some(true))]),
        ]);
        let slack = slack(&resolved);
        assert!(slack.available);
        assert_eq!(slack.harness.as_deref(), Some("codex"), "the live one is the usable one");
    }

    #[test]
    fn resolution_is_stable_when_two_harnesses_are_equally_good() {
        let first = resolve_availability(&[
            on("codex", &[("acme-slack", Some(true))]),
            on("claude", &[("claude.ai Slack", Some(true))]),
        ]);
        let second = resolve_availability(&[
            on("claude", &[("claude.ai Slack", Some(true))]),
            on("codex", &[("acme-slack", Some(true))]),
        ]);
        assert_eq!(slack(&first).harness, slack(&second).harness);
    }

    fn feature_sources() -> Vec<(&'static str, String)> {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        ["connector_runs.rs", "connector_runs_live.rs", "connector_inbox.rs"]
            .into_iter()
            .map(|name| {
                let body = std::fs::read_to_string(root.join(name))
                    .unwrap_or_else(|error| panic!("{name} is unreadable: {error}"));
                let production = body
                    .split_once("#[cfg(test)]")
                    .map(|(before, _)| before.to_owned())
                    .unwrap_or(body);
                (name, production)
            })
            .collect()
    }

    #[test]
    fn no_module_outside_the_registry_singles_out_one_family() {
        for (name, source) in feature_sources() {
            for family in ConnectorFamily::ALL {
                let variant = format!("ConnectorFamily::{family:?}");
                assert!(
                    !source.contains(&variant),
                    "{name} names {variant} in production code — that behaviour belongs in \
                     `connector_surface::profile` so every family gets it. See \
                     docs/connector-families.md.",
                );
            }
            for family in ConnectorFamily::ALL {
                let quoted = format!("\"{}\"", family.as_str());
                assert!(
                    !source.contains(&quoted),
                    "{name} hardcodes the family string {quoted} in production code",
                );
            }
        }
    }

    #[test]
    fn every_family_has_a_registry_row_that_describes_itself() {
        for family in ConnectorFamily::ALL {
            let entry = profile(family);
            assert_eq!(entry.family, family, "a row is filed under the wrong family");
            assert!(!entry.display_name.trim().is_empty(), "{family:?} has no display name");
            assert_eq!(
                entry.inbox.is_some(),
                entry.no_inbox_reason.is_none(),
                "{family:?} must have either an inbox or a stated reason it has none",
            );
        }
    }

    #[test]
    fn every_inbox_row_is_fully_populated() {
        for family in ConnectorFamily::ALL.into_iter().filter(|family| family.has_inbox_support()) {
            let inbox = family.inbox().unwrap();
            for (label, value) in [
                ("attention_items", inbox.attention_items),
                ("direct_label", inbox.direct_label),
                ("mention_label", inbox.mention_label),
                ("thread_label", inbox.thread_label),
                ("container_noun", inbox.container_noun),
                ("reply_verb", inbox.reply_verb),
            ] {
                assert!(!value.trim().is_empty(), "{family:?}.{label} is empty");
            }
            if let Some(reaction) = inbox.reaction {
                assert!(!reaction.noun.trim().is_empty(), "{family:?} reaction noun is empty");
                assert!(!reaction.default_token.trim().is_empty(), "{family:?} reaction token is empty");
            }
            for kind in [ItemKind::DirectMessage, ItemKind::Mention, ItemKind::ThreadReply] {
                assert!(!family.kind_label(kind).trim().is_empty());
            }
        }
    }

    #[test]
    fn a_family_names_its_own_item_kinds() {
        assert_eq!(ConnectorFamily::Slack.kind_label(ItemKind::DirectMessage), "direct message");
        assert_eq!(ConnectorFamily::Slack.kind_label(ItemKind::Mention), "mention");
        assert!(!ConnectorFamily::Gmail.kind_label(ItemKind::Mention).is_empty());
    }

    #[test]
    fn github_is_excluded_because_it_has_a_native_surface() {
        let resolved = resolve_availability(&health(&[("claude.ai GitHub", Some(true))]));
        let github = resolved.iter().find(|entry| entry.family == ConnectorFamily::GitHub).unwrap();
        assert!(!github.available, "github goes through the gh-backed surface, not a model turn");
    }

    #[test]
    fn an_absent_server_is_not_configured_rather_than_signed_out() {
        let resolved = resolve_availability(&health(&[]));
        assert_eq!(slack(&resolved).reason, Some(UnavailableReason::NotConfigured));
    }

    #[test]
    fn a_connected_server_wins_over_a_signed_out_duplicate() {
        let resolved = resolve_availability(&health(&[
            ("plugin:acme:slack", Some(false)),
            ("claude.ai Slack", Some(true)),
        ]));
        let slack = slack(&resolved);
        assert!(slack.available);
        assert_eq!(slack.server.as_deref(), Some("claude.ai Slack"));
    }

    #[test]
    fn server_matching_is_on_word_boundaries() {
        assert_eq!(ConnectorFamily::from_server_name("claude.ai Slack"), Some(ConnectorFamily::Slack));
        assert_eq!(ConnectorFamily::from_server_name("plugin:acme:slack"), Some(ConnectorFamily::Slack));
        assert_eq!(ConnectorFamily::from_server_name("slackware-docs"), None);
    }

    #[test]
    fn an_item_key_is_stable_and_identifies_one_message() {
        assert_eq!(item().key(), "slack:D0BV4LADFGB:1757000000.000100");
        let mut other = item();
        other.message_ts = "1757000000.000200".into();
        assert_ne!(item().key(), other.key(), "two messages in one channel are two items");
        assert_eq!(item().key(), item().key());
    }

    #[test]
    fn a_valid_card_survives_validation() {
        assert!(card().validate(&item().key()).is_ok());
    }

    #[test]
    fn a_card_about_another_item_is_rejected() {
        let mut drifted = card();
        drifted.item_key = "slack:C999:1.0".into();
        assert!(matches!(
            drifted.validate(&item().key()),
            Err(CardRejection::WrongItem { .. })
        ));
    }

    #[test]
    fn an_oversized_card_is_rejected_rather_than_truncated() {
        let mut huge = card();
        huge.blocks = vec![CardBlock::Context { text: "x".repeat(MAX_BLOCK_TEXT + 1) }];
        assert!(matches!(huge.validate(&item().key()), Err(CardRejection::TooLong { .. })));

        let mut many = card();
        many.blocks = (0..MAX_CARD_BLOCKS + 1)
            .map(|index| CardBlock::Context { text: format!("block {index}") })
            .collect();
        assert!(matches!(many.validate(&item().key()), Err(CardRejection::TooManyBlocks { .. })));
    }

    #[test]
    fn an_empty_card_is_rejected() {
        let mut empty = card();
        empty.blocks.clear();
        assert!(matches!(empty.validate(&item().key()), Err(CardRejection::NoBlocks)));

        let mut headless = card();
        headless.headline = "   ".into();
        assert!(matches!(headless.validate(&item().key()), Err(CardRejection::EmptyField { .. })));
    }

    #[test]
    fn suggested_replies_are_bounded_in_count_and_length() {
        let mut chatty = card();
        chatty.suggested_replies = vec!["a".into(); MAX_SUGGESTED_REPLIES + 1];
        assert!(matches!(chatty.validate(&item().key()), Err(CardRejection::TooManyReplies { .. })));

        let mut essay = card();
        essay.suggested_replies = vec!["a".repeat(MAX_REPLY_TEXT + 1)];
        assert!(matches!(essay.validate(&item().key()), Err(CardRejection::TooLong { .. })));
    }

    #[test]
    fn the_fallback_card_is_built_only_from_structured_fields() {
        let fallback = ConnectorCard::fallback(&item());
        assert_eq!(fallback.item_key, item().key());
        assert!(!fallback.harness_rendered);
        assert!(fallback.suggested_replies.is_empty(), "Bridge does not invent replies");
        assert!(fallback.headline.contains("Nina Alvarez"));
        assert!(fallback.validate(&item().key()).is_ok(), "the fallback must itself be valid");
    }

    #[test]
    fn the_fallback_bounds_a_pathological_message_body() {
        let mut giant = item();
        giant.text = "x".repeat(MAX_BLOCK_TEXT * 3);
        let fallback = ConnectorCard::fallback(&giant);
        assert!(fallback.clone().validate(&giant.key()).is_ok());
        match &fallback.blocks[0] {
            CardBlock::Message { text, .. } => assert_eq!(text.chars().count(), MAX_BLOCK_TEXT),
            other => panic!("expected the message block, got {other:?}"),
        }
    }

    #[test]
    fn the_fallback_headline_distinguishes_the_three_item_kinds() {
        let mut mention = item();
        mention.kind = ItemKind::Mention;
        mention.channel_label = "#eng-alerts".into();
        assert!(ConnectorCard::fallback(&mention).headline.contains("#eng-alerts"));

        let mut reply = item();
        reply.kind = ItemKind::ThreadReply;
        assert!(ConnectorCard::fallback(&reply).headline.contains("replied"));
        assert!(ConnectorCard::fallback(&item()).headline.contains("direct message"));
    }
}
