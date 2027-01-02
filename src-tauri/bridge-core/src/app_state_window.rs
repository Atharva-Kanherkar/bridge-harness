//! A window of the app state, for a client that lists only recent chats.
//!
//! The whole document carries every chat a person can open; on a long history
//! that is hundreds of kilobytes, and a phone reads it over a relay after each
//! short background. A window keeps what a list shows first: every chat that
//! runs, waits on the person or is pinned, the newest finished chats, and the
//! subagent sessions under each. What it leaves out it counts per workspace,
//! so a project still shows how many chats it has.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;

use crate::model::{BridgeState, Session, SessionStatus};

/// Mirrored on the wire by `bridge_protocol::messages::AppStateWindow`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStateWindow {
    pub settled_limit: u32,
    pub older_settled: Vec<OlderSettledChats>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OlderSettledChats {
    pub workspace_id: Option<String>,
    pub count: u32,
}

/// Whether a session still has work in hand or waits on the person: the
/// statuses the chat list reads as active or waiting, a turn in flight, or
/// background tasks it started.
fn is_live(session: &Session) -> bool {
    matches!(
        session.status,
        SessionStatus::Working
            | SessionStatus::Starting
            | SessionStatus::Resuming
            | SessionStatus::Restored
            | SessionStatus::Checkpointing
            | SessionStatus::Warm
            | SessionStatus::Waiting
    ) || session.active_turn_id.is_some()
        || session.background_tasks.is_some_and(|tasks| tasks > 0)
}

/// When a chat sorts in a newest-first list: when it started, or when it
/// ended for one that never recorded a start. The clients sort the same way.
fn listed_at(session: &Session) -> Option<i64> {
    let raw = session.started_at.as_deref().or(session.ended_at.as_deref())?;
    chrono::DateTime::parse_from_rfc3339(raw).ok().map(|at| at.timestamp_millis())
}

/// `state` cut to its window. Sessions keep the document's order.
pub fn window(state: BridgeState, pinned: &[String], settled_limit: u32) -> (BridgeState, AppStateWindow) {
    let BridgeState { projects, workspaces, sessions, events } = state;
    let index: HashMap<&str, usize> = sessions.iter().enumerate().map(|(at, session)| (session.id.as_str(), at)).collect();
    // Each session's tree: the highest ancestor the document holds. Parents
    // that loop name the loop's first session, so every member agrees.
    let tops: Vec<usize> = (0..sessions.len())
        .map(|start| {
            let mut at = start;
            let mut seen = HashSet::from([start]);
            while let Some(&parent) = sessions[at].parent_session_id.as_deref().and_then(|id| index.get(id)) {
                if !seen.insert(parent) {
                    return seen.into_iter().min().unwrap_or(start);
                }
                at = parent;
            }
            at
        })
        .collect();

    let pinned: HashSet<&str> = pinned.iter().map(String::as_str).collect();
    let mut kept: HashSet<usize> = HashSet::new();
    for (at, session) in sessions.iter().enumerate() {
        if is_live(session) {
            kept.insert(tops[at]);
        }
    }
    for (at, session) in sessions.iter().enumerate() {
        if tops[at] == at && session.parent_session_id.is_none() && pinned.contains(session.id.as_str()) {
            kept.insert(at);
        }
    }

    // The settled chats a list shows: top-level ones, newest first. A stable
    // sort keeps the document's order among chats with the same time, and an
    // undated chat sinks, as on the clients.
    let mut settled: Vec<usize> = (0..sessions.len())
        .filter(|&at| tops[at] == at && sessions[at].parent_session_id.is_none() && !kept.contains(&at))
        .collect();
    settled.sort_by_key(|&at| std::cmp::Reverse(listed_at(&sessions[at]).map_or(i128::MIN, i128::from)));
    let shown = (settled_limit as usize).min(settled.len());
    kept.extend(&settled[..shown]);

    let mut older: BTreeMap<Option<String>, u32> = BTreeMap::new();
    for &at in &settled[shown..] {
        *older.entry(sessions[at].workspace_id.clone()).or_default() += 1;
    }

    let sessions = sessions.into_iter().enumerate().filter(|(at, _)| kept.contains(&tops[*at])).map(|(_, session)| session).collect();
    (
        BridgeState { projects, workspaces, sessions, events },
        AppStateWindow {
            settled_limit,
            older_settled: older.into_iter().map(|(workspace_id, count)| OlderSettledChats { workspace_id, count }).collect(),
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, parent: Option<&str>, status: &str, started: &str, workspace: Option<&str>) -> Session {
        serde_json::from_value(serde_json::json!({
            "id": id, "workspaceId": workspace, "harness": "claude", "label": "x", "status": status,
            "startedAt": started, "endedAt": null, "metricSource": "measured",
            "restorationMode": "native", "continuationFidelity": "native", "kind": "direct", "titleLadder": [],
            "parentSessionId": parent,
        }))
        .expect("a minimal session deserializes")
    }

    fn at(day: u32) -> String {
        format!("2026-12-{day:02}T00:00:00Z")
    }

    fn ids(state: &BridgeState) -> Vec<&str> {
        state.sessions.iter().map(|session| session.id.as_str()).collect()
    }

    fn state(sessions: Vec<Session>) -> BridgeState {
        BridgeState { projects: vec![], workspaces: vec![], sessions, events: vec![] }
    }

    #[test]
    fn keeps_the_newest_settled_chats_and_counts_the_rest_per_workspace() {
        let document = state(vec![
            session("old", None, "idle", &at(1), Some("w1")),
            session("older", None, "completed", &at(2), Some("w2")),
            session("newest", None, "idle", &at(9), Some("w1")),
            session("loose", None, "stopped", &at(3), None),
            session("new", None, "failed", &at(8), Some("w2")),
        ]);
        let (windowed, info) = window(document, &[], 2);
        assert_eq!(ids(&windowed), ["newest", "new"], "the document's order, not the sort's");
        assert_eq!(info.settled_limit, 2);
        assert_eq!(
            info.older_settled,
            [
                OlderSettledChats { workspace_id: None, count: 1 },
                OlderSettledChats { workspace_id: Some("w1".into()), count: 1 },
                OlderSettledChats { workspace_id: Some("w2".into()), count: 1 },
            ]
        );
    }

    #[test]
    fn live_and_pinned_chats_stay_whatever_their_age_and_take_no_settled_place() {
        let mut busy = session("busy", None, "idle", &at(1), None);
        busy.active_turn_id = Some("turn".into());
        let document = state(vec![
            session("running", None, "working", &at(1), None),
            session("asking", None, "waiting", &at(2), None),
            busy,
            session("pinned", None, "idle", &at(3), None),
            session("recent", None, "idle", &at(9), None),
            session("stale", None, "idle", &at(4), None),
        ]);
        let (windowed, info) = window(document, &["pinned".into()], 1);
        assert_eq!(ids(&windowed), ["running", "asking", "busy", "pinned", "recent"]);
        assert_eq!(info.older_settled, [OlderSettledChats { workspace_id: None, count: 1 }]);
    }

    #[test]
    fn a_chat_comes_with_its_whole_tree_and_a_live_worker_keeps_an_old_chat() {
        let document = state(vec![
            session("parent", None, "idle", &at(1), None),
            session("child", Some("parent"), "completed", &at(1), None),
            session("grandchild", Some("child"), "working", &at(1), None),
            session("recent", None, "idle", &at(9), None),
            session("worker", Some("recent"), "completed", &at(9), None),
            session("gone", None, "idle", &at(2), None),
            session("gone-worker", Some("gone"), "completed", &at(2), None),
        ]);
        let (windowed, info) = window(document, &[], 1);
        assert_eq!(ids(&windowed), ["parent", "child", "grandchild", "recent", "worker"]);
        assert_eq!(info.older_settled, [OlderSettledChats { workspace_id: None, count: 1 }], "workers are not chats");
    }

    #[test]
    fn a_session_whose_parent_is_not_listed_is_kept_only_while_live() {
        let document = state(vec![
            session("orphan-live", Some("hidden-run"), "working", &at(1), None),
            session("orphan-done", Some("hidden-run"), "completed", &at(9), None),
        ]);
        let (windowed, info) = window(document, &[], 5);
        assert_eq!(ids(&windowed), ["orphan-live"]);
        assert!(info.older_settled.is_empty());
    }

    #[test]
    fn an_undated_chat_sinks_and_ties_keep_the_document_order() {
        let mut undated = session("undated", None, "idle", &at(1), None);
        undated.started_at = None;
        let document = state(vec![
            undated,
            session("first", None, "idle", &at(5), None),
            session("second", None, "idle", &at(5), None),
        ]);
        let (windowed, _) = window(document.clone(), &[], 1);
        assert_eq!(ids(&windowed), ["first"]);
        let (windowed, _) = window(document, &[], 2);
        assert_eq!(ids(&windowed), ["first", "second"]);
    }

    #[test]
    fn a_parent_cycle_does_not_hang() {
        let document = state(vec![
            session("a", Some("b"), "working", &at(1), None),
            session("b", Some("a"), "idle", &at(1), None),
        ]);
        let (windowed, _) = window(document, &[], 0);
        assert_eq!(ids(&windowed), ["a", "b"]);
    }
}
