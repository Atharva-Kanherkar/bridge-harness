//! The one definition of "the same claim" for memory writes and the packet.
//!
//! Lexical and deterministic on purpose: an explicit save, a model proposal,
//! an agent proposal and the packet must agree on what a duplicate is, and a
//! test must be able to pin it. It catches repeats and light edits, the shape
//! of a double click or a re-proposal. Paraphrases ("no em dashes" against
//! "avoid em dashes in prose") need a model and are not claimed here.
//!
//! Order and polarity are part of a claim. "Prefers tabs over spaces" and
//! "prefers spaces over tabs" share every word, and "uses X" and "never uses
//! X" share all but one, so overlap alone would fold a correction into the
//! claim it corrects.

use std::collections::BTreeSet;

/// Jaccard similarity, in basis points, at which two claims count as one.
pub const NEAR_DUPLICATE_BPS: u32 = 8_000;
/// Below this many content terms a claim is too short to compare by overlap:
/// "uses zed" and "uses vim" share half their terms and say opposite things.
pub const MIN_TERMS: usize = 3;
/// Jaccard similarity of ordered word pairs, in basis points, a near duplicate
/// also needs. A light edit keeps most pairs; a reordering keeps few.
pub const ORDER_BPS: u32 = 5_000;

/// Words that turn a claim into its opposite. Two claims that carry different
/// ones are never the same claim. Contractions appear both whole and as the
/// stem a split on the apostrophe leaves.
const NEGATIONS: &[&str] = &[
    "not", "no", "never", "none", "nor", "neither", "without", "avoid", "avoids", "stop",
    "cannot", "can't", "don't", "doesn't", "didn't", "isn't", "aren't", "won't", "shouldn't",
    "don", "doesn", "didn", "isn", "aren", "won", "shouldn",
];

/// Words that carry no claim. Kept short: every entry is a word that two
/// different claims could share without meaning the same thing.
const STOP_WORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "is", "it", "of", "on",
    "or", "that", "the", "their", "them", "they", "this", "to", "was", "were", "with",
];

/// Punctuation that ends a sentence and says nothing about the claim. Only
/// these are dropped from the end of a body; `+`, `#` and the like name
/// things ("C++" against "C#") and stay.
const SENTENCE_PUNCTUATION: &[char] = &['.', ',', ';', ':', '!', '?', '\u{2026}'];
/// Quotes and brackets that wrap a word without being part of it.
const WRAPPERS: &[char] = &['"', '\'', '`', '(', ')', '[', ']', '{', '}', '<', '>', '\u{201c}', '\u{201d}', '\u{2018}', '\u{2019}'];

/// Case and whitespace folded, trailing sentence punctuation dropped. Two
/// bodies with the same normal form are the same text as far as any reader
/// is concerned.
pub fn normalize(body: &str) -> String {
    body.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .trim_end_matches(|c: char| SENTENCE_PUNCTUATION.contains(&c) || c.is_whitespace())
        .to_string()
}

/// The content words of a claim, in order: whitespace-separated, lowercased,
/// with wrapping quotes and brackets and trailing sentence punctuation
/// trimmed, so "C++", "C#", ".NET" and "don't" survive as words. Stop words
/// and words without a letter or digit are out.
pub(crate) fn content_words(body: &str) -> Vec<String> {
    body.to_lowercase()
        .replace('\u{2019}', "'")
        .split_whitespace()
        .map(|word| {
            word.trim_start_matches(|c: char| WRAPPERS.contains(&c))
                .trim_end_matches(|c: char| WRAPPERS.contains(&c) || SENTENCE_PUNCTUATION.contains(&c))
                .trim_start_matches(|c: char| WRAPPERS.contains(&c))
                .to_owned()
        })
        .filter(|word| word.chars().any(char::is_alphanumeric) && !STOP_WORDS.contains(&word.as_str()))
        .collect()
}

/// The content terms of a claim, as a set.
pub fn terms(body: &str) -> BTreeSet<String> {
    content_words(body).into_iter().collect()
}

fn ordered_pairs(words: &[String]) -> BTreeSet<String> {
    words.windows(2).map(|pair| format!("{} {}", pair[0], pair[1])).collect()
}

fn negations(words: &[String]) -> Vec<String> {
    let mut found: Vec<String> = words.iter().filter(|word| NEGATIONS.contains(&word.as_str())).cloned().collect();
    found.sort_unstable();
    found
}

/// Jaccard similarity of two term sets in basis points, `0..=10_000`. Two
/// empty sets share nothing to compare, so they score 0 rather than 10_000.
pub fn jaccard_bps(left: &BTreeSet<String>, right: &BTreeSet<String>) -> u32 {
    let shared = left.intersection(right).count();
    let union = left.len() + right.len() - shared;
    if union == 0 {
        return 0;
    }
    ((shared * 10_000) / union) as u32
}

/// Whether the terms two claims share come in the same order in both. However
/// long the rest, "tabs over spaces" is not "spaces over tabs".
fn same_order(left: &[String], right: &[String]) -> bool {
    let shared = |words: &[String], other: &[String]| {
        let mut seen = BTreeSet::new();
        words.iter().filter(|word| other.contains(word) && seen.insert(*word)).cloned().collect::<Vec<_>>()
    };
    shared(left, right) == shared(right, left)
}

/// Whether two bodies make the same claim: the same normal form, or, when
/// both carry enough terms to compare, the same negations, a term overlap at
/// or above [`NEAR_DUPLICATE_BPS`], an ordered-pair overlap at or above
/// [`ORDER_BPS`] and their shared terms in the same order.
pub fn near_duplicate(left: &str, right: &str) -> bool {
    Claim::new(left).near_duplicate(&Claim::new(right))
}

/// A body read once for [`near_duplicate`], for a caller that compares many
/// bodies with each other: the packet compares every pair on every launch.
pub struct Claim {
    normal: String,
    words: Vec<String>,
    terms: BTreeSet<String>,
    pairs: BTreeSet<String>,
    negations: Vec<String>,
}

impl Claim {
    pub fn new(body: &str) -> Self {
        let words = content_words(body);
        Self {
            normal: normalize(body),
            terms: words.iter().cloned().collect(),
            pairs: ordered_pairs(&words),
            negations: negations(&words),
            words,
        }
    }

    pub fn near_duplicate(&self, other: &Self) -> bool {
        if !self.normal.is_empty() && self.normal == other.normal {
            return true;
        }
        self.terms.len() >= MIN_TERMS
            && other.terms.len() >= MIN_TERMS
            && self.negations == other.negations
            && jaccard_bps(&self.terms, &other.terms) >= NEAR_DUPLICATE_BPS
            && jaccard_bps(&self.pairs, &other.pairs) >= ORDER_BPS
            && same_order(&self.words, &other.words)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn case_whitespace_and_edge_punctuation_fold() {
        assert_eq!(normalize("  Prefer  vitest -t filters!! "), "prefer vitest -t filters");
        assert!(near_duplicate(
            "Prefer vitest -t filters over whole-file runs while triaging.",
            "prefer  vitest -t filters over whole-file runs while triaging"
        ));
    }

    #[test]
    fn stop_words_and_bare_punctuation_are_not_terms() {
        let expected: BTreeSet<String> = ["cat", "hat"].iter().map(|word| word.to_string()).collect();
        assert_eq!(terms("The cat, and the hat!"), expected);
        assert!(terms("-- ... !!").is_empty());
    }

    #[test]
    fn identifier_punctuation_is_part_of_the_claim() {
        assert_ne!(normalize("Use C++"), normalize("Use C#"));
        assert_eq!(normalize("Use C++."), normalize("use c++"), "a trailing full stop is still sentence punctuation");
        assert_eq!(normalize("Uses .NET!"), "uses .net");
        assert!(!near_duplicate("Use C++", "Use C#"));
        assert!(!near_duplicate("Writes most services in C++ for latency", "Writes most services in C# for latency"));
        assert!(!near_duplicate("Targets node 18+ in every package", "Targets node 18 in every package"));
    }

    #[test]
    fn a_light_edit_is_the_same_claim() {
        assert!(near_duplicate(
            "CI is rerunning on 6a77f0c1 after the daemon test fix landed",
            "CI is rerunning on 6a77f0c1 after the daemon test fix has landed"
        ));
    }

    #[test]
    fn word_order_and_negation_are_part_of_the_claim() {
        assert!(!near_duplicate(
            "Prefers tabs over spaces for all production Rust code",
            "Prefers spaces over tabs for all production Rust code"
        ));
        assert!(!near_duplicate(
            "Prefers tabs over spaces in every source file of the whole project repository including generated code and test fixtures",
            "Prefers spaces over tabs in every source file of the whole project repository including generated code and test fixtures"
        ));
        assert!(!near_duplicate(
            "Uses Conventional Commits for every commit",
            "Never uses Conventional Commits for every commit"
        ));
        assert!(!near_duplicate(
            "Runs the full test suite before merging",
            "Does not run the full test suite before merging"
        ));
    }

    #[test]
    fn short_claims_that_differ_are_not_duplicates() {
        assert!(!near_duplicate("Uses Zed as the editor", "Uses Vim as the editor"));
        assert!(!near_duplicate("Uses zed", "Uses vim"));
    }

    #[test]
    fn paraphrases_are_out_of_reach_and_say_so() {
        // Pinned so nobody mistakes this module for a curator. A model step
        // owns paraphrases; see the issue's follow-up slice.
        assert!(!near_duplicate(
            "Do not use em dashes in written output.",
            "The user does not want em dashes used in written text or prose produced for them."
        ));
    }

    #[test]
    fn empty_and_punctuation_only_bodies_are_never_duplicates() {
        assert!(!near_duplicate("", ""));
        assert!(!near_duplicate("!!!", "..."));
        assert_eq!(jaccard_bps(&BTreeSet::new(), &BTreeSet::new()), 0);
    }

    fn body() -> impl Strategy<Value = String> {
        prop::collection::vec(prop_oneof!["[a-zA-Z]{1,8}", "[ \t\n]{1,3}", "[.,!?-]"], 0..24)
            .prop_map(|parts| parts.concat())
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(512))]

        #[test]
        fn normalize_is_idempotent(text in any::<String>()) {
            let once = normalize(&text);
            prop_assert_eq!(normalize(&once), once);
        }

        #[test]
        fn jaccard_is_bounded_and_symmetric(left in body(), right in body()) {
            let (left, right) = (terms(&left), terms(&right));
            let score = jaccard_bps(&left, &right);
            prop_assert!(score <= 10_000);
            prop_assert_eq!(score, jaccard_bps(&right, &left));
        }

        #[test]
        fn near_duplicate_is_symmetric(left in body(), right in body()) {
            prop_assert_eq!(near_duplicate(&left, &right), near_duplicate(&right, &left));
        }

        #[test]
        fn a_body_with_content_duplicates_itself(text in "[a-z]{1,10}( [a-z]{1,10}){0,12}") {
            prop_assert!(near_duplicate(&text, &text));
        }

        #[test]
        fn reversing_distinct_words_is_never_a_duplicate(words in prop::collection::btree_set("[b-y]{3,8}", 4..10)) {
            let words: Vec<String> = words.into_iter().filter(|word| !STOP_WORDS.contains(&word.as_str()) && !NEGATIONS.contains(&word.as_str())).collect();
            prop_assume!(words.len() >= 4);
            let forward = words.join(" ");
            let backward = words.iter().rev().cloned().collect::<Vec<_>>().join(" ");
            prop_assert!(!near_duplicate(&forward, &backward));
        }

        #[test]
        fn swapping_two_words_is_never_a_duplicate(words in prop::collection::btree_set("[b-y]{3,8}", 4..30), at in any::<prop::sample::Index>(), to in any::<prop::sample::Index>()) {
            let words: Vec<String> = words.into_iter().filter(|word| !STOP_WORDS.contains(&word.as_str()) && !NEGATIONS.contains(&word.as_str())).collect();
            prop_assume!(words.len() >= 4);
            let (at, to) = (at.index(words.len()), to.index(words.len()));
            prop_assume!(at != to);
            let mut swapped = words.clone();
            swapped.swap(at, to);
            prop_assert!(!near_duplicate(&words.join(" "), &swapped.join(" ")));
        }

        #[test]
        fn adding_a_negation_is_never_a_duplicate(words in prop::collection::vec("[b-y]{3,8}", 3..10), at in any::<prop::sample::Index>(), negation in prop::sample::select(vec!["not", "never", "no", "without"])) {
            let plain = words.join(" ");
            let mut negated = words.clone();
            negated.insert(at.index(words.len() + 1), negation.to_string());
            prop_assume!(negations(&content_words(&plain)).is_empty());
            prop_assert!(!near_duplicate(&plain, &negated.join(" ")));
        }

        #[test]
        fn case_and_spacing_variants_are_duplicates(words in prop::collection::vec("[a-z]{2,9}", 1..12), upper in any::<bool>(), pad in "[ \t]{0,3}") {
            let plain = words.join(" ");
            let variant = format!("{pad}{}{pad}.", if upper { plain.to_uppercase() } else { words.join("  ") });
            prop_assert!(near_duplicate(&plain, &variant));
        }
    }
}
