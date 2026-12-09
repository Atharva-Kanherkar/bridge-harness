//! What may leave the Mac (rule 2 of #1424): the device filters to the level
//! and repository scope before an event enters its outbox, and strips
//! secrets from every text. The server filters again.

use crate::cloud_sync::EffectiveTelemetry;

use super::event::Kind;

/// A text is capped at this many UTF-8 bytes, as the server allows.
pub(crate) const MAX_TEXT_BYTES: usize = 16 * 1024;

/// Whether an event of `kind` from a session in `repo` may be built at all.
/// A kind above the level is never built; at Activity and above, a kind that
/// needs Activity or more is built only in scope. Usage kinds always are.
pub(crate) fn admits(telemetry: &EffectiveTelemetry, kind: Kind, repo: Option<&str>) -> bool {
    telemetry.records(kind.level(), repo)
}

/// A text as it may be sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CleanText {
    pub text: String,
    /// The secret scrub changed it.
    pub sanitized: bool,
}

/// Where a tool's output may name this Mac's paths.
#[derive(Debug, Clone, Default)]
pub(crate) struct Paths {
    /// The session's workspace, shown as `.`.
    pub workspace: Option<String>,
    /// The person's home directory, shown as `~`.
    pub home: Option<String>,
}

impl Paths {
    pub(crate) fn of_this_mac(workspace: Option<String>) -> Self {
        Self { workspace, home: std::env::var("HOME").ok() }
    }
}

/// Secrets stripped (`history_tools::scrub`, which runs
/// `secret_interception::sanitize` and removes the credential proxy's pass,
/// its URLs, long hex runs and pasted-key references), paths redacted when
/// `paths` is given, then capped. `None` for a text with nothing left.
pub(crate) fn clean_text(raw: &str, paths: Option<&Paths>) -> Option<CleanText> {
    let redacted = match paths {
        Some(paths) => redact_paths(raw, paths),
        None => raw.to_owned(),
    };
    let scrubbed = crate::history_tools::scrub(&redacted);
    let sanitized = scrubbed != redacted;
    let text = cap(scrubbed);
    (!text.trim().is_empty()).then_some(CleanText { text, sanitized })
}

/// The workspace path becomes `.` and the home directory `~`, longest first,
/// so no absolute path of this Mac's checkout or home is sent.
fn redact_paths(text: &str, paths: &Paths) -> String {
    let mut roots: Vec<(&str, &str)> = Vec::new();
    if let Some(workspace) = paths.workspace.as_deref().map(|path| path.trim_end_matches('/')).filter(|path| path.len() > 1) {
        roots.push((workspace, "."));
    }
    if let Some(home) = paths.home.as_deref().map(|path| path.trim_end_matches('/')).filter(|path| path.len() > 1) {
        roots.push((home, "~"));
    }
    roots.sort_by_key(|(root, _)| std::cmp::Reverse(root.len()));
    let mut text = text.to_owned();
    for (root, shown) in roots {
        text = text.replace(root, shown);
    }
    text
}

/// At most [`MAX_TEXT_BYTES`], cut on a character boundary.
fn cap(mut text: String) -> String {
    if text.len() <= MAX_TEXT_BYTES {
        return text;
    }
    let mut end = MAX_TEXT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    text
}
