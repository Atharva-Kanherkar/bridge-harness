//! Get an open chat ready before the person sends in it.
//!
//! An idle chat gives its process back (`crate::runtime_budget`), so the next
//! message used to pay for starting the agent again: a second for Claude,
//! three for Antigravity. Opening a recent chat, or the first keystroke in
//! any, now starts it, and takes the
//! repository sample and the changed paths a send reads
//! (`crate::repo_stamp`, `crate::chat_changes`), so Send finds them done.
//!
//! Nothing is said to the model here. A message that arrives while the agent
//! is still starting waits for that start (`BridgeCore::wait_for_warmup`).
//! New chats have their own warm process, `crate::chat_prewarm`.
//!
//! An agent started this way may never be used, so [`UnusedStarts`] keeps it
//! apart from the idle agents that were: `crate::runtime_budget` holds one,
//! for a short while, and never lets it push out a used one.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use crate::{runtime::BridgeCore, BridgeError};

/// The lifecycle claim such a start holds.
pub(crate) const OPERATION: &str = "chat warm-up";
/// The longest an operation the person asked for waits for that start.
pub(crate) const LONGEST_WAIT: Duration = Duration::from_secs(60);

/// The agents started here that have had no turn yet, each with the last time
/// its chat was opened or typed in.
#[derive(Default)]
pub(crate) struct UnusedStarts(Mutex<HashMap<String, Instant>>);

impl UnusedStarts {
    fn all(&self) -> MutexGuard<'_, HashMap<String, Instant>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn started(&self, session_id: &str) {
        self.all().insert(session_id.to_owned(), Instant::now());
    }

    /// The person is still in the chat.
    fn touched(&self, session_id: &str) {
        if let Some(at) = self.all().get_mut(session_id) {
            *at = Instant::now();
        }
    }

    /// The agent has a turn, or is gone. Returns whether it was unused.
    pub(crate) fn forget(&self, session_id: &str) -> bool {
        self.all().remove(session_id).is_some()
    }

    pub(crate) fn snapshot(&self) -> HashMap<String, Instant> {
        self.all().clone()
    }
}

/// Whether `frame` is the failure of an agent with no message and no `turn` yet.
/// Claude says only after its start that it cannot load a conversation. The
/// send starts it again and reports what comes of that.
pub(crate) fn failed_unused(core: &BridgeCore, session_id: &str, turn: &Mutex<Option<String>>, frame: &serde_json::Value) -> bool {
    frame.get("type").and_then(serde_json::Value::as_str) == Some("result")
        && crate::agent::claude_result_failed(frame)
        && core.unused_starts.all().contains_key(session_id)
        && turn.lock().unwrap_or_else(PoisonError::into_inner).is_none()
}

/// Answers at once. A failure is only logged: the send that follows tries
/// again and reports its own error.
pub fn warm(core: &Arc<BridgeCore>, session_id: &str) -> Result<(), BridgeError> {
    core.unused_starts.touched(session_id);
    core.with_read(|db| crate::repo_stamp::invalidate_session(db, session_id));
    let (thread_core, chat) = (Arc::clone(core), session_id.to_owned());
    std::thread::Builder::new().name("bridge-chat-warmup".into()).spawn(move || run(&thread_core, &chat))?;
    Ok(())
}

fn run(core: &Arc<BridgeCore>, session_id: &str) {
    // The kill switch of the new-chat warm process turns this off too.
    if crate::chat_prewarm::switch_is_on(std::env::var("BRIDGE_PREWARM").ok().as_deref()) {
        match crate::live_turn::resume_before_send(core, session_id) {
            // Another operation has the chat, a second keystroke's start included.
            Ok(_) | Err(BridgeError::SessionLifecycleBusy(_)) => {}
            Err(error) => eprintln!("[bridge] warm-up of {session_id}: {error}"),
        }
    }
    let rules = core.with_read(|db| crate::taste::rule_reminders::read(db, session_id));
    let folder = rules.ok().and_then(|rules| rules.folder);
    if let Some(Err(error)) = folder.map(|folder| crate::chat_changes::touched_paths(&folder, session_id)) {
        eprintln!("[bridge] warm-up of {session_id}: changed paths not read: {error}");
    }
}
