//! Everywhere's reading of model replies on raw bytes: whatever a model
//! writes, parsing never panics and never passes raw text through, only
//! offered sources are cited, and the cleaned text keeps its promises (one
//! line, the draft's spacing, within the cap).
#![no_main]

use bridge_core::everywhere::context::{self, MAX_CONTINUATION_CHARS};
use bridge_protocol::messages::{EverywhereSource, EverywhereSourceKind};
use libfuzzer_sys::fuzz_target;

fn offered() -> Vec<EverywhereSource> {
    ["S1", "S2", "S3"]
        .iter()
        .map(|id| EverywhereSource {
            id: (*id).into(),
            kind: EverywhereSourceKind::Memory,
            app: "Bridge memory".into(),
            title: (*id).into(),
            excerpt: String::new(),
            link: None,
        })
        .collect()
}

fuzz_target!(|data: &[u8]| {
    // The draft and the reply, split at the first NUL; a byte picks the cap.
    let Some((&cap, rest)) = data.split_first() else { return };
    let text = String::from_utf8_lossy(rest);
    let (before, raw) = text.split_once('\0').unwrap_or(("", &text));

    if let Some(reply) = context::parse_reply(raw) {
        assert!(raw.contains('{') && raw.contains('}'), "a reply came from text with no object");
        assert!(reply.sources.iter().all(|id| id.trim() == id), "untrimmed source id");
        let offered = offered();
        let cited = context::cited(&reply.sources, &offered);
        // A subsequence of what was offered: no invented, reordered or repeated source.
        let mut rest = offered.iter();
        for source in &cited {
            assert!(rest.any(|candidate| candidate == source), "{} was not offered, or came twice", source.id);
        }
    }

    let line = context::normalize_continuation(before, raw);
    assert!(!line.contains('\n') && !line.contains('\r'), "continuation spans lines: {line:?}");
    assert!(line.chars().count() <= MAX_CONTINUATION_CHARS, "continuation over the cap");
    assert_eq!(line.trim_end(), line, "continuation ends in whitespace");
    assert!(!line.starts_with("  "), "continuation starts with two spaces");
    if before.is_empty() || before.ends_with(char::is_whitespace) {
        assert!(!line.starts_with(char::is_whitespace), "a space after a space: {before:?} + {line:?}");
    }

    let max = usize::from(cap) * 8 + 1;
    let block = context::normalize_block(raw, max);
    assert!(block.chars().count() <= max, "block over its cap");
    assert_eq!(block.trim(), block, "block keeps outer whitespace");
    assert!(!block.contains('\r'));
    assert!(context::cap_words(raw, max).chars().count() <= max);
});
