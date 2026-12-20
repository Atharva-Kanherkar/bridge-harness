use crate::prompt_compiler::canonical_text;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const SESSION_CONTEXT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionContext {
    text: String,
    digest: String,
}

impl SessionContext {
    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn digest(&self) -> &str {
        &self.digest
    }
}

#[derive(Serialize)]
struct NamedText<'a> {
    name: &'a str,
    text: &'a str,
}

#[derive(Serialize)]
struct Envelope<'a> {
    sections: &'a [NamedText<'a>],
}

pub fn build(capabilities: &str, memory_packet: Option<&str>) -> Option<SessionContext> {
    build_with_handoff(capabilities, memory_packet, None)
}

pub fn build_with_handoff(
    capabilities: &str,
    memory_packet: Option<&str>,
    since_you_left: Option<&str>,
) -> Option<SessionContext> {
    let capabilities = canonical_text(capabilities);
    let memory_packet = memory_packet.map(canonical_text).unwrap_or_default();
    let since_you_left = since_you_left.map(canonical_text).unwrap_or_default();
    let mut sections = Vec::with_capacity(3);
    if !capabilities.is_empty() {
        sections.push(NamedText {
            name: "session_capabilities",
            text: &capabilities,
        });
    }
    if !memory_packet.is_empty() {
        sections.push(NamedText {
            name: "memory_packet",
            text: &memory_packet,
        });
    }
    if !since_you_left.is_empty() {
        sections.push(NamedText {
            name: "conversation_since_you_left",
            text: &since_you_left,
        });
    }
    if sections.is_empty() {
        return None;
    }
    let body = serde_json::to_string(&Envelope {
        sections: &sections,
    })
    .ok()?;
    let text = format!(
        "<bridge-session-context schema=\"{SESSION_CONTEXT_SCHEMA_VERSION}\">\n{body}\n</bridge-session-context>"
    );
    let digest = Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Some(SessionContext { text, digest })
}

#[derive(Debug, Clone)]
struct Pending {
    provider_session_id: String,
    context: SessionContext,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Delivered {
    provider_session_id: String,
    digest: String,
}

#[derive(Debug, Default)]
struct Entry {
    pending: Option<Pending>,
    delivered: Option<Delivered>,
}

#[derive(Debug, Default)]
pub struct SessionContextLedger {
    entries: HashMap<String, Entry>,
}

impl SessionContextLedger {
    pub fn arm(
        &mut self,
        session_id: &str,
        provider_session_id: &str,
        context: Option<SessionContext>,
    ) {
        let entry = self.entries.entry(session_id.to_owned()).or_default();
        let Some(context) = context else {
            entry.pending = None;
            return;
        };
        let already_holds = entry.delivered.as_ref().is_some_and(|delivered| {
            delivered.provider_session_id == provider_session_id
                && delivered.digest == context.digest
        });
        entry.pending = (!already_holds).then_some(Pending {
            provider_session_id: provider_session_id.to_owned(),
            context,
        });
    }

    pub fn pending(&self, session_id: &str) -> Option<SessionContext> {
        self.entries
            .get(session_id)?
            .pending
            .as_ref()
            .map(|pending| pending.context.clone())
    }

    pub fn record_delivered(&mut self, session_id: &str, digest: &str) {
        let Some(entry) = self.entries.get_mut(session_id) else {
            return;
        };
        if entry.pending.as_ref().map(|pending| pending.context.digest()) != Some(digest) {
            return;
        }
        if let Some(pending) = entry.pending.take() {
            entry.delivered = Some(Delivered {
                provider_session_id: pending.provider_session_id,
                digest: pending.context.digest,
            });
        }
    }

    pub fn forget(&mut self, session_id: &str) {
        self.entries.remove(session_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CAPABILITIES: &str = "Authorize the call with the request header `x-bridge-proxy-auth: aaaa`.";
    const OTHER_CAPABILITIES: &str =
        "Authorize the call with the request header `x-bridge-proxy-auth: bbbb`.";

    #[test]
    fn a_returned_thread_is_handed_what_it_missed_after_the_other_sections() {
        let plain = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        assert_eq!(build_with_handoff(CAPABILITIES, Some("Prefers tabs"), None).unwrap(), plain);
        assert_eq!(build_with_handoff(CAPABILITIES, Some("Prefers tabs"), Some("  ")).unwrap(), plain);
        let returned =
            build_with_handoff(CAPABILITIES, Some("Prefers tabs"), Some("user.message: asked codex")).unwrap();
        let text = returned.text();
        assert!(text.contains("\"name\":\"conversation_since_you_left\""), "{text}");
        assert!(text.contains("asked codex"), "{text}");
        assert!(
            text.find("memory_packet").unwrap() < text.find("conversation_since_you_left").unwrap(),
            "fixed order: capabilities, packet, then the delta"
        );
        assert_ne!(returned.digest(), plain.digest());
        let only = build_with_handoff("", None, Some("user.message: hi")).unwrap();
        assert!(only.text().contains("conversation_since_you_left"));
    }

    #[test]
    fn the_frame_is_deterministic_and_names_both_sections() {
        let first = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        let second = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        assert_eq!(first, second);
        assert!(first.text().starts_with("<bridge-session-context schema=\"1\">"));
        assert!(first.text().ends_with("</bridge-session-context>"));
        let capabilities_at = first.text().find("session_capabilities").unwrap();
        let memory_at = first.text().find("memory_packet").unwrap();
        assert!(capabilities_at < memory_at);
        assert!(first.text().contains("x-bridge-proxy-auth"));
        assert!(first.text().contains("Prefers tabs"));
    }

    #[test]
    fn the_digest_moves_with_either_volatile_half() {
        let base = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        let rotated = build(OTHER_CAPABILITIES, Some("Prefers tabs")).unwrap();
        let edited = build(CAPABILITIES, Some("Prefers spaces")).unwrap();
        assert_ne!(base.digest(), rotated.digest());
        assert_ne!(base.digest(), edited.digest());
    }

    #[test]
    fn an_absent_or_blank_section_is_omitted_not_emitted_empty() {
        let no_packet = build(CAPABILITIES, None).unwrap();
        assert!(!no_packet.text().contains("memory_packet"));
        assert_eq!(no_packet, build(CAPABILITIES, Some("   \n ")).unwrap());

        let packet_only = build("", Some("Prefers tabs")).unwrap();
        assert!(!packet_only.text().contains("session_capabilities"));

        assert!(build("", None).is_none());
        assert!(build("  ", Some("")).is_none());
    }

    #[test]
    fn a_fresh_session_is_owed_the_frame() {
        let mut ledger = SessionContextLedger::default();
        assert!(ledger.pending("chat").is_none());
        let context = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-a", Some(context.clone()));
        assert_eq!(ledger.pending("chat").as_ref(), Some(&context));
        ledger.record_delivered("chat", context.digest());
        assert!(ledger.pending("chat").is_none());
    }

    #[test]
    fn a_same_thread_relaunch_with_the_same_frame_owes_nothing() {
        let mut ledger = SessionContextLedger::default();
        let context = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-a", Some(context.clone()));
        ledger.record_delivered("chat", context.digest());

        ledger.arm("chat", "thread-a", Some(context.clone()));
        assert!(ledger.pending("chat").is_none());

        ledger.arm("chat", "thread-b", Some(context.clone()));
        assert_eq!(ledger.pending("chat").as_ref(), Some(&context));
    }

    #[test]
    fn a_changed_frame_is_owed_again_on_the_same_thread() {
        let mut ledger = SessionContextLedger::default();
        ledger.arm(
            "chat",
            "thread-a",
            build(CAPABILITIES, Some("Prefers tabs")),
        );
        let first = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.record_delivered("chat", first.digest());

        let rotated = build(OTHER_CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-a", Some(rotated.clone()));
        assert_eq!(ledger.pending("chat").as_ref(), Some(&rotated));
    }

    #[test]
    fn nothing_to_say_leaves_the_thread_alone_and_clear_forgets_it() {
        let mut ledger = SessionContextLedger::default();
        let context = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-a", Some(context.clone()));
        ledger.arm("chat", "thread-a", None);
        assert!(ledger.pending("chat").is_none());

        ledger.arm("chat", "thread-a", Some(context.clone()));
        ledger.record_delivered("chat", context.digest());
        ledger.forget("chat");
        ledger.arm("chat", "thread-a", Some(context.clone()));
        assert_eq!(ledger.pending("chat").as_ref(), Some(&context));
    }

    #[test]
    fn record_delivered_without_a_pending_frame_is_a_no_op() {
        let mut ledger = SessionContextLedger::default();
        ledger.record_delivered("unknown", "digest");
        assert!(ledger.pending("unknown").is_none());
    }

    #[test]
    fn a_late_acknowledgement_cannot_consume_a_newer_frame() {
        let mut ledger = SessionContextLedger::default();
        let old = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-a", Some(old.clone()));

        let new = build(OTHER_CAPABILITIES, Some("Prefers spaces")).unwrap();
        ledger.arm("chat", "thread-b", Some(new.clone()));

        ledger.record_delivered("chat", old.digest());
        assert_eq!(
            ledger.pending("chat").as_ref(),
            Some(&new),
            "the newer frame is still owed"
        );

        ledger.record_delivered("chat", new.digest());
        assert!(ledger.pending("chat").is_none());
    }
}
