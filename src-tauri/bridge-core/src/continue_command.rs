//! `/bridge` in other agents: the files that add the command to Claude Code,
//! Codex and OpenCode, and take it away again.
//!
//! Every agent is pointed at one small script in Bridge's data folder, whose
//! path never changes. The script knows where the app is. An app update
//! rewrites the script and leaves the agents' own files alone, so Codex does
//! not ask to approve the hook again.
//!
//! A folder Bridge did not make is never replaced, and a settings file that
//! cannot be read is left as it is; both are reported.

mod ordered;

use crate::capability_projection::{skill_install_root_with_environment, user_config_root, CapabilityEnvironment, CapabilityHarness};
use crate::shared_capabilities::write_atomically;
use ordered::{Object, Raw};
use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const SCRIPT: &str = "bridge-command/bridge";
/// There while the person wants the command.
const ON: &str = "bridge-command/on";
/// There once the person has said no or turned it off, so they are asked one time. Kept beside
/// the command and not in the preferences: it is about this computer.
const ANSWERED: &str = "bridge-command/answered";
/// The config folders the command was added under. A terminal can set them and
/// the desktop not, and removing has to reach both.
const ENVIRONMENTS: &str = "bridge-command/environments.json";
/// In each folder Bridge makes, so it knows the folder as its own.
const OURS: &str = ".made-by-bridge";
/// Set in every agent Bridge runs, so the command knows it is already there.
pub const CHAT_ENV: &str = "BRIDGE_CHAT";
const CODEX_EVENT: &str = "UserPromptSubmit";
const OPENCODE_PLUGIN: &str = "./bridge/tui.js";

pub const AGENTS: [CapabilityHarness; 3] = [CapabilityHarness::Claude, CapabilityHarness::Codex, CapabilityHarness::OpenCode];

/// Where things are on this computer.
pub struct Places {
    pub home: PathBuf,
    pub environment: CapabilityEnvironment,
    pub data_dir: PathBuf,
    /// The Bridge app the script starts.
    pub app: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", content = "reason", rename_all = "camelCase")]
pub enum State {
    Missing,
    /// There, but not what this version of Bridge writes.
    Outdated,
    Installed,
    /// Something of the person's is in the way: why, in their words.
    Blocked(String),
}

type Outcome<T> = Result<T, String>;

/// One file of Bridge's own, inside a folder of Bridge's own.
struct OwnFile {
    path: &'static str,
    text: String,
}

impl Places {
    fn script(&self) -> PathBuf {
        self.data_dir.join(SCRIPT)
    }
    fn config(&self, harness: CapabilityHarness) -> PathBuf {
        user_config_root(harness, &self.home, &self.environment)
    }
    /// The folder Bridge keeps for `harness`.
    fn folder(&self, harness: CapabilityHarness) -> PathBuf {
        match harness {
            CapabilityHarness::OpenCode => self.config(harness).join("bridge"),
            _ => skill_install_root_with_environment(harness, &self.home, &self.environment).join("bridge"),
        }
    }
    /// The person's settings file that needs one entry. Claude Code needs none.
    fn settings(&self, harness: CapabilityHarness) -> Option<PathBuf> {
        match harness {
            CapabilityHarness::Claude => None,
            CapabilityHarness::Codex => Some(self.config(harness).join("hooks.json")),
            CapabilityHarness::OpenCode => Some(self.config(harness).join("tui.json")),
        }
    }
    fn command(&self, harness: CapabilityHarness) -> String {
        format!("{} {}", quoted(&self.script()), harness.as_str())
    }
    /// The same computer seen with another set of config folders.
    fn seen_from(&self, environment: CapabilityEnvironment) -> Places {
        Places { home: self.home.clone(), environment, data_dir: self.data_dir.clone(), app: self.app.clone() }
    }
    /// Whether Claude Code and Codex keep their skills in one folder, linked together.
    fn shares_skills(&self) -> bool {
        let real = |harness| fs::canonicalize(skill_install_root_with_environment(harness, &self.home, &self.environment)).ok();
        real(CapabilityHarness::Codex).is_some_and(|codex| real(CapabilityHarness::Claude) == Some(codex))
    }
    /// The command as a hook. Without the script it does nothing, so deleting
    /// Bridge's data folder does not break every prompt.
    fn hook(&self, harness: CapabilityHarness) -> String {
        format!("test ! -x {} || {}", quoted(&self.script()), self.command(harness))
    }
    /// Whether the person uses `harness`: its config folder is there.
    pub fn has(&self, harness: CapabilityHarness) -> bool {
        self.config(harness).is_dir()
    }
}

/// `path` as one word of a shell command.
fn quoted(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', r"'\''"))
}

fn script_text(app: &Path) -> String {
    include_str!("continue_command/bridge.sh").replace("@APP@", &quoted(app))
}

fn own_files(places: &Places, harness: CapabilityHarness) -> Vec<OwnFile> {
    let command = places.command(harness);
    let pretty = |value: Value| format!("{value:#}\n");
    let file = |path, text| OwnFile { path, text };
    match harness {
        CapabilityHarness::Claude => vec![
            file(".claude-plugin/plugin.json", pretty(json!({
                "name": "bridge",
                "version": "1.0.0",
                "description": "Continue this chat in Bridge",
            }))),
            file("hooks/hooks.json", pretty(json!({ "hooks": { "UserPromptExpansion": [
                { "matcher": "^(bridge:)?bridge$", "hooks": [{ "type": "command", "command": places.hook(harness), "timeout": 10 }] },
            ] } }))),
            file("SKILL.md", include_str!("continue_command/claude.md").replace("@COMMAND@", &command)),
        ],
        // One folder holds one SKILL.md, and Claude Code cannot do without its own.
        CapabilityHarness::Codex if places.shares_skills() && places.has(CapabilityHarness::Claude) => {
            vec![file("agents/openai.yaml", include_str!("continue_command/openai.yaml").to_owned())]
        }
        CapabilityHarness::Codex => vec![
            file("SKILL.md", include_str!("continue_command/codex.md").replace("@COMMAND@", &command)),
            file("agents/openai.yaml", include_str!("continue_command/openai.yaml").to_owned()),
        ],
        CapabilityHarness::OpenCode => vec![file(
            "tui.js",
            include_str!("continue_command/opencode.js").replace("\"@SCRIPT@\"", &json!(places.script()).to_string()),
        )],
    }
}

/// Whether the person said yes to the command.
pub fn is_on(places: &Places) -> bool {
    places.data_dir.join(ON).is_file()
}

fn read_environments(places: &Places) -> Outcome<Vec<CapabilityEnvironment>> {
    let path = places.data_dir.join(ENVIRONMENTS);
    match fs::read(&path) {
        Ok(text) => serde_json::from_slice(&text).map_err(|_| unreadable(&path)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(unreadable(&path)),
    }
}

/// `places` as it is now, then as every earlier copy of Bridge saw it.
fn everywhere(places: &Places) -> Outcome<Vec<Places>> {
    let mut seen = vec![places.environment.clone()];
    for environment in read_environments(places)? {
        if !seen.contains(&environment) {
            seen.push(environment);
        }
    }
    Ok(seen.into_iter().map(|environment| places.seen_from(environment)).collect())
}

/// One answer for an agent with several config folders: the one that needs attention.
fn worst(states: Vec<State>) -> Option<State> {
    let first = states.first()?.clone();
    if let Some(blocked) = states.iter().find(|state| matches!(state, State::Blocked(_))) {
        return Some(blocked.clone());
    }
    Some(if states.iter().all(|state| *state == first) { first } else { State::Outdated })
}

type Agents = Vec<(CapabilityHarness, State)>;

/// `act` on each agent, in every place that has it or still has Bridge's files.
fn each(places: &[Places], act: fn(&Places, CapabilityHarness) -> State) -> Agents {
    AGENTS
        .into_iter()
        .filter_map(|harness| {
            let states = places.iter().filter(|place| place.has(harness) || status(place, harness) != State::Missing).map(|place| act(place, harness)).collect();
            worst(states).map(|state| (harness, state))
        })
        .collect()
}

/// What each agent on this computer has now.
pub fn overview(places: &Places) -> Outcome<Agents> {
    Ok(each(&everywhere(places)?, status))
}

fn mark(places: &Places, name: &str) -> Outcome<()> {
    let path = places.data_dir.join(name);
    write_atomically(&path, b"", 0o644).map_err(|error| format!("Bridge can't write {}: {error}", path.display()))
}

/// Whether the person has said yes or no.
pub fn is_answered(places: &Places) -> bool {
    is_on(places) || places.data_dir.join(ANSWERED).is_file()
}

/// The person said no. Nothing is added and nothing is asked again.
pub fn decline(places: &Places) -> Outcome<()> {
    mark(places, ANSWERED)
}

/// Add the command to every agent on this computer, now and as they arrive.
pub fn turn_on(places: &Places) -> Outcome<Agents> {
    // Turned on last, so a yes that failed is not acted on at the next start.
    let everywhere = remember(places)?;
    mark(places, ON)?;
    Ok(each(&everywhere, install))
}

/// Take the command away everywhere. The script stays, because an agent that
/// is running now still has the hook in memory.
pub fn turn_off(places: &Places) -> Outcome<Agents> {
    let gone = |name: &str| {
        let path = places.data_dir.join(name);
        match fs::remove_file(&path) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(format!("Bridge can't remove {}: {error}", path.display())),
            _ => Ok(()),
        }
    };
    mark(places, ANSWERED)?;
    gone(ON)?;
    let agents = each(&everywhere(places)?, remove);
    // What could not be removed is still known the next time.
    if !agents.iter().any(|(_, state)| matches!(state, State::Blocked(_))) {
        gone(ENVIRONMENTS)?;
    }
    Ok(agents)
}

/// Bring the command up to date, if the person wants it.
pub fn refresh(places: &Places) -> Outcome<Agents> {
    if !is_on(places) {
        return Ok(Vec::new());
    }
    Ok(each(&remember(places)?, install))
}

/// `everywhere`, with the config folders of today kept for later.
fn remember(places: &Places) -> Outcome<Vec<Places>> {
    let everywhere = everywhere(places)?;
    let known: Vec<&CapabilityEnvironment> = everywhere.iter().map(|place| &place.environment).collect();
    if read_environments(places)?.len() != known.len() {
        let path = places.data_dir.join(ENVIRONMENTS);
        let text = serde_json::to_vec(&known).map_err(|error| error.to_string())?;
        write_atomically(&path, &text, 0o600).map_err(|error| format!("Bridge can't write {}: {error}", path.display()))?;
    }
    Ok(everywhere)
}

/// Whether `skill` is the command Bridge adds for other agents. Bridge's own
/// lists leave it out: its chats are already in Bridge.
pub fn is_command_folder(skill: &Path) -> bool {
    skill.join(OURS).is_file()
}

/// What `harness` has now.
pub fn status(places: &Places, harness: CapabilityHarness) -> State {
    match look(places, harness) {
        Ok(state) => state,
        Err(reason) => State::Blocked(reason),
    }
}

fn look(places: &Places, harness: CapabilityHarness) -> Outcome<State> {
    let folder = places.folder(harness);
    let own = is_ours(&folder)?;
    let entry = match places.settings(harness) {
        Some(path) => Some(entry_state(places, harness, &read_settings(&path)?)?),
        None => None,
    };
    if !own && matches!(entry, None | Some(State::Missing)) {
        return Ok(State::Missing);
    }
    let same = |path: PathBuf, text: &str| fs::read_to_string(path).is_ok_and(|held| held == text);
    let current = own
        && matches!(entry, None | Some(State::Installed))
        && same(places.script(), &script_text(&places.app))
        && own_files(places, harness).iter().all(|file| same(folder.join(file.path), &file.text));
    Ok(if current { State::Installed } else { State::Outdated })
}

/// Whether `folder` is one Bridge made. An error when it is somebody else's.
fn is_ours(folder: &Path) -> Outcome<bool> {
    match fs::symlink_metadata(folder) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("Bridge can't read {}: {error}", folder.display())),
        Ok(meta) if meta.is_dir() && folder.join(OURS).is_file() => Ok(true),
        Ok(_) => Err(format!("There is already something else named “bridge” at {}. Bridge left it alone.", folder.display())),
    }
}

/// Add the command to `harness`, or bring it up to date.
pub fn install(places: &Places, harness: CapabilityHarness) -> State {
    match put(places, harness) {
        Ok(()) => status(places, harness),
        Err(reason) => State::Blocked(reason),
    }
}

fn put(places: &Places, harness: CapabilityHarness) -> Outcome<()> {
    let folder = places.folder(harness);
    let own = is_ours(&folder)?;
    // Worked out before anything is written, so a file Bridge cannot use leaves nothing behind.
    let settings = match places.settings(harness) {
        Some(path) => {
            let held = read_settings(&path)?;
            let current = entry_state(places, harness, &held)? == State::Installed;
            if current { None } else { Some((path, with_entry(places, harness, held)?)) }
        }
        None => None,
    };
    let wrote = |path: &Path, result: io::Result<()>| result.map_err(|error| format!("Bridge can't write {}: {error}", path.display()));
    let script = places.script();
    wrote(&script, write_atomically(&script, script_text(&places.app).as_bytes(), 0o755))?;
    if !own {
        let mark = folder.join(OURS);
        wrote(&mark, write_atomically(&mark, b"Bridge made this folder and removes it when you turn /bridge off.\n", 0o644))?;
    }
    for file in own_files(places, harness) {
        let path = folder.join(file.path);
        if !fs::read_to_string(&path).is_ok_and(|held| held == file.text) {
            wrote(&path, write_atomically(&path, file.text.as_bytes(), 0o644))?;
        }
    }
    if let Some((path, changed)) = settings {
        write_settings(&path, &changed)?;
    }
    Ok(())
}

/// Take the command away from `harness`: Bridge's folder and Bridge's entry.
pub fn remove(places: &Places, harness: CapabilityHarness) -> State {
    match take(places, harness) {
        Ok(()) => State::Missing,
        Err(reason) => State::Blocked(reason),
    }
}

fn take(places: &Places, harness: CapabilityHarness) -> Outcome<()> {
    if let Some(path) = places.settings(harness) {
        let held = read_settings(&path)?;
        if entry_state(places, harness, &held)? != State::Missing {
            let left = without_entry(places, harness, held)?;
            let linked = fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_symlink());
            if left.is_empty() && !linked {
                fs::remove_file(&path).map_err(|error| format!("Bridge can't remove {}: {error}", path.display()))?;
            } else {
                write_settings(&path, &left)?;
            }
        }
    }
    let folder = places.folder(harness);
    if is_ours(&folder).unwrap_or(false) {
        fs::remove_dir_all(&folder).map_err(|error| format!("Bridge can't remove {}: {error}", folder.display()))?;
    }
    Ok(())
}

fn unreadable(path: &Path) -> String {
    format!("Bridge couldn't read {}, so it left the file alone. Fix or remove it, then try again.", path.display())
}

fn read_settings(path: &Path) -> Outcome<Object> {
    match fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(Object::default()),
        Ok(text) => serde_json::from_str(&text).map_err(|_| unreadable(path)),
        // A link to a file that is gone is still the person's link.
        Err(error) if error.kind() == io::ErrorKind::NotFound && fs::symlink_metadata(path).is_err() => Ok(Object::default()),
        Err(_) => Err(unreadable(path)),
    }
}

fn write_settings(path: &Path, held: &Object) -> Outcome<()> {
    // Through a link, so a settings file kept in a dotfiles folder stays there.
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut text = serde_json::to_vec_pretty(held).map_err(|error| error.to_string())?;
    text.push(b'\n');
    write_atomically(&target, &text, 0o644).map_err(|error| format!("Bridge can't write {}: {error}", path.display()))
}

/// The list Bridge's entry goes in.
fn list(places: &Places, harness: CapabilityHarness, held: &Object) -> Outcome<Vec<Raw>> {
    let path = places.settings(harness).unwrap_or_default();
    let read = || -> serde_json::Result<Vec<Raw>> {
        Ok(match harness {
            CapabilityHarness::Codex => {
                let hooks: Object = held.get("hooks")?.unwrap_or_default();
                hooks.get(CODEX_EVENT)?.unwrap_or_default()
            }
            _ => held.get("plugin")?.unwrap_or_default(),
        })
    };
    read().map_err(|_| unreadable(&path))
}

fn put_list(harness: CapabilityHarness, mut held: Object, items: &[Raw]) -> Outcome<Object> {
    let write = |held: &mut Object| -> serde_json::Result<()> {
        if harness != CapabilityHarness::Codex {
            return if items.is_empty() { held.remove("plugin"); Ok(()) } else { held.set("plugin", &items) };
        }
        let mut hooks: Object = held.get("hooks")?.unwrap_or_default();
        if items.is_empty() { hooks.remove(CODEX_EVENT) } else { hooks.set(CODEX_EVENT, &items)? }
        if hooks.is_empty() { held.remove("hooks"); Ok(()) } else { held.set("hooks", &hooks) }
    };
    write(&mut held).map_err(|error| error.to_string())?;
    Ok(held)
}

/// Whether `item` is Bridge's entry, from this version or an older one. A group
/// a person added something to is theirs.
fn is_entry(harness: CapabilityHarness, item: &Raw) -> bool {
    let Ok(item) = serde_json::from_str::<Value>(item.get()) else { return false };
    if harness != CapabilityHarness::Codex {
        return item == OPENCODE_PLUGIN;
    }
    match item.get("hooks").and_then(Value::as_array).map(Vec::as_slice) {
        Some([hook]) => hook.get("command").and_then(Value::as_str).is_some_and(|command| command.ends_with(&format!("{SCRIPT}' codex"))),
        _ => false,
    }
}

fn entry(places: &Places, harness: CapabilityHarness) -> Value {
    match harness {
        CapabilityHarness::Codex => json!({ "hooks": [{ "type": "command", "command": places.hook(harness), "timeout": 10 }] }),
        _ => json!(OPENCODE_PLUGIN),
    }
}

/// Bridge's entry in `held`: none, an old one or a second one, or just the right one.
fn entry_state(places: &Places, harness: CapabilityHarness, held: &Object) -> Outcome<State> {
    let items = list(places, harness, held)?;
    let ours: Vec<&Raw> = items.iter().filter(|item| is_entry(harness, item)).collect();
    Ok(match ours.as_slice() {
        [] => State::Missing,
        [one] if serde_json::from_str::<Value>(one.get()).is_ok_and(|one| one == entry(places, harness)) => State::Installed,
        _ => State::Outdated,
    })
}

/// `held` with Bridge's entry once, where it already was or at the end.
fn with_entry(places: &Places, harness: CapabilityHarness, held: Object) -> Outcome<Object> {
    let mut items = list(places, harness, &held)?;
    let at = items.iter().position(|item| is_entry(harness, item)).unwrap_or(items.len());
    items.retain(|item| !is_entry(harness, item));
    items.insert(at, serde_json::value::to_raw_value(&entry(places, harness)).map_err(|error| error.to_string())?);
    put_list(harness, held, &items)
}

fn without_entry(places: &Places, harness: CapabilityHarness, held: Object) -> Outcome<Object> {
    let mut items = list(places, harness, &held)?;
    items.retain(|item| !is_entry(harness, item));
    put_list(harness, held, &items)
}

#[cfg(test)]
mod tests;
