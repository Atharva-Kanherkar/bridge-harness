//! `factory_check_proposal`: the Factory's proposal check as an MCP tool.
//!
//! A model writing a prototype take or a Blueprint can check its reply
//! mid-turn and fix every problem before it sends it, the way `visualize`
//! refuses a spec with every path. The check is the same one recording a
//! reply runs (`factory::proposal`), so a reply the tool calls valid records
//! with the same SHA-256. It reads and stores nothing else.
//!
//! Listed only when the server starts with `BRIDGE_MCP_FACTORY=1`, so
//! ordinary chats never see it.

use bridge_protocol::messages::{self as wire};
use serde_json::{json, Value};

use crate::factory::proposal::{self, Kind};

pub const TOOL_NAME: &str = "factory_check_proposal";
/// Set to `1` to list the tool.
pub const ENV: &str = "BRIDGE_MCP_FACTORY";
/// The most repairs or problems the structured result carries; the text
/// (the repair prompt) has its own bound.
const MAX_NOTES: usize = 50;

pub fn enabled_from_env() -> bool {
    std::env::var(ENV).is_ok_and(|value| value == "1")
}

pub fn instructions() -> String {
    format!("Use {TOOL_NAME} to check a Bridge Factory prototype take or Blueprint before you send it, and fix every problem it lists.")
}

pub fn definition() -> Value {
    json!({
        "name": TOOL_NAME,
        "title": "Check a Factory proposal",
        "description": "Check a Bridge Factory prototype take or Blueprint before you send it. Pass your whole reply, prose and fenced block. Bridge reads it exactly as it will when you send it: it answers whether it is valid, what it repaired, and every problem to fix with its JSON path. Fix them all and check again until it is valid, then send that reply.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["blueprint", "prototype"], "description": "blueprint for a ```bridge-factory-blueprint block, prototype for a ```bridge-factory-prototype block."},
                "reply": {"type": "string", "description": "Your whole reply as you would send it."}
            },
            "required": ["kind", "reply"],
            "additionalProperties": false
        },
        "annotations": {"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}
    })
}

fn refused(text: &str) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": true})
}

/// One call: the check's answer as text the model acts on, and the result
/// as `structuredContent`.
pub fn call(arguments: &Value) -> Value {
    let kind = match arguments["kind"].as_str() {
        Some("blueprint") => Kind::Blueprint,
        Some("prototype" | "prototypeTake") => Kind::Prototype,
        _ => return refused("kind must be \"blueprint\" or \"prototype\"."),
    };
    let Some(reply) = arguments["reply"].as_str() else {
        return refused("reply must be your whole reply, as text.");
    };
    if reply.len() > wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES {
        return refused(&format!("The reply is over {} bytes; Bridge reads at most that.", wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES));
    }
    let mut result: wire::ProposalCheckResult = proposal::check(kind, reply).into();
    let text = match &result.repair_prompt {
        Some(prompt) => prompt.clone(),
        None => valid_text(kind, &result),
    };
    let valid = result.valid;
    let (repairs, problems) = (result.repairs.len(), result.problems.len());
    result.repairs.truncate(MAX_NOTES);
    result.problems.truncate(MAX_NOTES);
    // The document is in the reply already; the hash names it.
    result.document = None;
    let mut structured = serde_json::to_value(&result).unwrap_or_else(|_| json!({}));
    structured["repairCount"] = json!(repairs);
    structured["problemCount"] = json!(problems);
    json!({"content": [{"type": "text", "text": text}], "structuredContent": structured, "isError": !valid})
}

fn valid_text(kind: Kind, result: &wire::ProposalCheckResult) -> String {
    let mut text = format!(
        "The {} is valid. Bridge would record it with SHA-256 {}. Send this reply as it is.",
        kind.noun(),
        result.sha256.as_deref().unwrap_or("?")
    );
    if !result.repairs.is_empty() {
        text.push_str(&format!("\n\nBridge read {} thing{} differently from how you wrote them; write them this way next time:\n", result.repairs.len(), if result.repairs.len() == 1 { "" } else { "s" }));
        for repair in result.repairs.iter().take(10) {
            let place = if repair.path.is_empty() { "the reply" } else { repair.path.as_str() };
            text.push_str(&format!("- {place}: {}\n", repair.message));
        }
        if result.repairs.len() > 10 {
            text.push_str(&format!("- and {} more\n", result.repairs.len() - 10));
        }
    }
    text.trim_end().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blueprint(risk: &str) -> String {
        let body = json!({"version": 1, "title": "T", "goal": "G", "summary": "S",
            "tasks": [{"key": "a", "title": "A", "risk": risk}, {"key": "b", "title": "B", "risk": "low", "dependsOn": ["a"]}]});
        format!("Plan:\n```bridge-factory-blueprint\n{body}\n```")
    }

    #[test]
    fn a_valid_reply_says_so_with_its_hash() {
        let answer = call(&json!({"kind": "blueprint", "reply": blueprint("low")}));
        assert_eq!(answer["isError"], false);
        let sha = answer["structuredContent"]["sha256"].as_str().unwrap();
        assert_eq!(sha, proposal::check_blueprint(&blueprint("low")).pinned.unwrap().sha256);
        let text = answer["content"][0]["text"].as_str().unwrap();
        assert!(text.starts_with("The Blueprint is valid.") && text.contains(sha), "{text}");
        assert_eq!(answer["structuredContent"]["valid"], true);
        assert_eq!(answer["structuredContent"]["repairCount"], 0);
        assert!(answer["structuredContent"].get("document").is_none());
    }

    #[test]
    fn a_repaired_reply_teaches_the_spelling() {
        let answer = call(&json!({"kind": "blueprint", "reply": blueprint("LOW")}));
        assert_eq!(answer["isError"], false);
        let text = answer["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("- tasks[0].risk: Read \"LOW\" as \"low\"."), "{text}");
        assert_eq!(answer["structuredContent"]["repairs"][0]["code"], "enum_case");
    }

    #[test]
    fn a_reply_with_problems_gets_the_repair_prompt() {
        let answer = call(&json!({"kind": "blueprint", "reply": blueprint("extreme")}));
        assert_eq!(answer["isError"], true);
        let text = answer["content"][0]["text"].as_str().unwrap();
        assert!(text.starts_with("Bridge could not accept your Blueprint.") && text.contains("- tasks[0].risk:"), "{text}");
        assert_eq!(answer["structuredContent"]["valid"], false);
        assert_eq!(answer["structuredContent"]["problems"][0]["code"], "invalid_risk");
        assert_eq!(answer["structuredContent"]["repairPrompt"], text);
        let take = call(&json!({"kind": "prototype", "reply": "just prose"}));
        assert_eq!(take["structuredContent"]["problems"][0]["code"], "missing_block");
    }

    #[test]
    fn bad_arguments_are_refused() {
        for arguments in [json!({"kind": "plan", "reply": "x"}), json!({"kind": "blueprint"}), json!({"kind": "blueprint", "reply": "x".repeat(wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES + 1)})] {
            assert_eq!(call(&arguments)["isError"], true, "{arguments:.80}");
        }
    }

    #[test]
    fn the_structured_result_is_bounded() {
        let tasks: Vec<Value> = (0..120).map(|index| json!({"key": format!("t{index}"), "title": "x", "risk": "nope"})).collect();
        let body = json!({"version": 1, "title": "T", "goal": "G", "summary": "S", "tasks": tasks});
        let answer = call(&json!({"kind": "blueprint", "reply": format!("```bridge-factory-blueprint\n{body}\n```")}));
        assert_eq!(answer["structuredContent"]["problems"].as_array().unwrap().len(), MAX_NOTES);
        assert_eq!(answer["structuredContent"]["problemCount"], 120);
        assert!(answer["content"][0]["text"].as_str().unwrap().len() < crate::tool_limit::ERROR_CEILING);
    }
}
