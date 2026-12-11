//! One set of skills, plugins, MCP servers and instructions for every account
//! of an agent.
//!
//! An extra account is a folder of its own (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`),
//! and the agent reads its capabilities from that folder, so a second account
//! used to start with none of what the user had installed. The shared set is
//! the user's own login's home, the same idea as a Codex shadow home: every
//! install surface Bridge has already writes there. Before an account launch,
//! [`materialize`] makes the account's folder see that set:
//!
//! - every entry of a capability folder (`skills/`, `commands/`, ...) is linked
//!   one by one, so the account keeps its own entries beside them;
//! - the instructions file is linked when the account has none;
//! - user MCP servers and plugins are written into the account's own JSON or
//!   TOML file, key by key, because those files also hold its login and state.
//!
//! What Bridge wrote is recorded in [`MANIFEST`] as a hash per key, so a key
//! that leaves the shared set is removed from the account only if the account
//! still holds exactly that. Nothing the account made itself is replaced:
//! a real entry with a shared name is a conflict, shown in Settings, and an
//! entry only the account has can be adopted into the shared set by the user.
//!
//! Never shared: logins (`.credentials.json`, `auth.json`), every other key of
//! `.claude.json` and `settings.json`, sessions and history, and the `synced`
//! entries that hold claude.ai synced skills and plugins.

use crate::provider_accounts::{
    self, create_link, link_state, normalize, remove_if_present, resolve, shadow_home_lock, HostHomes,
    LinkState, ProviderAccount,
};
use crate::BridgeError;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::PoisonError;

/// What Bridge wrote into an account folder, as a hash per key.
pub const MANIFEST: &str = ".bridge-shared.json";

/// Entries every agent keeps per account, in any capability folder: claude.ai
/// synced skills and plugins live in `synced`.
const ACCOUNT_OWNED_NAMES: [&str; 1] = ["synced"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityKind {
    Skill,
    Command,
    Agent,
    OutputStyle,
    Instructions,
    McpServer,
    Plugin,
    Prompt,
}

impl CapabilityKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Skill => "skill",
            Self::Command => "command",
            Self::Agent => "agent",
            Self::OutputStyle => "output style",
            Self::Instructions => "instructions",
            Self::McpServer => "MCP server",
            Self::Plugin => "plugin",
            Self::Prompt => "prompt",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        serde_json::from_value(Value::String(value.to_owned())).ok()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedAgent {
    Claude,
    Codex,
}

impl SharedAgent {
    pub fn for_harness(harness: &str) -> Option<Self> {
        match harness {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            _ => None,
        }
    }

    fn link_dirs(self) -> &'static [(&'static str, CapabilityKind)] {
        match self {
            Self::Claude => &[
                ("skills", CapabilityKind::Skill),
                ("commands", CapabilityKind::Command),
                ("agents", CapabilityKind::Agent),
                ("output-styles", CapabilityKind::OutputStyle),
            ],
            Self::Codex => &[("skills", CapabilityKind::Skill), ("prompts", CapabilityKind::Prompt)],
        }
    }

    fn instructions_file(self) -> &'static str {
        match self {
            Self::Claude => "CLAUDE.md",
            Self::Codex => "AGENTS.md",
        }
    }
}

/// Where an agent's shared set lives: the user's own login's home.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedHome {
    pub agent: SharedAgent,
    pub home: PathBuf,
    /// Claude: the global config that holds user MCP servers. Codex:
    /// `config.toml`.
    pub config: PathBuf,
}

/// Claude Code keeps user MCP servers in `<CLAUDE_CONFIG_DIR>/.claude.json`
/// when the variable is set, else in `~/.claude.json`.
pub fn shared_home(agent: SharedAgent, host: &HostHomes) -> SharedHome {
    match agent {
        SharedAgent::Claude => {
            let home = provider_accounts::claude_home(None, host);
            let config = if host.claude_config_dir.is_some() {
                home.join(".claude.json")
            } else {
                host.home.join(".claude.json")
            };
            SharedHome { agent, home, config }
        }
        SharedAgent::Codex => {
            let home = provider_accounts::codex_home_layout(None, host).shared_home_path;
            let config = home.join("config.toml");
            SharedHome { agent, home, config }
        }
    }
}

/// The email a login was last signed in with, as the agent's CLI recorded it.
/// Claude Code writes `oauthAccount` into its config file at login. This says
/// who the login belongs to, not whether it still works. Only the email is
/// read; a missing or unreadable file answers nothing.
pub fn signed_in_as(agent: SharedAgent, config: &Path) -> Option<String> {
    if agent != SharedAgent::Claude {
        return None;
    }
    let doc: Value = serde_json::from_slice(&fs::read(config).ok()?).ok()?;
    let email = doc.get("oauthAccount")?.get("emailAddress")?.as_str()?.trim();
    (!email.is_empty()).then(|| email.to_owned())
}

/// The config file an account's CLI keeps its login identity in: with
/// `CLAUDE_CONFIG_DIR` set to the account's folder, the file inside it.
pub fn account_identity_config(account: &Path) -> PathBuf {
    account.join(".claude.json")
}

/// The folder an account reads its capabilities from. A Codex shadow account
/// reads them through the shared home it links, so that home is the one to
/// fill; when it is the user's own, there is nothing to do.
pub fn account_capability_home(agent: SharedAgent, account: &ProviderAccount, host: &HostHomes) -> PathBuf {
    match agent {
        SharedAgent::Claude => provider_accounts::claude_home(Some(account), host),
        SharedAgent::Codex => provider_accounts::codex_home_layout(Some(account), host).shared_home_path,
    }
}

/// Whether `account` names the shared home itself (nothing to share), and an
/// error when one folder contains the other.
fn same_or_nested(shared: &Path, account: &Path) -> Result<bool, String> {
    let shared_real = resolve(shared).map_err(|error| format!("could not resolve {}: {error}", shared.display()))?;
    let account_real = resolve(account).map_err(|error| format!("could not resolve {}: {error}", account.display()))?;
    if shared_real == account_real {
        return Ok(true);
    }
    if shared_real.starts_with(&account_real) || account_real.starts_with(&shared_real) {
        return Err(format!(
            "account folder {} and your own folder {} must not contain each other",
            account.display(),
            shared.display()
        ));
    }
    Ok(false)
}

/// What one [`materialize`] run did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Materialized {
    pub linked: Vec<(CapabilityKind, String)>,
    pub removed: Vec<(CapabilityKind, String)>,
    pub written: Vec<(CapabilityKind, String)>,
    pub conflicts: Vec<(CapabilityKind, String)>,
    /// Steps that failed. A launch goes on without them.
    pub problems: Vec<String>,
}

/// Make `account` see the shared set. Safe to run before every launch, and a
/// no-op when nothing changed. Never fails a launch: what could not be done
/// is listed in `problems`.
pub fn materialize(shared: &SharedHome, account: &Path) -> Materialized {
    let mut out = Materialized::default();
    match same_or_nested(&shared.home, account) {
        Ok(true) => return out,
        Ok(false) => {}
        Err(problem) => {
            out.problems.push(problem);
            return out;
        }
    }
    let lock = shadow_home_lock(&resolve(account).unwrap_or_else(|_| account.to_path_buf()));
    let _setup = lock.lock().unwrap_or_else(PoisonError::into_inner);
    for (dir, kind) in shared.agent.link_dirs() {
        link_entries(&shared.home.join(dir), &account.join(dir), *kind, &mut out);
    }
    let file = shared.agent.instructions_file();
    link_file(&shared.home.join(file), &account.join(file), CapabilityKind::Instructions, &mut out);
    let mut manifest = Manifest::read(account, &mut out);
    let before = manifest.clone();
    match shared.agent {
        SharedAgent::Claude => {
            for slot in CLAUDE_SLOTS {
                merge_json_slot(shared, account, slot, &mut manifest, &mut out);
            }
        }
        SharedAgent::Codex => merge_codex_mcp(shared, account, &mut manifest, &mut out),
    }
    if manifest != before {
        if let Err(error) = manifest.write(account) {
            out.problems.push(format!("could not record shared items in {}: {error}", account.join(MANIFEST).display()));
        }
    }
    out
}

fn is_shared_name(name: &str) -> bool {
    !name.starts_with('.') && !ACCOUNT_OWNED_NAMES.contains(&name)
}

/// The names in a capability folder Bridge shares, sorted.
fn shared_names(dir: &Path) -> io::Result<Vec<String>> {
    let entries = match fs::read_dir(dir) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        other => other?,
    };
    let mut names = Vec::new();
    for entry in entries {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if is_shared_name(&name) {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

/// Where a link in `dir` points, spelled as Bridge spells its own links.
fn link_target(dir: &Path, raw: &Path) -> PathBuf {
    normalize(&dir.join(raw))
}

fn exists_no_follow(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Certainly not there. A folder Bridge cannot read is not a removal, so its
/// links stay.
fn is_gone(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(error) if error.kind() == io::ErrorKind::NotFound)
}

fn link_entries(shared_dir: &Path, account_dir: &Path, kind: CapabilityKind, out: &mut Materialized) {
    // A folder the user linked whole is their own arrangement.
    match link_state(account_dir) {
        Ok(LinkState::Symlink(_)) => return,
        Ok(_) => {}
        Err(error) => {
            out.problems.push(format!("could not inspect {}: {error}", account_dir.display()));
            return;
        }
    }
    // A removal from the shared folder removes the account's link.
    if let Ok(entries) = fs::read_dir(account_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let link = account_dir.join(&name);
            let Ok(LinkState::Symlink(raw)) = link_state(&link) else { continue };
            let target = link_target(account_dir, &raw);
            if target.parent() == Some(shared_dir) && is_gone(&target) {
                match remove_if_present(fs::remove_file(&link)) {
                    Ok(()) => out.removed.push((kind, name)),
                    Err(error) => out.problems.push(format!("could not remove {}: {error}", link.display())),
                }
            }
        }
    }
    let names = match shared_names(shared_dir) {
        Ok(names) => names,
        Err(error) => {
            out.problems.push(format!("could not read {}: {error}", shared_dir.display()));
            return;
        }
    };
    if names.is_empty() {
        return;
    }
    if let Err(error) = fs::create_dir_all(account_dir) {
        out.problems.push(format!("could not create {}: {error}", account_dir.display()));
        return;
    }
    for name in names {
        let target = shared_dir.join(&name);
        let link = account_dir.join(&name);
        match link_state(&link) {
            Ok(LinkState::Missing) => match create_link(&target, &link) {
                Ok(()) => out.linked.push((kind, name)),
                Err(error) => out.problems.push(format!("could not link {}: {error}", link.display())),
            },
            Ok(LinkState::Symlink(raw)) if link_target(account_dir, &raw) == target => {}
            Ok(_) => out.conflicts.push((kind, name)),
            Err(error) => out.problems.push(format!("could not inspect {}: {error}", link.display())),
        }
    }
}

fn link_file(shared_file: &Path, account_file: &Path, kind: CapabilityKind, out: &mut Materialized) {
    let name = account_file.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let shared_exists = exists_no_follow(shared_file);
    let parent = account_file.parent().unwrap_or(account_file);
    match link_state(account_file) {
        Ok(LinkState::Missing) if shared_exists => {
            let made = fs::create_dir_all(parent).and_then(|()| create_link(shared_file, account_file));
            match made {
                Ok(()) => out.linked.push((kind, name)),
                Err(error) => out.problems.push(format!("could not link {}: {error}", account_file.display())),
            }
        }
        Ok(LinkState::Missing) => {}
        Ok(LinkState::Symlink(raw)) => {
            let ours = link_target(parent, &raw) == shared_file;
            if ours && is_gone(shared_file) {
                match remove_if_present(fs::remove_file(account_file)) {
                    Ok(()) => out.removed.push((kind, name)),
                    Err(error) => out.problems.push(format!("could not remove {}: {error}", account_file.display())),
                }
            } else if !ours && shared_exists {
                out.conflicts.push((kind, name));
            }
        }
        Ok(LinkState::NotSymlink) => {
            if shared_exists && !same_contents(shared_file, account_file) {
                out.conflicts.push((kind, name));
            }
        }
        Err(error) => out.problems.push(format!("could not inspect {}: {error}", account_file.display())),
    }
}

fn same_contents(a: &Path, b: &Path) -> bool {
    matches!((fs::read(a), fs::read(b)), (Ok(a), Ok(b)) if a == b)
}

/// The hash Bridge records for a value it wrote, so the manifest never holds
/// a copy of a server's environment or headers.
fn fingerprint(value: &Value) -> String {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Manifest {
    version: u32,
    /// Slot id, then key, then the fingerprint of what Bridge wrote.
    #[serde(default)]
    slots: BTreeMap<String, BTreeMap<String, String>>,
}

impl Manifest {
    fn read(account: &Path, out: &mut Materialized) -> Self {
        let path = account.join(MANIFEST);
        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                out.problems.push(format!("ignoring unreadable {}: {error}", path.display()));
                Self { version: 1, ..Self::default() }
            }),
            Err(_) => Self { version: 1, ..Self::default() },
        }
    }

    fn peek(account: &Path) -> Self {
        Self::read(account, &mut Materialized::default())
    }

    fn write(&self, account: &Path) -> io::Result<()> {
        let mut bytes = serde_json::to_vec_pretty(self).map_err(io::Error::other)?;
        bytes.push(b'\n');
        write_atomically(&account.join(MANIFEST), &bytes, 0o600)
    }

    fn tracked(&self, slot: &str, key: &str) -> Option<&str> {
        self.slots.get(slot)?.get(key).map(String::as_str)
    }
}

/// Write `path` through a temporary file in the same folder, keeping an
/// existing file's mode, so a reader never sees half a file.
fn write_atomically(path: &Path, bytes: &[u8], new_mode: u32) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| io::Error::other("no parent folder"))?;
    fs::create_dir_all(parent)?;
    let mode = fs::metadata(path).map(|meta| meta.permissions().mode() & 0o7777).unwrap_or(new_mode);
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let temporary = parent.join(format!(".{name}.bridge-{}-{}", std::process::id(), uuid::Uuid::new_v4().simple()));
    let written = (|| {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        file.set_permissions(fs::Permissions::from_mode(mode))?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, path)
    })();
    if written.is_err() && fs::remove_file(&temporary).is_err() {
        // Nothing to clean up: the temporary file was never made.
    }
    written
}

/// One object in a JSON file that is merged key by key.
struct JsonSlot {
    id: &'static str,
    /// Relative to the shared home, or `None` for the shared global config.
    shared_file: Option<&'static str>,
    account_file: &'static str,
    /// Where the object sits in the file; empty for the whole file.
    path: &'static [&'static str],
    /// Shown in Settings; internal slots back a plugin and are not listed.
    kind: Option<CapabilityKind>,
    /// Top-level keys copied from the shared file when the account file lacks them.
    seed: &'static [&'static str],
    new_mode: u32,
}

const MCP_SLOT: JsonSlot = JsonSlot {
    id: "claude.mcpServers",
    shared_file: None,
    account_file: ".claude.json",
    path: &["mcpServers"],
    kind: Some(CapabilityKind::McpServer),
    seed: &[],
    new_mode: 0o600,
};
const PLUGIN_SLOT: JsonSlot = JsonSlot {
    id: "claude.enabledPlugins",
    shared_file: Some("settings.json"),
    account_file: "settings.json",
    path: &["enabledPlugins"],
    kind: Some(CapabilityKind::Plugin),
    seed: &[],
    new_mode: 0o644,
};
const INSTALLED_SLOT: JsonSlot = JsonSlot {
    id: "claude.installedPlugins",
    shared_file: Some("plugins/installed_plugins.json"),
    account_file: "plugins/installed_plugins.json",
    path: &["plugins"],
    kind: None,
    seed: &["version"],
    new_mode: 0o644,
};
const MARKETPLACES_SLOT: JsonSlot = JsonSlot {
    id: "claude.knownMarketplaces",
    shared_file: Some("plugins/known_marketplaces.json"),
    account_file: "plugins/known_marketplaces.json",
    path: &[],
    kind: None,
    seed: &[],
    new_mode: 0o644,
};
const EXTRA_MARKETPLACES_SLOT: JsonSlot = JsonSlot {
    id: "claude.extraKnownMarketplaces",
    shared_file: Some("settings.json"),
    account_file: "settings.json",
    path: &["extraKnownMarketplaces"],
    kind: None,
    seed: &[],
    new_mode: 0o644,
};
const CLAUDE_SLOTS: [&JsonSlot; 5] =
    [&MCP_SLOT, &PLUGIN_SLOT, &INSTALLED_SLOT, &MARKETPLACES_SLOT, &EXTRA_MARKETPLACES_SLOT];

impl JsonSlot {
    fn shared_path(&self, shared: &SharedHome) -> PathBuf {
        self.shared_file.map_or_else(|| shared.config.clone(), |file| shared.home.join(file))
    }
}

/// A JSON file's value, `Null` when it does not exist.
fn read_json(path: &Path) -> Result<Value, String> {
    match fs::read(path) {
        Ok(bytes) if bytes.iter().all(u8::is_ascii_whitespace) => Ok(Value::Null),
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| format!("could not read {}: {error}", path.display())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Value::Null),
        Err(error) => Err(format!("could not read {}: {error}", path.display())),
    }
}

fn object_at<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Map<String, Value>> {
    path.iter().try_fold(value, |value, key| value.get(*key))?.as_object()
}

/// The object at `path`, made (with its parents) when missing. `None` when
/// something that is not an object is in the way.
fn object_at_mut<'a>(value: &'a mut Value, path: &[&str]) -> Option<&'a mut Map<String, Value>> {
    if value.is_null() {
        *value = Value::Object(Map::new());
    }
    let mut current = value;
    for key in path {
        current = current.as_object_mut()?.entry((*key).to_owned()).or_insert_with(|| Value::Object(Map::new()));
    }
    current.as_object_mut()
}

fn merge_json_slot(
    shared: &SharedHome,
    account: &Path,
    slot: &JsonSlot,
    manifest: &mut Manifest,
    out: &mut Materialized,
) {
    let shared_path = slot.shared_path(shared);
    let account_path = account.join(slot.account_file);
    let shared_doc = match read_json(&shared_path) {
        Ok(doc) => doc,
        Err(problem) => return out.problems.push(problem),
    };
    let mut doc = match read_json(&account_path) {
        Ok(doc) => doc,
        Err(problem) => return out.problems.push(problem),
    };
    let empty = Map::new();
    let wanted = object_at(&shared_doc, slot.path).unwrap_or(&empty);
    let mut tracked = manifest.slots.remove(slot.id).unwrap_or_default();
    if wanted.is_empty() && tracked.is_empty() {
        return;
    }
    let kind = slot.kind.unwrap_or(CapabilityKind::Plugin);
    let mut changed = false;
    {
        let Some(target) = object_at_mut(&mut doc, slot.path) else {
            out.problems.push(format!("{} is not an object in {}", slot.path.join("."), account_path.display()));
            manifest.slots.insert(slot.id.to_owned(), tracked);
            return;
        };
        for (key, value) in wanted {
            let wrote = fingerprint(value);
            match target.get(key) {
                None => {
                    target.insert(key.clone(), value.clone());
                    tracked.insert(key.clone(), wrote);
                    out.written.push((kind, key.clone()));
                    changed = true;
                }
                Some(current) if current == value => {
                    tracked.insert(key.clone(), wrote);
                }
                Some(current) if tracked.get(key) == Some(&fingerprint(current)) => {
                    target.insert(key.clone(), value.clone());
                    tracked.insert(key.clone(), wrote);
                    out.written.push((kind, key.clone()));
                    changed = true;
                }
                Some(_) => {
                    tracked.remove(key);
                    out.conflicts.push((kind, key.clone()));
                }
            }
        }
        let gone: Vec<String> = tracked.keys().filter(|key| !wanted.contains_key(*key)).cloned().collect();
        for key in gone {
            let wrote = tracked.remove(&key);
            if target.get(&key).map(fingerprint) == wrote {
                target.remove(&key);
                out.removed.push((kind, key));
                changed = true;
            }
        }
    }
    if changed {
        if let (Some(root), Some(seed_from)) = (doc.as_object_mut(), shared_doc.as_object()) {
            for key in slot.seed {
                if let (false, Some(value)) = (root.contains_key(*key), seed_from.get(*key)) {
                    root.insert((*key).to_owned(), value.clone());
                }
            }
        }
        let written = serde_json::to_vec_pretty(&doc)
            .map_err(io::Error::other)
            .and_then(|bytes| write_atomically(&account_path, &bytes, slot.new_mode));
        if let Err(error) = written {
            out.problems.push(format!("could not write {}: {error}", account_path.display()));
            // Nothing landed, so nothing is Bridge's yet.
            return;
        }
    }
    if !tracked.is_empty() {
        manifest.slots.insert(slot.id.to_owned(), tracked);
    }
}

const CODEX_MCP_SLOT: &str = "codex.mcpServers";

fn read_toml(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("could not read {}: {error}", path.display())),
    }
}

/// `[mcp_servers]` of a `config.toml` as JSON values, for comparing.
fn codex_servers(text: &str, path: &Path) -> Result<Map<String, Value>, String> {
    let table: toml::Table = toml::from_str(text).map_err(|error| format!("could not read {}: {error}", path.display()))?;
    let servers = table.get("mcp_servers").cloned().unwrap_or(toml::Value::Table(Default::default()));
    match serde_json::to_value(servers) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(format!("mcp_servers is not a table in {}", path.display())),
    }
}

fn merge_codex_mcp(shared: &SharedHome, account: &Path, manifest: &mut Manifest, out: &mut Materialized) {
    let account_path = account.join("config.toml");
    let (shared_text, account_text) = match (read_toml(&shared.config), read_toml(&account_path)) {
        (Ok(shared), Ok(account)) => (shared.unwrap_or_default(), account.unwrap_or_default()),
        (Err(problem), _) | (_, Err(problem)) => return out.problems.push(problem),
    };
    let parsed = codex_servers(&shared_text, &shared.config).and_then(|wanted| {
        let current = codex_servers(&account_text, &account_path)?;
        let shared_doc = shared_text.parse::<toml_edit::DocumentMut>().map_err(|error| error.to_string())?;
        let doc = account_text.parse::<toml_edit::DocumentMut>().map_err(|error| error.to_string())?;
        Ok((wanted, current, shared_doc, doc))
    });
    let (wanted, current, shared_doc, mut doc) = match parsed {
        Ok(parts) => parts,
        Err(problem) => return out.problems.push(problem),
    };
    let mut tracked = manifest.slots.remove(CODEX_MCP_SLOT).unwrap_or_default();
    if wanted.is_empty() && tracked.is_empty() {
        return;
    }
    let mut changed = false;
    if !doc.contains_key("mcp_servers") {
        let mut table = toml_edit::Table::new();
        table.set_implicit(true);
        doc.insert("mcp_servers", toml_edit::Item::Table(table));
    }
    let Some(servers) = doc.get_mut("mcp_servers").and_then(toml_edit::Item::as_table_like_mut) else {
        out.problems.push(format!("mcp_servers is not a table in {}", account_path.display()));
        manifest.slots.insert(CODEX_MCP_SLOT.to_owned(), tracked);
        return;
    };
    let shared_items = shared_doc.get("mcp_servers").and_then(toml_edit::Item::as_table_like);
    for (name, value) in &wanted {
        let wrote = fingerprint(value);
        let replace = match current.get(name) {
            None => true,
            Some(existing) if existing == value => {
                tracked.insert(name.clone(), wrote.clone());
                false
            }
            Some(existing) if tracked.get(name) == Some(&fingerprint(existing)) => true,
            Some(_) => {
                tracked.remove(name);
                out.conflicts.push((CapabilityKind::McpServer, name.clone()));
                false
            }
        };
        if replace {
            if let Some(item) = shared_items.and_then(|items| items.get(name)) {
                servers.insert(name, item.clone());
                tracked.insert(name.clone(), wrote);
                out.written.push((CapabilityKind::McpServer, name.clone()));
                changed = true;
            }
        }
    }
    let gone: Vec<String> = tracked.keys().filter(|name| !wanted.contains_key(*name)).cloned().collect();
    for name in gone {
        let wrote = tracked.remove(&name);
        if current.get(&name).map(fingerprint) == wrote {
            servers.remove(&name);
            out.removed.push((CapabilityKind::McpServer, name));
            changed = true;
        }
    }
    if changed {
        if let Err(error) = write_atomically(&account_path, doc.to_string().as_bytes(), 0o600) {
            out.problems.push(format!("could not write {}: {error}", account_path.display()));
            return;
        }
    }
    if !tracked.is_empty() {
        manifest.slots.insert(CODEX_MCP_SLOT.to_owned(), tracked);
    }
}

/// What the shared set holds, for Settings.
pub fn shared_items(shared: &SharedHome) -> Vec<(CapabilityKind, String)> {
    let mut items = Vec::new();
    for (dir, kind) in shared.agent.link_dirs() {
        for name in shared_names(&shared.home.join(dir)).unwrap_or_default() {
            items.push((*kind, name));
        }
    }
    let file = shared.agent.instructions_file();
    if exists_no_follow(&shared.home.join(file)) {
        items.push((CapabilityKind::Instructions, file.to_owned()));
    }
    match shared.agent {
        SharedAgent::Claude => {
            for slot in [&MCP_SLOT, &PLUGIN_SLOT] {
                let doc = read_json(&slot.shared_path(shared)).unwrap_or(Value::Null);
                for key in object_at(&doc, slot.path).into_iter().flat_map(Map::keys) {
                    items.push((slot.kind.unwrap_or(CapabilityKind::Plugin), key.clone()));
                }
            }
        }
        SharedAgent::Codex => {
            let text = read_toml(&shared.config).ok().flatten().unwrap_or_default();
            for name in codex_servers(&text, &shared.config).unwrap_or_default().keys() {
                items.push((CapabilityKind::McpServer, name.clone()));
            }
        }
    }
    items
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OnlyHereStatus {
    /// Only this account has it: the user may add it to the shared set.
    Adoptable,
    /// The account has its own item under a shared name.
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnlyHere {
    pub kind: CapabilityKind,
    pub name: String,
    pub status: OnlyHereStatus,
}

/// Items an account has that are not shared, and what it keeps for itself.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AccountReport {
    pub only_here: Vec<OnlyHere>,
    pub kept: Vec<String>,
}

/// Read what an account has outside the shared set. Writes nothing.
pub fn report(shared: &SharedHome, account: &Path) -> AccountReport {
    let mut report = AccountReport::default();
    if !matches!(same_or_nested(&shared.home, account), Ok(false)) {
        return report;
    }
    let mut add = |kind, name: String, status| report.only_here.push(OnlyHere { kind, name, status });
    for (dir, kind) in shared.agent.link_dirs() {
        let shared_dir = shared.home.join(dir);
        let account_dir = account.join(dir);
        if matches!(link_state(&account_dir), Ok(LinkState::Symlink(_))) {
            continue;
        }
        let shared_list = shared_names(&shared_dir).unwrap_or_default();
        for name in shared_names(&account_dir).unwrap_or_default() {
            let link = account_dir.join(&name);
            if let Ok(LinkState::Symlink(raw)) = link_state(&link) {
                if link_target(&account_dir, &raw).parent() == Some(shared_dir.as_path()) {
                    continue;
                }
            }
            let status = if shared_list.contains(&name) { OnlyHereStatus::Conflict } else { OnlyHereStatus::Adoptable };
            add(*kind, name, status);
        }
    }
    let file = shared.agent.instructions_file();
    let (shared_file, account_file) = (shared.home.join(file), account.join(file));
    let ours = matches!(link_state(&account_file), Ok(LinkState::Symlink(raw)) if link_target(account, &raw) == shared_file);
    if exists_no_follow(&account_file) && !ours {
        let status = if !exists_no_follow(&shared_file) || same_contents(&shared_file, &account_file) {
            OnlyHereStatus::Adoptable
        } else {
            OnlyHereStatus::Conflict
        };
        add(CapabilityKind::Instructions, file.to_owned(), status);
    }
    let manifest = Manifest::peek(account);
    match shared.agent {
        SharedAgent::Claude => {
            let installed = read_json(&account.join(INSTALLED_SLOT.account_file)).unwrap_or(Value::Null);
            for slot in [&MCP_SLOT, &PLUGIN_SLOT] {
                let kind = slot.kind.unwrap_or(CapabilityKind::Plugin);
                let shared_doc = read_json(&slot.shared_path(shared)).unwrap_or(Value::Null);
                let account_doc = read_json(&account.join(slot.account_file)).unwrap_or(Value::Null);
                let wanted = object_at(&shared_doc, slot.path);
                for (key, value) in object_at(&account_doc, slot.path).into_iter().flatten() {
                    if manifest.tracked(slot.id, key) == Some(fingerprint(value).as_str()) {
                        continue;
                    }
                    let status = match wanted.and_then(|wanted| wanted.get(key)) {
                        Some(shared_value) if shared_value == value => continue,
                        Some(_) => OnlyHereStatus::Conflict,
                        None => OnlyHereStatus::Adoptable,
                    };
                    // An enabled plugin the account never installed has nothing to share.
                    if kind == CapabilityKind::Plugin
                        && status == OnlyHereStatus::Adoptable
                        && object_at(&installed, INSTALLED_SLOT.path).is_none_or(|plugins| !plugins.contains_key(key))
                    {
                        continue;
                    }
                    add(kind, key.clone(), status);
                }
            }
        }
        SharedAgent::Codex => {
            let shared_text = read_toml(&shared.config).ok().flatten().unwrap_or_default();
            let account_path = account.join("config.toml");
            let account_text = read_toml(&account_path).ok().flatten().unwrap_or_default();
            let wanted = codex_servers(&shared_text, &shared.config).unwrap_or_default();
            for (name, value) in codex_servers(&account_text, &account_path).unwrap_or_default() {
                if manifest.tracked(CODEX_MCP_SLOT, &name) == Some(fingerprint(&value).as_str()) {
                    continue;
                }
                let status = match wanted.get(&name) {
                    Some(shared_value) if *shared_value == value => continue,
                    Some(_) => OnlyHereStatus::Conflict,
                    None => OnlyHereStatus::Adoptable,
                };
                add(CapabilityKind::McpServer, name, status);
            }
        }
    }
    report.kept = kept_items(shared.agent, account);
    report
}

fn kept_items(agent: SharedAgent, account: &Path) -> Vec<String> {
    let mut kept = vec!["Sign-in".to_owned(), "Chats and history".to_owned()];
    if agent == SharedAgent::Claude {
        if exists_no_follow(&account.join("skills/synced")) {
            kept.push("claude.ai synced skills".to_owned());
        }
        if exists_no_follow(&account.join("plugins/synced")) {
            kept.push("claude.ai synced plugins".to_owned());
        }
    }
    kept
}

/// Move an item only `account` has into the shared set and leave a link, or
/// copy its definition into the shared file. Every other account picks it up
/// at its next [`materialize`]. Nothing is deleted.
pub fn adopt(shared: &SharedHome, account: &Path, kind: CapabilityKind, name: &str) -> Result<(), BridgeError> {
    let listed = report(shared, account).only_here.into_iter().find(|item| item.kind == kind && item.name == name);
    match listed {
        Some(OnlyHere { status: OnlyHereStatus::Adoptable, .. }) => {}
        Some(_) => {
            return Err(invalid(format!(
                "This account's {} {name} differs from the shared one. Keep one of them, then try again.",
                kind.label()
            )))
        }
        None => return Err(invalid(format!("The {} {name} is not only on this account.", kind.label()))),
    }
    let lock = shadow_home_lock(&resolve(account).unwrap_or_else(|_| account.to_path_buf()));
    let _setup = lock.lock().unwrap_or_else(PoisonError::into_inner);
    let fs_error = |what: &str, path: &Path, error: io::Error| invalid(format!("Could not {what} {}: {error}", path.display()));
    if let Some((dir, _)) = shared.agent.link_dirs().iter().find(|(_, item)| *item == kind) {
        let from = account.join(dir).join(name);
        let to = shared.home.join(dir).join(name);
        fs::create_dir_all(shared.home.join(dir)).map_err(|e| fs_error("create", &shared.home.join(dir), e))?;
        if exists_no_follow(&to) {
            return Err(invalid(format!("{} already exists.", to.display())));
        }
        fs::rename(&from, &to).map_err(|e| fs_error("move", &from, e))?;
        return create_link(&to, &from).map_err(|e| fs_error("link", &from, e));
    }
    match kind {
        CapabilityKind::Instructions => {
            let file = shared.agent.instructions_file();
            let (from, to) = (account.join(file), shared.home.join(file));
            if exists_no_follow(&to) {
                // Same text: the account's copy becomes a link to the shared one.
                fs::remove_file(&from).map_err(|e| fs_error("replace", &from, e))?;
            } else {
                fs::rename(&from, &to).map_err(|e| fs_error("move", &from, e))?;
            }
            create_link(&to, &from).map_err(|e| fs_error("link", &from, e))
        }
        CapabilityKind::McpServer if shared.agent == SharedAgent::Claude => copy_json_key(shared, account, &MCP_SLOT, name),
        CapabilityKind::Plugin if shared.agent == SharedAgent::Claude => {
            copy_json_key(shared, account, &INSTALLED_SLOT, name)?;
            if let Some((_, marketplace)) = name.rsplit_once('@') {
                for slot in [&MARKETPLACES_SLOT, &EXTRA_MARKETPLACES_SLOT] {
                    copy_json_key(shared, account, slot, marketplace)?;
                }
            }
            copy_json_key(shared, account, &PLUGIN_SLOT, name)
        }
        CapabilityKind::McpServer => copy_codex_server(shared, account, name),
        _ => Err(invalid(format!("Bridge cannot share a {} yet.", kind.label()))),
    }
}

/// Copy one key from the account's file into the shared file, unless the
/// shared file already has it.
fn copy_json_key(shared: &SharedHome, account: &Path, slot: &JsonSlot, key: &str) -> Result<(), BridgeError> {
    let account_doc = read_json(&account.join(slot.account_file)).map_err(invalid)?;
    let Some(value) = object_at(&account_doc, slot.path).and_then(|object| object.get(key)) else {
        return Ok(());
    };
    let shared_path = slot.shared_path(shared);
    let mut doc = read_json(&shared_path).map_err(invalid)?;
    let target = object_at_mut(&mut doc, slot.path)
        .ok_or_else(|| invalid(format!("{} is not an object in {}", slot.path.join("."), shared_path.display())))?;
    if target.contains_key(key) {
        return Ok(());
    }
    target.insert(key.to_owned(), value.clone());
    if let (Some(root), Some(seed_from)) = (doc.as_object_mut(), account_doc.as_object()) {
        for seed in slot.seed {
            if let (false, Some(value)) = (root.contains_key(*seed), seed_from.get(*seed)) {
                root.insert((*seed).to_owned(), value.clone());
            }
        }
    }
    let bytes = serde_json::to_vec_pretty(&doc).map_err(|error| invalid(error.to_string()))?;
    write_atomically(&shared_path, &bytes, slot.new_mode)
        .map_err(|error| invalid(format!("Could not write {}: {error}", shared_path.display())))
}

fn copy_codex_server(shared: &SharedHome, account: &Path, name: &str) -> Result<(), BridgeError> {
    let account_text = read_toml(&account.join("config.toml")).map_err(invalid)?.unwrap_or_default();
    let account_doc = account_text.parse::<toml_edit::DocumentMut>().map_err(|error| invalid(error.to_string()))?;
    let Some(item) = account_doc.get("mcp_servers").and_then(toml_edit::Item::as_table_like).and_then(|servers| servers.get(name)) else {
        return Ok(());
    };
    let shared_text = read_toml(&shared.config).map_err(invalid)?.unwrap_or_default();
    let mut doc = shared_text.parse::<toml_edit::DocumentMut>().map_err(|error| invalid(error.to_string()))?;
    if !doc.contains_key("mcp_servers") {
        let mut table = toml_edit::Table::new();
        table.set_implicit(true);
        doc.insert("mcp_servers", toml_edit::Item::Table(table));
    }
    let servers = doc
        .get_mut("mcp_servers")
        .and_then(toml_edit::Item::as_table_like_mut)
        .ok_or_else(|| invalid(format!("mcp_servers is not a table in {}", shared.config.display())))?;
    if servers.contains_key(name) {
        return Ok(());
    }
    servers.insert(name, item.clone());
    write_atomically(&shared.config, doc.to_string().as_bytes(), 0o600)
        .map_err(|error| invalid(format!("Could not write {}: {error}", shared.config.display())))
}

fn invalid(message: impl Into<String>) -> BridgeError {
    BridgeError::Invalid(message.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::symlink;

    struct Homes {
        _root: tempfile::TempDir,
        host: HostHomes,
        shared: SharedHome,
        account: PathBuf,
    }

    fn homes(agent: SharedAgent) -> Homes {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let host = HostHomes { home: home.clone(), claude_config_dir: None, codex_home: None, xdg_data_home: None };
        let shared = shared_home(agent, &host);
        let account = home.join(match agent {
            SharedAgent::Claude => ".claude_personal",
            SharedAgent::Codex => ".codex_work",
        });
        Homes { _root: root, host, shared, account }
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn write_json(path: &Path, value: &Value) {
        write(path, &serde_json::to_string_pretty(value).unwrap());
    }

    fn json_at(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    fn skill(home: &Path, name: &str) {
        write(&home.join("skills").join(name).join("SKILL.md"), &format!("---\nname: {name}\n---\n"));
    }

    fn link_of(path: &Path) -> Option<PathBuf> {
        fs::read_link(path).ok()
    }

    fn names(items: &[(CapabilityKind, String)]) -> Vec<&str> {
        items.iter().map(|(_, name)| name.as_str()).collect()
    }

    #[test]
    fn shared_home_follows_the_inherited_claude_folder() {
        let host = HostHomes { home: "/home/ada".into(), claude_config_dir: None, codex_home: None, xdg_data_home: None };
        let own = shared_home(SharedAgent::Claude, &host);
        assert_eq!(own.home, PathBuf::from("/home/ada/.claude"));
        assert_eq!(own.config, PathBuf::from("/home/ada/.claude.json"));
        let inherited = HostHomes { claude_config_dir: Some("/cfg".into()), ..host.clone() };
        assert_eq!(shared_home(SharedAgent::Claude, &inherited).config, PathBuf::from("/cfg/.claude.json"));
        let codex = shared_home(SharedAgent::Codex, &host);
        assert_eq!((codex.home, codex.config), ("/home/ada/.codex".into(), "/home/ada/.codex/config.toml".into()));
        assert_eq!(SharedAgent::for_harness("cursor"), None);
        assert_eq!(CapabilityKind::parse("mcpServer"), Some(CapabilityKind::McpServer));
        assert_eq!(CapabilityKind::parse("nope"), None);
    }

    #[test]
    fn claude_layout_links_each_shared_skill_into_the_account() {
        let h = homes(SharedAgent::Claude);
        skill(&h.shared.home, "adhd");
        skill(&h.shared.home, "checkdevelop");
        write(&h.shared.home.join("skills/.DS_Store"), "x");
        write(&h.shared.home.join("skills/synced/own/SKILL.md"), "own claude.ai skill");
        write(&h.shared.home.join("commands/ship.md"), "ship it");
        write(&h.account.join("skills/synced/abc/SKILL.md"), "mine");

        let done = materialize(&h.shared, &h.account);
        assert!(done.problems.is_empty(), "{:?}", done.problems);
        assert_eq!(names(&done.linked), ["adhd", "checkdevelop", "ship.md"]);
        assert_eq!(link_of(&h.account.join("skills/adhd")), Some(h.shared.home.join("skills/adhd")));
        assert!(h.account.join("skills/adhd/SKILL.md").is_file());
        assert_eq!(link_of(&h.account.join("commands/ship.md")), Some(h.shared.home.join("commands/ship.md")));
        // The account's own claude.ai skills stay real; dotfiles are never linked.
        assert!(fs::symlink_metadata(h.account.join("skills/synced")).unwrap().is_dir());
        assert_eq!(fs::read_to_string(h.account.join("skills/synced/abc/SKILL.md")).unwrap(), "mine");
        assert!(!h.account.join("skills/.DS_Store").exists());
        // Nothing shared in agents/ or output-styles/: no folder is made.
        assert!(!h.account.join("agents").exists());
    }

    #[test]
    fn claude_layout_keeps_real_account_entries_and_reports_conflicts() {
        let h = homes(SharedAgent::Claude);
        skill(&h.shared.home, "review");
        skill(&h.account, "review");
        skill(&h.account, "only-mine");
        let done = materialize(&h.shared, &h.account);
        assert_eq!(done.conflicts, vec![(CapabilityKind::Skill, "review".to_owned())]);
        assert!(fs::symlink_metadata(h.account.join("skills/review")).unwrap().is_dir());
        let report = report(&h.shared, &h.account);
        assert_eq!(report.only_here, vec![
            OnlyHere { kind: CapabilityKind::Skill, name: "only-mine".into(), status: OnlyHereStatus::Adoptable },
            OnlyHere { kind: CapabilityKind::Skill, name: "review".into(), status: OnlyHereStatus::Conflict },
        ]);
    }

    #[test]
    fn claude_layout_removes_links_whose_shared_target_is_gone() {
        let h = homes(SharedAgent::Claude);
        skill(&h.shared.home, "probe");
        skill(&h.shared.home, "stays");
        materialize(&h.shared, &h.account);
        // A link the user made to somewhere else is theirs, even when dangling.
        symlink("/nowhere/at/all", h.account.join("skills/elsewhere")).unwrap();
        fs::remove_dir_all(h.shared.home.join("skills/probe")).unwrap();
        let done = materialize(&h.shared, &h.account);
        assert_eq!(done.removed, vec![(CapabilityKind::Skill, "probe".to_owned())]);
        assert!(fs::symlink_metadata(h.account.join("skills/probe")).is_err());
        assert!(h.account.join("skills/stays").exists());
        assert_eq!(link_of(&h.account.join("skills/elsewhere")), Some(PathBuf::from("/nowhere/at/all")));
    }

    #[test]
    fn a_folder_the_user_linked_whole_is_left_alone() {
        let h = homes(SharedAgent::Claude);
        skill(&h.shared.home, "adhd");
        fs::create_dir_all(&h.account).unwrap();
        symlink(h.shared.home.join("skills"), h.account.join("skills")).unwrap();
        let done = materialize(&h.shared, &h.account);
        assert!(done.linked.is_empty() && done.problems.is_empty(), "{done:?}");
        assert!(report(&h.shared, &h.account).only_here.is_empty());
    }

    #[test]
    fn claude_layout_links_instructions_only_when_missing() {
        let h = homes(SharedAgent::Claude);
        write(&h.shared.home.join("CLAUDE.md"), "Be concise.\n");
        materialize(&h.shared, &h.account);
        assert_eq!(link_of(&h.account.join("CLAUDE.md")), Some(h.shared.home.join("CLAUDE.md")));
        assert_eq!(fs::read_to_string(h.account.join("CLAUDE.md")).unwrap(), "Be concise.\n");
        // Removing the shared file removes the link.
        fs::remove_file(h.shared.home.join("CLAUDE.md")).unwrap();
        let done = materialize(&h.shared, &h.account);
        assert_eq!(done.removed, vec![(CapabilityKind::Instructions, "CLAUDE.md".to_owned())]);
        assert!(fs::symlink_metadata(h.account.join("CLAUDE.md")).is_err());
        // An account's own file is never replaced.
        write(&h.shared.home.join("CLAUDE.md"), "Shared.\n");
        write(&h.account.join("CLAUDE.md"), "Mine.\n");
        let done = materialize(&h.shared, &h.account);
        assert_eq!(done.conflicts, vec![(CapabilityKind::Instructions, "CLAUDE.md".to_owned())]);
        assert_eq!(fs::read_to_string(h.account.join("CLAUDE.md")).unwrap(), "Mine.\n");
        assert_eq!(report(&h.shared, &h.account).only_here[0].status, OnlyHereStatus::Conflict);
        // Identical text is adoptable: the copy can become a link.
        write(&h.account.join("CLAUDE.md"), "Shared.\n");
        assert_eq!(report(&h.shared, &h.account).only_here[0].status, OnlyHereStatus::Adoptable);
        adopt(&h.shared, &h.account, CapabilityKind::Instructions, "CLAUDE.md").unwrap();
        assert_eq!(link_of(&h.account.join("CLAUDE.md")), Some(h.shared.home.join("CLAUDE.md")));
    }

    #[test]
    fn signed_in_as_reads_only_the_email_a_claude_login_recorded() {
        let h = homes(SharedAgent::Claude);
        shared_claude_config(&h);
        assert_eq!(signed_in_as(SharedAgent::Claude, &h.shared.config).as_deref(), Some("own@example.com"));
        let account = account_identity_config(&h.account);
        assert_eq!(account, h.account.join(".claude.json"));
        // Missing, malformed, signed out, and wrong-typed all answer nothing.
        assert_eq!(signed_in_as(SharedAgent::Claude, &account), None);
        write(&account, "{not json");
        assert_eq!(signed_in_as(SharedAgent::Claude, &account), None);
        write_json(&account, &json!({"mcpServers": {}}));
        assert_eq!(signed_in_as(SharedAgent::Claude, &account), None);
        for email in [json!(""), json!("   "), json!(7), Value::Null] {
            write_json(&account, &json!({"oauthAccount": {"emailAddress": email}}));
            assert_eq!(signed_in_as(SharedAgent::Claude, &account), None);
        }
        write_json(&account, &json!({"oauthAccount": {"emailAddress": " work@example.com ", "organizationUuid": "org-1"}}));
        assert_eq!(signed_in_as(SharedAgent::Claude, &account).as_deref(), Some("work@example.com"));
        // Codex keeps no such record yet.
        assert_eq!(signed_in_as(SharedAgent::Codex, &account), None);
    }

    fn shared_claude_config(h: &Homes) -> Value {
        json!({
            "numStartups": 4,
            "oauthAccount": {"emailAddress": "own@example.com"},
            "mcpServers": {
                "agentic-memory": {"type": "stdio", "command": "node", "args": ["mem.js"], "env": {"TOKEN": "t0"}},
                "railway": {"type": "http", "url": "https://mcp.railway.app"},
            },
        })
        .tap(|value| write_json(&h.shared.config, value))
    }

    trait Tap: Sized {
        fn tap(self, f: impl FnOnce(&Self)) -> Self {
            f(&self);
            self
        }
    }
    impl Tap for Value {}

    #[test]
    fn claude_layout_merges_mcp_servers_and_preserves_other_keys() {
        let h = homes(SharedAgent::Claude);
        let shared = shared_claude_config(&h);
        let account_config = h.account.join(".claude.json");
        write_json(&account_config, &json!({
            "oauthAccount": {"emailAddress": "personal@example.com"},
            "projects": {"/repo": {"allowedTools": []}},
            "mcpServers": {"mine": {"type": "stdio", "command": "mine"}},
        }));
        fs::set_permissions(&account_config, fs::Permissions::from_mode(0o600)).unwrap();
        let done = materialize(&h.shared, &h.account);
        assert!(done.problems.is_empty(), "{:?}", done.problems);
        let merged = json_at(&account_config);
        assert_eq!(merged["oauthAccount"]["emailAddress"], "personal@example.com");
        assert_eq!(merged["projects"], json!({"/repo": {"allowedTools": []}}));
        assert_eq!(merged["mcpServers"]["mine"], json!({"type": "stdio", "command": "mine"}));
        assert_eq!(merged["mcpServers"]["agentic-memory"], shared["mcpServers"]["agentic-memory"]);
        assert_eq!(merged["mcpServers"]["railway"], shared["mcpServers"]["railway"]);
        assert!(merged.get("numStartups").is_none(), "only mcpServers is shared");
        assert_eq!(fs::metadata(&account_config).unwrap().permissions().mode() & 0o777, 0o600);
        // The manifest holds hashes, never a server's environment.
        let manifest = fs::read_to_string(h.account.join(MANIFEST)).unwrap();
        assert!(manifest.contains("agentic-memory") && !manifest.contains("t0"), "{manifest}");
        // The account's own server is adoptable; shared ones are not listed.
        let only = report(&h.shared, &h.account).only_here;
        assert_eq!(only, vec![OnlyHere { kind: CapabilityKind::McpServer, name: "mine".into(), status: OnlyHereStatus::Adoptable }]);
    }

    #[test]
    fn claude_layout_removes_mcp_server_dropped_from_shared_only_if_untouched() {
        let h = homes(SharedAgent::Claude);
        shared_claude_config(&h);
        materialize(&h.shared, &h.account);
        let account_config = h.account.join(".claude.json");
        // The user edits railway inside the account; agentic-memory stays as Bridge wrote it.
        let mut doc = json_at(&account_config);
        doc["mcpServers"]["railway"]["url"] = json!("https://changed.example");
        write_json(&account_config, &doc);
        write_json(&h.shared.config, &json!({"mcpServers": {}}));
        let done = materialize(&h.shared, &h.account);
        assert_eq!(names(&done.removed), ["agentic-memory"]);
        let after = json_at(&account_config);
        assert!(after["mcpServers"].get("agentic-memory").is_none());
        assert_eq!(after["mcpServers"]["railway"]["url"], "https://changed.example");
        // The edited one is the account's own now.
        assert_eq!(report(&h.shared, &h.account).only_here[0].status, OnlyHereStatus::Adoptable);
    }

    #[test]
    fn a_shared_change_updates_what_bridge_wrote_and_spares_a_user_edit() {
        let h = homes(SharedAgent::Claude);
        let mut shared = shared_claude_config(&h);
        materialize(&h.shared, &h.account);
        shared["mcpServers"]["railway"]["url"] = json!("https://v2.railway.app");
        write_json(&h.shared.config, &shared);
        let done = materialize(&h.shared, &h.account);
        assert_eq!(names(&done.written), ["railway"]);
        assert_eq!(json_at(&h.account.join(".claude.json"))["mcpServers"]["railway"]["url"], "https://v2.railway.app");
        // A server the account had before, under a shared name, is a conflict.
        let mut doc = json_at(&h.account.join(".claude.json"));
        doc["mcpServers"]["railway"] = json!({"type": "http", "url": "https://mine"});
        write_json(&h.account.join(".claude.json"), &doc);
        let done = materialize(&h.shared, &h.account);
        assert_eq!(done.conflicts, vec![(CapabilityKind::McpServer, "railway".to_owned())]);
        assert_eq!(json_at(&h.account.join(".claude.json"))["mcpServers"]["railway"]["url"], "https://mine");
        assert!(adopt(&h.shared, &h.account, CapabilityKind::McpServer, "railway").unwrap_err().to_string().contains("differs"));
    }

    fn shared_plugins(h: &Homes) {
        let cache = h.shared.home.join("plugins/cache/official/vercel/1.0.0");
        fs::create_dir_all(&cache).unwrap();
        write_json(&h.shared.home.join("settings.json"), &json!({
            "hooks": {"Stop": []},
            "enabledPlugins": {"vercel@official": true},
            "extraKnownMarketplaces": {"official": {"source": {"source": "github", "repo": "a/b"}}},
        }));
        write_json(&h.shared.home.join("plugins/installed_plugins.json"), &json!({
            "version": 2,
            "plugins": {"vercel@official": [{"scope": "user", "installPath": cache.display().to_string(), "version": "1.0.0"}]},
        }));
        write_json(&h.shared.home.join("plugins/known_marketplaces.json"), &json!({
            "official": {"source": {"source": "github", "repo": "a/b"}, "installLocation": h.shared.home.join("plugins/marketplaces/official").display().to_string()},
        }));
    }

    #[test]
    fn claude_layout_merges_enabled_plugins_installs_and_marketplaces() {
        let h = homes(SharedAgent::Claude);
        shared_plugins(&h);
        write_json(&h.account.join("plugins/known_marketplaces.json"), &json!({"own": {"installLocation": "/x"}}));
        let done = materialize(&h.shared, &h.account);
        assert!(done.problems.is_empty(), "{:?}", done.problems);
        let settings = json_at(&h.account.join("settings.json"));
        assert_eq!(settings, json!({
            "enabledPlugins": {"vercel@official": true},
            "extraKnownMarketplaces": {"official": {"source": {"source": "github", "repo": "a/b"}}},
        }), "hooks stay with the own login");
        let installed = json_at(&h.account.join("plugins/installed_plugins.json"));
        assert_eq!(installed["version"], 2);
        assert!(installed["plugins"]["vercel@official"][0]["installPath"].as_str().unwrap().starts_with(h.shared.home.to_str().unwrap()));
        let known = json_at(&h.account.join("plugins/known_marketplaces.json"));
        assert!(known.get("own").is_some() && known.get("official").is_some());
        // Uninstalling in the own login removes it from the account.
        write_json(&h.shared.home.join("settings.json"), &json!({"enabledPlugins": {}}));
        write_json(&h.shared.home.join("plugins/installed_plugins.json"), &json!({"version": 2, "plugins": {}}));
        materialize(&h.shared, &h.account);
        assert_eq!(json_at(&h.account.join("settings.json"))["enabledPlugins"], json!({}));
        assert_eq!(json_at(&h.account.join("plugins/installed_plugins.json"))["plugins"], json!({}));
    }

    #[test]
    fn claude_layout_never_touches_private_entries() {
        let h = homes(SharedAgent::Claude);
        shared_claude_config(&h);
        shared_plugins(&h);
        skill(&h.shared.home, "adhd");
        write(&h.shared.home.join(".credentials.json"), "own-secret");
        write(&h.shared.home.join("projects/-repo/1.jsonl"), "own chat");
        write(&h.shared.home.join("history.jsonl"), "own history");
        write(&h.account.join(".credentials.json"), "account-secret");
        materialize(&h.shared, &h.account);
        assert_eq!(fs::read_to_string(h.account.join(".credentials.json")).unwrap(), "account-secret");
        assert!(!h.account.join("projects").exists());
        assert!(!h.account.join("history.jsonl").exists());
        let account_config = json_at(&h.account.join(".claude.json"));
        assert!(account_config.get("oauthAccount").is_none());
        assert!(json_at(&h.account.join("settings.json")).get("hooks").is_none());
        let mut entries: Vec<String> = fs::read_dir(&h.account).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        entries.sort();
        assert_eq!(entries, [".bridge-shared.json", ".claude.json", ".credentials.json", "plugins", "settings.json", "skills"]);
    }

    #[test]
    fn claude_layout_is_idempotent_and_does_not_rewrite_unchanged_files() {
        let h = homes(SharedAgent::Claude);
        shared_claude_config(&h);
        shared_plugins(&h);
        skill(&h.shared.home, "adhd");
        materialize(&h.shared, &h.account);
        let stamp = |path: &str| fs::metadata(h.account.join(path)).unwrap().modified().unwrap();
        let before: Vec<_> = [".claude.json", "settings.json", MANIFEST].iter().map(|p| stamp(p)).collect();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let again = materialize(&h.shared, &h.account);
        assert_eq!(again, Materialized::default());
        let after: Vec<_> = [".claude.json", "settings.json", MANIFEST].iter().map(|p| stamp(p)).collect();
        assert_eq!(before, after);
    }

    #[test]
    fn claude_layout_refuses_nested_or_same_folder() {
        let h = homes(SharedAgent::Claude);
        skill(&h.shared.home, "adhd");
        assert_eq!(materialize(&h.shared, &h.shared.home), Materialized::default());
        let nested = materialize(&h.shared, &h.shared.home.join("accounts/work"));
        assert!(nested.problems[0].contains("must not contain each other"), "{nested:?}");
        assert!(!h.shared.home.join("accounts").exists());
        assert!(report(&h.shared, &h.shared.home).only_here.is_empty());
    }

    #[test]
    fn a_malformed_account_file_is_reported_and_left_alone() {
        let h = homes(SharedAgent::Claude);
        shared_claude_config(&h);
        skill(&h.shared.home, "adhd");
        write(&h.account.join(".claude.json"), "{not json");
        let done = materialize(&h.shared, &h.account);
        assert!(done.problems.iter().any(|p| p.contains(".claude.json")), "{done:?}");
        assert_eq!(fs::read_to_string(h.account.join(".claude.json")).unwrap(), "{not json");
        assert!(h.account.join("skills/adhd").exists(), "the rest still links");
    }

    #[test]
    fn codex_direct_layout_links_skills_prompts_agents_md() {
        let h = homes(SharedAgent::Codex);
        skill(&h.shared.home, "review");
        write(&h.shared.home.join("skills/.system/x/SKILL.md"), "bundled");
        write(&h.account.join("skills/.system/x/SKILL.md"), "account bundled");
        write(&h.shared.home.join("prompts/ship.md"), "ship");
        write(&h.shared.home.join("AGENTS.md"), "Be brief.");
        write(&h.shared.home.join("auth.json"), "own-login");
        let done = materialize(&h.shared, &h.account);
        assert!(done.problems.is_empty() && done.conflicts.is_empty(), "{done:?}");
        assert_eq!(names(&done.linked), ["review", "ship.md", "AGENTS.md"]);
        assert_eq!(fs::read_to_string(h.account.join("skills/.system/x/SKILL.md")).unwrap(), "account bundled");
        assert!(!h.account.join("auth.json").exists());
    }

    #[test]
    fn codex_direct_layout_merges_mcp_servers_keeping_comments() {
        let h = homes(SharedAgent::Codex);
        write(&h.shared.config, "model = \"gpt-5\"\n\n[mcp_servers.railway]\nurl = \"https://mcp.railway.app\"\n\n[mcp_servers.memory]\ncommand = \"node\"\n\n[mcp_servers.memory.env]\nTOKEN = \"t0\"\n");
        write(&h.account.join("config.toml"), "# my account\nmodel = \"o3\" # keep\n\n[mcp_servers.mine]\ncommand = \"mine\"\n");
        let done = materialize(&h.shared, &h.account);
        assert!(done.problems.is_empty(), "{:?}", done.problems);
        let text = fs::read_to_string(h.account.join("config.toml")).unwrap();
        assert!(text.starts_with("# my account\nmodel = \"o3\" # keep\n"), "{text}");
        let table: toml::Table = toml::from_str(&text).unwrap();
        let servers = table["mcp_servers"].as_table().unwrap();
        assert_eq!(servers.keys().collect::<Vec<_>>(), ["memory", "mine", "railway"]);
        assert_eq!(servers["memory"]["env"]["TOKEN"].as_str(), Some("t0"));
        assert_eq!(table["model"].as_str(), Some("o3"));
        let only = report(&h.shared, &h.account).only_here;
        assert_eq!(only, vec![OnlyHere { kind: CapabilityKind::McpServer, name: "mine".into(), status: OnlyHereStatus::Adoptable }]);
        // Dropping a server from the own login drops it here too.
        write(&h.shared.config, "model = \"gpt-5\"\n\n[mcp_servers.railway]\nurl = \"https://mcp.railway.app\"\n");
        let done = materialize(&h.shared, &h.account);
        assert_eq!(names(&done.removed), ["memory"]);
        // And adopting the account's own server puts it in the own login.
        adopt(&h.shared, &h.account, CapabilityKind::McpServer, "mine").unwrap();
        let shared: toml::Table = toml::from_str(&fs::read_to_string(&h.shared.config).unwrap()).unwrap();
        assert_eq!(shared["mcp_servers"]["mine"]["command"].as_str(), Some("mine"));
        assert!(report(&h.shared, &h.account).only_here.is_empty());
    }

    #[test]
    fn codex_shadow_account_reads_the_own_home_and_needs_nothing() {
        let h = homes(SharedAgent::Codex);
        skill(&h.shared.home, "review");
        let shadow = ProviderAccount { id: "work".into(), label: "Work".into(), home_path: String::new(), shadow_home_path: "~/.codex_work".into() };
        let target = account_capability_home(SharedAgent::Codex, &shadow, &h.host);
        assert_eq!(target, h.shared.home);
        assert_eq!(materialize(&h.shared, &target), Materialized::default());
        let direct = ProviderAccount { shadow_home_path: String::new(), home_path: "~/.codex_work".into(), ..shadow };
        assert_eq!(account_capability_home(SharedAgent::Codex, &direct, &h.host), h.account);
    }

    #[test]
    fn report_lists_adoptable_and_conflicting_items_without_writing() {
        let h = homes(SharedAgent::Claude);
        shared_claude_config(&h);
        skill(&h.shared.home, "shared-one");
        skill(&h.account, "mine");
        write_json(&h.account.join(".claude.json"), &json!({"mcpServers": {"railway": {"type": "http", "url": "https://other"}}}));
        write_json(&h.account.join("settings.json"), &json!({"enabledPlugins": {"ghost@nowhere": true, "real@own": true}}));
        write_json(&h.account.join("plugins/installed_plugins.json"), &json!({"version": 2, "plugins": {"real@own": []}}));
        fs::create_dir_all(h.account.join("plugins/synced")).unwrap();
        let before = fs::read_dir(&h.account).unwrap().count();
        let report = report(&h.shared, &h.account);
        assert_eq!(fs::read_dir(&h.account).unwrap().count(), before);
        assert!(!h.account.join("skills/shared-one").exists());
        let listed: Vec<_> = report.only_here.iter().map(|item| (item.kind, item.name.as_str(), item.status)).collect();
        assert_eq!(listed, [
            (CapabilityKind::Skill, "mine", OnlyHereStatus::Adoptable),
            (CapabilityKind::McpServer, "railway", OnlyHereStatus::Conflict),
            (CapabilityKind::Plugin, "real@own", OnlyHereStatus::Adoptable),
        ]);
        assert_eq!(report.kept, ["Sign-in", "Chats and history", "claude.ai synced plugins"]);
    }

    #[test]
    fn adopt_moves_a_skill_into_shared_and_links_it_back() {
        let h = homes(SharedAgent::Claude);
        skill(&h.account, "mine");
        adopt(&h.shared, &h.account, CapabilityKind::Skill, "mine").unwrap();
        assert!(fs::symlink_metadata(h.shared.home.join("skills/mine")).unwrap().is_dir());
        assert_eq!(link_of(&h.account.join("skills/mine")), Some(h.shared.home.join("skills/mine")));
        assert!(h.account.join("skills/mine/SKILL.md").is_file());
        assert!(report(&h.shared, &h.account).only_here.is_empty());
        // A second account now gets it.
        let second = h.host.home.join(".claude_work");
        materialize(&h.shared, &second);
        assert!(second.join("skills/mine/SKILL.md").is_file());
    }

    #[test]
    fn adopt_copies_an_mcp_server_into_shared_and_every_account_gets_it() {
        let h = homes(SharedAgent::Claude);
        shared_claude_config(&h);
        write_json(&h.account.join(".claude.json"), &json!({"oauthAccount": {"x": 1}, "mcpServers": {"mine": {"type": "stdio", "command": "mine"}}}));
        adopt(&h.shared, &h.account, CapabilityKind::McpServer, "mine").unwrap();
        let shared = json_at(&h.shared.config);
        assert_eq!(shared["mcpServers"]["mine"]["command"], "mine");
        assert_eq!(shared["oauthAccount"]["emailAddress"], "own@example.com", "the own login's sign-in is untouched");
        assert!(report(&h.shared, &h.account).only_here.is_empty());
        let second = h.host.home.join(".claude_work");
        materialize(&h.shared, &second);
        assert_eq!(json_at(&second.join(".claude.json"))["mcpServers"]["mine"]["command"], "mine");
        // Once shared, a removal in the own login reaches the adopting account too.
        materialize(&h.shared, &h.account);
        let mut shared = json_at(&h.shared.config);
        shared["mcpServers"].as_object_mut().unwrap().remove("mine");
        write_json(&h.shared.config, &shared);
        materialize(&h.shared, &h.account);
        assert!(json_at(&h.account.join(".claude.json"))["mcpServers"].get("mine").is_none());
    }

    #[test]
    fn adopt_copies_a_plugin_with_its_install_and_marketplace() {
        let h = homes(SharedAgent::Claude);
        write_json(&h.account.join("settings.json"), &json!({"enabledPlugins": {"tool@own": true}, "extraKnownMarketplaces": {"own": {"source": "x"}}}));
        write_json(&h.account.join("plugins/installed_plugins.json"), &json!({"version": 2, "plugins": {"tool@own": [{"installPath": "/p"}]}}));
        write_json(&h.account.join("plugins/known_marketplaces.json"), &json!({"own": {"installLocation": "/m"}}));
        adopt(&h.shared, &h.account, CapabilityKind::Plugin, "tool@own").unwrap();
        assert_eq!(json_at(&h.shared.home.join("settings.json"))["enabledPlugins"]["tool@own"], true);
        assert_eq!(json_at(&h.shared.home.join("settings.json"))["extraKnownMarketplaces"]["own"]["source"], "x");
        let installed = json_at(&h.shared.home.join("plugins/installed_plugins.json"));
        assert_eq!((installed["version"].clone(), installed["plugins"]["tool@own"][0]["installPath"].clone()), (json!(2), json!("/p")));
        assert_eq!(json_at(&h.shared.home.join("plugins/known_marketplaces.json"))["own"]["installLocation"], "/m");
    }

    #[test]
    fn adopt_refuses_conflicts_unknown_and_account_owned_items() {
        let h = homes(SharedAgent::Claude);
        skill(&h.shared.home, "review");
        skill(&h.account, "review");
        fs::create_dir_all(h.account.join("skills/synced/x")).unwrap();
        let conflict = adopt(&h.shared, &h.account, CapabilityKind::Skill, "review").unwrap_err().to_string();
        assert!(conflict.contains("differs from the shared one"), "{conflict}");
        let owned = adopt(&h.shared, &h.account, CapabilityKind::Skill, "synced").unwrap_err().to_string();
        assert!(owned.contains("not only on this account"), "{owned}");
        assert!(adopt(&h.shared, &h.account, CapabilityKind::Agent, "ghost").is_err());
        assert!(fs::symlink_metadata(h.account.join("skills/review")).unwrap().is_dir());
    }

    #[test]
    fn round_trip_install_and_remove_reaches_two_accounts_of_each_agent() {
        for agent in [SharedAgent::Claude, SharedAgent::Codex] {
            let h = homes(agent);
            let accounts = [h.host.home.join(".acct_a"), h.host.home.join(".acct_b")];
            let file = agent.instructions_file();
            skill(&h.shared.home, "probe");
            write(&h.shared.home.join(file), "shared");
            match agent {
                SharedAgent::Claude => write_json(&h.shared.config, &json!({"mcpServers": {"probe": {"command": "p"}}})),
                SharedAgent::Codex => write(&h.shared.config, "[mcp_servers.probe]\ncommand = \"p\"\n"),
            }
            for account in &accounts {
                materialize(&h.shared, account);
                assert!(account.join("skills/probe/SKILL.md").is_file(), "{agent:?}");
                assert_eq!(fs::read_to_string(account.join(file)).unwrap(), "shared");
                assert!(shared_items(&h.shared).contains(&(CapabilityKind::McpServer, "probe".into())));
            }
            fs::remove_dir_all(h.shared.home.join("skills/probe")).unwrap();
            fs::remove_file(h.shared.home.join(file)).unwrap();
            match agent {
                SharedAgent::Claude => write_json(&h.shared.config, &json!({"mcpServers": {}})),
                SharedAgent::Codex => write(&h.shared.config, ""),
            }
            for account in &accounts {
                let done = materialize(&h.shared, account);
                assert_eq!(done.removed.len(), 3, "{agent:?} {done:?}");
                assert!(fs::symlink_metadata(account.join("skills/probe")).is_err());
                assert!(fs::symlink_metadata(account.join(file)).is_err());
            }
        }
    }

    #[test]
    fn shared_items_lists_the_own_login() {
        let h = homes(SharedAgent::Claude);
        shared_claude_config(&h);
        shared_plugins(&h);
        skill(&h.shared.home, "adhd");
        write(&h.shared.home.join("CLAUDE.md"), "x");
        let items = shared_items(&h.shared);
        assert_eq!(items, vec![
            (CapabilityKind::Skill, "adhd".to_owned()),
            (CapabilityKind::Instructions, "CLAUDE.md".to_owned()),
            (CapabilityKind::McpServer, "agentic-memory".to_owned()),
            (CapabilityKind::McpServer, "railway".to_owned()),
            (CapabilityKind::Plugin, "vercel@official".to_owned()),
        ]);
    }

    #[test]
    fn a_failed_write_leaves_no_temporary_file() {
        let root = tempfile::tempdir().unwrap();
        // A folder where the file should be: the final rename fails.
        let target = root.path().join("settings.json");
        fs::create_dir_all(target.join("inside")).unwrap();
        assert!(write_atomically(&target, b"{}", 0o600).is_err());
        let left: Vec<_> = fs::read_dir(root.path()).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        assert_eq!(left, ["settings.json"]);
        // A good write keeps an existing file's mode.
        let file = root.path().join("config.toml");
        write(&file, "a = 1\n");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
        write_atomically(&file, b"a = 2\n", 0o600).unwrap();
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o640);
        assert_eq!(fs::read_to_string(&file).unwrap(), "a = 2\n");
    }

    #[test]
    fn an_unreadable_shared_folder_keeps_every_link() {
        let homes = homes(SharedAgent::Claude);
        skill(&homes.shared.home, "adhd");
        write(&homes.shared.home.join("CLAUDE.md"), "# mine\n");
        let first = materialize(&homes.shared, &homes.account);
        assert_eq!(names(&first.linked), ["adhd", "CLAUDE.md"]);
        fs::set_permissions(&homes.shared.home, fs::Permissions::from_mode(0o000)).unwrap();
        let second = materialize(&homes.shared, &homes.account);
        fs::set_permissions(&homes.shared.home, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(second.removed.is_empty(), "{second:?}");
        let skills = format!("could not read {}", homes.shared.home.join("skills").display());
        assert!(second.problems.iter().any(|problem| problem.starts_with(&skills)), "{second:?}");
        assert!(link_of(&homes.account.join("skills/adhd")).is_some());
        assert!(link_of(&homes.account.join("CLAUDE.md")).is_some());
    }

    #[test]
    fn an_unreadable_account_config_is_left_alone() {
        let homes = homes(SharedAgent::Claude);
        write_json(&homes.shared.config, &json!({"mcpServers": {"railway": {"url": "https://r"}}}));
        let config = homes.account.join(".claude.json");
        write(&config, r#"{"oauthAccount": {"id": "personal"}}"#);
        fs::set_permissions(&config, fs::Permissions::from_mode(0o000)).unwrap();
        let out = materialize(&homes.shared, &homes.account);
        fs::set_permissions(&config, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(out.written.is_empty() && !out.problems.is_empty(), "{out:?}");
        assert_eq!(fs::read_to_string(&config).unwrap(), r#"{"oauthAccount": {"id": "personal"}}"#);
    }

    #[test]
    fn a_blank_account_config_gets_the_shared_servers() {
        for blank in ["", " \n"] {
            let homes = homes(SharedAgent::Claude);
            write_json(&homes.shared.config, &json!({"mcpServers": {"railway": {"url": "https://r"}}}));
            write(&homes.account.join(".claude.json"), blank);
            let out = materialize(&homes.shared, &homes.account);
            assert!(out.problems.is_empty(), "{out:?}");
            assert_eq!(json_at(&homes.account.join(".claude.json")), json!({"mcpServers": {"railway": {"url": "https://r"}}}));
        }
    }

    #[test]
    fn an_account_link_to_somewhere_else_is_a_conflict() {
        let h = homes(SharedAgent::Claude);
        skill(&h.shared.home, "adhd");
        let elsewhere = h.host.home.join("elsewhere/adhd");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::create_dir_all(h.account.join("skills")).unwrap();
        symlink(&elsewhere, h.account.join("skills/adhd")).unwrap();
        let out = materialize(&h.shared, &h.account);
        assert_eq!(names(&out.conflicts), ["adhd"]);
        assert_eq!(link_of(&h.account.join("skills/adhd")), Some(elsewhere));
    }

    #[test]
    fn codex_report_tells_a_conflict_from_a_copy() {
        let h = homes(SharedAgent::Codex);
        write(&h.shared.config, "[mcp_servers.same]\ncommand = \"s\"\n\n[mcp_servers.differs]\ncommand = \"shared\"\n");
        write(
            &h.account.join("config.toml"),
            "[mcp_servers.same]\ncommand = \"s\"\n\n[mcp_servers.differs]\ncommand = \"mine\"\n\n[mcp_servers.own]\ncommand = \"o\"\n",
        );
        let mut listed: Vec<_> = report(&h.shared, &h.account).only_here.into_iter().map(|item| (item.kind, item.name, item.status)).collect();
        listed.sort_by(|a, b| a.1.cmp(&b.1));
        assert_eq!(listed, [
            (CapabilityKind::McpServer, "differs".to_owned(), OnlyHereStatus::Conflict),
            (CapabilityKind::McpServer, "own".to_owned(), OnlyHereStatus::Adoptable),
        ]);
    }

    #[test]
    fn kinds_have_plain_labels() {
        let labels = [CapabilityKind::Skill, CapabilityKind::McpServer, CapabilityKind::OutputStyle, CapabilityKind::Prompt].map(CapabilityKind::label);
        assert_eq!(labels, ["skill", "MCP server", "output style", "prompt"]);
    }

    #[test]
    fn a_server_bridge_wrote_is_not_listed_after_the_shared_copy_changes() {
        let h = homes(SharedAgent::Claude);
        write_json(&h.shared.config, &json!({"mcpServers": {"railway": {"url": "https://old"}}}));
        assert_eq!(names(&materialize(&h.shared, &h.account).written), ["railway"]);
        let manifest = json_at(&h.account.join(MANIFEST));
        assert_eq!(manifest["version"], json!(1), "{manifest}");
        // The shared copy moves on; the account still holds what Bridge wrote,
        // which the next launch refreshes, so it is not the account's own.
        write_json(&h.shared.config, &json!({"mcpServers": {"railway": {"url": "https://new"}}}));
        assert!(report(&h.shared, &h.account).only_here.is_empty());
        assert_eq!(names(&materialize(&h.shared, &h.account).written), ["railway"]);
        // An unreadable manifest starts over at version 1.
        write(&h.account.join(MANIFEST), "not json");
        write_json(&h.shared.config, &json!({"mcpServers": {"railway": {"url": "https://new"}, "docs": {"url": "https://d"}}}));
        let out = materialize(&h.shared, &h.account);
        assert_eq!(names(&out.written), ["docs"]);
        assert_eq!(json_at(&h.account.join(MANIFEST))["version"], json!(1));
    }

    #[test]
    fn codex_keeps_an_account_server_that_differs() {
        let h = homes(SharedAgent::Codex);
        write(&h.shared.config, "[mcp_servers.railway]\ncommand = \"shared\"\n");
        let own = "# mine\n[mcp_servers.railway]\ncommand = \"mine\"\n";
        write(&h.account.join("config.toml"), own);
        let out = materialize(&h.shared, &h.account);
        assert_eq!(names(&out.conflicts), ["railway"]);
        assert!(out.written.is_empty());
        // Not Bridge's, so dropping it from the shared set leaves it alone.
        write(&h.shared.config, "");
        let out = materialize(&h.shared, &h.account);
        assert!(out.removed.is_empty(), "{out:?}");
        assert_eq!(fs::read_to_string(h.account.join("config.toml")).unwrap(), own);
    }

    #[test]
    fn codex_takes_an_identical_account_server_as_shared() {
        let h = homes(SharedAgent::Codex);
        write(&h.shared.config, "[mcp_servers.railway]\ncommand = \"same\"\n");
        write(&h.account.join("config.toml"), "[mcp_servers.railway]\ncommand = \"same\"\n");
        let out = materialize(&h.shared, &h.account);
        assert!(out.conflicts.is_empty() && out.written.is_empty(), "{out:?}");
        assert!(report(&h.shared, &h.account).only_here.is_empty());
    }

    #[test]
    fn codex_refreshes_a_server_it_wrote_when_the_shared_copy_changes() {
        let h = homes(SharedAgent::Codex);
        write(&h.shared.config, "[mcp_servers.railway]\ncommand = \"old\"\n");
        assert_eq!(names(&materialize(&h.shared, &h.account).written), ["railway"]);
        write(&h.shared.config, "[mcp_servers.railway]\ncommand = \"new\"\n");
        let out = materialize(&h.shared, &h.account);
        assert_eq!(names(&out.written), ["railway"]);
        assert!(out.conflicts.is_empty());
        assert!(fs::read_to_string(h.account.join("config.toml")).unwrap().contains("command = \"new\""));
    }

    #[test]
    fn a_second_run_has_nothing_to_say_about_its_own_links() {
        let h = homes(SharedAgent::Claude);
        skill(&h.shared.home, "adhd");
        write(&h.shared.home.join("CLAUDE.md"), "# mine\n");
        assert_eq!(names(&materialize(&h.shared, &h.account).linked), ["adhd", "CLAUDE.md"]);
        let again = materialize(&h.shared, &h.account);
        assert_eq!(again, Materialized::default());
    }

    #[test]
    fn an_account_instructions_file_conflicts_only_when_it_differs() {
        let h = homes(SharedAgent::Claude);
        write(&h.account.join("CLAUDE.md"), "# mine\n");
        assert!(materialize(&h.shared, &h.account).conflicts.is_empty(), "no shared copy yet");
        write(&h.shared.home.join("CLAUDE.md"), "# mine\n");
        assert!(materialize(&h.shared, &h.account).conflicts.is_empty(), "same text");
        write(&h.shared.home.join("CLAUDE.md"), "# theirs\n");
        assert_eq!(names(&materialize(&h.shared, &h.account).conflicts), ["CLAUDE.md"]);
        assert_eq!(fs::read_to_string(h.account.join("CLAUDE.md")).unwrap(), "# mine\n");
    }

    #[test]
    fn codex_adopt_adds_to_the_shared_servers() {
        let h = homes(SharedAgent::Codex);
        write(&h.shared.config, "model = \"m\"\n\n[mcp_servers.docs]\nurl = \"https://d\"\n");
        write(&h.account.join("config.toml"), "[mcp_servers.own]\ncommand = \"o\"\n");
        adopt(&h.shared, &h.account, CapabilityKind::McpServer, "own").unwrap();
        let shared: toml::Table = toml::from_str(&fs::read_to_string(&h.shared.config).unwrap()).unwrap();
        let servers = shared["mcp_servers"].as_table().unwrap();
        assert_eq!(servers.keys().collect::<Vec<_>>(), ["docs", "own"]);
        assert_eq!(shared["model"].as_str(), Some("m"));
    }

    #[test]
    fn an_unreadable_codex_config_is_left_alone() {
        let h = homes(SharedAgent::Codex);
        write(&h.shared.config, "[mcp_servers.railway]\ncommand = \"r\"\n");
        let config = h.account.join("config.toml");
        write(&config, "model = \"mine\"\n");
        fs::set_permissions(&config, fs::Permissions::from_mode(0o000)).unwrap();
        let out = materialize(&h.shared, &h.account);
        fs::set_permissions(&config, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(out.written.is_empty() && !out.problems.is_empty(), "{out:?}");
        assert_eq!(fs::read_to_string(&config).unwrap(), "model = \"mine\"\n");
    }
}
