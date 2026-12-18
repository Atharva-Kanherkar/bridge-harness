use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use bridge_protocol::messages::{ReviewSeverity, ReviewSide};

use super::store::JobRow;

#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    pub fn sleep(&self, duration: Duration) -> bool {
        let step = Duration::from_millis(20);
        let mut left = duration;
        while !left.is_zero() {
            if self.is_cancelled() {
                return true;
            }
            let nap = left.min(step);
            std::thread::sleep(nap);
            left -= nap;
        }
        self.is_cancelled()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepError {
    Transient(String),
    Harness(String),
    Fatal(String),
    RateLimited(String, Duration),
    Cancelled,
}

impl StepError {
    pub fn fatal_logged(plain: impl Into<String>, detail: impl std::fmt::Display) -> StepError {
        let plain = plain.into();
        eprintln!("[reviews] {plain} ({detail})");
        StepError::Fatal(plain)
    }

    pub fn transient_logged(plain: impl Into<String>, detail: impl std::fmt::Display) -> StepError {
        let plain = plain.into();
        eprintln!("[reviews] {plain} ({detail})");
        StepError::Transient(plain)
    }

    pub fn message(&self) -> String {
        match self {
            StepError::Transient(message)
            | StepError::Harness(message)
            | StepError::Fatal(message)
            | StepError::RateLimited(message, _) => message.clone(),
            StepError::Cancelled => "The review was cancelled".into(),
        }
    }
}

pub struct Guard(std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>);

impl Guard {
    pub fn new(cleanup: impl FnOnce() + Send + 'static) -> Self {
        Self(std::sync::Mutex::new(Some(Box::new(cleanup))))
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        let cleanup = self.0.get_mut().unwrap_or_else(|poisoned| poisoned.into_inner()).take();
        if let Some(cleanup) = cleanup {
            cleanup();
        }
    }
}

impl std::fmt::Debug for Guard {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Guard")
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Incremental {
    #[default]
    Full,
    Since(String),
    FellBack(String),
}

impl Incremental {
    pub fn summary_lead(&self, head: &str) -> Option<String> {
        let short = |sha: &str| sha.chars().take(12).collect::<String>();
        match self {
            Incremental::Full => None,
            Incremental::Since(from) => Some(format!("Re-review of {}..{}", short(from), short(head))),
            Incremental::FellBack(from) => Some(format!(
                "Full review: {} is no longer in this PR's history (force-pushed), so this reviews the whole change.",
                short(from)
            )),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Prepared {
    pub worktree: Option<PathBuf>,
    pub context: Option<PathBuf>,
    pub head_sha: String,
    pub incremental: Incremental,
    pub fixable: std::collections::HashSet<String>,
    pub guard: Option<Arc<Guard>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PassUsage {
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cost_microusd: u64,
    pub denied_requests: u32,
}

impl PassUsage {
    pub fn plus(self, other: PassUsage) -> PassUsage {
        PassUsage {
            tokens_in: self.tokens_in + other.tokens_in,
            tokens_out: self.tokens_out + other.tokens_out,
            cost_microusd: self.cost_microusd + other.cost_microusd,
            denied_requests: self.denied_requests + other.denied_requests,
        }
    }
}

#[derive(Debug, Default)]
pub struct UsageMeter(std::sync::Mutex<PassUsage>);

impl UsageMeter {
    pub fn add(&self, usage: PassUsage) {
        let mut total = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *total = total.plus(usage);
    }

    pub fn total(&self) -> PassUsage {
        *self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[derive(Debug, Clone, Copy)]
pub struct PassRequest<'a> {
    pub job: &'a JobRow,
    pub prepared: &'a Prepared,
    pub pass_id: &'a str,
    pub harness: &'a str,
    pub usage: &'a UsageMeter,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DraftFinding {
    pub path: String,
    pub line: u32,
    pub start_line: Option<u32>,
    pub side: ReviewSide,
    pub severity: ReviewSeverity,
    pub title: String,
    pub body: String,
    pub confidence: f64,
    pub fingerprint: String,
    pub outside_diff: bool,
    pub category: Option<String>,
    pub rule_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct PassOutcome {
    pub summary: String,
    pub findings: Vec<DraftFinding>,
    pub fixed: Vec<String>,
    pub session_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub cost_microusd: u64,
    pub denied_requests: u32,
    pub taste_rule_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PostedReview {
    pub review_id: String,
    pub url: String,
    pub commit_id: Option<String>,
    pub findings: Vec<PostedFinding>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostedFinding {
    pub finding_id: String,
    pub comment_id: Option<String>,
}

pub fn post_marker(publication_key: &str) -> String {
    format!("<!-- bridge-review:{publication_key} -->")
}

pub trait ReviewSteps: Send + Sync {
    fn prepare(&self, job: &JobRow, cancel: &CancelToken) -> Result<Prepared, StepError>;
    fn review(&self, request: PassRequest<'_>, cancel: &CancelToken) -> Result<PassOutcome, StepError>;
    fn find_posted(&self, job: &JobRow) -> Result<Option<PostedReview>, StepError>;
    fn post(&self, job: &JobRow, cancel: &CancelToken) -> Result<PostedReview, StepError>;
    fn cleanup(&self, job_id: &str);
    fn has_capacity(&self) -> bool {
        true
    }
    fn reap(&self) {}
    fn hand_off(&self, _session_id: &str, _text: &str) -> Result<(), String> {
        Err("This build cannot send reviews to a chat".into())
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct UnavailableSteps;

pub const UNAVAILABLE: &str = "This build cannot run PR reviews yet";

impl ReviewSteps for UnavailableSteps {
    fn prepare(&self, _job: &JobRow, _cancel: &CancelToken) -> Result<Prepared, StepError> {
        Err(StepError::Fatal(UNAVAILABLE.into()))
    }

    fn review(&self, _request: PassRequest<'_>, _cancel: &CancelToken) -> Result<PassOutcome, StepError> {
        Err(StepError::Fatal(UNAVAILABLE.into()))
    }

    fn find_posted(&self, _job: &JobRow) -> Result<Option<PostedReview>, StepError> {
        Ok(None)
    }

    fn post(&self, _job: &JobRow, _cancel: &CancelToken) -> Result<PostedReview, StepError> {
        Err(StepError::Fatal(UNAVAILABLE.into()))
    }

    fn cleanup(&self, _job_id: &str) {}
}
