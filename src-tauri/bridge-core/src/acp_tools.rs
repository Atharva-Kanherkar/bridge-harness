//! What Bridge knows about each tool call an ACP agent has in flight.
//!
//! ACP sends a tool call as a sequence of partial updates: a field left out
//! means "unchanged". Bridge stores only the first and the last event of a
//! call, so a field sent in between would be lost, and a call first named by
//! its permission request would never be named at all. This keeps the merged
//! fields per call and hands them to the events that are stored.

use crate::agent::NormalizedEvent;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

/// The call's own fields, as ACP names them. Status and id travel on the event.
const FIELDS: [&str; 6] = ["title", "kind", "rawInput", "rawOutput", "locations", "content"];

/// A call's merged fields larger than this are not kept: the agent's own
/// events still carry them, and an unfinished call must not pin megabytes.
const FIELD_BYTES: usize = 1024 * 1024;

#[derive(Default)]
pub(crate) struct AcpToolLedger {
    calls: BTreeMap<String, Map<String, Value>>,
}

impl AcpToolLedger {
    /// Forget every call. A turn boundary ends the calls it started.
    pub(crate) fn reset(&mut self) {
        self.calls.clear();
    }

    fn merge(&mut self, id: &str, frame: &Value) {
        let call = self.calls.entry(id.to_owned()).or_default();
        for field in FIELDS {
            let Some(value) = frame.get(field).filter(|value| !value.is_null()) else {
                continue;
            };
            if approximate_bytes(value) <= FIELD_BYTES {
                call.insert(field.to_owned(), value.clone());
            } else {
                call.remove(field);
            }
        }
    }

    /// Fold a tool event into the ledger. An ending leaves with every field
    /// its call has shown and the ending itself did not repeat.
    pub(crate) fn absorb(&mut self, event: &mut NormalizedEvent) {
        let Some(id) = event.item_id.clone() else {
            return;
        };
        match event.kind.as_str() {
            "tool.started" => {
                let frame = event.data.get("update").cloned().unwrap_or(Value::Null);
                self.merge(&id, &frame);
            }
            "tool.progress" => self.merge(&id, &event.data),
            "tool.completed" => {
                let Some(call) = self.calls.remove(&id) else {
                    return;
                };
                if event.title.is_none() {
                    event.title = call.get("title").and_then(Value::as_str).map(str::to_owned);
                }
                if let Some(data) = event.data.as_object_mut() {
                    for (field, value) in call {
                        let missing = data.get(&field).is_none_or(Value::is_null);
                        if missing {
                            data.insert(field, value);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    /// The `tool.started` a permission request implies when no update has
    /// named its call yet. Some agents ask first and only then report the
    /// ending, which would otherwise be a row with no name and no target.
    pub(crate) fn announce(&mut self, id: &str, tool_call: &Value) -> Option<NormalizedEvent> {
        if self.calls.contains_key(id) {
            return None;
        }
        let title = tool_call.get("title").and_then(Value::as_str)?.to_owned();
        self.merge(id, tool_call);
        let mut event = NormalizedEvent::new("tool.started");
        event.item_id = Some(id.to_owned());
        event.title = Some(title);
        event.status = Some("pending".into());
        event.data = json!({
            "kind": tool_call.get("kind").and_then(Value::as_str).unwrap_or("other"),
            "update": tool_call,
        });
        Some(event)
    }

    /// The request's tool call with the fields it left out filled in from the
    /// updates already seen, so an approval never asks about a bare id.
    pub(crate) fn complete(&self, id: &str, tool_call: &Value) -> Value {
        let mut completed = tool_call.clone();
        if let (Some(call), Some(fields)) = (self.calls.get(id), completed.as_object_mut()) {
            for (field, value) in call {
                if fields.get(field).is_none_or(Value::is_null) {
                    fields.insert(field.clone(), value.clone());
                }
            }
        }
        completed
    }
}

fn approximate_bytes(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len(),
        Value::Array(items) => items.iter().map(approximate_bytes).sum(),
        Value::Object(fields) => fields.iter().map(|(key, value)| key.len() + approximate_bytes(value)).sum(),
        _ => 8,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, data: Value) -> NormalizedEvent {
        let mut event = NormalizedEvent::new(kind);
        event.item_id = Some("call-1".into());
        event.data = data;
        event
    }

    #[test]
    fn an_ending_keeps_what_only_a_progress_update_said() {
        let mut ledger = AcpToolLedger::default();
        ledger.absorb(&mut event("tool.started", json!({"kind": "read", "update": {"title": "Read", "kind": "read"}})));
        ledger.absorb(&mut event("tool.progress", json!({"rawInput": {"file_path": "/repo/a.rs"}})));
        let mut ending = event("tool.completed", json!({"status": "completed"}));
        ledger.absorb(&mut ending);
        assert_eq!(ending.data["rawInput"], json!({"file_path": "/repo/a.rs"}));
        assert_eq!(ending.title.as_deref(), Some("Read"));
    }

    #[test]
    fn an_endings_own_fields_win_over_older_ones() {
        let mut ledger = AcpToolLedger::default();
        ledger.absorb(&mut event("tool.started", json!({"update": {"title": "Edit", "content": [{"type": "diff"}]}})));
        let mut ending = event("tool.completed", json!({"content": [{"type": "content"}]}));
        ending.title = Some("Edit a.rs".into());
        ledger.absorb(&mut ending);
        assert_eq!(ending.data["content"], json!([{"type": "content"}]));
        assert_eq!(ending.title.as_deref(), Some("Edit a.rs"));
    }

    #[test]
    fn a_call_first_named_by_its_permission_request_gets_a_start() {
        let mut ledger = AcpToolLedger::default();
        let call = json!({"toolCallId": "call-1", "title": "Edit src/math.ts", "kind": "edit"});
        let started = ledger.announce("call-1", &call).unwrap();
        assert_eq!(started.kind, "tool.started");
        assert_eq!(started.title.as_deref(), Some("Edit src/math.ts"));
        assert_eq!(started.data["kind"], "edit");
        assert!(ledger.announce("call-1", &call).is_none(), "a known call is not started twice");
    }

    #[test]
    fn a_permission_request_with_only_an_id_is_filled_in() {
        let mut ledger = AcpToolLedger::default();
        ledger.absorb(&mut event("tool.started", json!({"update": {"title": "rm a", "rawInput": {"command": "rm a"}}})));
        let completed = ledger.complete("call-1", &json!({"toolCallId": "call-1"}));
        assert_eq!(completed["rawInput"], json!({"command": "rm a"}));
        assert_eq!(completed["title"], "rm a");
    }

    #[test]
    fn an_oversized_field_is_not_held() {
        let mut ledger = AcpToolLedger::default();
        ledger.absorb(&mut event("tool.progress", json!({"rawOutput": "x".repeat(FIELD_BYTES + 1)})));
        let mut ending = event("tool.completed", json!({}));
        ledger.absorb(&mut ending);
        assert!(ending.data.get("rawOutput").is_none());
    }
}
