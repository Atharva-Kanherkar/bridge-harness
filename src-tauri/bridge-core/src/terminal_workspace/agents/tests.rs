//! testing/fix-fleet-typed-agents.md A1-A2 and T1-T6.
use super::super::tests::{fixture, params, type_line, wait_for};
use super::super::{create, rename, snapshot};
use super::*;
use bridge_protocol::messages::CreateTerminalParams;
use std::os::unix::fs::PermissionsExt;

fn agent_of(args: &[&str]) -> Option<&'static str> {
    identify(&args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>())
}

#[test]
fn a1_process_arguments_name_the_agent() {
    for (args, agent) in [
        (&["claude", "--model", "haiku"][..], "claude"),
        (&["/Users/me/.local/bin/claude"], "claude"),
        (&["node", "/opt/homebrew/bin/codex"], "codex"),
        (&["node", "--no-warnings", "/x/node_modules/@openai/codex/bin/codex.js", "resume"], "codex"),
        (&["/usr/bin/node", "/x/node_modules/@anthropic-ai/claude-code/cli.js"], "claude"),
        (&["npm exec @anthropic-ai/claude-code@latest"], "claude"),
        (&["npx", "-y", "@openai/codex"], "codex"),
        (&["bunx", "opencode-ai@latest"], "opencode"),
        (&["opencode"], "opencode"),
        (&["/bin/sh", "/Users/me/bin/claude"], "claude"),
        (&["/Users/me/.local/bin/cursor-agent", "--use-system-ca"], "cursor"),
        (&["/Users/me/.local/bin/agent", "--use-system-ca", "/x/cursor-agent/versions/2026.08.25/index.js"], "cursor"),
        (&["grok"], "grok"),
    ] {
        assert_eq!(agent_of(args), Some(agent), "{args:?}");
    }
    for args in [
        &["-zsh"][..],
        &["/bin/zsh", "-l"],
        &["vim", "claude"],
        &["git", "log", "--", "codex"],
        &["sh", "-c", "vim notes/claude"],
        &["node", "/Users/me/codex/node_modules/vite/bin/vite.js"],
        &["node", "/Users/me/claude-code/server.js"],
        &["npm", "run", "dev"],
        &["agent"],
        &[],
    ] {
        assert_eq!(agent_of(args), None, "{args:?}");
    }
}

#[test]
fn a1_argument_blocks_split_into_arguments() {
    let mut block = 2_i32.to_ne_bytes().to_vec();
    block.extend_from_slice(b"/bin/sh\0\0\0\0sh\0/x/claude\0HOME=/Users/me\0");
    assert_eq!(parse_argument_block(&block).unwrap(), ["sh", "/x/claude"]);
    assert_eq!(parse_argument_block(b"\0"), None);
    assert_eq!(parse_argument_block(&1_i32.to_ne_bytes()), None);
    let me = libc::pid_t::try_from(std::process::id()).unwrap();
    assert_eq!(process_args(me).unwrap(), std::env::args().collect::<Vec<_>>());
    assert_eq!(process_cwd(me).unwrap(), std::env::current_dir().unwrap());
}

#[test]
fn a2_window_titles_become_topics() {
    let topic = |agent: &str, raw: &str| read_title(agent, raw, "/Users/me/work/api");
    for (agent, raw, title) in [
        ("claude", "✳ SQLite WAL file growth", "SQLite WAL file growth"),
        ("claude", "◐ SQLite WAL file growth", "SQLite WAL file growth"),
        ("claude", "✳ Claude API pricing", "Claude API pricing"),
        ("claude", "✳ /review the diff", "/review the diff"),
        ("codex", "⠙ Explain SQLite WAL growth | api", "Explain SQLite WAL growth"),
        ("codex", "[ ! ] Action Required | Explain SQLite WAL growth | api", "Explain SQLite WAL growth"),
        ("opencode", "OC | SQLite WAL files grow when long-runni…", "SQLite WAL files grow when long-runni…"),
        ("claude", "  two\tspaces  ", "two spaces"),
    ] {
        assert_eq!(topic(agent, raw), WindowTitle::Topic(title.into()), "{agent} {raw}");
    }
    for (agent, raw) in [
        ("claude", "✳ Claude Code"), ("claude", "claude"), ("claude", "claude --model haiku"), ("codex", "⠙ api"),
        ("codex", "work"), ("codex", "codex"), ("opencode", "OpenCode"), ("cursor", "Cursor Agent"), ("cursor", "cursor-agent"), ("grok", "Grok CLI"),
    ] {
        assert_eq!(topic(agent, raw), WindowTitle::NoTopic, "{agent} {raw}");
    }
    for (agent, raw) in [("claude", ""), ("claude", "✳ "), ("codex", "[ . ] Action Required | api")] {
        assert_eq!(topic(agent, raw), WindowTitle::Silent, "{agent} {raw}");
    }
    assert!(matches!(topic("claude", &"x".repeat(500)), WindowTitle::Topic(title) if title.len() == TITLE_LIMIT));
}

#[test]
fn t6_claude_session_comes_from_the_live_process_file() {
    let root = tempfile::tempdir().unwrap();
    let projects = root.path().join("projects");
    std::fs::create_dir_all(root.path().join("sessions")).unwrap();
    let write = |value: Value| std::fs::write(root.path().join("sessions/42.json"), value.to_string()).unwrap();
    let now = Utc::now();
    let id = uuid::Uuid::new_v4().to_string();
    assert_eq!(claude_session(&projects, 42, now), None);
    write(json!({"sessionId": id, "startedAt": now.timestamp_millis()}));
    assert_eq!(claude_session(&projects, 42, now), Some(id.clone()));
    write(json!({"sessionId": id, "startedAt": (now - chrono::Duration::hours(1)).timestamp_millis()}));
    assert_eq!(claude_session(&projects, 42, now), None, "an older process with the same pid left this file");
    write(json!({"sessionId": "--dangerous", "startedAt": now.timestamp_millis()}));
    assert_eq!(claude_session(&projects, 42, now), None);
}

/// A fake agent CLI: raw mode and window titles, as the real ones do, until a
/// key is pressed. With `-p` it answers in line mode and ends.
fn fake_agent(dir: &Path, name: &str, topic: &str) -> String {
    let path = dir.join(name);
    let script = format!(
        "#!/bin/sh\nif [ \"$1\" = -p ]; then printf '\\033]0;{topic}\\007'; sleep 2; echo ANSWER_$1; exit 0; fi\n\
         printf 'drawing\\n'; sleep 0.4; saved=$(stty -g); stty raw -echo\n\
         printf '\\033]0;✳ {name}\\007'; sleep 0.6; printf '\\033]0;✳ {topic}\\007'\n\
         dd bs=1 count=1 2>/dev/null >/dev/null; stty \"$saved\"; printf '\\033]0;\\007'\n"
    );
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path.to_string_lossy().into_owned()
}

#[test]
fn t1_t3_t4_a_typed_agent_becomes_a_titled_session() {
    let root = tempfile::tempdir().unwrap();
    let core = fixture(root.path());
    let mut events = core.events.subscribe();
    let folder = root.path().join("repo");
    std::fs::create_dir_all(&folder).unwrap();
    let claude = fake_agent(root.path(), "claude", "WAL file growth");
    let opencode = fake_agent(root.path(), "opencode", "OC | Retry budgets");
    let shell = create(&core, &params()).unwrap();
    assert_eq!((shell.agent_id, shell.agent_started_at), (None, None));
    type_line(&core, &format!("cd '{}' && '{claude}'\r", folder.display()));
    let titled = wait_for(&core, |s| s.record.agent_title.is_some()).record;
    assert_eq!(titled.agent_id.as_deref(), Some("claude"));
    assert_eq!(titled.agent_title.as_deref(), Some("WAL file growth"));
    assert_eq!(titled.title, "Shell", "the person's own name for it stays free");
    assert_eq!(Path::new(&titled.cwd), folder.canonicalize().unwrap());
    let started = DateTime::parse_from_rfc3339(titled.agent_started_at.as_deref().unwrap()).unwrap();
    assert!(started >= DateTime::parse_from_rfc3339(&titled.created_at).unwrap());
    let mut told = false;
    while let Ok(event) = events.try_recv() {
        told |= matches!(event, CoreEvent::TerminalChanged { terminal_id, .. } if terminal_id == "pane");
    }
    assert!(told, "clients hear about it at once");
    // Back in the shell, its own titles say nothing about the conversation.
    type_line(&core, "q");
    std::thread::sleep(Duration::from_millis(400));
    type_line(&core, "printf '\\033]0;me@host\\007'; echo BACK_$((1+1))\r");
    wait_for(&core, |s| s.ansi.contains("BACK_2"));
    std::thread::sleep(SETTLE * 3);
    let after = snapshot(&core, "w", "pane").unwrap().record;
    assert_eq!(after.agent_id.as_deref(), Some("claude"));
    assert_eq!(after.agent_title.as_deref(), Some("WAL file growth"));
    // Another agent in the same shell takes over.
    type_line(&core, &format!("'{opencode}'\r"));
    let next = wait_for(&core, |s| s.record.agent_title.as_deref() == Some("Retry budgets")).record;
    assert_eq!(next.agent_id.as_deref(), Some("opencode"));
    assert_eq!(next.agent_session_id, None);
    crate::api::close_terminal(&core, "w", "pane").unwrap();
}

#[test]
fn t2_an_agent_that_only_answers_once_is_no_session() {
    let root = tempfile::tempdir().unwrap();
    let core = fixture(root.path());
    let claude = fake_agent(root.path(), "claude", "WAL file growth");
    create(&core, &params()).unwrap();
    type_line(&core, &format!("'{claude}' -p\r"));
    wait_for(&core, |s| s.ansi.contains("ANSWER_-p"));
    std::thread::sleep(SETTLE * 3);
    let record = snapshot(&core, "w", "pane").unwrap().record;
    assert_eq!((record.agent_id, record.agent_title), (None, None));
    crate::api::close_terminal(&core, "w", "pane").unwrap();
}

#[test]
fn t5_a_shell_that_ran_an_agent_restarts_as_a_shell_and_keeps_the_session() {
    let root = tempfile::tempdir().unwrap();
    let core = fixture(root.path());
    let claude = fake_agent(root.path(), "claude", "WAL file growth");
    create(&core, &params()).unwrap();
    type_line(&core, &format!("'{claude}'\r"));
    wait_for(&core, |s| s.record.agent_title.is_some());
    assert_eq!(rename(&core, "w", "pane", "my review").unwrap().agent_title.as_deref(), Some("WAL file growth"));
    type_line(&core, "q");
    std::thread::sleep(Duration::from_millis(400));
    type_line(&core, "exit\r");
    let ended = wait_for(&core, |s| s.record.status == "exited").record;
    let again = create(&core, &CreateTerminalParams { restart: true, ..params() }).unwrap();
    assert_eq!(again.title, "my review");
    assert_eq!(again.agent_id, ended.agent_id);
    assert_eq!(again.agent_title, ended.agent_title);
    assert_eq!(again.agent_started_at, ended.agent_started_at);
    type_line(&core, "echo SHELL_$((2+2))\r");
    wait_for(&core, |s| s.ansi.contains("SHELL_4"));
    crate::api::close_terminal(&core, "w", "pane").unwrap();
}

#[test]
fn t5_a_launched_agent_hears_titles_from_its_own_process() {
    let record = TerminalRecord {
        workspace_id: "w".into(), terminal_id: "pane".into(), generation: "g".into(), title: "codex".into(), cwd: "/x/api".into(),
        agent_id: Some("codex".into()), status: "running".into(), rows: 24, cols: 80, created_at: Utc::now().to_rfc3339(),
        exit_code: None, history_truncated: false, closed_at: None, last_active_at: None, command: None, chat_id: None,
        agent_session_id: Some("kept".into()), agent_title: Some("Old topic".into()), agent_started_at: None,
    };
    let mut run = AgentRun::launched(&record, Some(7)).unwrap();
    let mut hear = |raw: &str| {
        let mut changes = Map::new();
        run.hear(raw, &mut changes);
        Value::Object(changes)
    };
    assert_eq!(hear("⠙ Old topic | api"), json!({}), "a resumed conversation keeps its title");
    assert_eq!(hear(""), json!({}));
    assert_eq!(hear("⠙ New topic | api"), json!({"agentTitle": "New topic"}));
    assert_eq!(hear("⠹ New topic | api"), json!({}), "a spinner frame is not news");
    assert_eq!(hear("api"), json!({"agentTitle": null, "agentSessionId": null}), "/new starts another conversation");
    assert!(AgentRun::launched(&record, None).is_none());
    assert!(AgentRun::launched(&TerminalRecord { agent_id: None, ..record }, Some(7)).is_none());
}
