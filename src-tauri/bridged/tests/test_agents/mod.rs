//! Which agents the daemons of a test program can find. Without this they find
//! the ones installed on the machine and start each one, with the person's
//! sign-ins.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::{Path, PathBuf};
use std::sync::Once;

/// Let daemons find agents and `gh` in `fakes` only. Call it before the first
/// daemon starts, after any `BRIDGE_CLAUDE_SIDECAR` of the test's own: the
/// environment is process-wide, so the first call decides for the program.
///
/// A run with the live tests keeps the real agents: those tests are ignored by
/// default and need them.
pub fn allow_only(fakes: &[PathBuf]) {
    if std::env::args().any(|argument| argument == "--ignored" || argument == "--include-ignored") {
        return;
    }
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        std::env::set_var(bridge_core::binary::agent_search::VARIABLE, std::env::join_paths(fakes).unwrap());
        if std::env::var_os("BRIDGE_CLAUDE_SIDECAR").is_none() {
            let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().map(|folder| folder.join("testing/fixtures"));
            let stub = fixtures.map(|folder| folder.join("no-agents/sidecar.mjs")).find(|path| path.exists());
            std::env::set_var("BRIDGE_CLAUDE_SIDECAR", stub.expect("the no-agents sidecar fixture"));
        }
    });
}
