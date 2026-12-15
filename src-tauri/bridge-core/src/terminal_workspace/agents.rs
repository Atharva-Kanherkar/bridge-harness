//! Agent CLIs a person types into a plain shell, and what each conversation
//! is called.
//!
//! The PTY says which process holds the terminal, and its arguments say
//! whether that is an agent CLI. Every agent CLI also names its conversation
//! in the window title. Both work the same for a typed agent and one Bridge
//! launched, and neither reads a transcript.
use super::{key_of, rollout_session, state_call, SessionStores};
use crate::{diagnostics, events::CoreEvent, BridgeCore};
use bridge_protocol::messages::TerminalRecord;
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, PoisonError};
use std::time::Duration;

/// Output arrives in bursts; look once a burst has had time to settle.
const SETTLE: Duration = Duration::from_millis(250);
/// An agent draws before it takes the keyboard, then may go quiet. Look again
/// this often, this many times, before waiting for its next output.
const RETRY: Duration = Duration::from_millis(500);
const RETRIES: u8 = 20;
const TITLE_LIMIT: usize = 120;

/// Executable names, and the agent each one is.
const BINARIES: [(&str, &str); 5] =
    [("claude", "claude"), ("codex", "codex"), ("opencode", "opencode"), ("cursor-agent", "cursor"), ("grok", "grok")];
/// Where each package installs, for an entry point with a name of its own
/// (`cli.js`). Never a bare word: a project folder may be called `codex`.
const PACKAGES: [(&str, &str); 4] = [
    ("@anthropic-ai/claude-code", "claude"),
    ("@openai/codex", "codex"),
    ("opencode-ai", "opencode"),
    ("cursor-agent/versions", "cursor"),
];
/// Programs whose first plain argument is the one that matters. Cursor's
/// launcher runs a bundled node under the name `agent`.
const HOSTS: [&str; 14] =
    ["node", "bun", "deno", "npx", "bunx", "npm", "pnpm", "yarn", "sh", "bash", "zsh", "dash", "fish", "agent"];

fn file_name(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    [".js", ".mjs", ".cjs"].iter().find_map(|ending| name.strip_suffix(ending)).unwrap_or(name)
}

/// The agent a program path or package name stands for.
fn named(program: &str) -> Option<&'static str> {
    // `@openai/codex@latest`: the version is not part of the name.
    let program = match program.rfind('@') {
        Some(at) if at > 0 && !program[at..].contains('/') => &program[..at],
        _ => program,
    };
    let path = format!("/{program}/");
    binary(program).or_else(|| PACKAGES.iter().find(|(package, _)| path.contains(&format!("/{package}/"))).map(|(_, agent)| *agent))
}

fn binary(program: &str) -> Option<&'static str> {
    BINARIES.iter().find(|(name, _)| *name == file_name(program)).map(|(_, agent)| *agent)
}

/// The agent CLI these process arguments run, when they run one.
pub(super) fn identify(args: &[String]) -> Option<&'static str> {
    // npm replaces its own arguments with one line, `npm exec @openai/codex`.
    let first = args.first()?;
    let split: Vec<String>;
    let args = match first.split_once(' ') {
        Some((program, _)) if HOSTS.contains(&file_name(program)) => {
            split = first.split_whitespace().map(str::to_owned).collect();
            &split
        }
        _ => args,
    };
    // A login shell is `-zsh`.
    let program = args.first()?.trim_start_matches('-');
    if let Some(agent) = binary(program) {
        return Some(agent);
    }
    // `sh -c "vim notes/claude"` is a command line, not a script path.
    let inline = args.get(1).is_some_and(|arg| arg.starts_with('-') && !arg.starts_with("--") && arg.ends_with('c'));
    if !HOSTS.contains(&file_name(program)) || inline {
        return None;
    }
    args.iter()
        .skip(1)
        .find(|arg| !arg.starts_with('-') && !["exec", "dlx", "x"].contains(&arg.as_str()))
        .and_then(|script| named(script))
}

/// What a window title says about the conversation.
#[derive(Debug, PartialEq)]
pub(super) enum WindowTitle {
    Topic(String),
    /// The agent's own name: it runs, and the conversation has no topic yet.
    NoTopic,
    /// Nothing about the conversation, such as the blank title on exit.
    Silent,
}

/// Read an agent's window title. Claude sends `✳ SQLite WAL growth`, Codex
/// `⠙ SQLite WAL growth | project`, OpenCode `OC | SQLite WAL growth`.
pub(super) fn read_title(agent: &str, raw: &str, cwd: &str) -> WindowTitle {
    let text: String = raw.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let mut words = text.split_whitespace().peekable();
    // A leading word made only of symbols is a spinner or a status mark.
    while words.next_if(|word| word.chars().all(|c| !c.is_ascii() && !c.is_alphanumeric())).is_some() {}
    let mut title = words.collect::<Vec<_>>().join(" ");
    if title.is_empty() {
        return WindowTitle::Silent;
    }
    if agent == "opencode" {
        title = title.strip_prefix("OC | ").unwrap_or(&title).to_owned();
    }
    if agent == "codex" {
        let waiting = |part: &&str| part.starts_with('[') && part.ends_with("Action Required");
        let is_folder = |part: &&str| Path::new(cwd).iter().any(|folder| folder == *part);
        if let Some(topic) = title.split(" | ").find(|part| !waiting(part) && !is_folder(part)) {
            title = topic.to_owned();
        } else {
            let asks = title.split(" | ").any(|part| waiting(&part));
            return if asks { WindowTitle::Silent } else { WindowTitle::NoTopic };
        }
    }
    let lower = title.to_lowercase();
    let own_name = [agent, "cursor-agent"]
        .iter()
        .filter_map(|name| lower.strip_prefix(name))
        .any(|rest| ["", " code", " agent", " cli"].contains(&rest));
    // A shell may set the title to the command it is about to run.
    let command = BINARIES.iter().any(|(name, _)| title.strip_prefix(name).is_some_and(|rest| rest.starts_with(" -")));
    if own_name || command {
        return WindowTitle::NoTopic;
    }
    WindowTitle::Topic(title.chars().take(TITLE_LIMIT).collect())
}

// --- the process in front ------------------------------------------------------

/// The process that holds a terminal, and whether it reads single keys. A CLI
/// that answers once and ends (`claude -p`, `codex exec`) leaves the terminal
/// in line mode, so it never counts as a session.
#[derive(Clone, Copy)]
struct Front {
    pid: libc::pid_t,
    raw: bool,
}

/// `None` once this terminal's process is gone; `Some(None)` when the PTY
/// cannot say who holds it.
fn front(core: &BridgeCore, runtime_id: &str, epoch: u64) -> Option<Option<Front>> {
    let runtimes = core.runtimes.lock().unwrap_or_else(PoisonError::into_inner);
    let runtime = runtimes.get(runtime_id).filter(|runtime| runtime.epoch == epoch)?;
    let (Some(pid), Some(fd)) = (runtime.master.process_group_leader(), runtime.master.as_raw_fd()) else {
        return Some(None);
    };
    let mut modes = std::mem::MaybeUninit::<libc::termios>::zeroed();
    // SAFETY: `fd` is the PTY this runtime owns, kept open by the lock, and
    // tcgetattr fills the termios it is given; zeroed is a valid one.
    let modes = unsafe { (libc::tcgetattr(fd, modes.as_mut_ptr()) == 0).then(|| modes.assume_init()) };
    Some(Some(Front { pid, raw: modes.is_some_and(|modes| modes.c_lflag & libc::ICANON == 0) }))
}

/// A process's arguments, from the NUL-separated block macOS keeps:
/// the count, the executable path, padding, then the arguments.
#[cfg(any(target_os = "macos", test))]
fn parse_argument_block(block: &[u8]) -> Option<Vec<String>> {
    let (count, rest) = block.split_first_chunk::<4>()?;
    let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
    let path_end = rest.iter().position(|byte| *byte == 0)?;
    let start = path_end + rest[path_end..].iter().position(|byte| *byte != 0)?;
    Some(rest[start..].split(|byte| *byte == 0).take(count).map(|arg| String::from_utf8_lossy(arg).into_owned()).collect())
}

#[cfg(target_os = "macos")]
fn process_args(pid: libc::pid_t) -> Option<Vec<String>> {
    let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size = 0_usize;
    // SAFETY: the first call only asks for the size; the second writes at most
    // `size` bytes into a buffer of that size and reports what it wrote.
    unsafe {
        if libc::sysctl(name.as_mut_ptr(), 3, std::ptr::null_mut(), &mut size, std::ptr::null_mut(), 0) != 0 {
            return None;
        }
        let mut block = vec![0_u8; size];
        if libc::sysctl(name.as_mut_ptr(), 3, block.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) != 0 {
            return None;
        }
        block.truncate(size);
        parse_argument_block(&block)
    }
}

#[cfg(target_os = "macos")]
fn process_cwd(pid: libc::pid_t) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut info = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
    let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_vnodepathinfo>()).ok()?;
    // SAFETY: the kernel writes at most `size` bytes into a struct of that
    // size, and every bit pattern is a valid one.
    let info = unsafe {
        let wrote = libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, info.as_mut_ptr().cast(), size);
        (wrote == size).then(|| info.assume_init())
    }?;
    let path: Vec<u8> = info.pvi_cdir.vip_path.iter().flatten().take_while(|byte| **byte != 0).map(|byte| byte.to_ne_bytes()[0]).collect();
    (!path.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(&path)))
}

#[cfg(not(target_os = "macos"))]
fn process_args(pid: libc::pid_t) -> Option<Vec<String>> {
    let block = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let block = block.strip_suffix(&[0]).unwrap_or(&block);
    (!block.is_empty()).then(|| block.split(|byte| *byte == 0).map(|arg| String::from_utf8_lossy(arg).into_owned()).collect())
}

#[cfg(not(target_os = "macos"))]
fn process_cwd(pid: libc::pid_t) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
}

// --- the conversation an agent is in -------------------------------------------

/// The session a running Claude is in, from the file it keeps per process
/// beside its projects. The start time rules out a file left by an older
/// process with the same id.
pub(super) fn claude_session(projects: &Path, pid: libc::pid_t, started: DateTime<Utc>) -> Option<String> {
    let file = projects.parent()?.join("sessions").join(format!("{pid}.json"));
    let value: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    let at = DateTime::from_timestamp_millis(value.get("startedAt")?.as_i64()?)?;
    if at + chrono::Duration::seconds(60) < started {
        return None;
    }
    let id = value.get("sessionId")?.as_str()?;
    uuid::Uuid::parse_str(id).ok()?;
    Some(id.to_owned())
}

/// One agent process, and what Bridge has stored about it.
pub(super) struct AgentRun {
    pid: libc::pid_t,
    agent: String,
    cwd: String,
    started: DateTime<Utc>,
    title: Option<String>,
    session: Option<String>,
}

impl AgentRun {
    /// The agent Bridge launched as the terminal's own process.
    pub(super) fn launched(record: &TerminalRecord, pid: Option<u32>) -> Option<Self> {
        Some(Self {
            pid: libc::pid_t::try_from(pid?).ok()?,
            agent: record.agent_id.clone()?,
            cwd: record.cwd.clone(),
            started: Utc::now(),
            title: record.agent_title.clone(),
            session: record.agent_session_id.clone(),
        })
    }

    /// Take in a window title. Returns the record fields it changes.
    fn hear(&mut self, raw: &str, changes: &mut Map<String, Value>) {
        let title = match read_title(&self.agent, raw, &self.cwd) {
            WindowTitle::Topic(title) => Some(title),
            WindowTitle::NoTopic => None,
            WindowTitle::Silent => return,
        };
        if title == self.title {
            return;
        }
        // The topic went away: `/clear` or `/new` began another conversation.
        if title.is_none() && self.agent == "codex" {
            self.session = None;
            self.started = Utc::now();
            changes.insert("agentSessionId".into(), Value::Null);
        }
        changes.insert("agentTitle".into(), json!(title));
        self.title = title;
    }

    /// Learn which conversation the agent is in, so Resume finds it.
    fn locate(&mut self, stores: &SessionStores, changes: &mut Map<String, Value>) {
        let session = match self.agent.as_str() {
            // Claude's file follows `/clear` and `/resume`.
            "claude" => stores.claude_projects.as_deref().and_then(|projects| claude_session(projects, self.pid, self.started)),
            // Codex writes its rollout with the first turn, as it gets a title.
            "codex" if self.session.is_none() && self.title.is_some() => {
                rollout_session(&stores.codex_homes, &self.cwd, &self.started.to_rfc3339())
            }
            _ => None,
        };
        if session.is_some() && session != self.session {
            changes.insert("agentSessionId".into(), json!(session));
            self.session = session;
        }
    }
}

/// Follow one terminal until its process ends. Each message is one read of
/// its output, with the window title that read set, if any.
pub(super) fn watch(core: &Arc<BridgeCore>, record: &TerminalRecord, epoch: u64, mut run: Option<AgentRun>, output: &mpsc::Receiver<Option<String>>) {
    let runtime_id = key_of(record);
    let stores = SessionStores::machine();
    // Who holds the terminal, and since when, before it is known as an agent.
    let mut holder: Option<(libc::pid_t, DateTime<Utc>)> = None;
    let mut retries = 0_u8;
    loop {
        let first = if retries == 0 {
            let Ok(title) = output.recv() else { return };
            title
        } else {
            retries -= 1;
            match output.recv_timeout(RETRY) {
                Ok(title) => title,
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        };
        std::thread::sleep(SETTLE);
        let title = output.try_iter().fold(first, |last, next| next.or(last));
        let Some(front) = front(core, &runtime_id, epoch) else { return };
        let Some(front) = front else { continue };
        let mut changes = Map::new();
        if run.as_ref().is_none_or(|run| run.pid != front.pid) {
            let arrived = holder.is_none_or(|(pid, _)| pid != front.pid);
            let since = holder.filter(|_| !arrived).map_or_else(Utc::now, |(_, since)| since);
            holder = Some((front.pid, since));
            let Some(agent) = process_args(front.pid).and_then(|args| identify(&args)) else {
                retries = 0;
                continue;
            };
            if !front.raw {
                if arrived {
                    retries = RETRIES;
                }
                continue;
            }
            retries = 0;
            let cwd = process_cwd(front.pid).map_or_else(|| record.cwd.clone(), |cwd| cwd.to_string_lossy().into_owned());
            changes.insert("agentId".into(), json!(agent));
            changes.insert("agentStartedAt".into(), json!(since.to_rfc3339()));
            changes.insert("agentTitle".into(), Value::Null);
            changes.insert("agentSessionId".into(), Value::Null);
            changes.insert("cwd".into(), json!(cwd));
            run = Some(AgentRun { pid: front.pid, agent: agent.into(), cwd, started: since, title: None, session: None });
        }
        let Some(run) = run.as_mut() else { continue };
        if let Some(title) = &title {
            run.hear(title, &mut changes);
        }
        if title.is_some() || !changes.is_empty() {
            run.locate(&stores, &mut changes);
        }
        if changes.is_empty() {
            continue;
        }
        changes.insert("generation".into(), json!(record.generation));
        match state_call::<TerminalRecord>(core, json!({"op":"update", "key":runtime_id, "changes":changes})) {
            Ok(_) => core.events.publish(CoreEvent::TerminalChanged {
                session_id: record.workspace_id.clone(),
                terminal_id: record.terminal_id.clone(),
            }),
            Err(error) => diagnostics::record(&format!("terminal agent session failed: {error}")),
        }
    }
}

#[cfg(test)]
mod tests;
