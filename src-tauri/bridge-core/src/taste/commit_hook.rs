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
/// Left by any chat whose turn had team rules with paths, so later Codex
/// launches add the hook and make sure Codex trusts it.
const SEEN_MARK: &str = "team-rules-seen";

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

fn remove_quietly(path: &Path) -> Result<(), BridgeError> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Mark that a chat on this Mac had team rules with paths. Cheap when
/// already marked.
pub(crate) fn mark_rules_seen() {
    let Some(directory) = directory() else { return };
    let mark = directory.join(SEEN_MARK);
    if mark.exists() {
        return;
    }
    let written = std::fs::create_dir_all(&directory).and_then(|()| std::fs::write(&mark, b""));
    if let Err(error) = written {
        eprintln!("[bridge] team rules mark not written: {error}");
    }
}

fn rules_seen() -> bool {
    directory().is_some_and(|directory| directory.join(SEEN_MARK).exists())
}

/// Codex's `PreToolUse` hook for a chat, when this Mac has seen team rules
/// and the sidecar folder and node are there to run it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CodexHook {
    /// The hook's command, exactly as Codex lists it back in `hooks/list`.
    pub(crate) command: String,
    pub(crate) node: PathBuf,
}

impl CodexHook {
    pub(crate) fn for_chat() -> Option<Self> {
        if !rules_seen() {
            return None;
        }
        Self::from_parts(&crate::claude_adapter::sidecar_directory()?, crate::claude_adapter::node_executable()?)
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
    /// a `hooks/list` result; None when it already does. An error when the
    /// list does not show the hook at all.
    pub(crate) fn trust_params(&self, list: &Value) -> Result<Option<Value>, String> {
        let hooks = list.pointer("/data").and_then(Value::as_array).into_iter().flatten().filter_map(|entry| entry.get("hooks")?.as_array()).flatten();
        let ours = hooks
            .filter(|hook| hook.get("eventName").and_then(Value::as_str) == Some(PRE_TOOL_USE))
            .find(|hook| hook.get("command").and_then(Value::as_str) == Some(self.command.as_str()))
            .ok_or("Codex does not list Bridge's commit hook")?;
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

/// The plugin a 1.x OpenCode chat loads, as a `file://` URL, once this Mac
/// has seen team rules with paths.
pub(crate) fn opencode_plugin() -> Option<String> {
    if !rules_seen() {
        return None;
    }
    let plugin = crate::claude_adapter::sidecar_directory()?.join("opencode-commit-plugin.mjs");
    plugin.is_file().then(|| format!("file://{}", plugin.to_string_lossy()))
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
}
