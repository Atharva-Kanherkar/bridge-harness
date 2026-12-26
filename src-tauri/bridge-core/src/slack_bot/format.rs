//! An agent's Markdown as Slack messages.

use crate::outgoing::lint::{fenced_lines, map_prose};
use crate::outgoing::render::render;
use bridge_protocol::messages::OutgoingFormat;
use regex::Regex;
use std::sync::LazyLock;

/// Slack cuts a message at 40,000 characters and advises 4,000.
const MESSAGE_CHARS: usize = 3500;
/// Slack takes 12,000 characters of Markdown in one message.
const MARKDOWN_CHARS: usize = 11_000;
const FENCE: &str = "```";

/// Slack reads `<…>` as a mention, a link or a call to everybody. Escaped, text
/// from a file or an agent can be none of them.
pub(super) fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// What Slack shows for `markdown`, in messages it accepts. Secrets are
/// blanked first. Never empty.
pub(super) fn messages(markdown: &str) -> Vec<String> {
    parts(markdown, MESSAGE_CHARS)
}

/// The same, in parts of about `limit` characters.
pub(super) fn parts(markdown: &str, limit: usize) -> Vec<String> {
    let clean = crate::history_tools::scrub(markdown.trim());
    let quoted = escape(&clean).lines().map(unquote).collect::<Vec<_>>().join("\n");
    split(&link(&render(&quoted, OutgoingFormat::Slack)), limit)
}

/// `markdown` in pieces that Slack's Markdown takes, as a stream shows it.
/// Secrets are blanked first.
pub(super) fn markdown(markdown: &str) -> Vec<String> {
    split(&live(&crate::history_tools::scrub(markdown.trim())), MARKDOWN_CHARS)
}

/// `text` for a stream, which Slack reads as Markdown. Prose is escaped, so it
/// calls nobody. Code is not: Slack shows it as written, `&lt;` too, and reads
/// no mention in it. A quote stays a quote, and every line end is kept, so
/// that a piece can follow another.
pub(super) fn live(text: &str) -> String {
    let mut fenced = false;
    let lines: Vec<String> = text
        .split('\n')
        .map(|line| {
            if line.trim_start().starts_with(FENCE) {
                fenced = !fenced;
                line.to_owned()
            } else if fenced {
                line.to_owned()
            } else {
                unquote(&escape_prose(line))
            }
        })
        .collect();
    lines.join("\n")
}

/// `line` escaped outside its code spans. A run of backticks opens a span that
/// a run of the same length closes; a run that nothing closes is text.
fn escape_prose(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(open) = rest.find('`') {
        let ticks = rest[open..].len() - rest[open..].trim_start_matches('`').len();
        let after = open + ticks;
        out.push_str(&escape(&rest[..open]));
        match closing(&rest[after..], ticks) {
            Some(close) => {
                let end = after + close + ticks;
                out.push_str(&rest[open..end]);
                rest = &rest[end..];
            }
            None => {
                out.push_str(&rest[open..after]);
                rest = &rest[after..];
            }
        }
    }
    out.push_str(&escape(rest));
    out
}

/// Where in `text` a run of exactly `ticks` backticks starts.
fn closing(text: &str, ticks: usize) -> Option<usize> {
    let mut at = 0;
    while let Some(found) = text[at..].find('`') {
        let start = at + found;
        let run = text[start..].len() - text[start..].trim_start_matches('`').len();
        if run == ticks {
            return Some(start);
        }
        at = start + run;
    }
    None
}

/// Where the last line of `text` opens a code span that it does not close yet,
/// outside a code block. Until it closes, nobody knows whether it is code.
pub(super) fn open_span(text: &str) -> Option<usize> {
    let line_start = text.rfind('\n').map_or(0, |at| at + 1);
    let fenced = text[..line_start].lines().filter(|line| line.trim_start().starts_with(FENCE)).count() % 2 == 1;
    let line = &text[line_start..];
    if fenced || line.trim_start().starts_with(FENCE) {
        return None;
    }
    let mut at = 0;
    while let Some(found) = line[at..].find('`') {
        let open = at + found;
        let ticks = line[open..].len() - line[open..].trim_start_matches('`').len();
        match closing(&line[open + ticks..], ticks) {
            Some(close) => at = open + ticks + close + ticks,
            None => return Some(line_start + open),
        }
    }
    None
}

fn unquote(line: &str) -> String {
    line.strip_prefix("&gt; ").map_or_else(|| line.to_owned(), |rest| format!("> {rest}"))
}

/// Name each web address as a link. Slack is told to look for none itself: it
/// takes `main.rs:2` for one and breaks the code around it.
#[expect(clippy::expect_used, reason = "the pattern is a literal, and a bad one fails its tests")]
fn link(text: &str) -> String {
    static ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"&lt;(https?://[^\s<>|&]+(?:&amp;[^\s<>|&]+)*)&gt;|(^|[\s(])(https?://[^\s<>|&]*(?:&amp;[^\s<>|&]+)*[^\s<>|&.,;:!?)\]'"*_~])"#).expect("a fixed pattern")
    });
    let lines: Vec<String> = fenced_lines(text)
        .into_iter()
        .map(|(line, code, fence)| if code || fence { line.to_owned() } else { map_prose(line, |part| ADDRESS.replace_all(part, "$2<$1$3>").into_owned()) })
        .collect();
    lines.join("\n")
}

/// Cut between lines, and close and reopen a code block that a cut goes through.
fn split(text: &str, limit: usize) -> Vec<String> {
    let mut parts = Vec::new();
    let mut part = String::new();
    let mut fenced = false;
    let mut size = 0;
    for line in text.lines().flat_map(|line| pieces(line, limit / 2)) {
        let length = line.chars().count() + 1;
        if size > 0 && size + length > limit {
            if fenced {
                part.push_str(FENCE);
            }
            parts.push(std::mem::take(&mut part).trim_end().to_owned());
            size = 0;
            if fenced {
                part.push_str(FENCE);
                part.push('\n');
                size = FENCE.len() + 1;
            }
        }
        if line.starts_with(FENCE) {
            fenced = !fenced;
        }
        part.push_str(&line);
        part.push('\n');
        size += length;
    }
    parts.push(part.trim_end().to_owned());
    parts.retain(|part| !part.trim().is_empty());
    parts
}

fn pieces(line: &str, limit: usize) -> Vec<String> {
    if line.chars().count() <= limit {
        return vec![line.to_owned()];
    }
    line.chars().collect::<Vec<_>>().chunks(limit).map(|chunk| chunk.iter().collect()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_becomes_slack_markup_and_calls_nobody() {
        let shown = messages("**Done** in [the file](https://example.com/a?b=1&c=2)\n<!channel> <@U1> a < b");
        assert_eq!(shown.len(), 1);
        assert!(shown[0].contains("*Done*"), "{}", shown[0]);
        assert!(shown[0].contains("<https://example.com/a?b=1&amp;c=2|the file>"), "{}", shown[0]);
        assert!(shown[0].contains("&lt;!channel&gt; &lt;@U1&gt; a &lt; b"), "{}", shown[0]);
    }

    #[test]
    fn a_web_address_is_a_link_and_code_or_a_file_name_is_not() {
        assert_eq!(messages("See https://example.com/a?b=1&c=2, then (http://x.dev/y).")[0], "See <https://example.com/a?b=1&amp;c=2>, then (<http://x.dev/y>).");
        assert_eq!(messages("<https://example.com/a>")[0], "<https://example.com/a>");
        assert_eq!(messages("[text](https://example.com/a)")[0], "<https://example.com/a|text>");
        for kept in ["`https://example.com`", "in `limits.rs:2`; done", "```\nhttps://example.com\n```"] {
            assert_eq!(messages(kept)[0], kept);
        }
    }

    #[test]
    fn a_stream_escapes_prose_and_keeps_code_as_written() {
        assert_eq!(live("a < b `x<y && <!here>` <@U1>"), "a &lt; b `x<y && <!here>` &lt;@U1&gt;");
        assert_eq!(live("``a ` <b>`` & `open <c>"), "``a ` <b>`` &amp; `open &lt;c&gt;");
        assert_eq!(live("Run:\n```\n<<<<<<< ours & theirs\n```\n> a <b>"), "Run:\n```\n<<<<<<< ours & theirs\n```\n> a &lt;b&gt;");
        assert_eq!(live("```\nopen <x>"), "```\nopen <x>");
    }

    #[test]
    fn a_code_span_still_open_on_the_last_line_is_found() {
        assert_eq!(open_span("done `a` and `b c"), Some(13));
        assert_eq!(open_span("one `x\ntwo `y` z"), None);
        assert_eq!(open_span("``a ` b"), Some(0));
        assert_eq!(open_span("```\ncode `x"), None);
        assert_eq!(open_span("```\ncode\n```\nnow `x"), Some(17));
        assert_eq!(open_span("```rust"), None);
    }

    #[test]
    fn a_quote_stays_a_quote() {
        assert_eq!(messages("> said so")[0], "> said so");
    }

    #[test]
    fn a_long_answer_is_cut_between_lines_with_its_code_closed() {
        let code = format!("Before\n```\n{}```\nAfter", "let value = 1;\n".repeat(600));
        let shown = messages(&code);
        assert!(shown.len() > 2);
        for part in &shown {
            assert!(part.chars().count() <= MESSAGE_CHARS + 8);
            assert_eq!(part.matches(FENCE).count() % 2, 0, "{part}");
        }
        assert!(shown.last().unwrap().ends_with("After"));
        assert_eq!(shown.iter().map(|part| part.matches("let value").count()).sum::<usize>(), 600);
    }

    #[test]
    fn one_very_long_line_is_cut_and_nothing_is_lost() {
        let shown = messages(&"x".repeat(9000));
        assert_eq!(shown.iter().map(|part| part.matches('x').count()).sum::<usize>(), 9000);
        assert!(messages("  \n ").is_empty());
    }
}
