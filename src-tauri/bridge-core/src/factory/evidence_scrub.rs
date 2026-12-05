//! Scrubbing verifier artifacts before they are stored or leave the machine.
//!
//! Text is redacted in place, in this order: values Bridge itself issued
//! (the sandbox's proxy password and token, their Basic forms), every
//! vendor-shaped credential [`crate::secret_interception`] knows, personal
//! data (emails, valid US SSNs, Luhn-valid card numbers, modelled on
//! Presidio's recognizers), and long high-entropy tokens (detect-secrets'
//! `HighEntropyString` idea: Shannon entropy over the base64 alphabet,
//! limit 4.5). The result is scanned again, and anything that still matches
//! refuses the artifact.
//!
//! Binary media cannot be redacted without re-encoding, so its bytes (and
//! each entry of an archive) are scanned as text: any issued value or
//! credential refuses it, and a clean file is kept as is.
//!
//! What was redacted is reported by kind and count, never by value.

use std::collections::BTreeMap;
use std::io::Read;
use std::sync::LazyLock;

use regex::Regex;
use zeroize::Zeroizing;

use crate::secret_interception;

/// What replaces a value Bridge issued.
pub const REDACTED: &str = "[redacted]";
/// Shannon entropy (bits per character) at or above which a long token is
/// taken for a secret. detect-secrets' default for base64 strings.
pub const ENTROPY_LIMIT: f64 = 4.5;
/// The shortest token the entropy check looks at.
pub const ENTROPY_MIN_LEN: usize = 32;
/// The largest archive entry scanned; a larger one refuses the archive.
const MAX_ENTRY_BYTES: u64 = 64 * 1024 * 1024;

// A pattern that fails to build leaves its detector `None`, and the
// scrubber then refuses every text rather than keep one unscanned.
static EMAIL: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?i)\b[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\b").ok());
static SSN: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\b(\d{3})-(\d{2})-(\d{4})\b").ok());
static CARD: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\b\d(?:[ -]?\d){12,18}\b").ok());
static TOKEN: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[A-Za-z0-9+=_-]{32,}").ok());

/// How an artifact's bytes are handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// UTF-8 text, redacted in place.
    Text,
    /// Media: scanned, kept as is or refused.
    Binary,
    /// A ZIP (a Playwright trace): each entry scanned, kept or refused.
    Archive,
}

/// Scrubbed bytes and what was taken out of them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scrubbed {
    pub bytes: Vec<u8>,
    /// Redactions by kind (`known`, a detector name, `email`, `ssn`,
    /// `card`, `entropy`) and count.
    pub redactions: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ScrubError {
    /// Something secret-shaped is still in the artifact after scrubbing, or
    /// in a binary that cannot be redacted. Names the kind only.
    #[error("The artifact still holds a {0} after scrubbing, so it was not stored.")]
    Unscrubbed(String),
    #[error("The artifact is not valid UTF-8 text.")]
    NotText,
    #[error("The archive could not be read: {0}")]
    BadArchive(String),
}

/// Scrubs artifacts against the values one task's sandbox was issued.
pub struct Scrubber {
    known: Vec<Zeroizing<String>>,
}

impl Scrubber {
    /// Values shorter than 8 characters are ignored, as in the sandbox's
    /// own redactor: replacing them would shred ordinary output.
    pub fn new(known: impl IntoIterator<Item = String>) -> Self {
        let mut known: Vec<Zeroizing<String>> = known.into_iter().filter(|value| value.len() >= 8).map(Zeroizing::new).collect();
        known.sort_by_key(|value| std::cmp::Reverse(value.len()));
        known.dedup_by(|a, b| a.as_str() == b.as_str());
        Self { known }
    }

    pub fn scrub(&self, shape: Shape, bytes: &[u8]) -> Result<Scrubbed, ScrubError> {
        match shape {
            Shape::Text => {
                let text = std::str::from_utf8(bytes).map_err(|_| ScrubError::NotText)?;
                let (clean, redactions) = self.text(text)?;
                Ok(Scrubbed { bytes: clean.into_bytes(), redactions })
            }
            Shape::Binary => {
                self.refuse_if_secret(&String::from_utf8_lossy(bytes))?;
                Ok(Scrubbed { bytes: bytes.to_vec(), redactions: BTreeMap::new() })
            }
            Shape::Archive => {
                self.scan_archive(bytes)?;
                Ok(Scrubbed { bytes: bytes.to_vec(), redactions: BTreeMap::new() })
            }
        }
    }

    /// Redact `text`, then check nothing secret-shaped is left.
    pub fn text(&self, text: &str) -> Result<(String, BTreeMap<String, u32>), ScrubError> {
        let mut redactions: BTreeMap<String, u32> = BTreeMap::new();
        let mut add = |kind: &str, count: usize| {
            if count > 0 {
                *redactions.entry(kind.to_owned()).or_default() += u32::try_from(count).unwrap_or(u32::MAX);
            }
        };

        let mut out = text.to_owned();
        let mut known = 0;
        for value in &self.known {
            let hits = out.matches(value.as_str()).count();
            if hits > 0 {
                out = out.replace(value.as_str(), REDACTED);
                known += hits;
            }
        }
        add("known", known);

        let (detected, detectors) = secret_interception::redact(&out, |detector| format!("[redacted:{detector}]"));
        out = detected;
        let mut by_detector: BTreeMap<&str, usize> = BTreeMap::new();
        for detector in detectors {
            *by_detector.entry(detector).or_default() += 1;
        }
        for (detector, count) in by_detector {
            add(detector, count);
        }

        let (next, count) = replace_valid(&EMAIL, &out, "[redacted:email]", |_| true)?;
        out = next;
        add("email", count);
        let (next, count) = replace_valid(&SSN, &out, "[redacted:ssn]", valid_ssn)?;
        out = next;
        add("ssn", count);
        let (next, count) = replace_valid(&CARD, &out, "[redacted:card]", |card| luhn(card))?;
        out = next;
        add("card", count);
        let (next, count) = replace_valid(&TOKEN, &out, "[redacted:entropy]", high_entropy)?;
        out = next;
        add("entropy", count);

        self.refuse_if_secret(&out)?;
        Ok((out, redactions))
    }

    /// Refuse text that holds an issued value or a credential. Used on
    /// scrubbed text (a second look) and on binaries (the only look).
    fn refuse_if_secret(&self, text: &str) -> Result<(), ScrubError> {
        if self.known.iter().any(|value| text.contains(value.as_str())) {
            return Err(ScrubError::Unscrubbed("value Bridge issued".into()));
        }
        let (_, detectors) = secret_interception::redact(text, |_| String::new());
        if let Some(detector) = detectors.first() {
            return Err(ScrubError::Unscrubbed(format!("{detector} credential")));
        }
        Ok(())
    }

    fn scan_archive(&self, bytes: &[u8]) -> Result<(), ScrubError> {
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(|error| ScrubError::BadArchive(error.to_string()))?;
        for index in 0..archive.len() {
            let entry = archive.by_index(index).map_err(|error| ScrubError::BadArchive(error.to_string()))?;
            if entry.size() > MAX_ENTRY_BYTES {
                return Err(ScrubError::BadArchive("an entry is too large to scan".into()));
            }
            let mut content = Vec::new();
            entry.take(MAX_ENTRY_BYTES + 1).read_to_end(&mut content).map_err(|error| ScrubError::BadArchive(error.to_string()))?;
            self.refuse_if_secret(&String::from_utf8_lossy(&content))?;
        }
        Ok(())
    }
}

/// Replace each match of `pattern` that `valid` accepts. Returns the text
/// and how many were replaced.
fn replace_valid(pattern: &Option<Regex>, text: &str, label: &str, valid: impl Fn(&str) -> bool) -> Result<(String, usize), ScrubError> {
    let Some(pattern) = pattern else { return Err(ScrubError::Unscrubbed(format!("{label} detector unavailable"))) };
    let mut count = 0;
    let replaced = pattern.replace_all(text, |captures: &regex::Captures<'_>| {
        let found = &captures[0];
        if valid(found) {
            count += 1;
            label.to_owned()
        } else {
            found.to_owned()
        }
    });
    Ok((replaced.into_owned(), count))
}

/// A US SSN the SSA could have issued: area not 000, 666 or 9xx, group not
/// 00, serial not 0000.
pub fn valid_ssn(value: &str) -> bool {
    let parts: Vec<&str> = value.split('-').collect();
    let [area, group, serial] = parts.as_slice() else { return false };
    *area != "000" && *area != "666" && !area.starts_with('9') && *group != "00" && *serial != "0000"
}

/// A 13 to 19 digit number (spaces and dashes allowed) that passes Luhn.
pub fn luhn(value: &str) -> bool {
    let digits: Vec<u32> = value.chars().filter_map(|c| c.to_digit(10)).collect();
    if !(13..=19).contains(&digits.len()) || digits.iter().all(|digit| *digit == digits[0]) {
        return false;
    }
    let sum: u32 = digits
        .iter()
        .rev()
        .enumerate()
        .map(|(index, digit)| if index % 2 == 1 { let doubled = digit * 2; if doubled > 9 { doubled - 9 } else { doubled } } else { *digit })
        .sum();
    sum % 10 == 0
}

/// Shannon entropy in bits per character.
pub fn shannon_entropy(value: &str) -> f64 {
    let mut counts: BTreeMap<char, usize> = BTreeMap::new();
    for c in value.chars() {
        *counts.entry(c).or_default() += 1;
    }
    let len = value.chars().count() as f64;
    counts.values().map(|count| { let p = *count as f64 / len; -p * p.log2() }).sum()
}

/// A long token that looks random: letters of both cases and digits, not
/// plain hex (commit SHAs and digests), entropy at the limit or above.
pub fn high_entropy(token: &str) -> bool {
    token.len() >= ENTROPY_MIN_LEN
        && !token.bytes().all(|b| b.is_ascii_hexdigit())
        && token.bytes().any(|b| b.is_ascii_uppercase())
        && token.bytes().any(|b| b.is_ascii_lowercase())
        && token.bytes().any(|b| b.is_ascii_digit())
        && shannon_entropy(token) >= ENTROPY_LIMIT
}

#[cfg(test)]
#[path = "evidence_scrub_tests.rs"]
mod tests;
