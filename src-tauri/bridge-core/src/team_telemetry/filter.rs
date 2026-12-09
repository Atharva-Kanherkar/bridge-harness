//! What may leave the Mac (rule 2 of #1424): the device filters to the level
//! and repository scope before an event enters its outbox, and strips
//! secrets from every text. The server filters again.

use std::sync::LazyLock;

use regex::{Captures, Regex};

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
/// its URLs, long hex runs and pasted-key references), this Mac's workspace
/// and home shown as `.` and `~` when `paths` is given, any other absolute
/// path cut to its last part, then capped. `None` for a text with nothing
/// left.
pub(crate) fn clean_text(raw: &str, paths: Option<&Paths>) -> Option<CleanText> {
    let rooted = match paths {
        Some(paths) => redact_paths(raw, paths),
        None => raw.to_owned(),
    };
    let redacted = shorten_absolute_paths(&rooted);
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

/// An absolute path of two or more parts, after a start, a space or an
/// opening mark; a URL's `//` and a relative path never match.
static ABSOLUTE_PATH: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(^|[\s"'`(\[{<=,;|>])(/[A-Za-z0-9._~@%+-][^\s"'`()\[\]{}<>,;|]*/[^\s"'`()\[\]{}<>,;|]*)"#).ok()
});

/// `/etc/nginx/nginx.conf` becomes `…/nginx.conf`: no absolute path leaves
/// the Mac at any level (rule 13 of #1424), but the file it names still
/// reads.
fn shorten_absolute_paths(text: &str) -> String {
    let Some(pattern) = ABSOLUTE_PATH.as_ref() else { return text.to_owned() };
    pattern
        .replace_all(text, |captures: &Captures<'_>| {
            let last = captures[2].trim_end_matches('/').rsplit('/').next().unwrap_or_default();
            format!("{}…/{last}", &captures[1])
        })
        .into_owned()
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
