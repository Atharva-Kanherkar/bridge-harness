use chrono::Utc;
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};

use crate::{
    delegation::{TestStatus, WorkerResult, WorkerResultStatus},
    BridgeError,
};

pub const MAX_AUTOMATIC_ATTEMPTS_PER_OBJECTIVE: i64 = 1;

pub const RECOVERY_CORRECTION: &str = "recovery.correction";
pub const RECOVERY_REPAIR: &str = "recovery.repair";
pub const RECOVERY_TASK_RETRY: &str = "recovery.task_retry";

const TRANSIENT_SIGNALS: &[&str] = &[
    "timeout",
    "timed out",
    "etimedout",
    "connection reset",
    "econnreset",
    "connection refused",
    "econnrefused",
    "socket hang up",
    "stream error",
    "rate limit",
    "rate-limited",
    "429",
    "502",
    "503",
    "504",
    "temporarily",
    "temporary failure",
    "try again later",
    "overloaded",
    "at capacity",
    "quota",
    "usage limit",
    "enotfound",
    "ehostunreach",
    "network error",
    "fetch failed",
];

const QUOTA_SIGNALS: &[&str] = &[
    "rate limit",
    "rate-limited",
    "429",
    "overloaded",
    "at capacity",
    "quota",
    "usage limit",
];

pub fn is_quota_signal(signal: &str) -> bool {
    QUOTA_SIGNALS.contains(&signal)
}

pub fn quota_signal_in(haystack: &str) -> Option<&'static str> {
    QUOTA_SIGNALS
        .iter()
        .find(|signal| haystack.contains(**signal))
        .copied()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FailureClass {
    ProtocolInvalid,
    Stalled,
    ProviderLimit { signal: String },
    Transient { signal: String },
    Permanent { reason: String },
}

impl FailureClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ProtocolInvalid => "protocol_invalid",
            Self::Stalled => "stalled",
            Self::ProviderLimit { .. } => "provider_limit",
            Self::Transient { .. } => "transient",
            Self::Permanent { .. } => "permanent",
        }
    }

    pub fn cause(&self) -> String {
        match self {
            Self::ProtocolInvalid => {
                "the worker's result could not be read as a result".to_owned()
            }
            Self::Stalled => "the worker stopped responding and was stopped".to_owned(),
            Self::ProviderLimit { signal } => {
                format!("the provider reached its usage or rate limit ({signal})")
            }
            Self::Transient { signal } => format!("a transient failure ({signal})"),
            Self::Permanent { reason } => reason.clone(),
        }
    }
}

pub fn classify(result: &WorkerResult) -> FailureClass {
    if result.status == WorkerResultStatus::ProtocolInvalid {
        return FailureClass::ProtocolInvalid;
    }
    if let Some(failed) = result
        .tests
        .iter()
        .find(|test| test.status == TestStatus::Failed)
    {
        return FailureClass::Permanent {
            reason: format!("a check the worker ran failed: {}", failed.command),
        };
    }
    let haystack = [result.summary.as_str()]
        .into_iter()
        .chain(result.risks.iter().map(String::as_str))
        .chain(result.remaining_work.iter().map(String::as_str))
        .collect::<Vec<_>>()
        .join("\n")
        .to_ascii_lowercase();
    if let Some(signal) = QUOTA_SIGNALS
        .iter()
        .find(|signal| haystack.contains(**signal))
    {
        return FailureClass::ProviderLimit {
            signal: (*signal).to_owned(),
        };
    }
    if let Some(signal) = TRANSIENT_SIGNALS
        .iter()
        .find(|signal| haystack.contains(**signal))
    {
        return FailureClass::Transient {
            signal: (*signal).to_owned(),
        };
    }
    FailureClass::Permanent {
        reason: "no transient cause was identified in the worker's own report".to_owned(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RetryDecision {
    Retry { signal: String },
    Decline { reason: String },
}

impl RetryDecision {
    pub fn is_retry(&self) -> bool {
        matches!(self, Self::Retry { .. })
    }
}

pub fn decide(
    result: &WorkerResult,
    retry_count: i64,
    has_hot_process: bool,
    attempts_spent: i64,
) -> RetryDecision {
    if !matches!(
        result.status,
        WorkerResultStatus::Failed | WorkerResultStatus::ProtocolInvalid
    ) {
        return RetryDecision::Decline {
            reason: format!("{} is not a failure", result.status.as_str()),
        };
    }
    decide_with_class(classify(result), retry_count, has_hot_process, attempts_spent)
}

pub fn decide_with_class(
    class: FailureClass,
    retry_count: i64,
    has_hot_process: bool,
    attempts_spent: i64,
) -> RetryDecision {
    let (signal, is_provider_limit) = match &class {
        FailureClass::Stalled => {
            return RetryDecision::Decline {
                reason: "the worker stopped responding and was stopped; the same objective on the same process has nothing new to offer".to_owned(),
            }
        }
        FailureClass::ProtocolInvalid => {
            return RetryDecision::Decline {
                reason: "a formatting failure is not a task failure, and retrying it would repeat it".to_owned(),
            }
        }
        FailureClass::Permanent { reason } => {
            return RetryDecision::Decline {
                reason: format!("permanent: {reason}"),
            }
        }
        FailureClass::ProviderLimit { signal } => (signal.clone(), true),
        FailureClass::Transient { signal } => (signal.clone(), false),
    };
    if retry_count > 0 {
        return RetryDecision::Decline {
            reason: "this worker has already been retried once".to_owned(),
        };
    }
    if attempts_spent >= MAX_AUTOMATIC_ATTEMPTS_PER_OBJECTIVE {
        return RetryDecision::Decline {
            reason: format!(
                "this objective has already used its {MAX_AUTOMATIC_ATTEMPTS_PER_OBJECTIVE} automatic attempt"
            ),
        };
    }
    if !has_hot_process {
        return RetryDecision::Decline {
            reason: "the worker's process is gone, so a retry would be a new worker".to_owned(),
        };
    }
    if is_provider_limit {
        return RetryDecision::Decline {
            reason: format!(
                "provider quota exhausted (signal: {signal}); retrying the same harness immediately would repeat the failure"
            ),
        };
    }
    RetryDecision::Retry { signal }
}

pub fn objective_key(parent_session_id: &str, role: &str, objective: &str) -> String {
    let digest = Sha256::digest(
        format!(
            "{parent_session_id}\u{1f}{role}\u{1f}{}",
            objective.trim().to_ascii_lowercase()
        )
        .as_bytes(),
    );
    format!("{digest:x}")[..32].to_owned()
}

pub fn attempts_spent(db: &Connection, objective_key: &str) -> Result<i64, BridgeError> {
    Ok(db
        .query_row(
            "SELECT attempts FROM worker_retry_budget WHERE objective_key=?1",
            params![objective_key],
            |row| row.get(0),
        )
        .unwrap_or(0))
}

pub fn consume_attempt(
    db: &Connection,
    objective_key: &str,
    parent_session_id: &str,
    signal: &str,
) -> Result<i64, BridgeError> {
    db.execute(
        "INSERT INTO worker_retry_budget(objective_key,parent_session_id,attempts,last_signal,updated_at)
         VALUES(?1,?2,1,?3,?4)
         ON CONFLICT(objective_key) DO UPDATE SET
            attempts=attempts+1,
            last_signal=excluded.last_signal,
            updated_at=excluded.updated_at",
        params![objective_key, parent_session_id, signal, Utc::now().to_rfc3339()],
    )?;
    attempts_spent(db, objective_key)
}

pub fn record_recovery_turn(
    db: &Connection,
    session_id: &str,
    kind: &str,
    detail: &str,
) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO recovery_turns(session_id,kind,detail,created_at) VALUES(?1,?2,?3,?4)",
        params![session_id, kind, detail, Utc::now().to_rfc3339()],
    )?;
    crate::store::event(db, "recovery", kind, session_id, detail)?;
    Ok(())
}

pub fn recovery_turn_counts(
    db: &Connection,
    session_id: &str,
) -> Result<Vec<(String, i64)>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT kind,COUNT(*) FROM recovery_turns WHERE session_id=?1 GROUP BY kind ORDER BY kind",
    )?;
    let rows = statement
        .query_map(params![session_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::delegation::{SuggestedNextAction, WorkerTestResult, SCHEMA_VERSION};

    fn failure(summary: &str) -> WorkerResult {
        WorkerResult {
            schema_version: SCHEMA_VERSION,
            status: WorkerResultStatus::Failed,
            summary: summary.into(),
            files_changed: Vec::new(),
            tests: Vec::new(),
            decisions: Vec::new(),
            risks: Vec::new(),
            remaining_work: Vec::new(),
            suggested_next_action: SuggestedNextAction::FollowUp,
            suggested_role: None,
            suggested_task: None,
        }
    }

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE worker_retry_budget (
                objective_key TEXT PRIMARY KEY,
                parent_session_id TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                last_signal TEXT,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE recovery_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                detail TEXT,
                created_at TEXT NOT NULL
            );
            CREATE TABLE events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source TEXT NOT NULL,
                kind TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                body TEXT NOT NULL,
                created_at TEXT NOT NULL
            );",
        )
        .unwrap();
        db
    }

    #[test]
    fn quota_signals_are_told_apart_from_generic_transients() {
        let result = failure("Request failed: 429 rate limit exceeded, please retry later");
        assert_eq!(
            classify(&result),
            FailureClass::ProviderLimit { signal: "rate limit".into() }
        );
        assert_eq!(classify(&result).as_str(), "provider_limit");
        assert!(classify(&result).cause().contains("usage or rate limit"));
        assert!(
            matches!(decide(&result, 0, true, 0), RetryDecision::Decline { .. }),
            "a provider limit must not retry the same exhausted harness in place"
        );
        assert!(is_quota_signal("rate limit"));
        assert!(is_quota_signal("429"));
        assert!(is_quota_signal("quota"));
        assert!(
            !is_quota_signal("connection reset"),
            "a network hiccup is not an account-quota problem"
        );
        assert!(!is_quota_signal("timeout"));
    }

    #[test]
    fn a_quota_phrase_wins_even_when_a_generic_phrase_appears_earlier() {
        let result = failure("Request failed: usage limit exceeded, please try again later");
        let FailureClass::ProviderLimit { signal } = classify(&result) else {
            panic!("a quota message must classify as a provider limit");
        };
        assert!(is_quota_signal(&signal), "{signal}");
    }

    #[test]
    fn a_transient_cause_is_retried_once_and_names_what_changed() {
        let result = failure("Connection reset by peer while streaming from the provider");
        assert_eq!(
            classify(&result),
            FailureClass::Transient {
                signal: "connection reset".into()
            }
        );
        let decision = decide(&result, 0, true, 0);
        assert_eq!(
            decision,
            RetryDecision::Retry {
                signal: "connection reset".into()
            },
            "the retry has to name the condition expected to have moved"
        );
        assert_eq!(
            decide(&result, 0, true, 1),
            RetryDecision::Decline {
                reason: "this objective has already used its 1 automatic attempt".into()
            }
        );
        assert!(!decide(&result, 1, true, 0).is_retry(), "already retried");
    }

    #[test]
    fn a_failed_check_is_permanent_however_the_prose_reads() {
        let mut result = failure("The suite timed out on one case and another assertion failed");
        result.tests = vec![WorkerTestResult {
            command: "cargo test auth".into(),
            status: TestStatus::Failed,
            detail: None,
        }];
        assert_eq!(
            classify(&result),
            FailureClass::Permanent {
                reason: "a check the worker ran failed: cargo test auth".into()
            }
        );
        assert!(!decide(&result, 0, true, 0).is_retry());
    }

    #[test]
    fn an_unexplained_failure_is_permanent_rather_than_hopeful() {
        let result = failure("Could not complete the objective");
        assert!(matches!(classify(&result), FailureClass::Permanent { .. }));
        let RetryDecision::Decline { reason } = decide(&result, 0, true, 0) else {
            panic!("an unexplained failure must not be retried");
        };
        assert!(reason.contains("permanent"), "{reason}");
        assert!(reason.contains("no transient cause"), "{reason}");
    }

    #[test]
    fn a_formatting_failure_never_buys_a_turn() {
        let mut result = failure("the worker's result could not be read");
        result.status = WorkerResultStatus::ProtocolInvalid;
        assert_eq!(classify(&result), FailureClass::ProtocolInvalid);
        let RetryDecision::Decline { reason } = decide(&result, 0, true, 0) else {
            panic!("a formatting failure must not be retried");
        };
        assert!(reason.contains("not a task failure"), "{reason}");
    }

    #[test]
    fn a_success_is_not_a_retry_candidate() {
        for status in [
            WorkerResultStatus::Completed,
            WorkerResultStatus::Cancelled,
            WorkerResultStatus::Blocked,
            WorkerResultStatus::NeedsDelegation,
        ] {
            let mut result = failure("whatever");
            result.status = status;
            assert!(!decide(&result, 0, true, 0).is_retry(), "{status:?}");
        }
    }

    #[test]
    fn a_cold_worker_is_a_decision_not_an_automatic_respawn() {
        let result = failure("request timed out talking to the provider");
        assert!(decide(&result, 0, true, 0).is_retry());
        let RetryDecision::Decline { reason } = decide(&result, 0, false, 0) else {
            panic!("a dead process must not be respawned automatically");
        };
        assert!(reason.contains("new worker"), "{reason}");
    }

    #[test]
    fn the_budget_is_per_objective_not_per_worker() {
        let db = db();
        let key = objective_key("parent", "implementation", "Add refresh-token rotation");
        assert_eq!(
            key,
            objective_key("parent", "implementation", "  add REFRESH-token rotation  ")
        );
        assert_ne!(key, objective_key("parent", "verification", "Add refresh-token rotation"));
        assert_ne!(key, objective_key("other", "implementation", "Add refresh-token rotation"));

        assert_eq!(attempts_spent(&db, &key).unwrap(), 0);
        assert_eq!(consume_attempt(&db, &key, "parent", "timeout").unwrap(), 1);
        assert_eq!(attempts_spent(&db, &key).unwrap(), 1);
        let result = failure("connection reset by peer");
        assert!(!decide(&result, 0, true, attempts_spent(&db, &key).unwrap()).is_retry());
        assert_eq!(
            db.query_row(
                "SELECT last_signal FROM worker_retry_budget WHERE objective_key=?1",
                params![key],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "timeout",
            "the condition claimed to have changed is recorded, not taken on trust"
        );
    }

    #[test]
    fn recovery_turns_are_counted_apart_from_each_other() {
        let db = db();
        record_recovery_turn(&db, "chat", RECOVERY_CORRECTION, "bad role").unwrap();
        record_recovery_turn(&db, "chat", RECOVERY_CORRECTION, "bad role again").unwrap();
        record_recovery_turn(&db, "chat", RECOVERY_REPAIR, "missing fence").unwrap();
        record_recovery_turn(&db, "worker", RECOVERY_TASK_RETRY, "timeout").unwrap();

        assert_eq!(
            recovery_turn_counts(&db, "chat").unwrap(),
            vec![
                (RECOVERY_CORRECTION.to_owned(), 2),
                (RECOVERY_REPAIR.to_owned(), 1)
            ],
            "a correction and a repair are different bills"
        );
        assert_eq!(
            recovery_turn_counts(&db, "worker").unwrap(),
            vec![(RECOVERY_TASK_RETRY.to_owned(), 1)]
        );

        let visible: Vec<(String, String)> = {
            let mut statement = db
                .prepare("SELECT kind,entity_id FROM events WHERE source='recovery' ORDER BY id")
                .unwrap();
            let rows = statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            rows
        };
        assert_eq!(
            visible,
            vec![
                (RECOVERY_CORRECTION.to_owned(), "chat".to_owned()),
                (RECOVERY_CORRECTION.to_owned(), "chat".to_owned()),
                (RECOVERY_REPAIR.to_owned(), "chat".to_owned()),
                (RECOVERY_TASK_RETRY.to_owned(), "worker".to_owned()),
            ]
        );
    }
}
