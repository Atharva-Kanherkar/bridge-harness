//! `bridge-deck --continue-hook <agent>`: what the `/bridge` command of
//! another agent runs. It reads the hook's JSON on stdin, starts
//! `--continue <agent> <id>` on its own, and answers the agent so the command
//! never becomes a model turn. It opens no window itself.

use crate::launch::ContinueFrom;
use serde_json::{json, Value};
use std::io::Read;
use std::net::UdpSocket;
use std::path::Path;
use std::process::{Command, Stdio};

/// A hook's input carries the whole prompt, so it can be long. Past this the
/// prompt is not a bare command.
const MAX_INPUT: u64 = 4 * 1024 * 1024;

const UNKNOWN_CHAT: &str = "Bridge couldn't tell which chat this is.";
const IN_SANDBOX: &str = "Bridge can't open from inside this sandbox. Run the same command again outside it.";
const ALREADY_HERE: &str = "You're already in Bridge.";
const OPENING: &str = "Opening this chat in Bridge. You can carry on there.";

/// What to do with one prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// Not the command: the agent goes on as if there were no hook.
    Pass,
    Open(ContinueFrom),
    /// The command, but it cannot be handed over: why, for the person.
    Refuse(String),
}

/// Read one hook input of `harness`.
pub fn decide(harness: &str, input: &str) -> Verdict {
    let Ok(input) = serde_json::from_str::<Value>(input) else { return Verdict::Pass };
    let text = |field: &str| input.get(field).and_then(Value::as_str).unwrap_or_default();
    let is_command = match harness {
        "claude" => matches!(text("command_name"), "bridge" | "bridge:bridge"),
        "codex" => is_codex_command(text("prompt")),
        _ => false,
    };
    if !is_command {
        return Verdict::Pass;
    }
    match ContinueFrom::new(harness, text("session_id")) {
        Some(from) => Verdict::Open(from),
        None => Verdict::Refuse(UNKNOWN_CHAT.into()),
    }
}

/// `$bridge`, or the link Codex writes when the skill is picked from its menu.
fn is_codex_command(prompt: &str) -> bool {
    let prompt = prompt.trim();
    prompt == "$bridge"
        || prompt
            .strip_prefix("[$bridge](")
            .and_then(|rest| rest.strip_suffix(')'))
            .is_some_and(|path| !path.contains([')', '\n']))
}

/// What the agent reads back. Claude Code and Codex share this shape.
fn answer(reason: &str) -> String {
    json!({ "decision": "block", "reason": reason }).to_string()
}

/// Start Bridge on `from` and let go of it, so the agent's prompt returns.
fn open(from: &ContinueFrom) -> std::io::Result<()> {
    let mut command = Command::new(crate::continue_command::program()?);
    command
        .args(["--continue", from.harness(), from.native_session_id()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // A cold start must not look like a program the agent runs: Claude Code
    // refuses to start inside itself, and Codex marks its children.
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(is_agent_marker) {
            command.env_remove(key);
        }
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    command.spawn().map(drop)
}

/// Variables an agent sets for its own children. What a person sets stays: how
/// they sign in, and the folders their chats are kept in.
fn is_agent_marker(key: &str) -> bool {
    matches!(
        key,
        "CLAUDECODE"
            | "CLAUDE_CODE_ENTRYPOINT"
            | "CLAUDE_CODE_EXECPATH"
            | "CLAUDE_CODE_SESSION_ID"
            | "CLAUDE_CODE_SESSION_ATTENDED"
            | "CLAUDE_CODE_SSE_PORT"
            | "CLAUDE_PID"
            | "CODEX_THREAD_ID"
    ) || ["CLAUDE_CODE_CHILD_", "CLAUDE_CODE_MESSAGING_", "CODEX_SANDBOX"].iter().any(|prefix| key.starts_with(prefix))
}

/// Whether an app started from here would be inside Codex's sandbox. macOS's
/// sandbox has a mark of its own. The mark for a blocked network also stays on
/// a command the person let out, so that one only says to try what the app needs.
fn is_confined(marks: &[String], data_dir: Option<&Path>) -> bool {
    marks.iter().any(|mark| mark == "CODEX_SANDBOX")
        || marks.iter().any(|mark| mark.starts_with("CODEX_SANDBOX_"))
            && (UdpSocket::bind(("127.0.0.1", 0)).is_err() || data_dir.is_some_and(|folder| !can_write(folder)))
}

fn can_write(folder: &Path) -> bool {
    let trial = folder.join(format!(".write-check-{}", std::process::id()));
    let wrote = std::fs::create_dir_all(folder).and_then(|()| std::fs::write(&trial, b"")).is_ok();
    wrote && std::fs::remove_file(&trial).is_ok()
}

/// Run the hook; returns the process's exit code. Always 0: any other code is
/// a hook failure to the agent.
pub fn run(harness: &str) -> i32 {
    let mut input = String::new();
    if std::io::stdin().take(MAX_INPUT).read_to_string(&mut input).is_err() {
        return 0;
    }
    match decide(harness, &input) {
        Verdict::Pass => {}
        Verdict::Refuse(reason) => println!("{}", answer(&reason)),
        Verdict::Open(from) => println!("{}", answer(&hand_over(&from))),
    }
    0
}

/// `--continue-hook <agent> <id>`: the same for an agent that names its chat
/// itself, answered in plain words. An app started inside the agent's sandbox
/// cannot open its window or its data, so that is refused and is an error.
pub fn run_for(harness: &str, native_session_id: &str) -> i32 {
    let marks: Vec<String> = std::env::vars_os().filter_map(|(key, _)| key.into_string().ok()).collect();
    if is_confined(&marks, crate::default_data_dir().as_deref()) {
        println!("{IN_SANDBOX}");
        return 1;
    }
    println!(
        "{}",
        match ContinueFrom::new(harness, native_session_id) {
            Some(from) => hand_over(&from),
            None => UNKNOWN_CHAT.into(),
        }
    );
    0
}

/// Open `from`, and say what happened.
fn hand_over(from: &ContinueFrom) -> String {
    if std::env::var_os(bridge_core::continue_command::CHAT_ENV).is_some() {
        return ALREADY_HERE.into();
    }
    match open(from) {
        Ok(()) => OPENING.into(),
        Err(error) => format!("Bridge couldn't be opened: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "9b6f0a52-1c2d-4e3f-8a9b-0c1d2e3f4a5b";

    fn claude(command: &str, id: &str) -> Verdict {
        decide("claude", &json!({ "session_id": id, "command_name": command, "prompt": format!("/{command}") }).to_string())
    }
    fn codex(prompt: &str) -> Verdict {
        decide("codex", &json!({ "session_id": ID, "prompt": prompt }).to_string())
    }

    #[test]
    fn the_command_opens_its_own_chat() {
        let from = |harness| Verdict::Open(ContinueFrom::new(harness, ID).unwrap());
        assert_eq!(claude("bridge", ID), from("claude"));
        assert_eq!(claude("bridge:bridge", ID), from("claude"));
        assert_eq!(codex("$bridge"), from("codex"));
        assert_eq!(codex(" $bridge\n"), from("codex"));
        assert_eq!(codex("[$bridge](/home/me/.agents/skills/bridge/SKILL.md)"), from("codex"));
    }

    #[test]
    fn every_other_prompt_passes_untouched() {
        for prompt in ["", "hello", "$bridgehead", "use $bridge to explain bridges", "$bridge now", "[$bridge](a) and [b](c)", "[$bridge](a\nb)"] {
            assert_eq!(codex(prompt), Verdict::Pass, "{prompt}");
        }
        assert_eq!(claude("review", ID), Verdict::Pass);
        assert_eq!(decide("opencode", r#"{"prompt":"$bridge"}"#), Verdict::Pass);
        for broken in ["", "null", "[]", "{", r#"{"prompt":7}"#] {
            assert_eq!(decide("codex", broken), Verdict::Pass, "{broken}");
        }
    }

    #[test]
    fn a_command_without_a_usable_chat_id_says_so() {
        for id in ["", "../../etc/passwd", "--open", "a b"] {
            assert!(matches!(claude("bridge", id), Verdict::Refuse(_)), "{id}");
        }
    }

    /// Random edits of real hook inputs and launch arguments. Whatever comes
    /// in, only the exact command with a plain id may open a chat.
    #[test]
    fn mangled_input_never_opens_anything_but_a_plain_id() {
        let seeds = [
            json!({ "session_id": ID, "command_name": "bridge", "prompt": "/bridge" }).to_string(),
            json!({ "session_id": ID, "prompt": "$bridge" }).to_string(),
            json!({ "session_id": "ses_01hzy", "prompt": "[$bridge](/a/SKILL.md)", "cwd": "/work" }).to_string(),
        ];
        let pieces = ["\"", "\\", "{", "}", ",", "\u{0}", "../", "--open", "é", " ", "$bridge", "bridge", "null", "\\u0024", "\n"];
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut next = |below: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % below as u64) as usize
        };
        let mut opened = 0;
        for _ in 0..60_000 {
            let mut text: Vec<char> = seeds[next(seeds.len())].chars().collect();
            for _ in 0..next(4) {
                let at = next(text.len().max(1));
                match next(3) {
                    0 if !text.is_empty() => drop(text.remove(at)),
                    0 | 1 => text.splice(at..at, pieces[next(pieces.len())].chars()).for_each(drop),
                    _ => text.truncate(at.max(1)),
                }
            }
            let input: String = text.into_iter().collect();
            for harness in ["claude", "codex"] {
                let Verdict::Open(from) = decide(harness, &input) else { continue };
                opened += 1;
                let value: Value = serde_json::from_str(&input).unwrap();
                let id = from.native_session_id();
                assert_eq!(value["session_id"], id, "{input}");
                assert!(!id.starts_with('-') && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'), "{input}");
                assert_eq!(from.harness(), harness);
                match harness {
                    "claude" => assert!(value["command_name"] == "bridge" || value["command_name"] == "bridge:bridge", "{input}"),
                    _ => assert!(value["prompt"].as_str().unwrap().contains("$bridge"), "{input}"),
                }
            }
        }
        assert!(opened > 1_000, "the untouched seeds still open: {opened}");
    }

    #[test]
    fn the_answer_stops_the_turn() {
        let answer: Value = serde_json::from_str(&answer("why \"quoted\"")).unwrap();
        assert_eq!(answer, json!({ "decision": "block", "reason": "why \"quoted\"" }));
    }

    #[test]
    fn a_command_let_out_of_the_codex_sandbox_is_not_confined() {
        let folder = tempfile::tempdir().unwrap();
        let marks = |names: &[&str]| names.iter().map(|name| (*name).to_owned()).collect::<Vec<_>>();
        let blocked_network = marks(&["PATH", "CODEX_SANDBOX_NETWORK_DISABLED"]);
        assert!(!is_confined(&blocked_network, Some(folder.path())));
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0, "the check leaves nothing behind");

        let file = folder.path().join("file");
        std::fs::write(&file, b"").unwrap();
        let unwritable = file.join("data");
        assert!(is_confined(&blocked_network, Some(&unwritable)));
        assert!(is_confined(&marks(&["CODEX_SANDBOX"]), Some(folder.path())));
        assert!(!is_confined(&marks(&["PATH"]), Some(&unwritable)), "no sandbox, nothing to refuse");
    }

    #[test]
    fn a_started_bridge_drops_the_agents_marks_and_keeps_its_folders() {
        for marker in ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID", "CODEX_SANDBOX_NETWORK_DISABLED"] {
            assert!(is_agent_marker(marker), "{marker}");
        }
        for kept in ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CODEX_HOME", "BRIDGE_DATA_DIR", "PATH"] {
            assert!(!is_agent_marker(kept), "{kept}");
        }
    }
}
