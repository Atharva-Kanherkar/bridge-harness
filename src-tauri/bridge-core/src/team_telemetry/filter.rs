use std::sync::LazyLock;

use regex::{Captures, Regex};

use crate::cloud_sync::EffectiveTelemetry;

use super::event::Kind;

pub(crate) const MAX_TEXT_BYTES: usize = 16 * 1024;

pub(crate) fn admits(telemetry: &EffectiveTelemetry, kind: Kind, repo: Option<&str>) -> bool {
    telemetry.records(kind.level(), repo)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CleanText {
    pub text: String,
    pub sanitized: bool,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct Paths {
    pub workspace: Option<String>,
    pub home: Option<String>,
}

impl Paths {
    pub(crate) fn of_this_mac(workspace: Option<String>) -> Self {
        Self { workspace, home: std::env::var("HOME").ok() }
    }
}

pub(crate) fn clean_text(raw: &str, paths: Option<&Paths>) -> Option<CleanText> {
    let rooted = match paths {
        Some(paths) => redact_paths(raw, paths),
        None => raw.to_owned(),
    };
    let scrubbed = crate::history_tools::scrub(&rooted);
    let sanitized = scrubbed != rooted;
    let text = cap(shorten_absolute_paths(&scrubbed));
    (!text.trim().is_empty()).then_some(CleanText { text, sanitized })
}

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

static ABSOLUTE_PATH: LazyLock<Option<Regex>> = LazyLock::new(|| {
    const PART: &str = r#"(?:[^\s"'`()\[\]{}<>,;|\\]|\\.)"#;
    const FIRST: &str = r#"(?:[^\s/"'`()\[\]{}<>,;|\\]|\\.)"#;
    const WORD: &str = r#"[^\s/:"'`()\[\]{}<>,;|\\]+"#;
    const MARK: &str = r#"(?:\*{1,3}|_{1,3}|~~|--?[A-Za-z]{1,2})?"#;
    Regex::new(&format!(
        r#"(^{MARK}|[\s"'`(\[{{<=,;|>]{MARK}|:|file://(?:localhost)?)(/{FIRST}{PART}*/{PART}*(?:(?: {WORD}){{0,2}} {WORD}/{PART}*)*)"#
    ))
    .ok()
});

static QUOTED_PATH: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#""(/[^"\n]{1,1024})"|'(/[^'\n]{1,1024})'|`(/[^`\n]{1,1024})`"#).ok());

fn shorten_absolute_paths(text: &str) -> String {
    let quoted = match QUOTED_PATH.as_ref() {
        Some(pattern) => pattern
            .replace_all(text, |captures: &Captures<'_>| {
                let whole = &captures[0];
                let inner = captures.iter().skip(1).flatten().next().map_or("", |found| found.as_str());
                let after_root = inner.get(1..).unwrap_or_default();
                let path_like = !after_root.starts_with(|first: char| first == '/' || first.is_whitespace())
                    && after_root.trim_end_matches('/').contains('/');
                if !path_like {
                    return whole.to_owned();
                }
                let mark = &whole[..1];
                format!("{mark}…/{}{mark}", last_part(inner))
            })
            .into_owned(),
        None => text.to_owned(),
    };
    let Some(pattern) = ABSOLUTE_PATH.as_ref() else { return quoted };
    pattern.replace_all(&quoted, |captures: &Captures<'_>| format!("{}…/{}", &captures[1], last_part(&captures[2]))).into_owned()
}

fn last_part(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or_default()
}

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
