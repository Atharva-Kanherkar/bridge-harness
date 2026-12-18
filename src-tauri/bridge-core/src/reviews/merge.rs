use std::collections::HashSet;

use super::contract::severity_rank;
use super::steps::DraftFinding;

pub const MAX_LINE_GAP: u32 = 6;
pub const MIN_TITLE_OVERLAP: f64 = 0.5;
pub const MIN_CODE_OVERLAP: f64 = 0.25;
pub const MIN_TEXT_OVERLAP: f64 = 0.3;
const CONFIDENCE_GAP: f64 = 0.2;

const STOPWORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "for", "from", "if", "in", "is", "it", "its", "of", "on", "or",
    "the", "this", "to", "when", "with",
];

#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub id: String,
    pub pass_id: String,
    pub finding: DraftFinding,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Merge {
    pub keep: String,
    pub drop: String,
    pub severity: bridge_protocol::messages::ReviewSeverity,
    pub confidence: f64,
    pub pass_ids: [String; 2],
}

pub fn merges(entries: &[Entry]) -> Vec<Merge> {
    let mut candidates = Vec::new();
    for (left_index, left) in entries.iter().enumerate() {
        for (right_index, right) in entries.iter().enumerate().skip(left_index + 1) {
            if left.pass_id == right.pass_id || left.finding.path != right.finding.path || left.finding.side != right.finding.side {
                continue;
            }
            let gap = line_gap(&left.finding, &right.finding);
            if gap > MAX_LINE_GAP {
                continue;
            }
            let same_fingerprint = left.finding.fingerprint == right.finding.fingerprint;
            let similarity = Similarity::of(&left.finding, &right.finding);
            if same_fingerprint || similarity.matches() {
                candidates.push((same_fingerprint, similarity.best(), gap, left_index, right_index));
            }
        }
    }
    candidates.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then(b.1.total_cmp(&a.1))
            .then(a.2.cmp(&b.2))
            .then((a.3, a.4).cmp(&(b.3, b.4)))
    });
    let mut used = HashSet::new();
    let mut merges = Vec::new();
    for (_, _, _, left_index, right_index) in candidates {
        if used.contains(&left_index) || used.contains(&right_index) {
            continue;
        }
        used.insert(left_index);
        used.insert(right_index);
        merges.push(merge(&entries[left_index], &entries[right_index]));
    }
    merges
}

fn merge(left: &Entry, right: &Entry) -> Merge {
    let (a, b) = (&left.finding, &right.finding);
    let left_body = if (a.confidence - b.confidence).abs() > CONFIDENCE_GAP {
        a.confidence > b.confidence
    } else {
        a.body.chars().count() >= b.body.chars().count()
    };
    let (keep, drop) = if left_body { (left, right) } else { (right, left) };
    let severity = if severity_rank(a.severity) <= severity_rank(b.severity) { a.severity } else { b.severity };
    Merge {
        keep: keep.id.clone(),
        drop: drop.id.clone(),
        severity,
        confidence: a.confidence.max(b.confidence),
        pass_ids: [keep.pass_id.clone(), drop.pass_id.clone()],
    }
}

fn line_gap(a: &DraftFinding, b: &DraftFinding) -> u32 {
    let (a_start, a_end) = range(a);
    let (b_start, b_end) = range(b);
    if a_end < b_start {
        b_start - a_end
    } else if b_end < a_start {
        a_start - b_end
    } else {
        0
    }
}

fn range(finding: &DraftFinding) -> (u32, u32) {
    let start = finding.start_line.unwrap_or(finding.line);
    (start.min(finding.line), start.max(finding.line))
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Similarity {
    pub title: f64,
    pub code: f64,
    pub text: f64,
}

impl Similarity {
    pub fn of(a: &DraftFinding, b: &DraftFinding) -> Self {
        let all = |finding: &DraftFinding| format!("{}\n{}", finding.title, finding.body);
        Self {
            title: title_overlap(&a.title, &b.title),
            code: jaccard(&quoted(&all(a)), &quoted(&all(b))),
            text: jaccard(&words(&all(a)), &words(&all(b))),
        }
    }

    pub fn matches(&self) -> bool {
        self.title >= MIN_TITLE_OVERLAP || self.code >= MIN_CODE_OVERLAP || self.text >= MIN_TEXT_OVERLAP
    }

    fn best(&self) -> f64 {
        self.title.max(self.code).max(self.text)
    }
}

pub fn title_overlap(a: &str, b: &str) -> f64 {
    jaccard(&words(a), &words(b))
}

pub fn code_overlap(a: &str, b: &str) -> f64 {
    jaccard(&quoted(a), &quoted(b))
}

fn jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let shared = a.intersection(b).count();
    let union = a.union(b).count();
    shared as f64 / union as f64
}

fn quoted(text: &str) -> HashSet<String> {
    text.split('`')
        .skip(1)
        .step_by(2)
        .map(|span| span.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_lowercase())
        .filter(|span| !span.is_empty())
        .collect()
}

fn words(title: &str) -> HashSet<String> {
    title
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .map(str::to_lowercase)
        .filter(|word| !word.is_empty() && !STOPWORDS.contains(&word.as_str()))
        .collect()
}

#[cfg(test)]
#[path = "merge_tests.rs"]
mod tests;
