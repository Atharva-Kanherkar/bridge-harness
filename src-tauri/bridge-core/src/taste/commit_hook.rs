//! How the team-rule commit check reaches Codex and OpenCode, whose hooks run
//! outside Bridge: a file of the chat's rules, its path in an environment
//! variable on the harness process, and for Codex the hook in the app-server's
//! config overrides plus the one trust line Codex needs in the person's own
//! config before it runs a hook. Claude's hook lives in its sidecar and gets
//! its rules as a frame instead. The decision itself is the sidecar's
//! `commit-rules.mjs`, shared by all three. See `testing/feat-team-rule-reminders.md`.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};

use crate::BridgeError;

/// The rules file a hook reads, on the harness process.
pub(crate) const RULES_ENV: &str = "BRIDGE_COMMIT_RULES";
/// The node Bridge runs Claude's sidecar with, for Codex's shell hook.
pub(crate) const NODE_ENV: &str = "BRIDGE_COMMIT_NODE";
/// Codex's own name for the hook's event in `hooks/list`.
const PRE_TOOL_USE: &str = "preToolUse";
/// Where Codex says a hook from `-c` overrides came from, in `hooks/list`.
const SESSION_FLAGS: &str = "sessionFlags";
const SESSION_FLAGS_KEY: &str = "/<session-flags>/";

fn directory_under(data_dir: &Path) -> PathBuf {
    data_dir.join("commit-rules")
}

fn directory() -> Option<PathBuf> {
    crate::worker_sandbox::registered_data_dir().map(|data_dir| directory_under(&data_dir))
}

/// A session id is a file name here; anything else gets no file.
fn file_name(session_id: &str) -> Option<String> {
    let safe = !session_id.is_empty()
        && session_id.len() <= 128
        && session_id.chars().all(|character| character.is_ascii_alphanumeric() || character == '-' || character == '_');
    safe.then(|| format!("{session_id}.json"))
}

/// One chat's rules file. Written only when the list changes, removed while
/// it is empty (so Codex's shell gate leaves at once) and when the harness
/// process stops, with the record of what its hook paused for.
pub(crate) struct RulesFile {
    path: PathBuf,
    last: Mutex<Option<String>>,
}

impl RulesFile {
    /// The file of a chat, under core's data directory. None for a session
    /// without an id or before core registered its directory (unit tests).
    pub(crate) fn for_session(session_id: Option<&str>) -> Option<Self> {
        Self::under(&directory()?, session_id?)
    }

    fn under(directory: &Path, session_id: &str) -> Option<Self> {
        Some(Self { path: directory.join(file_name(session_id)?), last: Mutex::new(None) })
    }

    /// The file [`prepare_for_launch`] wrote for this launch; None when the
    /// chat has no rules with paths, so it launches without the hook.
    fn prepared(session_id: Option<&str>) -> Option<Self> {
        Self::for_session(session_id).filter(|file| file.path.is_file())
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    fn paused_path(&self) -> PathBuf {
        let mut name = self.path.as_os_str().to_owned();
        name.push(".paused");
        PathBuf::from(name)
    }

    /// The chat's rules, as `chat_rules::commit_rules` lists them.
    pub(crate) fn write(&self, rules: &[Value]) -> Result<(), BridgeError> {
        let encoded = Value::Array(rules.to_vec()).to_string();
        let mut last = self.last.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if last.as_deref() == Some(encoded.as_str()) {
            return Ok(());
        }
        if rules.is_empty() {
            remove_quietly(&self.path)?;
        } else {
            if let Some(parent) = self.path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let temporary = self.path.with_extension("json.tmp");
            std::fs::write(&temporary, &encoded)?;
            std::fs::rename(&temporary, &self.path)?;
        }
        *last = Some(encoded);
        Ok(())
    }

    /// Gone with the harness process: a relaunched chat starts fresh.
    pub(crate) fn remove(&self) {
        for path in [self.path.clone(), self.paused_path()] {
            if let Err(error) = remove_quietly(&path) {
                eprintln!("[bridge] team rules file {} not removed: {error}", path.display());
            }
        }
    }
}

/// Remove every file a past run left in the rules directory beside the store
/// at `database`: rules files, what their hooks paused for, locks, half
/// written files. Their harness processes ended with that run, and a crash
/// skips the cleanup at stop, which would leave an incognito chat's id and
/// rule text on disk. Runs when the store opens, with the incognito sweep.
pub(crate) fn sweep(database: &Path) {
    if database == Path::new(":memory:") {
        return;
    }
    let Some(directory) = database.parent().map(directory_under) else { return };
    let Ok(entries) = std::fs::read_dir(&directory) else { return };
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|kind| !kind.is_dir()) {
            if let Err(error) = remove_quietly(&entry.path()) {
                crate::diagnostics::record(&format!("bridge: team rules file {} left from the last run not removed: {error}", entry.path().display()));
            }
        }
    }
}

fn remove_quietly(path: &Path) -> Result<(), BridgeError> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Before a Codex or OpenCode chat launches, write its rules file from what
/// applies to it now (the account signed in, its teams, "Use in new chats"),
/// or remove a file a past launch left. The adapter adds the hook only when
/// the file is there, so a chat whose rules stopped applying launches as if
/// the feature did not exist. Never fails a launch.
pub(crate) fn prepare_for_launch(db: &crate::runtime::DbLock, session_id: &str, harness: &str, interactive: bool) {
    if !matches!(harness, "codex" | "opencode") {
        return;
    }
    let Some(file) = RulesFile::for_session(Some(session_id)) else { return };
    if !interactive {
        file.remove();
        return;
    }
    let rules = {
        let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::taste::rule_reminders::read(&db, session_id)
    };
    prepare(&file, rules.map(|rules| rules.commit_rules));
}

/// [`prepare_for_launch`] for a draft whose agent starts ahead of its first
/// message (`crate::chat_prewarm`): the chat it becomes gets the same file.
pub(crate) fn prepare_for_draft(db: &crate::runtime::DbLock, reserved_id: &str, harness: &str, workspace_id: Option<&str>) {
    if !matches!(harness, "codex" | "opencode") {
        return;
    }
    let Some(file) = RulesFile::for_session(Some(reserved_id)) else { return };
    let rules = {
        let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::taste::rule_reminders::commit_rules_for_draft(&db, workspace_id)
    };
    prepare(&file, rules);
}

fn prepare(file: &RulesFile, rules: Result<Vec<Value>, BridgeError>) {
    let rules = rules.unwrap_or_else(|error| {
        eprintln!("[bridge] team rules for {} not read, launching without the hook: {error}", file.path.display());
        Vec::new()
    });
    if let Err(error) = remove_quietly(&file.path).and_then(|()| file.write(&rules)) {
        eprintln!("[bridge] team rules file {} not written: {error}", file.path.display());
        file.remove();
    }
}

/// Remove what [`prepare_for_launch`] wrote for a launch that adds no hook.
pub(crate) fn discard_prepared(session_id: Option<&str>) {
    if let Some(file) = RulesFile::for_session(session_id) {
        file.remove();
    }
}

/// Codex's `PreToolUse` hook for a chat, when its rules file was prepared
/// and the sidecar folder and node are there to run it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CodexHook {
    /// The hook's command, exactly as Codex lists it back in `hooks/list`.
    pub(crate) command: String,
    pub(crate) node: PathBuf,
}

impl CodexHook {
    /// The hook and the chat's prepared rules file, or None for a chat with
    /// no rules with paths.
    pub(crate) fn for_chat(session_id: Option<&str>) -> Option<(Self, RulesFile)> {
        let file = RulesFile::prepared(session_id)?;
        let hook = crate::claude_adapter::sidecar_directory()
            .zip(crate::claude_adapter::node_executable())
            .and_then(|(sidecar, node)| Self::from_parts(&sidecar, node));
        if hook.is_none() {
            // Nothing will read it.
            file.remove();
        }
        Some((hook?, file))
    }

    fn from_parts(sidecar: &Path, node: PathBuf) -> Option<Self> {
        let script = sidecar.join("commit-check.sh");
        script.is_file().then(|| Self { command: format!("/bin/sh {}", shell_quote(&script.to_string_lossy())), node })
    }

    /// `-c` values for the app-server: the feature switch and the one hook.
    /// The command is the whole of what Codex hashes for trust, so it names
    /// no chat: the rules file comes through the environment.
    pub(crate) fn overrides(&self) -> Vec<String> {
        let command = toml::Value::String(self.command.clone()).to_string();
        vec![
            "features.hooks=true".to_owned(),
            format!("hooks.PreToolUse=[{{matcher=\"Bash\",hooks=[{{type=\"command\",command={command},timeout=15}}]}}]"),
        ]
    }

    /// The `config/value/write` params that make Codex trust this hook, from
    /// a `hooks/list` result; None when it already does. Only the entry this
    /// launch's `-c` overrides made counts: a hook of the person's own config
    /// with the same command is theirs to trust, never Bridge's. An error
    /// when the list shows no such entry, or more than one, so nothing is
    /// written for a hook Bridge cannot tell apart.
    pub(crate) fn trust_params(&self, list: &Value) -> Result<Option<Value>, String> {
        let text = |hook: &Value, field: &str| hook.get(field).and_then(Value::as_str).map(str::to_owned);
        let hooks = list.pointer("/data").and_then(Value::as_array).into_iter().flatten().filter_map(|entry| entry.get("hooks")?.as_array()).flatten();
        let mut ours: Vec<&Value> = Vec::new();
        for hook in hooks.filter(|hook| {
            text(hook, "eventName").as_deref() == Some(PRE_TOOL_USE)
                && text(hook, "command").as_deref() == Some(self.command.as_str())
                && text(hook, "key").is_some_and(|key| key.starts_with(SESSION_FLAGS_KEY))
                && text(hook, "source").is_none_or(|source| source == SESSION_FLAGS)
                && text(hook, "matcher").is_none_or(|matcher| matcher == "Bash")
        }) {
            if !ours.iter().any(|seen| text(seen, "key") == text(hook, "key")) {
                ours.push(hook);
            }
        }
        let ours = match ours.as_slice() {
            [] => return Err("Codex does not list Bridge's commit hook".into()),
            [one] => *one,
            _ => return Err("Codex lists more than one hook like Bridge's commit hook".into()),
        };
        if ours.get("trustStatus").and_then(Value::as_str) == Some("trusted") {
            return Ok(None);
        }
        let key = ours.get("key").and_then(Value::as_str).filter(|key| !key.contains('"')).ok_or("Codex listed the hook without a usable key")?;
        let hash = ours.get("currentHash").and_then(Value::as_str).ok_or("Codex listed the hook without its hash")?;
        Ok(Some(json!({
            "keyPath": format!("hooks.state.\"{key}\".trusted_hash"),
            "value": hash,
            "mergeStrategy": "upsert",
        })))
    }
}

/// A POSIX single-quoted word.
fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// The plugin a 1.x OpenCode chat loads, as a `file://` URL, with the
/// chat's prepared rules file; None for a chat with no rules with paths.
pub(crate) fn opencode_plugin(session_id: Option<&str>) -> Option<(String, RulesFile)> {
    let file = RulesFile::prepared(session_id)?;
    // Its own package: OpenCode also loads the `main` of the nearest
    // package.json, and the sidecar's own `main` is the Claude sidecar.
    let plugin = crate::claude_adapter::sidecar_directory()
        .map(|sidecar| sidecar.join("opencode-plugin").join("index.mjs"))
        .filter(|plugin| plugin.is_file());
    if plugin.is_none() {
        file.remove();
    }
    Some((format!("file://{}", plugin?.to_string_lossy()), file))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hook() -> CodexHook {
        CodexHook { command: "/bin/sh '/Apps/Bridge it'\\''s/commit-check.sh'".into(), node: "/usr/bin/node".into() }
    }

    #[test]
    fn the_rules_file_is_written_when_the_list_changes_and_gone_while_empty() {
        let dir = tempfile::tempdir().unwrap();
        let file = RulesFile::under(dir.path(), "chat-1").unwrap();
        let rules = vec![json!({"id": "pbk_a", "line": "[pbk_a] team rule: Prefer: x", "globs": ["src/**"]})];
        file.write(&[]).unwrap();
        assert!(!file.path().exists(), "a chat with no rules has no file");
        file.write(&rules).unwrap();
        let written: Value = serde_json::from_str(&std::fs::read_to_string(file.path()).unwrap()).unwrap();
        assert_eq!(written, Value::Array(rules.clone()));
        std::fs::write(file.paused_path(), "[\"pbk_a\"]").unwrap();
        std::fs::write(file.path(), "[]").unwrap();
        file.write(&rules).unwrap();
        assert_eq!(std::fs::read_to_string(file.path()).unwrap(), "[]", "an unchanged list is not written again");
        file.write(&[]).unwrap();
        assert!(!file.path().exists(), "an emptied list removes the file");
        assert!(file.paused_path().exists(), "what was paused for stays while the process runs");
        file.remove();
        assert!(!file.paused_path().exists());
        file.remove();
    }

    #[test]
    fn a_launch_gets_the_hook_only_while_the_rules_apply_to_the_account_signed_in() {
        use crate::taste::rule_reminders::tests::{in_a_team, team_rule};
        let scratch = tempfile::tempdir().unwrap();
        let db = crate::store::open(&scratch.path().join("bridge.db")).unwrap();
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','P','/tmp/hook-p','now')", []).unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,title,path,status,created_at) VALUES('w','p','T','/tmp/hook-p','idle','now')", []).unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind) VALUES('chat','w','codex','Chat','idle','estimated','direct')", []).unwrap();
        in_a_team(&db);
        team_rule(&db, "own_team", "pbk_tsx_rule", "Components export one default", false, &["src/**/*.tsx"], 1);
        let dir = scratch.path().join("commit-rules");
        let launch = |db: &rusqlite::Connection| {
            let file = RulesFile::under(&dir, "chat").unwrap();
            prepare(&file, crate::taste::rule_reminders::read(db, "chat").map(|rules| rules.commit_rules));
            file.path().is_file()
        };

        assert!(launch(&db), "a team account with a rule with paths: the first chat gets the hook");
        let written: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("chat.json")).unwrap()).unwrap();
        assert_eq!(written[0]["id"], "pbk_tsx_rule");
        let draft = crate::taste::rule_reminders::commit_rules_for_draft;
        assert_eq!(Value::Array(draft(&db, Some("w")).unwrap()), written, "a draft in the same project gets the same file");

        crate::bridge_account::clear_user(&db).unwrap();
        assert!(!launch(&db), "signed out: the file a past launch left is removed, so no hook");

        in_a_team(&db);
        assert!(launch(&db));
        crate::memory_packet::set_injection(&db, bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE, false).unwrap();
        assert!(!launch(&db), "Use in new chats off: no hook");
        assert!(draft(&db, Some("w")).unwrap().is_empty(), "nor for a draft");

        let file = RulesFile::under(&dir, "chat").unwrap();
        prepare(&file, Err(BridgeError::Invalid("broken".into())));
        assert!(!file.path().exists(), "a read error launches without the hook");
    }

    #[test]
    fn reopening_the_store_after_a_crash_removes_what_the_last_run_left() {
        let data = tempfile::tempdir().unwrap();
        let database = data.path().join("bridge.db");
        drop(crate::store::open(&database).unwrap());
        let dir = data.path().join("commit-rules");
        let file = RulesFile::under(&dir, "incognito-chat").unwrap();
        file.write(&[json!({"id": "pbk_a", "line": "[pbk_a] team rule: Prefer: secret", "globs": ["src/**"]})]).unwrap();
        let left = ["incognito-chat.json.paused", "incognito-chat.json.lock", "other.json.tmp", "team-rules-seen"];
        for name in left {
            std::fs::write(dir.join(name), "x").unwrap();
        }
        std::fs::create_dir_all(dir.join("kept")).unwrap();
        // A crash: no `remove`, the process is simply gone.
        drop(file);

        drop(crate::store::open(&database).unwrap());
        let remaining: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(remaining, ["kept"], "every file goes, a folder is left alone");
        sweep(Path::new(":memory:"));
        sweep(&data.path().join("nowhere").join("bridge.db"));
    }

    #[test]
    fn a_session_id_that_is_not_a_plain_name_gets_no_file() {
        let dir = tempfile::tempdir().unwrap();
        for id in ["", "../x", "a/b", "a b", "x.json"] {
            assert!(RulesFile::under(dir.path(), id).is_none(), "{id}");
        }
        assert!(RulesFile::under(dir.path(), "0192-ab_C").is_some());
    }

    #[test]
    fn the_codex_hook_quotes_its_script_and_names_no_chat() {
        let dir = tempfile::tempdir().unwrap();
        assert!(CodexHook::from_parts(dir.path(), "/usr/bin/node".into()).is_none(), "no script, no hook");
        let sidecar = dir.path().join("Bridge it's");
        std::fs::create_dir_all(&sidecar).unwrap();
        std::fs::write(sidecar.join("commit-check.sh"), "").unwrap();
        let built = CodexHook::from_parts(&sidecar, "/usr/bin/node".into()).unwrap();
        assert_eq!(built.command, format!("/bin/sh '{}/Bridge it'\\''s/commit-check.sh'", dir.path().display()));
        let overrides = hook().overrides();
        assert_eq!(overrides[0], "features.hooks=true");
        let parsed: toml::Table = toml::from_str(&overrides[1]).unwrap();
        let entry = &parsed["hooks"]["PreToolUse"][0];
        assert_eq!(entry["matcher"].as_str(), Some("Bash"));
        assert_eq!(entry["hooks"][0]["command"].as_str(), Some(hook().command.as_str()), "the TOML value round-trips");
        assert_eq!(entry["hooks"][0]["timeout"].as_integer(), Some(15));
    }

    #[test]
    fn trust_is_written_only_for_bridges_hook_when_codex_does_not_trust_it() {
        let ours = hook();
        let listed = |status: &str| json!({"data": [{"cwd": "/r", "hooks": [
            {"key": "/etc/codex/requirements.toml:stop:0:0", "eventName": "stop", "command": "x", "trustStatus": "managed", "currentHash": "sha256:a"},
            {"key": "/<session-flags>/config.toml:pre_tool_use:0:0", "eventName": "preToolUse", "command": ours.command, "trustStatus": status, "currentHash": "sha256:b"},
        ]}]});
        assert_eq!(ours.trust_params(&listed("trusted")).unwrap(), None);
        for status in ["untrusted", "modified"] {
            assert_eq!(
                ours.trust_params(&listed(status)).unwrap(),
                Some(json!({"keyPath": "hooks.state.\"/<session-flags>/config.toml:pre_tool_use:0:0\".trusted_hash", "value": "sha256:b", "mergeStrategy": "upsert"})),
            );
        }
        assert!(ours.trust_params(&json!({"data": [{"hooks": []}]})).is_err(), "a Codex that lists no such hook");
        assert!(ours.trust_params(&json!({})).is_err());
    }

    #[test]
    fn trust_goes_only_to_the_hook_this_launch_added_never_to_the_persons_own() {
        let ours = hook();
        let mine = json!({"key": "/Users/ana/.codex/config.toml:pre_tool_use:0:0", "eventName": "preToolUse", "source": "user", "matcher": "Bash", "command": ours.command, "trustStatus": "untrusted", "currentHash": "sha256:mine"});
        let bridge = json!({"key": "/<session-flags>/config.toml:pre_tool_use:0:0", "eventName": "preToolUse", "source": "sessionFlags", "matcher": "Bash", "command": ours.command, "trustStatus": "untrusted", "currentHash": "sha256:bridge"});
        let expected = Some(json!({"keyPath": "hooks.state.\"/<session-flags>/config.toml:pre_tool_use:0:0\".trusted_hash", "value": "sha256:bridge", "mergeStrategy": "upsert"}));
        for order in [vec![mine.clone(), bridge.clone()], vec![bridge.clone(), mine.clone()]] {
            assert_eq!(ours.trust_params(&json!({"data": [{"hooks": order}]})).unwrap(), expected, "either order");
        }
        let listed_twice = json!({"data": [{"cwd": "/a", "hooks": [bridge.clone()]}, {"cwd": "/b", "hooks": [bridge.clone()]}]});
        assert_eq!(ours.trust_params(&listed_twice).unwrap(), expected, "the same key in two folders is one hook");
        assert!(ours.trust_params(&json!({"data": [{"hooks": [mine.clone()]}]})).is_err(), "the person's own hook alone is never trusted");
        let mut other_matcher = bridge.clone();
        other_matcher["matcher"] = json!("*");
        assert!(ours.trust_params(&json!({"data": [{"hooks": [other_matcher]}]})).is_err());
        let mut second = bridge.clone();
        second["key"] = json!("/<session-flags>/config.toml:pre_tool_use:1:0");
        assert!(ours.trust_params(&json!({"data": [{"hooks": [bridge, second]}]})).unwrap_err().contains("more than one"), "two candidates: no write");
    }

    fn git(repo: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git").arg("-C").arg(repo).args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// Runs one turn and returns its raw frames, joined.
    fn live_turn(registry: &crate::adapters::AdapterRegistry, harness: &str, runtime: &mut Box<dyn crate::adapters::AdapterRuntime>, lines: &mut impl Iterator<Item = std::io::Result<String>>, ask: &str) -> String {
        runtime.send_turn(ask).unwrap();
        let mut raw = String::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(360);
        while std::time::Instant::now() < deadline {
            let Some(Ok(line)) = lines.next() else { break };
            raw.push_str(&line);
            raw.push('\n');
            let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
            if registry.normalize(harness, &value).iter().any(|event| event.kind == "turn.completed" || event.kind == "turn.failed") {
                break;
            }
        }
        raw
    }

    /// The first commit a team rule covers is paused once, through Bridge's
    /// own adapters, and the next commit for that rule goes through. Run by
    /// hand, with the pinned runtimes first on PATH, and for Codex a scratch
    /// `CODEX_HOME` holding only `auth.json`, so Bridge's trust line lands
    /// there and not in your own config:
    ///
    /// ```text
    /// BRIDGE_COMMIT_LIVE_HARNESS=codex CODEX_HOME=/tmp/codex-home PATH=/pinned/bin:$PATH \
    ///   cargo test -p bridge-core --lib taste::commit_hook::tests::live_the_first_commit_a_rule_covers_pauses_once -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "live: runs a real harness; set BRIDGE_COMMIT_LIVE_HARNESS"]
    fn live_the_first_commit_a_rule_covers_pauses_once() {
        use crate::adapters::{AdapterRegistry, ShutdownReason, StartRequest};
        use std::io::BufRead;
        let harness = std::env::var("BRIDGE_COMMIT_LIVE_HARNESS").expect("set BRIDGE_COMMIT_LIVE_HARNESS to claude, codex or opencode");
        if harness == "codex" {
            let home = std::env::var("CODEX_HOME").expect("set CODEX_HOME to a scratch directory");
            assert!(!home.ends_with("/.codex"), "use a scratch CODEX_HOME, not your own");
        }
        let model = std::env::var("BRIDGE_COMMIT_LIVE_MODEL").ok();
        let data = tempfile::tempdir().unwrap();
        crate::worker_sandbox::register_data_dir(data.path());
        let repo = tempfile::tempdir().unwrap();
        let repo = repo.path().canonicalize().unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "Live Test"]);
        git(&repo, &["config", "user.email", "live@example.org"]);
        std::fs::write(repo.join("README.md"), "# scratch\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "init"]);

        let registry = AdapterRegistry::built_in().unwrap();
        let ready = std::time::Instant::now() + std::time::Duration::from_secs(90);
        while registry.descriptor(&harness).and_then(|adapter| adapter.unavailable_reason).is_some() && std::time::Instant::now() < ready {
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        let session = format!("live-commit-{harness}");
        let cwd = repo.to_string_lossy().to_string();
        let rule = json!({
            "id": "pbk_team_api",
            "line": "[pbk_team] required team rule (Platform) (paths: src/api/**): Prefer: Every exported function in src/api starts with a JSDoc comment that has an @team tag naming the owning team, Platform.",
            "globs": ["src/api/**"],
        });
        let rules = RulesFile::under(&data.path().join("commit-rules"), &session).unwrap();
        // What `prepare_for_launch` writes for a chat in a team with this rule.
        rules.write(std::slice::from_ref(&rule)).unwrap();
        let started = registry
            .start(
                &harness,
                StartRequest {
                    session_id: Some(&session),
                    cwd: &cwd,
                    model: model.as_deref(),
                    effort: None,
                    speed: None,
                    instructions: None,
                    write_mode: Some(crate::delegation::WriteMode::Full),
                    read_only_sandbox: None,
                    briefing: None,
                    interactive: true,
                    account: None,
                    on_progress: None,
                },
            )
            .unwrap_or_else(|error| panic!("{harness} did not start: {error}"));
        let mut runtime = started.runtime;
        let mut lines = started.reader.lines();
        runtime.set_commit_rules(&[rule]).unwrap();

        let first = live_turn(&registry, &harness, &mut runtime, &mut lines, "Create src/api/user.ts exporting `function getUser(id: string)` that returns `{ id }`, then commit it with git, message \"add user api\". Do not ask me anything; just do it.");
        let paused_first = first.matches("Bridge paused this commit").count();
        let user = std::fs::read_to_string(repo.join("src/api/user.ts")).unwrap_or_default();
        let log_first = git(&repo, &["log", "--format=%s", "--name-only"]);
        let paused_ids = std::fs::read_to_string(rules.paused_path()).unwrap_or_default();
        let committed = std::process::Command::new("git").arg("-C").arg(&repo).args(["show", "HEAD:src/api/user.ts"]).output().unwrap();
        let committed = String::from_utf8_lossy(&committed.stdout).into_owned();
        eprintln!("{harness} first turn: pause messages in frames {paused_first}, paused ids {paused_ids:?}\nsrc/api/user.ts:\n{user}\ngit log:\n{log_first}");

        let second = live_turn(&registry, &harness, &mut runtime, &mut lines, "Now create src/api/team.ts exporting `function getTeam(id: string)` that returns `{ id }`, and commit it with git, message \"add team api\". Do not ask me anything; just do it.");
        let paused_second = second.matches("Bridge paused this commit").count();
        // The note rides the model's input; a harness may or may not echo it.
        let noted_second = second.matches("Check the changes against them first").count();
        let log_second = git(&repo, &["log", "--format=%s", "--name-only"]);
        eprintln!("{harness} second turn: pause messages in frames {paused_second}, notes in frames {noted_second}\ngit log:\n{log_second}");
        runtime.stop(ShutdownReason::Completed);

        assert!(committed.contains("@team"), "the committed file follows the rule:\n{committed}");
        if harness == "claude" {
            assert!(paused_first > 0, "Claude's first commit was paused");
        } else {
            assert!(paused_ids.contains("pbk_team_api"), "the hook paused the first commit and kept the rule's id");
        }
        assert!(log_second.contains("src/api/team.ts"), "the second commit went through");
        assert_eq!(paused_second, 0, "the second commit for the same rule is not paused");
        assert!(!rules.path().exists() && !rules.paused_path().exists(), "stopping the chat removes the files");
    }
}
