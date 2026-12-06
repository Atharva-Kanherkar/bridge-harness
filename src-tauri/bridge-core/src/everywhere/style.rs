//! "Sounds like you": a few of the person's own messages from the same app
//! and place ride along as style examples.
//!
//! A place is what makes two windows the same conversation: a browser's host,
//! or a window title without its counters and app suffix, so "general (3) -
//! Acme - Slack" and "general - Acme - Slack" are one place.

use bridge_protocol::messages::EverywhereFieldSnapshot;
use rusqlite::Connection;

use crate::BridgeError;

/// Examples per request.
pub const MAX_EXAMPLES: usize = 3;
/// Longest sample kept.
pub const MAX_SAMPLE_CHARS: usize = 600;
/// A sample this short says nothing about style.
pub const MIN_SAMPLE_CHARS: usize = 12;

pub fn place_of(field: &EverywhereFieldSnapshot) -> String {
    place(&field.window_title, field.url.as_deref())
}

pub fn place(window_title: &str, url: Option<&str>) -> String {
    if let Some(host) = url.and_then(host_of) {
        return host;
    }
    let lowered = window_title.to_lowercase();
    // Drop "(3)" style counters and "• 2 new" noise before splitting.
    let mut cleaned = String::new();
    let mut depth = 0usize;
    let mut held = String::new();
    for c in lowered.chars() {
        match c {
            '(' => {
                depth += 1;
                held.clear();
            }
            ')' if depth > 0 => {
                depth -= 1;
                if !held.chars().all(|c| c.is_ascii_digit() || c == '+') || held.is_empty() {
                    cleaned.push('(');
                    cleaned.push_str(&held);
                    cleaned.push(')');
                }
                held.clear();
            }
            _ if depth > 0 => held.push(c),
            _ => cleaned.push(c),
        }
    }
    let mut parts = vec![cleaned.as_str()];
    for separator in [" - ", " — ", " | ", " · "] {
        parts = parts.into_iter().flat_map(|part| part.split(separator)).collect();
    }
    let first = parts.into_iter().map(str::trim).find(|part| !part.is_empty()).unwrap_or("").to_owned();
    let collapsed = first.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(80).collect()
}

fn host_of(url: &str) -> Option<String> {
    let rest = url.trim().split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?.split(':').next()?.to_ascii_lowercase();
    (!host.is_empty()).then(|| host.trim_start_matches("www.").to_owned())
}

/// Up to three samples: the same place first, then the same app.
pub fn examples(db: &Connection, bundle_id: &str, place: &str) -> Result<Vec<String>, BridgeError> {
    super::store::samples(db, bundle_id, place, MAX_EXAMPLES)
}

/// Whether `text` is worth keeping as a sample.
pub fn sample_worthy(text: &str) -> Option<String> {
    let trimmed = text.trim();
    (trimmed.chars().count() >= MIN_SAMPLE_CHARS).then(|| trimmed.chars().take(MAX_SAMPLE_CHARS).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::everywhere::store;

    #[test]
    fn places_ignore_counters_and_app_suffixes() {
        assert_eq!(place("general (3) - Acme - Slack", None), "general");
        assert_eq!(place("general - Acme - Slack", None), "general");
        assert_eq!(place("Re: October invoice — Inbox", None), "re: october invoice");
        assert_eq!(place("Notes (draft) | Notion", None), "notes (draft)", "words in brackets are part of the name");
        assert_eq!(place("Inbox (12+)", None), "inbox");
        assert_eq!(place("Anything", Some("https://www.Mail.Google.com/mail/u/0/#inbox")), "mail.google.com");
        assert_eq!(place("Anything", Some("https://user:pw@docs.acme.dev:8443/x")), "docs.acme.dev");
        assert_eq!(place("Anything", Some("not a url")), "anything");
        assert_eq!(place("", None), "");
        assert_eq!(place(&"x".repeat(200), None).chars().count(), 80);
    }

    #[test]
    fn samples_prefer_same_place_then_same_app() {
        let db = store::scratch();
        store::insert_sample(&db, "com.tinyspeck.slackmacgap", "random", "lol sure, ship it today", "2026-12-05T09:00:00.000Z").unwrap();
        store::insert_sample(&db, "com.tinyspeck.slackmacgap", "general", "Morning team, quick update below", "2026-12-05T08:00:00.000Z").unwrap();
        store::insert_sample(&db, "com.apple.mail", "general", "Dear Tom, please find attached", "2026-12-05T10:00:00.000Z").unwrap();
        let got = examples(&db, "com.tinyspeck.slackmacgap", "general").unwrap();
        assert_eq!(got, vec!["Morning team, quick update below", "lol sure, ship it today"]);
        assert!(examples(&db, "com.apple.Notes", "general").unwrap().is_empty(), "another app's voice never leaks in");
        assert_eq!(sample_worthy("  ok  "), None);
        assert_eq!(sample_worthy(&"y".repeat(900)).map(|text| text.chars().count()), Some(MAX_SAMPLE_CHARS));
    }
}
