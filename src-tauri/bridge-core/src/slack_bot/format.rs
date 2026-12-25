//! An agent's Markdown as Slack messages.

use crate::outgoing::lint::{fenced_lines, map_prose};
use crate::outgoing::render::render;
use bridge_protocol::messages::OutgoingFormat;
use regex::Regex;
use std::sync::LazyLock;

/// Slack cuts a message at 40,000 characters and advises 4,000.
const MESSAGE_CHARS: usize = 3500;
const FENCE: &str = "```";

/// Slack reads `<…>` as a mention, a link or a call to everybody. Escaped, text
/// from a file or an agent can be none of them.
pub(super) fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// What Slack shows for `markdown`, in messages it accepts. Secrets are
/// blanked first. Never empty.
pub(super) fn messages(markdown: &str) -> Vec<String> {
    let clean = crate::history_tools::scrub(markdown.trim());
    let quoted = escape(&clean).lines().map(unquote).collect::<Vec<_>>().join("\n");
    split(&link(&render(&quoted, OutgoingFormat::Slack)), MESSAGE_CHARS)
}

/// `text` escaped for a stream, which Slack reads as Markdown. A quote stays a
/// quote, and every line end is kept, so that a piece can follow another.
pub(super) fn live(text: &str) -> String {
    escape(text).split('\n').map(unquote).collect::<Vec<_>>().join("\n")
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
