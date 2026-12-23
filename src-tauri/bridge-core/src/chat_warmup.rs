//! Get an open chat ready while the person types in it.
//!
//! An idle chat gives its process back (`crate::runtime_budget`), so the next
//! message used to pay for starting the agent again: a second for Claude,
//! three for Antigravity. The first keystroke now starts it, and takes the
//! repository sample and the changed paths a send reads
//! (`crate::repo_stamp`, `crate::chat_changes`), so Send finds them done.
//!
//! Nothing is said to the model here. A message that arrives while the agent
//! is still starting waits for that start (`BridgeCore::wait_for_warmup`).
//! New chats have their own warm process, `crate::chat_prewarm`.

use std::sync::Arc;
use std::time::Duration;

use crate::{runtime::BridgeCore, BridgeError};

/// The lifecycle claim a start by typing holds.
pub(crate) const OPERATION: &str = "chat warm-up";
/// The longest an operation the person asked for waits for that start.
pub(crate) const LONGEST_WAIT: Duration = Duration::from_secs(60);

/// Answers at once. A failure is only logged: the send that follows tries
/// again and reports its own error.
pub fn warm(core: &Arc<BridgeCore>, session_id: &str) -> Result<(), BridgeError> {
    core.with_read(|db| crate::repo_stamp::invalidate_session(db, session_id));
    let (thread_core, chat) = (Arc::clone(core), session_id.to_owned());
    std::thread::Builder::new().name("bridge-chat-warmup".into()).spawn(move || run(&thread_core, &chat))?;
    Ok(())
}

fn run(core: &Arc<BridgeCore>, session_id: &str) {
    match crate::live_turn::resume_while_typing(core, session_id) {
        // Another operation has the chat, a second keystroke's start included.
        Ok(_) | Err(BridgeError::SessionLifecycleBusy(_)) => {}
        Err(error) => eprintln!("[bridge] warm-up of {session_id}: {error}"),
    }
    let rules = core.with_read(|db| crate::taste::rule_reminders::read(db, session_id));
    let folder = rules.ok().and_then(|rules| rules.folder);
    if let Some(Err(error)) = folder.map(|folder| crate::chat_changes::touched_paths(&folder, session_id)) {
        eprintln!("[bridge] warm-up of {session_id}: changed paths not read: {error}");
    }
}
