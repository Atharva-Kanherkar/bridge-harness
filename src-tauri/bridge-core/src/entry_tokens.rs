use serde_json::Value;
use std::io;

pub const METHOD: &str = crate::prompt_compiler::TOKEN_ESTIMATE_SOURCE;

const INPUT_FIELDS: [&str; 7] = [
    "/data/input",
    "/data/state/input",
    "/data/arguments",
    "/data/changes",
    "/data/command",
    "/data/query",
    "/data/patch",
];

pub const ESTIMATED_KINDS: [&str; 18] = [
    "user.message",
    "assistant.message",
    "reasoning.completed",
    "reasoning",
    "session.context",
    "delegation.result",
    "context.compacted",
    "tool.started",
    "command.started",
    "file_change.started",
    "tool.completed",
    "command.completed",
    "file_change.completed",
    "checkpoint",
    "compaction",
    "branch.summary",
    "handoff.brief",
    "worker.result",
];

pub(crate) fn is_preparing_start(payload: &Value) -> bool {
    payload.pointer("/data/phase").and_then(Value::as_str) == Some("preparing")
}

pub fn estimate(kind: &str, payload: &Value) -> Option<i64> {
    model_readable_bytes(kind, payload)
        .map(|bytes| i64::try_from(bytes.div_ceil(4)).unwrap_or(i64::MAX))
}

pub fn model_readable_bytes(kind: &str, payload: &Value) -> Option<usize> {
    match kind {
        "user.message" | "assistant.message" | "reasoning.completed" | "reasoning"
        | "session.context" | "delegation.result" => first_text(payload, &["/text", "/data/text"]),
        "context.compacted" => first_text(payload, &["/data/summary"]),
        "tool.started" | "command.started" | "file_change.started" => {
            if is_preparing_start(payload) {
                return None;
            }
            first_value(payload, &INPUT_FIELDS)
        }
        "tool.completed" | "command.completed" | "file_change.completed" => tool_output(payload),
        "checkpoint" | "compaction" => {
            sum_fields(payload, &["summary", "decisions", "filesTouched", "openWork"])
        }
        "branch.summary" => sum_fields(payload, &["summary"]),
        "handoff.brief" => first_text(payload, &["/text", "/summary"]),
        "worker.result" => sum_fields(
            payload,
            &[
                "summary",
                "suggestedNextAction",
                "decisions",
                "risks",
                "remainingWork",
                "filesChanged",
            ],
        ),
        _ => None,
    }
}

fn tool_output(payload: &Value) -> Option<usize> {
    if let Some(bytes) = first_text(
        payload,
        &["/text", "/data/aggregatedOutput", "/data/state/output"],
    ) {
        return Some(bytes);
    }
    if let Some(output) = present(payload.pointer("/data/output")) {
        return Some(value_bytes(output));
    }
    if let Some(content) = present(payload.pointer("/data/content")) {
        return Some(content_bytes(content));
    }
    present(payload.pointer("/data/result")).map(|result| match result.get("content") {
        Some(content @ Value::Array(_)) => content_bytes(content),
        _ => value_bytes(result),
    })
}

fn content_bytes(content: &Value) -> usize {
    match content {
        Value::String(text) => text.len(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .map(str::len)
            .sum(),
        other => json_bytes(other),
    }
}

fn first_text(payload: &Value, pointers: &[&str]) -> Option<usize> {
    pointers
        .iter()
        .find_map(|pointer| payload.pointer(pointer)?.as_str())
        .map(str::len)
}

fn first_value(payload: &Value, pointers: &[&str]) -> Option<usize> {
    pointers
        .iter()
        .find_map(|pointer| present(payload.pointer(pointer)))
        .map(value_bytes)
}

fn sum_fields(payload: &Value, fields: &[&str]) -> Option<usize> {
    let mut found = false;
    let mut bytes = 0usize;
    for field in fields {
        let Some(value) = present(payload.get(*field)) else {
            continue;
        };
        found = true;
        bytes = bytes.saturating_add(match value {
            Value::Array(items) => items.iter().map(value_bytes).sum(),
            other => value_bytes(other),
        });
    }
    found.then_some(bytes)
}

fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| !value.is_null())
}

fn value_bytes(value: &Value) -> usize {
    match value {
        Value::String(text) => text.len(),
        other => json_bytes(other),
    }
}

fn json_bytes(value: &Value) -> usize {
    let mut counter = ByteCounter(0);
    match serde_json::to_writer(&mut counter, value) {
        Ok(()) => counter.0,
        Err(_) => counter.0,
    }
}

struct ByteCounter(usize);

impl io::Write for ByteCounter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tokens(bytes: usize) -> Option<i64> {
        Some(bytes.div_ceil(4) as i64)
    }

    #[test]
    fn prose_kinds_count_only_their_text() {
        let payload = json!({
            "protocolVersion": 1,
            "itemId": "msg-1",
            "role": "user",
            "text": "x".repeat(40),
            "traceId": "00000000-0000-0000-0000-000000000000",
            "providerMeta": {"raw": "y".repeat(4_000)},
            "_bridgeRepoState": {"status": "clean", "branch": "z".repeat(4_000)},
            "data": {"attachments": [{"type": "image", "data": "a".repeat(40_000)}]},
        });
        assert_eq!(estimate("user.message", &payload), Some(10));
        assert_eq!(estimate("assistant.message", &json!({"text": "hello"})), Some(2));
        assert_eq!(estimate("session.context", &json!({"text": "x".repeat(8)})), Some(2));
        assert_eq!(
            estimate("reasoning.completed", &json!({"text": null, "data": {"text": "x".repeat(12)}})),
            Some(3)
        );
        assert_eq!(estimate("reasoning.completed", &json!({"text": null, "data": {}})), None);
        assert_eq!(estimate("reasoning", &json!({"text": "x".repeat(12)})), Some(3));
    }

    #[test]
    fn a_harness_compaction_counts_only_an_imported_summary() {
        let imported = json!({
            "title": "Context compacted",
            "text": "s".repeat(40),
            "data": {"harness": "claude", "summary": "s".repeat(40)},
        });
        assert_eq!(estimate("context.compacted", &imported), Some(10));
        let live = json!({
            "title": "Context compacted",
            "text": "Context compacted",
            "data": {"harness": "claude", "preTokens": 150_000, "postTokens": 30_000},
        });
        assert_eq!(estimate("context.compacted", &live), None);
    }

    #[test]
    fn tool_input_and_output_are_counted_once_each() {
        let input = json!({"file_path": "/tmp/a.rs", "old_string": "a", "new_string": "b"});
        let started = json!({"title": "Edit", "data": {"id": "toolu_1", "name": "Edit", "input": input}});
        let input_bytes = serde_json::to_string(&input).unwrap().len();
        assert_eq!(estimate("tool.started", &started), tokens(input_bytes));

        let command = json!({"data": {"command": "cargo test --workspace", "cwd": "/repo"}});
        assert_eq!(estimate("command.started", &command), tokens("cargo test --workspace".len()));

        let completed = json!({
            "text": "ok\n".repeat(10),
            "data": {"command": "x".repeat(4_000), "tool_use_id": "toolu_1", "content": "ok\n".repeat(10)},
        });
        assert_eq!(estimate("command.completed", &completed), tokens(30));
    }

    #[test]
    fn output_falls_back_through_adapter_shapes() {
        let codex = json!({"text": null, "data": {"aggregatedOutput": "x".repeat(20), "command": "ls"}});
        assert_eq!(estimate("command.completed", &codex), Some(5));
        let opencode = json!({"data": {"state": {"status": "completed", "output": "y".repeat(16), "input": {"a": 1}}}});
        assert_eq!(estimate("tool.completed", &opencode), Some(4));
        let blocks = json!({"data": {"content": [
            {"type": "text", "text": "x".repeat(8)},
            {"type": "image", "source": {"data": "z".repeat(10_000)}},
            {"type": "text", "text": "y".repeat(8)},
        ]}});
        assert_eq!(estimate("tool.completed", &blocks), Some(4));
        let mcp = json!({"data": {"result": {"content": [{"type": "text", "text": "w".repeat(12)}], "structured_content": null}}});
        assert_eq!(estimate("tool.completed", &mcp), Some(3));
    }

    #[test]
    fn bookkeeping_and_unknown_kinds_are_null() {
        let loud = json!({"text": "x".repeat(400), "data": {"input": "y".repeat(400)}});
        for kind in [
            "turn.started",
            "turn.completed",
            "usage.updated",
            "session.status",
            "session.started",
            "message.started",
            "reasoning.started",
            "command.output_delta",
            "message.delta",
            "subagent.status",
            "diff.updated",
            "approval.requested",
            "permission.denied",
            "question.requested",
            "error",
            "compaction.requested",
            "compaction.failed",
            "model_changed",
            "artifact.completed",
            "something.new",
        ] {
            assert_eq!(estimate(kind, &loud), None, "{kind}");
        }
    }

    #[test]
    fn a_preparing_tool_start_is_not_counted() {
        let preparing = json!({"status": "inProgress", "data": {"id": "toolu_1", "name": "Bash", "phase": "preparing", "input": {}}});
        let running = json!({"status": "inProgress", "data": {"id": "toolu_1", "name": "Bash", "phase": "running", "input": {"command": "ls"}}});
        assert_eq!(estimate("command.started", &preparing), None);
        assert_eq!(estimate("tool.started", &preparing), None);
        assert_eq!(estimate("command.started", &running), tokens(r#"{"command":"ls"}"#.len()));
    }

    #[test]
    fn estimated_kinds_match_the_estimator() {
        let full = json!({
            "text": "x",
            "summary": "s",
            "data": {"input": {"a": 1}, "summary": "s"},
        });
        for kind in ESTIMATED_KINDS {
            assert!(estimate(kind, &full).is_some(), "{kind}");
        }
        let mut kinds = ESTIMATED_KINDS.to_vec();
        kinds.sort_unstable();
        kinds.dedup();
        assert_eq!(kinds.len(), ESTIMATED_KINDS.len(), "each kind is in the list one time");
        for kind in [
            "turn.started",
            "turn.completed",
            "usage.updated",
            "session.status",
            "message.delta",
            "command.output_delta",
            "subagent.status",
            "model_changed",
            "artifact.completed",
            "something.new",
        ] {
            assert!(!ESTIMATED_KINDS.contains(&kind), "{kind}");
            assert_eq!(estimate(kind, &full), None, "{kind}");
        }
        let preparing = json!({"data": {"phase": "preparing", "input": {}}});
        assert!(is_preparing_start(&preparing));
        assert!(!is_preparing_start(&full));
    }

    #[test]
    fn recognised_kind_with_no_fields_is_null_and_empty_text_is_zero() {
        assert_eq!(estimate("tool.completed", &json!({"data": {"id": "x"}})), None);
        assert_eq!(estimate("tool.started", &json!({"data": {"id": "x"}})), None);
        assert_eq!(estimate("checkpoint", &json!({"schemaVersion": 1})), None);
        assert_eq!(estimate("assistant.message", &json!({"text": ""})), Some(0));
        assert_eq!(estimate("tool.completed", &json!({"text": ""})), Some(0));
    }

    #[test]
    fn typed_summaries_count_their_fields() {
        let checkpoint = json!({
            "schemaVersion": 1,
            "summary": "s".repeat(10),
            "decisions": ["d".repeat(3), "e".repeat(3)],
            "filesTouched": ["src/a.rs"],
            "openWork": [],
            "sourceAgent": "a".repeat(400),
            "firstRetainedEntryId": "b".repeat(400),
            "tokensBefore": 123_456,
        });
        assert_eq!(estimate("checkpoint", &checkpoint), tokens(10 + 6 + 8));
        assert_eq!(estimate("compaction", &checkpoint), tokens(10 + 6 + 8));
        assert_eq!(estimate("branch.summary", &json!({"summary": "x".repeat(9)})), Some(3));
        assert_eq!(
            estimate("handoff.brief", &json!({"summary": "short", "text": "x".repeat(16)})),
            Some(4)
        );
        let worker = json!({
            "status": "completed",
            "summary": "x".repeat(4),
            "decisions": ["y".repeat(4)],
            "risks": [],
            "remainingWork": ["z".repeat(4)],
            "filesChanged": ["w".repeat(4)],
            "childSessionId": "c".repeat(400),
        });
        assert_eq!(estimate("worker.result", &worker), Some(4));
    }

    #[test]
    fn json_input_size_matches_compact_serialization() {
        let value = json!({"nested": {"list": [1, "two", null, {"k": "ü"}]}, "s": "quote \" and \\"});
        assert_eq!(json_bytes(&value), serde_json::to_string(&value).unwrap().len());
    }

    #[test]
    fn method_is_the_prompt_compilers() {
        assert_eq!(METHOD, "bytes_div4_v1");
    }
}
