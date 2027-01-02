//! `state/get_app_state_delta`: the app state as a change since a revision
//! the client already holds.
//!
//! Every `state-changed` makes a client read the app state again, and while
//! chats run that is many times a minute. Read whole, each read carried every
//! session the app can list (tens of megabytes on a long history) through the
//! daemon, the desktop shell and the webview, which parsed it into fresh
//! objects only to find almost nothing had changed. Here the host remembers a
//! fingerprint per session for its last few revisions and answers with the
//! sessions that changed, the ids that went away, and the small lists that
//! changed, so a read costs what changed rather than what exists.
//!
//! The host still builds the whole document on each read: correctness never
//! depends on which writes remembered to report a change.
//!
//! A client may read a window of the document instead
//! ([`crate::app_state_window`]). Each window limit keeps its own revisions,
//! so a phone's reads never push the desktop's revisions out, nor the reverse.

use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::app_state_window::AppStateWindow;
use crate::model::{BridgeEvent, BridgeState, Project, Session, Workspace};
use crate::BridgeError;

/// Revisions a client may read a change against. One per window that reads
/// in between two changes is plenty; an older revision gets the whole
/// document, which is always correct.
const KEPT_REVISIONS: usize = 8;

/// Window limits whose revisions are kept besides the whole document's. A
/// client that grows its window starts a new series; the least recently read
/// one is forgotten.
const KEPT_WINDOWS: usize = 4;

/// The app state, whole or as a change. Mirrored on the wire by
/// `bridge_protocol::messages::AppStateDelta`, which documents how a client
/// applies it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStateDelta {
    pub revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub full: Option<BridgeState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<Project>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspaces: Option<Vec<Workspace>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<BridgeEvent>>,
    pub sessions: Vec<Session>,
    pub removed_session_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<AppStateWindow>,
}

/// What one revision held: each session's id and a hash of its wire form, in
/// order, and a hash of each small list.
#[derive(Debug, PartialEq, Eq)]
struct Fingerprint {
    sessions: Vec<(String, u64)>,
    projects: u64,
    workspaces: u64,
    events: u64,
    window: Option<u64>,
}

fn hash_of(value: &impl Serialize) -> Result<u64, BridgeError> {
    let bytes = serde_json::to_vec(value)
        .map_err(|error| BridgeError::Invalid(format!("app state does not serialize: {error}")))?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    Ok(hasher.finish())
}

impl Fingerprint {
    fn of(state: &BridgeState, window: Option<&AppStateWindow>) -> Result<Self, BridgeError> {
        Ok(Self {
            sessions: state
                .sessions
                .iter()
                .map(|session| Ok((session.id.clone(), hash_of(session)?)))
                .collect::<Result<_, BridgeError>>()?,
            projects: hash_of(&state.projects)?,
            workspaces: hash_of(&state.workspaces)?,
            events: hash_of(&state.events)?,
            window: window.map(hash_of).transpose()?,
        })
    }
}

#[derive(Default)]
struct Series {
    recent: VecDeque<(String, Arc<Fingerprint>)>,
}

#[derive(Default)]
struct Revisions {
    /// Shared by every series, so a revision names one series only.
    next: u64,
    whole: Series,
    /// By window limit, the most recently read last.
    windows: Vec<(u32, Series)>,
}

impl Revisions {
    fn series(&mut self, limit: Option<u32>) -> &mut Series {
        let Some(limit) = limit else {
            return &mut self.whole;
        };
        let series = match self.windows.iter().position(|(kept, _)| *kept == limit) {
            Some(at) => self.windows.remove(at).1,
            None => Series::default(),
        };
        self.windows.push((limit, series));
        if self.windows.len() > KEPT_WINDOWS {
            self.windows.remove(0);
        }
        &mut self.windows.last_mut().expect("just pushed").1
    }
}

/// The last [`KEPT_REVISIONS`] app state revisions this host handed out.
pub struct AppStateRevisions {
    /// Differs on every start, so a revision from before a restart is never
    /// mistaken for one of this run's.
    boot: String,
    revisions: Mutex<Revisions>,
}

impl Default for AppStateRevisions {
    fn default() -> Self {
        let id = uuid::Uuid::new_v4().simple().to_string();
        Self { boot: id[..12].to_owned(), revisions: Mutex::default() }
    }
}

impl AppStateRevisions {
    /// Answer a read of `state` by a client that holds `since`.
    pub fn answer(&self, state: BridgeState, since: Option<&str>) -> Result<AppStateDelta, BridgeError> {
        self.answer_in(state, None, since)
    }

    /// Answer a read of a window of the document: `state` as
    /// [`crate::app_state_window::window`] cut it, with what it left out.
    pub fn answer_window(
        &self,
        state: BridgeState,
        window: AppStateWindow,
        since: Option<&str>,
    ) -> Result<AppStateDelta, BridgeError> {
        self.answer_in(state, Some(window), since)
    }

    fn answer_in(
        &self,
        state: BridgeState,
        window: Option<AppStateWindow>,
        since: Option<&str>,
    ) -> Result<AppStateDelta, BridgeError> {
        let fingerprint = Fingerprint::of(&state, window.as_ref())?;
        let (revision, current, base) = {
            let mut revisions = self.revisions.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let next = revisions.next + 1;
            let series = revisions.series(window.as_ref().map(|window| window.settled_limit));
            let (revision, current, minted) = match series.recent.back() {
                // Nothing changed since the newest revision: same name, so a
                // client already holding it gets an empty change.
                Some((revision, newest)) if **newest == fingerprint => (revision.clone(), newest.clone(), false),
                _ => {
                    let revision = format!("{}-{next}", self.boot);
                    let current = Arc::new(fingerprint);
                    series.recent.push_back((revision.clone(), current.clone()));
                    while series.recent.len() > KEPT_REVISIONS {
                        series.recent.pop_front();
                    }
                    (revision, current, true)
                }
            };
            let base = since.and_then(|since| {
                series.recent.iter().find(|(revision, _)| revision == since).map(|(_, base)| base.clone())
            });
            if minted {
                revisions.next = next;
            }
            (revision, current, base)
        };
        let Some(base) = base else {
            return Ok(full(revision, state, window));
        };
        Ok(change(revision, since.map(str::to_owned), &base, &current, state, window)
            .unwrap_or_else(|(revision, state, window)| full(revision, state, window)))
    }
}

fn full(revision: String, state: BridgeState, window: Option<AppStateWindow>) -> AppStateDelta {
    AppStateDelta {
        revision,
        since: None,
        full: Some(state),
        projects: None,
        workspaces: None,
        events: None,
        sessions: Vec::new(),
        removed_session_ids: Vec::new(),
        window,
    }
}

/// The change from `base` to `state`, or `state` back when applying a change
/// would not reproduce its session order.
fn change(
    revision: String,
    since: Option<String>,
    base: &Fingerprint,
    current: &Fingerprint,
    state: BridgeState,
    window: Option<AppStateWindow>,
) -> Result<AppStateDelta, (String, BridgeState, Option<AppStateWindow>)> {
    let current_ids: HashSet<&str> = current.sessions.iter().map(|(id, _)| id.as_str()).collect();
    let base_hashes: HashMap<&str, u64> = base.sessions.iter().map(|(id, hash)| (id.as_str(), *hash)).collect();
    // A client keeps the sessions it had, in their order, and appends new ones.
    let kept = base.sessions.iter().map(|(id, _)| id.as_str()).filter(|id| current_ids.contains(id));
    let appended = current.sessions.iter().map(|(id, _)| id.as_str()).filter(|id| !base_hashes.contains_key(id));
    if !kept.chain(appended).eq(current.sessions.iter().map(|(id, _)| id.as_str())) {
        return Err((revision, state, window));
    }
    let removed_session_ids = base
        .sessions
        .iter()
        .filter(|(id, _)| !current_ids.contains(id.as_str()))
        .map(|(id, _)| id.clone())
        .collect();
    let changed: HashSet<&str> = current
        .sessions
        .iter()
        .filter(|(id, hash)| base_hashes.get(id.as_str()) != Some(hash))
        .map(|(id, _)| id.as_str())
        .collect();
    let BridgeState { projects, workspaces, sessions, events } = state;
    let sessions = sessions.into_iter().filter(|session| changed.contains(session.id.as_str())).collect();
    Ok(AppStateDelta {
        revision,
        since,
        full: None,
        projects: (base.projects != current.projects).then_some(projects),
        workspaces: (base.workspaces != current.workspaces).then_some(workspaces),
        events: (base.events != current.events).then_some(events),
        sessions,
        removed_session_ids,
        window,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, title: &str) -> Session {
        let mut session: Session = serde_json::from_value(serde_json::json!({
            "id": id, "workspaceId": null, "harness": "claude", "label": "x", "status": "idle",
            "startedAt": "2026-12-11T00:00:00Z", "endedAt": null, "metricSource": "measured",
            "restorationMode": "native", "continuationFidelity": "native", "kind": "direct", "titleLadder": [],
        }))
        .expect("a minimal session deserializes");
        session.title = Some(title.into());
        session
    }

    fn state(sessions: Vec<Session>) -> BridgeState {
        BridgeState { projects: vec![], workspaces: vec![], sessions, events: vec![] }
    }

    /// What a client does with an answer: the wire contract's rule.
    fn apply(held: &BridgeState, delta: &AppStateDelta) -> BridgeState {
        if let Some(full) = &delta.full {
            return full.clone();
        }
        let changed: HashMap<&str, &Session> = delta.sessions.iter().map(|s| (s.id.as_str(), s)).collect();
        let removed: HashSet<&str> = delta.removed_session_ids.iter().map(String::as_str).collect();
        let held_ids: HashSet<&str> = held.sessions.iter().map(|s| s.id.as_str()).collect();
        let mut sessions: Vec<Session> = held
            .sessions
            .iter()
            .filter(|s| !removed.contains(s.id.as_str()))
            .map(|s| changed.get(s.id.as_str()).map_or_else(|| s.clone(), |c| (*c).clone()))
            .collect();
        sessions.extend(delta.sessions.iter().filter(|s| !held_ids.contains(s.id.as_str())).cloned());
        BridgeState {
            projects: delta.projects.clone().unwrap_or_else(|| held.projects.clone()),
            workspaces: delta.workspaces.clone().unwrap_or_else(|| held.workspaces.clone()),
            sessions,
            events: delta.events.clone().unwrap_or_else(|| held.events.clone()),
        }
    }

    fn json(state: &BridgeState) -> serde_json::Value {
        serde_json::to_value(state).unwrap()
    }

    #[test]
    fn a_first_read_is_whole() {
        let revisions = AppStateRevisions::default();
        let delta = revisions.answer(state(vec![session("a", "A")]), None).unwrap();
        assert!(delta.full.is_some());
        assert!(delta.since.is_none());
    }

    #[test]
    fn a_change_carries_only_changed_new_and_removed_sessions() {
        let revisions = AppStateRevisions::default();
        let before = state(vec![session("a", "A"), session("b", "B"), session("c", "C")]);
        let first = revisions.answer(before.clone(), None).unwrap();

        let after = state(vec![session("a", "A"), session("c", "C renamed"), session("d", "D")]);
        let delta = revisions.answer(after.clone(), Some(&first.revision)).unwrap();

        assert!(delta.full.is_none());
        assert_eq!(delta.since.as_deref(), Some(first.revision.as_str()));
        let ids: Vec<&str> = delta.sessions.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["c", "d"]);
        assert_eq!(delta.removed_session_ids, ["b"]);
        assert!(delta.projects.is_none() && delta.workspaces.is_none() && delta.events.is_none());
        assert_eq!(json(&apply(&before, &delta)), json(&after));
    }

    #[test]
    fn nothing_changed_keeps_the_revision_and_sends_nothing() {
        let revisions = AppStateRevisions::default();
        let held = state(vec![session("a", "A")]);
        let first = revisions.answer(held.clone(), None).unwrap();
        let again = revisions.answer(held, Some(&first.revision)).unwrap();
        assert_eq!(again.revision, first.revision);
        assert!(again.full.is_none() && again.sessions.is_empty() && again.removed_session_ids.is_empty());
    }

    #[test]
    fn small_lists_travel_only_when_they_change() {
        let revisions = AppStateRevisions::default();
        let before = state(vec![session("a", "A")]);
        let first = revisions.answer(before.clone(), None).unwrap();
        let mut after = before.clone();
        after.events.push(BridgeEvent {
            id: 1,
            source: "core".into(),
            kind: "session.started".into(),
            entity_id: "a".into(),
            body: "{}".into(),
            created_at: "2026-12-11T00:00:00Z".into(),
        });
        let delta = revisions.answer(after.clone(), Some(&first.revision)).unwrap();
        assert_eq!(delta.events.as_ref().map(Vec::len), Some(1));
        assert!(delta.projects.is_none() && delta.workspaces.is_none());
        assert_eq!(json(&apply(&before, &delta)), json(&after));
    }

    #[test]
    fn a_reorder_a_client_cannot_reproduce_is_answered_whole() {
        let revisions = AppStateRevisions::default();
        let first = revisions.answer(state(vec![session("a", "A"), session("b", "B")]), None).unwrap();
        let swapped = state(vec![session("b", "B"), session("a", "A")]);
        let delta = revisions.answer(swapped.clone(), Some(&first.revision)).unwrap();
        assert_eq!(delta.full.as_ref().map(json), Some(json(&swapped)));

        // A new session anywhere but the end is a reorder too.
        let first = revisions.answer(state(vec![session("a", "A"), session("b", "B")]), None).unwrap();
        let inserted = state(vec![session("a", "A"), session("n", "N"), session("b", "B")]);
        let delta = revisions.answer(inserted.clone(), Some(&first.revision)).unwrap();
        assert_eq!(delta.full.as_ref().map(json), Some(json(&inserted)));
    }

    #[test]
    fn an_unknown_or_forgotten_revision_is_answered_whole() {
        let revisions = AppStateRevisions::default();
        let delta = revisions.answer(state(vec![session("a", "A")]), Some("from-another-run-1")).unwrap();
        assert!(delta.full.is_some());

        let first = revisions.answer(state(vec![session("a", "0")]), None).unwrap();
        for step in 1..=KEPT_REVISIONS {
            revisions.answer(state(vec![session("a", &step.to_string())]), None).unwrap();
        }
        let delta = revisions.answer(state(vec![session("a", "last")]), Some(&first.revision)).unwrap();
        assert!(delta.full.is_some(), "the oldest revision was forgotten");
    }

    #[test]
    fn a_restarted_host_never_recognizes_an_old_revision() {
        let old = AppStateRevisions::default();
        let held = old.answer(state(vec![session("a", "A")]), None).unwrap();
        let restarted = AppStateRevisions::default();
        restarted.answer(state(vec![session("a", "A")]), None).unwrap();
        let delta = restarted.answer(state(vec![session("a", "A")]), Some(&held.revision)).unwrap();
        assert!(delta.full.is_some());
    }

    fn window_of(limit: u32, older: u32) -> AppStateWindow {
        AppStateWindow {
            settled_limit: limit,
            older_settled: vec![crate::app_state_window::OlderSettledChats { workspace_id: None, count: older }],
        }
    }

    #[test]
    fn a_window_keeps_its_own_revisions_and_carries_its_counts_on_every_answer() {
        let revisions = AppStateRevisions::default();
        let whole = revisions.answer(state(vec![session("a", "A"), session("b", "B")]), None).unwrap();
        assert!(whole.window.is_none());

        let first = revisions.answer_window(state(vec![session("b", "B")]), window_of(25, 1), None).unwrap();
        assert_eq!(first.window, Some(window_of(25, 1)));
        assert_ne!(first.revision, whole.revision);

        // The whole document's revision means nothing to the window's series.
        let crossed = revisions.answer_window(state(vec![session("b", "B")]), window_of(25, 1), Some(&whole.revision)).unwrap();
        assert!(crossed.full.is_some());

        // Many whole-document reads do not push the window's revision out.
        for step in 0..=KEPT_REVISIONS {
            revisions.answer(state(vec![session("a", &step.to_string())]), None).unwrap();
        }
        let same = revisions.answer_window(state(vec![session("b", "B")]), window_of(25, 1), Some(&first.revision)).unwrap();
        assert_eq!(same.revision, first.revision);
        assert!(same.full.is_none() && same.sessions.is_empty());
        assert_eq!(same.window, Some(window_of(25, 1)));
    }

    #[test]
    fn a_change_in_what_the_window_left_out_is_a_new_revision() {
        let revisions = AppStateRevisions::default();
        let first = revisions.answer_window(state(vec![session("b", "B")]), window_of(25, 1), None).unwrap();
        let next = revisions.answer_window(state(vec![session("b", "B")]), window_of(25, 2), Some(&first.revision)).unwrap();
        assert_ne!(next.revision, first.revision);
        assert!(next.full.is_none() && next.sessions.is_empty());
        assert_eq!(next.window, Some(window_of(25, 2)));
    }

    #[test]
    fn the_least_recently_read_window_is_forgotten() {
        let revisions = AppStateRevisions::default();
        let oldest = revisions.answer_window(state(vec![]), window_of(1, 0), None).unwrap();
        for limit in 2..=(KEPT_WINDOWS as u32) {
            revisions.answer_window(state(vec![]), window_of(limit, 0), None).unwrap();
        }
        let kept = revisions.answer_window(state(vec![]), window_of(1, 0), Some(&oldest.revision)).unwrap();
        assert!(kept.full.is_none(), "{KEPT_WINDOWS} windows fit");

        let pushed = revisions.answer_window(state(vec![]), window_of(2, 0), None).unwrap();
        for limit in 100..100 + KEPT_WINDOWS as u32 {
            revisions.answer_window(state(vec![]), window_of(limit, 0), None).unwrap();
        }
        let forgotten = revisions.answer_window(state(vec![]), window_of(2, 0), Some(&pushed.revision)).unwrap();
        assert!(forgotten.full.is_some(), "newer windows pushed limit 2 out");
    }

    #[test]
    fn any_two_revisions_kept_apply_to_the_newest_document() {
        // Clients read against whichever revision they hold; every kept one
        // must reproduce the newest document exactly.
        let revisions = AppStateRevisions::default();
        let documents: Vec<BridgeState> = vec![
            state(vec![session("a", "A"), session("b", "B")]),
            state(vec![session("a", "A2"), session("b", "B"), session("c", "C")]),
            state(vec![session("b", "B"), session("c", "C"), session("d", "D")]),
            state(vec![session("c", "C3"), session("d", "D"), session("e", "E"), session("f", "F")]),
        ];
        let held: Vec<(String, BridgeState)> = documents
            .iter()
            .map(|document| (revisions.answer(document.clone(), None).unwrap().revision, document.clone()))
            .collect();
        let newest = documents.last().unwrap();
        for (revision, document) in &held {
            let delta = revisions.answer(newest.clone(), Some(revision)).unwrap();
            assert_eq!(json(&apply(document, &delta)), json(newest), "from {revision}");
        }
    }
}
