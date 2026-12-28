//! Signing an agent in for Bridge Cloud, once, on the person's own computer.
//!
//! The agent's own program does it, the way it does for this computer: it
//! opens the person's browser and gets a sign-in of its own. That one goes to
//! the projects server, which keeps it encrypted for the person's cloud
//! chats. The sign-in this computer uses is neither read nor changed.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant};

use bridge_protocol::messages as wire;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, PtySize};
use serde_json::json;

use crate::runtime::BridgeCore;
use crate::BridgeError;

/// How long the person has to finish in the browser.
const PATIENCE: Duration = Duration::from_secs(10 * 60);
struct Attempt {
    number: u64,
    state: wire::CloudAgentSignIn,
    killer: Option<Box<dyn ChildKiller + Send + Sync>>,
}

static ATTEMPTS: LazyLock<Mutex<HashMap<String, Attempt>>> = LazyLock::new(Mutex::default);

fn attempts() -> std::sync::MutexGuard<'static, HashMap<String, Attempt>> {
    ATTEMPTS.lock().unwrap_or_else(PoisonError::into_inner)
}

fn waiting() -> wire::CloudAgentSignIn {
    wire::CloudAgentSignIn { state: wire::CloudAgentSignInState::Waiting, problem: None }
}

fn failed(problem: impl Into<String>) -> wire::CloudAgentSignIn {
    wire::CloudAgentSignIn { state: wire::CloudAgentSignInState::Failed, problem: Some(problem.into()) }
}

/// Start signing `agent` in, or say how the running attempt goes. Starting
/// again ends the attempt before: only one can own the browser's way back.
pub(crate) fn sign_in(core: &Arc<BridgeCore>, params: &wire::SignInCloudAgentParams) -> Result<wire::CloudAgentSignIn, BridgeError> {
    let agent = params.agent.as_str();
    if !params.start {
        return Ok(attempts().get(agent).map_or_else(|| failed("No sign-in is running."), |attempt| attempt.state.clone()));
    }
    let flow: fn(&str, u64) -> Result<serde_json::Value, String> = match agent {
        "claude" => claude,
        "codex" => codex,
        _ => return Err(BridgeError::Invalid("This agent signs in with an API key.".into())),
    };
    let number = {
        let mut attempts = attempts();
        let number = attempts.get(agent).map_or(0, |attempt| attempt.number) + 1;
        if let Some(mut killer) = attempts.insert(agent.to_owned(), Attempt { number, state: waiting(), killer: None }).and_then(|old| old.killer) {
            killer.kill().ok();
        }
        number
    };
    let (core, agent) = (core.clone(), agent.to_owned());
    std::thread::spawn(move || {
        let state = flow(&agent, number).and_then(|values| keep(&core, &agent, values)).map_or_else(failed, |()| wire::CloudAgentSignIn { state: wire::CloudAgentSignInState::Done, problem: None });
        if let Some(attempt) = attempts().get_mut(&agent).filter(|attempt| attempt.number == number) {
            (attempt.state, attempt.killer) = (state, None);
        }
    });
    Ok(waiting())
}

fn keep(core: &Arc<BridgeCore>, agent: &str, values: serde_json::Value) -> Result<(), String> {
    let call = wire::CallCloudProjectsParams { verb: wire::CloudProjectsVerb::Post, path: format!("/v1/agents/{agent}"), body: Some(json!({ "way": "plan", "values": values })) };
    match crate::cloud_sync::projects::call(core, &call) {
        Ok(answer) if answer.status == 200 => Ok(()),
        Ok(answer) => Err(format!("Bridge Cloud did not keep the sign-in ({}). Try again.", answer.status)),
        Err(error) => Err(error.to_string()),
    }
}

/// `claude setup-token` makes a token for computers without a browser. It
/// shows it on a terminal and nowhere else.
fn claude(agent: &str, number: u64) -> Result<serde_json::Value, String> {
    let binary = crate::managed_runtime::managed_entrypoint("claude").or_else(|| crate::binary::resolve("claude")).ok_or("Claude is not installed on this Mac.")?;
    let mut command = CommandBuilder::new(binary);
    command.arg("setup-token");
    for name in ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] {
        command.env_remove(name);
    }
    let output = run(command, agent, number, |output| claude_token(output).is_some() && output.contains("Store this token"))?;
    let token = claude_token(&output).ok_or("The sign-in to Claude was not finished. Try again.")?;
    Ok(json!({ "token": token }))
}

/// What `claude setup-token` prints once, good for a year.
fn claude_token(output: &str) -> Option<&str> {
    let found = &output[output.find("sk-ant-oat")?..];
    let end = found.find(|char: char| !char.is_ascii_alphanumeric() && !"_-".contains(char)).unwrap_or(found.len());
    (end >= 30).then(|| &found[..end])
}

/// A home of its own, so this sign-in and the one of this Mac never renew
/// each other away.
fn codex(agent: &str, number: u64) -> Result<serde_json::Value, String> {
    let binary = crate::codex_adapter::resolve_runtime().ok_or("Codex is not installed on this Mac.")?;
    let home = tempfile::tempdir().map_err(|error| error.to_string())?;
    std::fs::write(home.path().join("config.toml"), "cli_auth_credentials_store = \"file\"\n").map_err(|error| error.to_string())?;
    let mut command = CommandBuilder::new(binary);
    command.arg("login");
    command.env("CODEX_HOME", home.path());
    command.env_remove("OPENAI_API_KEY");
    run(command, agent, number, |_| false)?;
    codex_sign_in(home.path()).ok_or_else(|| "The sign-in to Codex was not finished. Try again.".into())
}

fn codex_sign_in(home: &Path) -> Option<serde_json::Value> {
    let auth = std::fs::read_to_string(home.join("auth.json")).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&auth).ok()?;
    parsed.pointer("/tokens/refresh_token")?.as_str()?;
    Some(json!({ "auth": auth }))
}

/// Run a sign-in to its end, or until `enough` has been read, and give what
/// it showed. The terminal is wide, so that nothing it shows is broken up.
fn run(mut command: CommandBuilder, agent: &str, number: u64, enough: impl Fn(&str) -> bool) -> Result<String, String> {
    crate::terminal_workspace::pty_environment(&mut command);
    if let Some(home) = std::env::var_os("HOME") {
        command.cwd(home);
    }
    let pty = native_pty_system().openpty(PtySize { rows: 50, cols: 1_000, pixel_width: 0, pixel_height: 0 }).map_err(|error| error.to_string())?;
    let mut child = pty.slave.spawn_command(command).map_err(|error| error.to_string())?;
    drop(pty.slave);
    let mut reader = pty.master.try_clone_reader().map_err(|error| error.to_string())?;
    // Ink-based programs wait for a terminal that can be written to.
    let _writer = pty.master.take_writer().map_err(|error| error.to_string())?;
    match attempts().get_mut(agent).filter(|attempt| attempt.number == number) {
        Some(attempt) => attempt.killer = Some(child.clone_killer()),
        None => {
            child.kill().ok();
            return Err("Another sign-in was started.".into());
        }
    }
    let mut late = child.clone_killer();
    let (over, finished) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        if finished.recv_timeout(PATIENCE) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
            late.kill().ok();
        }
    });
    let (mut output, mut text, mut bytes) = (String::new(), crate::terminal_workspace::Utf8Stream::default(), [0_u8; 8_192]);
    let started = Instant::now();
    while let Ok(count) = crate::terminal_workspace::read_pty(&mut reader as &mut dyn Read, &mut bytes) {
        if count == 0 {
            break;
        }
        output.push_str(&text.push(&bytes[..count]));
        if enough(&output) {
            child.kill().ok();
            break;
        }
    }
    drop(over);
    crate::terminal_workspace::settle_exit(child.as_mut());
    if started.elapsed() >= PATIENCE {
        return Err("The sign-in took too long. Try again.".into());
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_token_is_found_among_what_claude_shows() {
        let token = format!("sk-ant-oat{}", "01-not_a-real-token-000");
        assert_eq!(claude_token(&format!("Your token:\r\n\u{1b}[33m{token}\u{1b}[39m\r\nStore this token")), Some(token.as_str()));
        assert_eq!(claude_token("sk-ant-oat01-cut"), None);
        assert_eq!(claude_token("Paste code here"), None);
    }

    #[test]
    fn only_a_finished_codex_sign_in_is_sent() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(codex_sign_in(home.path()), None);
        for unfinished in ["", "{}", r#"{"tokens":{"refresh_token":null}}"#] {
            std::fs::write(home.path().join("auth.json"), unfinished).unwrap();
            assert_eq!(codex_sign_in(home.path()), None, "{unfinished}");
        }
        let auth = r#"{"tokens":{"refresh_token":"not-a-real-token"}}"#;
        std::fs::write(home.path().join("auth.json"), auth).unwrap();
        assert_eq!(codex_sign_in(home.path()), Some(json!({ "auth": auth })));
    }

    #[cfg(unix)]
    #[test]
    fn a_sign_in_is_read_as_soon_as_it_shows_and_a_new_one_ends_it() {
        let shell = |script: &str| {
            let mut command = CommandBuilder::new("/bin/sh");
            command.args(["-c", script]);
            command
        };
        let begin = |agent: &str, number| attempts().insert(agent.into(), Attempt { number, state: waiting(), killer: None });
        begin("reads", 1);
        let output = run(shell("echo open the page; echo done-token; sleep 60"), "reads", 1, |output| output.contains("done-token")).unwrap();
        assert!(output.contains("open the page"));
        begin("reads", 2);
        assert!(run(shell("echo x"), "reads", 1, |_| false).is_err(), "an attempt that was replaced never runs");
    }
}
