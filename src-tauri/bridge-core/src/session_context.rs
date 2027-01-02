//! The volatile half of Bridge's application context, and when a provider
//! thread is owed it.
//!
//! Bridge must tell a harness some things that change for reasons unrelated to
//! the conversation: the API key calling contract (whose port and saved keys
//! can change between Bridge launches), the actual harness capability
//! roots selected for this launch, and the memory packet (re-ranked on every
//! memory edit). Volatile context used to be a variable section of the compiled prompt, which is
//! Claude's `systemPrompt.append`, Codex's `developerInstructions` and
//! OpenCode's `system` — i.e. inside the block that precedes every message in
//! a prefix cache. A few changed bytes there re-write the whole conversation.
//!
//! So they are delivered here instead: one Bridge-authored frame in the
//! conversation *tail*, beside the user's message and never folded into it.
//! The compiled prompt keeps only what is genuinely fixed for the launch, and
//! stays byte-identical across restarts.

use crate::prompt_compiler::canonical_text;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

pub const SESSION_CONTEXT_SCHEMA_VERSION: u32 = 1;

const SESSION_CAPABILITIES: &str = "session_capabilities";
const MEMORY_PACKET: &str = "memory_packet";
const SINCE_YOU_LEFT: &str = "conversation_since_you_left";
const PREVIOUS_MODEL_NOTE: &str = "note_from_previous_model";

/// One rendered frame plus the digest the delivery ledger compares on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionContext {
    sections: Vec<NamedText>,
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

    fn section(&self, name: &str) -> Option<&str> {
        self.sections.iter().find(|section| section.name == name).map(|section| section.text.as_str())
    }

    /// The frame without what is told once. That is history as soon as it is
    /// delivered, and a compaction keeps history as a summary; the standing
    /// sections are owed again.
    fn standing(&self) -> Option<Self> {
        let standing = |section: &&NamedText| matches!(section.name, SESSION_CAPABILITIES | MEMORY_PACKET);
        render(self.sections.iter().filter(standing).cloned().collect())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct NamedText {
    name: &'static str,
    text: String,
}

#[derive(Serialize)]
struct Envelope<'a> {
    sections: &'a [NamedText],
}

/// Render the frame for a launch. Section order is fixed by construction, an
/// absent or blank section is omitted rather than emitted empty, and nothing
/// to say is `None` rather than an empty frame.
pub fn build(capabilities: &str, memory_packet: Option<&str>) -> Option<SessionContext> {
    build_with_handoff(capabilities, memory_packet, None)
}

/// [`build`] plus what a resumed thread missed while the chat ran on another
/// model (`provider_threads`). It rides here, in the tail, for the same reason
/// the packet does: the resumed thread's system prompt must stay as it was.
pub fn build_with_handoff(
    capabilities: &str,
    memory_packet: Option<&str>,
    since_you_left: Option<&str>,
) -> Option<SessionContext> {
    render(
        [
            (SESSION_CAPABILITIES, Some(capabilities)),
            (MEMORY_PACKET, memory_packet),
            (SINCE_YOU_LEFT, since_you_left),
        ]
        .into_iter()
        .filter_map(|(name, text)| Some(NamedText { name, text: canonical_text(text?) }))
        .collect(),
    )
}

fn render(mut sections: Vec<NamedText>) -> Option<SessionContext> {
    sections.retain(|section| !section.text.is_empty());
    if sections.is_empty() {
        return None;
    }
    // `serde_json` cannot fail on a struct of borrowed strings, but a panic in
    // the turn path would be a worse answer than skipping the frame.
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
    Some(SessionContext { sections, text, digest })
}

#[derive(Debug, Clone)]
struct Pending {
    provider_session_id: String,
    context: SessionContext,
}

#[derive(Debug, Clone)]
struct Delivered {
    provider_session_id: String,
    context: SessionContext,
}

#[derive(Debug, Default)]
struct Entry {
    /// Armed by a launch, owed to the next turn Bridge sends on this session.
    pending: Option<Pending>,
    /// What this session's provider thread has actually been handed.
    delivered: Option<Delivered>,
    /// The previous model's note, landed while no thread was there to owe it
    /// to. The next launch projects it, or was already compiled without it.
    unplaced_note: Option<String>,
}

impl Entry {
    /// Owe `note` to `provider_session_id` beside whatever it is owed already.
    fn owe_note(&mut self, provider_session_id: &str, note: String) {
        let mut sections = self
            .pending
            .take()
            .filter(|pending| pending.provider_session_id == provider_session_id)
            .map(|pending| pending.context.sections)
            .unwrap_or_default();
        sections.retain(|section| section.name != PREVIOUS_MODEL_NOTE);
        sections.push(NamedText { name: PREVIOUS_MODEL_NOTE, text: note });
        self.pending = render(sections).map(|context| Pending {
            provider_session_id: provider_session_id.to_owned(),
            context,
        });
    }
}

/// Which sessions are owed a frame and which already hold one.
///
/// In-memory on purpose: its lifetime is the Bridge process, which is exactly
/// the lifetime of the proxy token it exists to protect. A new process cannot
/// inherit a claim that a dead token was already delivered.
#[derive(Debug, Default)]
pub struct SessionContextLedger {
    entries: HashMap<String, Entry>,
}

impl SessionContextLedger {
    /// Record that a launch compiled `context` for `provider_session_id`, and
    /// owe it to the next turn — unless that exact frame is already in that
    /// exact thread's history, which is the same-process native resume case.
    pub fn arm(
        &mut self,
        session_id: &str,
        provider_session_id: &str,
        context: Option<SessionContext>,
    ) {
        let entry = self.entries.entry(session_id.to_owned()).or_default();
        let undelivered_note = entry
            .pending
            .take()
            .filter(|pending| pending.provider_session_id == provider_session_id)
            .and_then(|pending| pending.context.section(PREVIOUS_MODEL_NOTE).map(str::to_owned));
        let already_holds = |context: &SessionContext| {
            entry.delivered.as_ref().is_some_and(|delivered| {
                delivered.provider_session_id == provider_session_id
                    && delivered.context.digest == context.digest
            })
        };
        // With nothing volatile to say, the thread is left with whatever it
        // holds rather than claiming a frame was owed and then never sent.
        entry.pending = context.filter(|context| !already_holds(context)).map(|context| Pending {
            provider_session_id: provider_session_id.to_owned(),
            context,
        });
        if let Some(note) = entry.unplaced_note.take().or(undelivered_note) {
            entry.owe_note(provider_session_id, note);
        }
    }

    /// The previous model's note landed. `provider_session_id` is the incoming
    /// model's thread, when it has one: that thread was started without the
    /// note, so its next turn carries it.
    pub fn owe_note(&mut self, session_id: &str, provider_session_id: Option<&str>, note: &str) {
        let note = canonical_text(note);
        if note.is_empty() {
            return;
        }
        let entry = self.entries.entry(session_id.to_owned()).or_default();
        match provider_session_id {
            Some(thread) => entry.owe_note(thread, note),
            None => entry.unplaced_note = Some(note),
        }
    }

    /// A launch is about to read the stored conversation, notes included.
    pub fn projecting(&mut self, session_id: &str) {
        if let Some(entry) = self.entries.get_mut(session_id) {
            entry.unplaced_note = None;
        }
    }

    /// The frame the next turn on this session must carry, if any.
    pub fn pending(&self, session_id: &str) -> Option<SessionContext> {
        self.entries
            .get(session_id)?
            .pending
            .as_ref()
            .map(|pending| pending.context.clone())
    }

    /// The frame this session's provider thread already holds, when none is
    /// owed. A process that resumed the thread never saw it go by.
    pub fn held(&self, session_id: &str) -> Option<SessionContext> {
        let entry = self.entries.get(session_id)?;
        if entry.pending.is_some() {
            return None;
        }
        entry.delivered.as_ref().map(|delivered| delivered.context.clone())
    }

    /// Called once the turn carrying the frame actually reached the provider.
    ///
    /// Acknowledges one specific frame, by digest. A caller reads the pending
    /// frame, releases the lock, and only then sends — so between those two
    /// points a relaunch can arm a *newer* frame for a *different* thread.
    /// Acknowledging whatever happens to be pending would consume that newer
    /// frame on the strength of having sent the older one, and the new thread
    /// would silently never receive its proxy token or memory packet. A digest
    /// that no longer matches means the frame this caller sent is stale, so
    /// the acknowledgement is dropped and the newer one stays owed.
    ///
    /// Returns the thread when the frame told it what it had missed
    /// (`provider_threads`).
    pub fn record_delivered(&mut self, session_id: &str, digest: &str) -> Option<String> {
        let entry = self.entries.get_mut(session_id)?;
        let pending = entry.pending.take_if(|pending| pending.context.digest() == digest)?;
        let caught_up = pending.context.section(SINCE_YOU_LEFT).is_some().then(|| pending.provider_session_id.clone());
        // A frame with nothing standing in it adds to what the thread holds.
        let adds = pending.context.standing().is_none()
            && entry.delivered.as_ref().is_some_and(|delivered| delivered.provider_session_id == pending.provider_session_id);
        if !adds {
            entry.delivered = Some(Delivered {
                provider_session_id: pending.provider_session_id,
                context: pending.context,
            });
        }
        caught_up
    }

    /// The provider compacted its own thread, so the frame it was handed is no
    /// longer in its history word for word. Owe the standing sections to the
    /// next turn, unless a newer frame is already waiting.
    pub fn compacted(&mut self, session_id: &str) {
        let Some(entry) = self.entries.get_mut(session_id) else { return };
        if entry.pending.is_some() {
            return;
        }
        let Some(delivered) = entry.delivered.take() else { return };
        let context = delivered.context.standing();
        entry.pending = context.map(|context| Pending {
            provider_session_id: delivered.provider_session_id,
            context,
        });
    }

    /// The conversation is gone (`/clear`), so nothing Bridge believes it
    /// delivered survives either.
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
        // Capabilities first, then memory: order is fixed by construction, not
        // by whatever the caller happened to pass.
        let capabilities_at = first.text().find("session_capabilities").unwrap();
        let memory_at = first.text().find("memory_packet").unwrap();
        assert!(capabilities_at < memory_at);
        assert!(first.text().contains("x-bridge-proxy-auth"));
        assert!(first.text().contains("Prefers tabs"));
    }

    #[test]
    fn the_digest_moves_with_either_volatile_half() {
        let base = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        // A restarted Bridge process regenerates the proxy token. This is the
        // byte change that used to re-write the provider's whole prefix.
        let rotated = build(OTHER_CAPABILITIES, Some("Prefers tabs")).unwrap();
        // An edited memory record re-ranks the packet.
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
        assert!(ledger.held("chat").is_none(), "owed, so not in the thread yet");
        ledger.record_delivered("chat", context.digest());
        assert!(ledger.pending("chat").is_none());
        assert_eq!(ledger.held("chat"), Some(context));
        ledger.compacted("chat");
        assert!(ledger.held("chat").is_none(), "a compaction took it out of the thread");
    }

    #[test]
    fn a_same_thread_relaunch_with_the_same_frame_owes_nothing() {
        let mut ledger = SessionContextLedger::default();
        let context = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-a", Some(context.clone()));
        ledger.record_delivered("chat", context.digest());

        // The slice-2 model switch: same process, same provider thread, so the
        // frame is still in the provider's history and still valid.
        ledger.arm("chat", "thread-a", Some(context.clone()));
        assert!(ledger.pending("chat").is_none());

        // A fresh thread cannot hold it, however unchanged the bytes are.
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
        // Forgotten means forgotten: the next launch owes the frame again.
        ledger.arm("chat", "thread-a", Some(context.clone()));
        assert_eq!(ledger.pending("chat").as_ref(), Some(&context));
    }

    #[test]
    fn a_compacted_thread_is_owed_the_frame_once_more() {
        let mut ledger = SessionContextLedger::default();
        ledger.compacted("unknown");
        let context = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-a", Some(context.clone()));
        ledger.record_delivered("chat", context.digest());

        ledger.compacted("chat");
        assert_eq!(ledger.pending("chat").as_ref(), Some(&context));
        // Two boundary events in a row owe it once.
        ledger.compacted("chat");
        ledger.record_delivered("chat", context.digest());
        assert!(ledger.pending("chat").is_none());

        // A newer frame that is already waiting wins.
        let newer = build(OTHER_CAPABILITIES, None).unwrap();
        ledger.arm("chat", "thread-a", Some(newer.clone()));
        ledger.compacted("chat");
        assert_eq!(ledger.pending("chat").as_ref(), Some(&newer));
    }

    #[test]
    fn a_compacted_thread_is_not_told_again_what_it_missed() {
        let mut ledger = SessionContextLedger::default();
        let returned =
            build_with_handoff(CAPABILITIES, Some("Prefers tabs"), Some("user.message: asked codex")).unwrap();
        ledger.arm("chat", "thread-a", Some(returned.clone()));
        assert_eq!(ledger.record_delivered("chat", returned.digest()).as_deref(), Some("thread-a"));
        ledger.compacted("chat");
        assert_eq!(ledger.pending("chat"), build(CAPABILITIES, Some("Prefers tabs")));

        let only = build_with_handoff("", None, Some("user.message: hi")).unwrap();
        ledger.arm("chat", "thread-b", Some(only.clone()));
        ledger.record_delivered("chat", only.digest());
        ledger.compacted("chat");
        assert!(ledger.pending("chat").is_none());
    }

    #[test]
    fn a_note_goes_with_the_next_turn_once_and_keeps_what_the_thread_holds() {
        let mut ledger = SessionContextLedger::default();
        let standing = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-b", Some(standing.clone()));
        ledger.owe_note("chat", Some("thread-b"), "we chose SQLite");
        let both = ledger.pending("chat").unwrap();
        assert!(both.text().contains("Prefers tabs") && both.text().contains("we chose SQLite"));
        assert_eq!(ledger.record_delivered("chat", both.digest()), None, "a note settles no return");
        assert!(ledger.pending("chat").is_none());

        ledger.owe_note("chat", Some("thread-b"), "a second note");
        let only = ledger.pending("chat").unwrap();
        assert!(!only.text().contains("Prefers tabs"), "the thread already holds the rest");
        ledger.record_delivered("chat", only.digest());
        ledger.compacted("chat");
        assert_eq!(ledger.pending("chat"), Some(standing), "a compaction owes the standing sections, not the note");
    }

    #[test]
    fn an_undelivered_note_survives_a_restart_of_its_own_thread_only() {
        let standing = || build(CAPABILITIES, None);
        let mut ledger = SessionContextLedger::default();
        ledger.arm("chat", "thread-b", standing());
        ledger.owe_note("chat", Some("thread-b"), "we chose SQLite");
        ledger.arm("chat", "thread-b", standing());
        assert!(ledger.pending("chat").unwrap().text().contains("we chose SQLite"));
        ledger.arm("chat", "thread-b", None);
        assert!(ledger.pending("chat").unwrap().text().contains("we chose SQLite"));
        ledger.arm("chat", "thread-c", standing());
        assert_eq!(ledger.pending("chat"), standing(), "a fresh thread reads the note from the stored conversation");
    }

    #[test]
    fn a_note_that_lands_during_a_launch_is_projected_or_owed_but_never_both() {
        let mut ledger = SessionContextLedger::default();
        ledger.owe_note("chat", None, "landed before the launch read the conversation");
        ledger.projecting("chat");
        ledger.arm("chat", "thread-b", None);
        assert!(ledger.pending("chat").is_none());

        let mut ledger = SessionContextLedger::default();
        ledger.projecting("chat");
        ledger.owe_note("chat", None, "landed after");
        ledger.arm("chat", "thread-b", None);
        assert!(ledger.pending("chat").unwrap().text().contains("landed after"));
    }

    #[test]
    fn record_delivered_without_a_pending_frame_is_a_no_op() {
        let mut ledger = SessionContextLedger::default();
        ledger.record_delivered("unknown", "digest");
        assert!(ledger.pending("unknown").is_none());
    }

    /// A caller reads the pending frame, releases the lock, then sends. A
    /// relaunch in that window arms a newer frame for a newer thread, and the
    /// late acknowledgement must not consume it — otherwise the new thread
    /// never receives its proxy token or memory packet.
    #[test]
    fn a_late_acknowledgement_cannot_consume_a_newer_frame() {
        let mut ledger = SessionContextLedger::default();
        let old = build(CAPABILITIES, Some("Prefers tabs")).unwrap();
        ledger.arm("chat", "thread-a", Some(old.clone()));
        // The sender snapshots `old` here and releases the lock.

        let new = build(OTHER_CAPABILITIES, Some("Prefers spaces")).unwrap();
        ledger.arm("chat", "thread-b", Some(new.clone()));

        // The in-flight send finally lands and acknowledges what it sent.
        ledger.record_delivered("chat", old.digest());
        assert_eq!(
            ledger.pending("chat").as_ref(),
            Some(&new),
            "the newer frame is still owed"
        );

        // The newer send acknowledges its own frame and clears it.
        ledger.record_delivered("chat", new.digest());
        assert!(ledger.pending("chat").is_none());
    }
}
