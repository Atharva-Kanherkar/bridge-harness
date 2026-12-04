//! The last line of defence: every string an import emits passes through
//! [`scrub`]. The parsers never read credential fields at all; this catches a
//! token someone pasted into a node name, a channel field or a condition.

pub(crate) const HIDDEN: &str = "[hidden]";

/// Prefixes of well-known tokens, with how many characters must follow.
const PREFIXES: &[(&str, usize)] = &[
    ("xoxb-", 8),
    ("xoxa-", 8),
    ("xoxp-", 8),
    ("xoxr-", 8),
    ("xoxs-", 8),
    ("xoxe-", 8),
    ("xapp-", 8),
    ("ghp_", 16),
    ("gho_", 16),
    ("ghs_", 16),
    ("ghu_", 16),
    ("ghr_", 16),
    ("github_pat_", 16),
    ("glpat-", 16),
    ("sk-", 16),
    ("sk_live_", 8),
    ("sk_test_", 8),
    ("rk_live_", 8),
    ("AKIA", 16),
    ("ASIA", 16),
    ("AIza", 30),
];

fn token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '+' | '/' | '=')
}

/// Where a secret starts inside `token`, if it holds one.
fn secret_start(token: &str) -> Option<usize> {
    let bytes = token.as_bytes();
    let at_boundary = |index: usize| index == 0 || !bytes[index - 1].is_ascii_alphanumeric();
    for (prefix, min_rest) in PREFIXES {
        let mut from = 0;
        while let Some(found) = token[from..].find(prefix) {
            let index = from + found;
            let rest = &token[index + prefix.len()..];
            let rest_len = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).count();
            if at_boundary(index) && rest_len >= *min_rest {
                return Some(index);
            }
            from = index + 1;
        }
    }
    // A JWT: three base64url segments, the first a JSON header (`eyJ`).
    let mut from = 0;
    while let Some(found) = token[from..].find("eyJ") {
        let index = from + found;
        let segments: Vec<&str> = token[index..].split('.').collect();
        if at_boundary(index) && segments.len() >= 3 && segments.iter().take(3).all(|segment| segment.len() >= 4) {
            return Some(index);
        }
        from = index + 1;
    }
    high_entropy(token).then_some(0)
}

/// A long run of mixed letters and digits that reads like a key, not a word.
fn high_entropy(token: &str) -> bool {
    let core = token.trim_matches(|c: char| matches!(c, '.' | '-' | '_' | '/' | '='));
    if core.len() < 32 {
        return false;
    }
    let digits = core.chars().filter(char::is_ascii_digit).count();
    let letters = core.chars().filter(char::is_ascii_alphabetic).count();
    if digits < 4 || letters < 4 {
        return false;
    }
    let mut counts = [0usize; 128];
    for byte in core.bytes() {
        counts[usize::from(byte & 0x7f)] += 1;
    }
    let length = core.len() as f64;
    let entropy: f64 = counts
        .iter()
        .filter(|count| **count > 0)
        .map(|count| {
            let p = *count as f64 / length;
            -p * p.log2()
        })
        .sum();
    entropy >= 3.5
}

/// `text` with every token that looks like a secret replaced by `[hidden]`,
/// and whether anything was.
pub(crate) fn scrub(text: &str) -> (String, bool) {
    let mut out = String::with_capacity(text.len());
    let mut hidden = false;
    let mut previous_word = String::new();
    let mut gap_is_space = false;
    let mut rest = text;
    while !rest.is_empty() {
        // `Bearer x` and `Basic x` carry a credential whatever its length:
        // everything up to the next space or quote goes.
        if gap_is_space && (previous_word.eq_ignore_ascii_case("bearer") || previous_word.eq_ignore_ascii_case("basic")) {
            let credential_len = rest.char_indices().find(|(_, c)| c.is_whitespace() || matches!(c, '"' | '\'' | '`')).map_or(rest.len(), |(index, _)| index);
            if credential_len > 0 {
                out.push_str(HIDDEN);
                hidden = true;
                previous_word.clear();
                gap_is_space = false;
                rest = &rest[credential_len..];
                continue;
            }
        }
        let token_len = rest.char_indices().find(|(_, c)| !token_char(*c)).map_or(rest.len(), |(index, _)| index);
        if token_len == 0 {
            let Some(c) = rest.chars().next() else { break };
            out.push(c);
            gap_is_space = c.is_whitespace() && (gap_is_space || !previous_word.is_empty());
            if !c.is_whitespace() {
                previous_word.clear();
            }
            rest = &rest[c.len_utf8()..];
            continue;
        }
        let token = &rest[..token_len];
        match secret_start(token) {
            Some(index) => {
                out.push_str(&token[..index]);
                out.push_str(HIDDEN);
                hidden = true;
            }
            None => out.push_str(token),
        }
        previous_word = token.to_owned();
        gap_is_space = false;
        rest = &rest[token_len..];
    }
    (out, hidden)
}

/// At most `max` characters, with an ellipsis when cut.
pub(crate) fn cap(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut cut: String = text.chars().take(max.saturating_sub(1)).collect();
    cut = cut.trim_end().to_owned();
    cut.push('…');
    cut
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_token_shapes_are_hidden() {
        for secret in [
            "xoxb-1234567890-abcdefghij",
            "xoxp-1234567890-abcdefghij",
            "xapp-1-A0123456789-abcdef",
            "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "github_pat_11ABCDEFG0123456789_abcdefghijkl",
            "sk-proj-abcdefghijklmnop1234",
            "AKIAIOSFODNN7EXAMPLE",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdEFGHijkl",
            "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5",
        ] {
            let (out, hidden) = scrub(&format!("token {secret} here"));
            assert!(hidden, "{secret} is hidden");
            assert!(!out.contains(secret), "{out}");
            assert_eq!(out, format!("token {HIDDEN} here"));
        }
    }

    #[test]
    fn a_bearer_token_and_an_embedded_prefix_are_hidden() {
        assert_eq!(scrub("Authorization: Bearer abcdefgh12345").0, format!("Authorization: Bearer {HIDDEN}"));
        assert_eq!(scrub("Bearer   abcdefgh12345").0, format!("Bearer   {HIDDEN}"));
        assert_eq!(scrub("Bearer short").0, format!("Bearer {HIDDEN}"), "any length after Bearer");
        assert_eq!(scrub("Bearer demo").0, format!("Bearer {HIDDEN}"));
        assert_eq!(scrub("is \"Bearer x\"").0, format!("is \"Bearer {HIDDEN}\""));
        assert_eq!(scrub("Basic dXNlcjpw").0, format!("Basic {HIDDEN}"));
        assert_eq!(scrub("basic a!b:c next").0, format!("basic {HIDDEN} next"), "up to the next space, punctuation and all");
        assert_eq!(scrub("Bearer").0, "Bearer");
        assert_eq!(scrub("Bearer ").0, "Bearer ");
        assert_eq!(scrub("key=xoxb-1234567890-abc").0, format!("key={HIDDEN}"));
        assert_eq!(scrub("url/ghp_abcdefghijklmnopqrstuv").0, format!("url/{HIDDEN}"));
    }

    #[test]
    fn ordinary_words_and_names_survive() {
        for text in [
            "Post a message to Slack #eng",
            "task-list and desk-sharing",
            "skip-intro sk-short",
            "acme/api",
            "Only if priority is \"high\"",
            "AKIA short",
            "The quickbrownfoxjumpsoverthelazydogagain",
            "日本語のチャンネル",
            "bearer",
            "eyJ.no.ok",
        ] {
            assert_eq!(scrub(text), (text.to_owned(), false), "{text}");
        }
    }

    #[test]
    fn capping_counts_characters_not_bytes() {
        assert_eq!(cap("short", 10), "short");
        assert_eq!(cap("abcdefghij", 10), "abcdefghij");
        assert_eq!(cap("abcdefghijk", 10), "abcdefghi…");
        assert_eq!(cap("日本語日本語", 4), "日本語…");
        assert_eq!(cap("  padded  ", 10), "padded");
    }
}
