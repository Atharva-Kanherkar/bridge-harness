//! A small store of short-lived, single-use approvals issued by the host.
//!
//! The host records what a person agreed to (the payload) under a random id and
//! hands back only the id. Spending it removes the entry *before* anything is
//! checked, so a used, expired or foreign id can never be replayed, and the
//! caller acts on the stored payload rather than on anything the client resends.

use std::collections::HashMap;
use std::sync::Mutex;
use uuid::Uuid;

/// How long an approval stays valid, in seconds.
pub const APPROVAL_TTL_SECONDS: i64 = 120;
/// How many live approvals one store keeps. When full, the entry closest to
/// expiring is dropped to make room.
pub const APPROVAL_CAPACITY: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalRefusal {
    Unknown,
    Expired,
    WrongSubject,
}

struct Entry<T> {
    subject: String,
    expires_at: i64,
    payload: T,
}

pub struct ApprovalStore<T> {
    entries: Mutex<HashMap<String, Entry<T>>>,
    capacity: usize,
    ttl_seconds: i64,
}

impl<T> Default for ApprovalStore<T> {
    fn default() -> Self {
        Self::new(APPROVAL_CAPACITY, APPROVAL_TTL_SECONDS)
    }
}

impl<T> ApprovalStore<T> {
    pub fn new(capacity: usize, ttl_seconds: i64) -> Self {
        Self { entries: Mutex::new(HashMap::new()), capacity: capacity.max(1), ttl_seconds }
    }

    /// Record `payload` for `subject` and return its id and expiry (unix seconds).
    pub fn issue(&self, subject: &str, payload: T) -> (String, i64) {
        self.issue_at(subject, payload, chrono::Utc::now().timestamp())
    }

    /// Spend an approval: it is gone after this call whatever the answer.
    pub fn consume(&self, id: &str, subject: &str) -> Result<T, ApprovalRefusal> {
        self.consume_at(id, subject, chrono::Utc::now().timestamp())
    }

    /// [`Self::issue`] at a given time, so a test can issue an approval that has already expired.
    pub(crate) fn issue_at(&self, subject: &str, payload: T, now: i64) -> (String, i64) {
        let mut entries = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        entries.retain(|_, entry| entry.expires_at > now);
        while entries.len() >= self.capacity {
            let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            entries.remove(&oldest);
        }
        let id = Uuid::new_v4().to_string();
        let expires_at = now + self.ttl_seconds;
        entries.insert(id.clone(), Entry { subject: subject.to_owned(), expires_at, payload });
        (id, expires_at)
    }

    fn consume_at(&self, id: &str, subject: &str, now: i64) -> Result<T, ApprovalRefusal> {
        let entry = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(id)
            .ok_or(ApprovalRefusal::Unknown)?;
        if entry.expires_at <= now {
            return Err(ApprovalRefusal::Expired);
        }
        if entry.subject != subject {
            return Err(ApprovalRefusal::WrongSubject);
        }
        Ok(entry.payload)
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_issued_approval_is_spent_once_by_its_own_subject() {
        let store = ApprovalStore::default();
        let (id, expires_at) = store.issue_at("s", 7, 1_000);
        assert_eq!(expires_at, 1_000 + APPROVAL_TTL_SECONDS);
        assert_eq!(store.consume_at(&id, "s", 1_001), Ok(7));
        assert_eq!(store.consume_at(&id, "s", 1_002), Err(ApprovalRefusal::Unknown), "used twice");
    }

    #[test]
    fn an_expired_approval_is_refused_and_still_removed() {
        let store = ApprovalStore::default();
        let (id, expires_at) = store.issue_at("s", (), 1_000);
        assert_eq!(store.consume_at(&id, "s", expires_at), Err(ApprovalRefusal::Expired));
        assert_eq!(store.consume_at(&id, "s", 1_001), Err(ApprovalRefusal::Unknown));
    }

    #[test]
    fn another_subjects_approval_is_refused_and_burned() {
        let store = ApprovalStore::default();
        let (id, _) = store.issue_at("s", (), 1_000);
        assert_eq!(store.consume_at(&id, "other", 1_001), Err(ApprovalRefusal::WrongSubject));
        assert_eq!(store.consume_at(&id, "s", 1_001), Err(ApprovalRefusal::Unknown));
        assert_eq!(store.consume("missing", "s"), Err(ApprovalRefusal::Unknown));
    }

    #[test]
    fn a_full_store_sweeps_expired_entries_then_drops_the_oldest() {
        let store = ApprovalStore::new(2, 10);
        let (stale, _) = store.issue_at("s", 1, 0);
        let (first, _) = store.issue_at("s", 2, 5);
        // `stale` expired at 10: the sweep removes it, leaving room.
        let (second, _) = store.issue_at("s", 3, 11);
        assert_eq!(store.len(), 2);
        assert_eq!(store.consume_at(&stale, "s", 12), Err(ApprovalRefusal::Unknown));
        let (third, _) = store.issue_at("s", 4, 12);
        assert_eq!(store.len(), 2);
        assert_eq!(store.consume_at(&first, "s", 13), Err(ApprovalRefusal::Unknown), "the oldest made room");
        assert_eq!(store.consume_at(&second, "s", 13), Ok(3));
        assert_eq!(store.consume_at(&third, "s", 13), Ok(4));
    }
}
