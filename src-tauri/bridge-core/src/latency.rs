//! Where a send's time goes, written down as it happens.
//!
//! The session forest records what a provider said, stamped when Bridge stored
//! it. It cannot say how long the person waited before Bridge launched the
//! provider, what the launch spent its time on, or how long a request took to
//! answer. Those are the hops between pressing Send and the first token that a
//! history read cannot recover, so each one leaves a `latency.*` row in the
//! events ledger with its own breakdown:
//!
//! | kind | written by | breakdown |
//! | --- | --- | --- |
//! | `latency.rpc` | bridged, per send-path request | dispatch, serialize and write time, response bytes |
//! | `latency.rpc_window` | bridged, per minute, for state reads and slow requests | calls, mean and max time, largest response |
//! | `latency.launch` | `start_chat` | resolve, prompt, context, spawn, persist, state |
//! | `latency.submit` | `submit_input` | gates, route, prepare, deliver |
//! | `latency.harness` | the Claude sidecar, per turn | stdin to init, requesting, first byte, first token |
//! | `latency.turn` | the core, per turn of every harness | delivery to first frame, first output, first text, end |
//! | `latency.client` | the webview, per send | click to each RPC, first frame, first output painted |
//!
//! Rows carry durations and names only, never message text. They are what
//! `scripts/latency-report.mjs` turns into percentiles.

use crate::store;
use rusqlite::Connection;
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard, PoisonError},
    time::Instant,
};

pub const SOURCE: &str = "latency";

/// Named boundaries one operation crossed, in milliseconds from its start.
pub struct Marks {
    started: Instant,
    steps: Vec<(&'static str, u128)>,
}

impl Marks {
    pub fn start() -> Self {
        Self { started: Instant::now(), steps: Vec::new() }
    }

    pub fn mark(&mut self, name: &'static str) {
        self.steps.push((name, self.started.elapsed().as_millis()));
    }

    pub fn total_ms(&self) -> u128 {
        self.started.elapsed().as_millis()
    }

    /// `{"totalMs": n, "steps": [[name, atMs, tookMs], ...]}`: each step's
    /// own duration beside its offset, so a reader never has to diff them.
    pub fn to_json(&self) -> serde_json::Value {
        let mut previous = 0;
        let steps: Vec<serde_json::Value> = self
            .steps
            .iter()
            .map(|(name, at)| {
                let took = at - previous;
                previous = *at;
                serde_json::json!([name, at, took])
            })
            .collect();
        serde_json::json!({ "totalMs": self.total_ms(), "steps": steps })
    }

    /// One stderr line in the shape the launch timing always printed.
    pub fn line(&self, label: &str) -> String {
        let mut line = format!("bridge: {label} total_ms={}", self.total_ms());
        let mut previous = 0;
        for (name, at) in &self.steps {
            line.push_str(&format!(" {name}_ms={at} (+{})", at - previous));
            previous = *at;
        }
        line
    }
}

/// The kinds that are the model answering, in any form.
const OUTPUT_KINDS: &[&str] = &[
    "message.started", "message.delta", "message.completed",
    "reasoning.started", "reasoning.delta", "reasoning.completed",
    "tool.started", "command.started", "file_change.started",
];

#[derive(Debug)]
struct TurnClock {
    delivered: Instant,
    first_frame_ms: Option<u128>,
    first_output_ms: Option<u128>,
    /// How long Bridge itself held the frame that carried the first output,
    /// from reading it to publishing it.
    first_output_bridge_ms: Option<u128>,
    first_text_ms: Option<u128>,
}

/// One running clock per chat, from the moment its input is handed to the
/// provider to the end of the turn. It reads normalized events, so it times
/// Codex, OpenCode and ACP agents the same way it times Claude.
#[derive(Debug, Default)]
pub struct TurnClocks(Mutex<HashMap<String, TurnClock>>);

impl TurnClocks {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, TurnClock>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Input that starts a turn is about to go to the provider. A clock left
    /// by a turn that never ended is replaced.
    pub fn start(&self, session_id: &str, delivered: Instant) {
        self.lock().insert(session_id.to_owned(), TurnClock {
            delivered,
            first_frame_ms: None,
            first_output_ms: None,
            first_output_bridge_ms: None,
            first_text_ms: None,
        });
    }

    /// The provider refused the input, so there is no turn to time.
    pub fn cancel(&self, session_id: &str) {
        self.lock().remove(session_id);
    }

    /// An event of the chat was published. `received` is when Bridge read its
    /// frame from the provider.
    pub fn published(&self, session_id: &str, kind: &str, received: Instant, published: Instant) {
        let mut clocks = self.lock();
        let Some(clock) = clocks.get_mut(session_id) else { return };
        // A frame read before the delivery belongs to an earlier turn.
        let Some(at) = received.checked_duration_since(clock.delivered).map(|at| at.as_millis()) else { return };
        clock.first_frame_ms.get_or_insert(at);
        if OUTPUT_KINDS.contains(&kind) && clock.first_output_ms.is_none() {
            clock.first_output_ms = Some(at);
            clock.first_output_bridge_ms = Some(published.saturating_duration_since(received).as_millis());
        }
        if matches!(kind, "message.delta" | "message.completed") {
            clock.first_text_ms.get_or_insert(at);
        }
    }

    /// The turn ended: its `latency.turn` body, once.
    pub fn finish(&self, session_id: &str, harness: &str, ended: Instant) -> Option<serde_json::Value> {
        let clock = self.lock().remove(session_id)?;
        let mut body = serde_json::json!({
            "harness": harness,
            "totalMs": ended.saturating_duration_since(clock.delivered).as_millis(),
        });
        for (name, value) in [
            ("firstFrameMs", clock.first_frame_ms),
            ("firstOutputMs", clock.first_output_ms),
            ("firstOutputBridgeMs", clock.first_output_bridge_ms),
            ("firstTextMs", clock.first_text_ms),
        ] {
            if let Some(value) = value {
                body[name] = serde_json::json!(value);
            }
        }
        Some(body)
    }
}

/// Append one ledger row. Best-effort: a timing row is never worth failing the
/// operation it describes, so an error is only noted on stderr.
pub fn record(db: &Connection, kind: &str, entity_id: &str, body: &serde_json::Value) {
    if let Err(error) = store::event(db, SOURCE, kind, entity_id, &body.to_string()) {
        crate::diagnostics::record(&format!("bridge: could not record {kind}: {error}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn steps_carry_their_own_duration() {
        let mut marks = Marks { started: Instant::now(), steps: vec![("a", 5), ("b", 12)] };
        marks.steps.push(("c", 12));
        let json = marks.to_json();
        assert_eq!(json["steps"], serde_json::json!([["a", 5, 5], ["b", 12, 7], ["c", 12, 0]]));
    }

    #[test]
    fn a_turn_clock_times_each_boundary_once() {
        let clocks = TurnClocks::default();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        clocks.start("chat", at(100));
        clocks.published("chat", "message.delta", at(90), at(95));
        clocks.published("other", "message.delta", at(110), at(110));
        clocks.published("chat", "turn.started", at(150), at(151));
        clocks.published("chat", "reasoning.delta", at(400), at(407));
        clocks.published("chat", "message.delta", at(900), at(950));
        clocks.published("chat", "message.delta", at(990), at(991));
        assert_eq!(
            clocks.finish("chat", "codex", at(2100)).unwrap(),
            serde_json::json!({
                "harness": "codex", "totalMs": 2000, "firstFrameMs": 50,
                "firstOutputMs": 300, "firstOutputBridgeMs": 7, "firstTextMs": 800,
            })
        );
        assert!(clocks.finish("chat", "codex", at(2200)).is_none(), "one row per turn");
    }

    #[test]
    fn a_refused_input_leaves_no_clock() {
        let clocks = TurnClocks::default();
        clocks.start("chat", Instant::now());
        clocks.cancel("chat");
        assert!(clocks.finish("chat", "claude", Instant::now()).is_none());
    }

    #[test]
    fn record_writes_a_latency_row() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE events(id INTEGER PRIMARY KEY, source TEXT, kind TEXT, entity_id TEXT, body TEXT, created_at TEXT)",
        )
        .unwrap();
        record(&db, "latency.rpc", "s1", &serde_json::json!({"method": "state/get_state", "ms": 3}));
        let (source, kind, body): (String, String, String) = db
            .query_row("SELECT source, kind, body FROM events", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap();
        assert_eq!((source.as_str(), kind.as_str()), ("latency", "latency.rpc"));
        assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap()["ms"], 3);
    }
}
