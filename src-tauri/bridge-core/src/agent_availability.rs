//! Whether a coding agent can start, decided in one place per adapter.
//!
//! A descriptor's `available` and `unavailable_reason` used to come from two
//! separate checks, so `available: true` could sit beside a reason saying the
//! agent cannot run. Each adapter now answers once, with an
//! [`AgentAvailability`], and the descriptor copies it. Sign-in is not part of
//! this answer: a signed-out agent can start and is still available; its
//! `auth_state` says it needs a sign-in.
//!
//! The answer also says which kind of problem the reason names
//! ([`UnavailableKind`]), set in the same call that writes the sentence, so a
//! screen deciding whether signing in can help never reads the English.

pub use crate::model::UnavailableKind;

/// What an adapter knows about starting its agent: the version it found, and
/// the reason it cannot start, if there is one, with that reason's kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentAvailability {
    pub version: Option<String>,
    pub unavailable_reason: Option<String>,
    /// Set exactly when `unavailable_reason` is.
    pub unavailable_kind: Option<UnavailableKind>,
}

impl AgentAvailability {
    pub fn ready(version: Option<String>) -> Self {
        Self { version, unavailable_reason: None, unavailable_kind: None }
    }

    /// It cannot start whatever the person signs in to.
    pub fn blocked(reason: impl Into<String>, version: Option<String>) -> Self {
        Self { version, unavailable_reason: Some(reason.into()), unavailable_kind: Some(UnavailableKind::CannotStart) }
    }

    /// It starts but is not ready to chat yet; signing in may help.
    pub fn not_ready(reason: impl Into<String>, version: Option<String>) -> Self {
        Self { version, unavailable_reason: Some(reason.into()), unavailable_kind: Some(UnavailableKind::NotReady) }
    }

    /// Able to start: no reason was found against it.
    pub fn available(&self) -> bool {
        self.unavailable_reason.is_none()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    //! Provider by state. Fake executables live in a temporary directory each
    //! row creates; the environment (which `node`, which runtime, which home)
    //! is passed in, so nothing here changes the process `PATH` or `HOME`.
    use super::{AgentAvailability, UnavailableKind};
    use crate::model::AuthState;
    use serde_json::Value;
    use std::path::{Path, PathBuf};

    fn reasons() -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testing/fixtures/agent-availability/reasons.json");
        serde_json::from_str(&std::fs::read_to_string(path).expect("reasons fixture")).expect("reasons fixture is JSON")
    }

    /// The fixture's sentence for `key`, with its placeholders filled in.
    pub(crate) fn reason(key: &str, path: Option<&Path>, version: Option<&str>) -> String {
        let fixture = reasons();
        let template = fixture["reasons"][key]["text"].as_str().unwrap_or_else(|| panic!("no fixture sentence {key}"));
        let mut sentence = template.to_owned();
        if let Some(path) = path {
            sentence = sentence.replace("{path}", &path.display().to_string());
        }
        if let Some(version) = version {
            sentence = sentence.replace("{version}", version);
        }
        assert!(!sentence.contains('{'), "{key} left a placeholder unfilled: {sentence}");
        sentence
    }

    fn reason_text(key: &str) -> String {
        reason(key, None, None)
    }

    /// The fixture's kind for `key`.
    fn kind(key: &str) -> UnavailableKind {
        serde_json::from_value(reasons()["reasons"][key]["kind"].clone()).unwrap_or_else(|_| panic!("no fixture kind for {key}"))
    }

    /// What a row expects for a fixture sentence: the sentence and its kind.
    fn why(key: &str, path: Option<&Path>, version: Option<&str>) -> Option<(String, UnavailableKind)> {
        Some((reason(key, path, version), kind(key)))
    }

    fn why_text(key: &str) -> Option<(String, UnavailableKind)> {
        why(key, None, None)
    }

    /// A shell script that prints `stdout` and exits with `code`.
    #[cfg(unix)]
    pub(crate) fn script(directory: &Path, name: &str, stdout: &str, code: i32) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = directory.join(name);
        std::fs::write(&path, format!("#!/bin/sh\nprintf '%s\\n' '{stdout}'\nexit {code}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    /// A home with the credential file at `credential` when `signed_in`.
    fn home(directory: &Path, signed_in: bool, credential: &str) -> PathBuf {
        let home = directory.join("home");
        let file = home.join(credential);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        if signed_in {
            std::fs::write(&file, "{\"token\":\"redacted\"}").unwrap();
        }
        home
    }

    struct Row {
        name: &'static str,
        available: bool,
        /// The reason and its kind, or `None` for an agent that can start.
        reason: Option<(String, UnavailableKind)>,
        /// `None` where the rows' inputs do not decide it.
        auth: Option<AuthState>,
        version: Option<String>,
    }

    fn check(row: Row, availability: AgentAvailability, auth: Option<AuthState>) {
        // The invariant: available exactly when there is no reason, a reason
        // is a sentence, and a kind comes exactly with a reason.
        match &availability.unavailable_reason {
            None => assert!(availability.available(), "{}", row.name),
            Some(reason) => {
                assert!(!availability.available(), "{}", row.name);
                assert!(!reason.trim().is_empty(), "{}: an unavailable agent needs a reason", row.name);
            }
        }
        assert_eq!(availability.unavailable_kind.is_some(), availability.unavailable_reason.is_some(), "{}: a kind exactly when a reason", row.name);
        assert_eq!(availability.available(), row.available, "{}: available", row.name);
        let (reason, kind) = row.reason.map_or((None, None), |(reason, kind)| (Some(reason), Some(kind)));
        assert_eq!(availability.unavailable_reason, reason, "{}: reason", row.name);
        assert_eq!(availability.unavailable_kind, kind, "{}: kind", row.name);
        assert_eq!(auth, row.auth, "{}: auth_state", row.name);
        assert_eq!(availability.version, row.version, "{}: version", row.name);
    }

    #[test]
    #[cfg(unix)]
    fn codex_availability_by_state() {
        struct Case {
            name: &'static str,
            /// `--version` output and exit code; `None` for no runtime at all.
            runtime: Option<(&'static str, i32)>,
            signed_in: bool,
            expect: fn(&Path) -> (bool, Option<(String, UnavailableKind)>, Option<String>),
        }
        let cases = [
            Case { name: "codex not installed", runtime: None, signed_in: true,
                expect: |_| (false, why_text("codex_not_installed"), None) },
            Case { name: "codex too old", runtime: Some(("codex-cli 0.150.0", 0)), signed_in: true,
                expect: |_| (false, why("codex_version_incompatible", None, Some("codex-cli 0.150.0")), Some("codex-cli 0.150.0".into())) },
            Case { name: "codex prerelease of the minimum is too old", runtime: Some(("codex-cli 0.153.4-alpha.1", 0)), signed_in: true,
                expect: |_| (false, why("codex_version_incompatible", None, Some("codex-cli 0.153.4-alpha.1")), Some("codex-cli 0.153.4-alpha.1".into())) },
            Case { name: "codex version probe crashes", runtime: Some(("boom", 3)), signed_in: true,
                expect: |temp| (false, why("codex_version_unreadable", Some(&temp.join("codex")), None), None) },
            Case { name: "codex version probe prints nothing", runtime: Some(("", 0)), signed_in: true,
                expect: |temp| (false, why("codex_version_unreadable", Some(&temp.join("codex")), None), None) },
            Case { name: "codex not signed in", runtime: Some(("codex-cli 0.160.0", 0)), signed_in: false,
                expect: |_| (true, None, Some("codex-cli 0.160.0".into())) },
            Case { name: "codex healthy", runtime: Some(("codex-cli 0.153.4", 0)), signed_in: true,
                expect: |_| (true, None, Some("codex-cli 0.153.4".into())) },
        ];
        for case in cases {
            let temp = tempfile::tempdir().unwrap();
            let runtime = case.runtime.map(|(version, code)| script(temp.path(), "codex", version, code));
            let home = home(temp.path(), case.signed_in, ".codex/auth.json");
            let availability = crate::codex_adapter::availability_of(runtime, crate::binary::version_at);
            let (available, why, version) = (case.expect)(temp.path());
            let auth = if case.signed_in { AuthState::SignedIn } else { AuthState::SignedOut };
            check(
                Row { name: case.name, available, reason: why, auth: Some(auth), version },
                availability,
                Some(crate::codex_adapter::auth_state_from_home(Some(home))),
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn claude_availability_by_state() {
        use crate::claude_adapter::{availability_from, probe_node_version, SIDECAR_MISSING};
        struct Case {
            name: &'static str,
            sidecar_missing: bool,
            /// `node --version` output and exit code; `None` for no `node`.
            node: Option<(&'static str, i32)>,
            sdk_readable: bool,
            signed_in: bool,
            expect: fn(&Path) -> (bool, Option<(String, UnavailableKind)>, Option<String>),
        }
        let cases = [
            Case { name: "claude sidecar missing", sidecar_missing: true, node: Some(("v22.3.0", 0)), sdk_readable: true, signed_in: true,
                expect: |_| (false, why_text("claude_sidecar_missing"), None) },
            Case { name: "claude node missing", sidecar_missing: false, node: None, sdk_readable: true, signed_in: true,
                expect: |_| (false, why_text("claude_node_missing"), Some("0.3.322".into())) },
            Case { name: "claude node missing, SDK unreadable", sidecar_missing: false, node: None, sdk_readable: false, signed_in: true,
                expect: |_| (false, why_text("claude_node_missing"), None) },
            Case { name: "claude node version probe crashes", sidecar_missing: false, node: Some(("boom", 1)), sdk_readable: true, signed_in: true,
                expect: |temp| (false, why("claude_node_unreadable", Some(&temp.join("node")), None), Some("0.3.322".into())) },
            Case { name: "claude node prints no version", sidecar_missing: false, node: Some(("not a version", 0)), sdk_readable: true, signed_in: true,
                expect: |temp| (false, why("claude_node_unreadable", Some(&temp.join("node")), None), Some("0.3.322".into())) },
            Case { name: "claude node too old", sidecar_missing: false, node: Some(("v16.20.2", 0)), sdk_readable: true, signed_in: true,
                expect: |temp| (false, why("claude_node_too_old", Some(&temp.join("node")), Some("v16.20.2")), Some("0.3.322".into())) },
            Case { name: "claude node v9 is older than v18", sidecar_missing: false, node: Some(("v9.11.2", 0)), sdk_readable: true, signed_in: true,
                expect: |temp| (false, why("claude_node_too_old", Some(&temp.join("node")), Some("v9.11.2")), Some("0.3.322".into())) },
            Case { name: "claude node 18 prerelease passes", sidecar_missing: false, node: Some(("v18.0.0-pre", 0)), sdk_readable: true, signed_in: true,
                expect: |_| (true, None, Some("0.3.322".into())) },
            Case { name: "claude node nightly passes", sidecar_missing: false, node: Some(("v23.0.0-nightly20240101abcdef", 0)), sdk_readable: true, signed_in: true,
                expect: |_| (true, None, Some("0.3.322".into())) },
            Case { name: "claude SDK unreadable falls back to the node version", sidecar_missing: false, node: Some(("v20.11.1", 0)), sdk_readable: false, signed_in: true,
                expect: |_| (true, None, Some("Agent SDK (Node v20.11.1)".into())) },
            Case { name: "claude not signed in", sidecar_missing: false, node: Some(("v22.3.0", 0)), sdk_readable: true, signed_in: false,
                expect: |_| (true, None, Some("0.3.322".into())) },
            Case { name: "claude healthy", sidecar_missing: false, node: Some(("v22.3.0", 0)), sdk_readable: true, signed_in: true,
                expect: |_| (true, None, Some("0.3.322".into())) },
        ];
        for case in cases {
            let temp = tempfile::tempdir().unwrap();
            let sidecar: Result<PathBuf, String> = if case.sidecar_missing {
                Err(SIDECAR_MISSING.to_owned())
            } else {
                let entry = temp.path().join("index.mjs");
                std::fs::write(&entry, "").unwrap();
                Ok(entry)
            };
            let node = case.node.map(|(version, code)| script(temp.path(), "node", version, code));
            let home = home(temp.path(), case.signed_in, ".claude/.credentials.json");
            let sdk_readable = case.sdk_readable;
            let availability = availability_from(sidecar, || sdk_readable.then(|| "0.3.322".to_owned()), node, probe_node_version);
            let (available, why, version) = (case.expect)(temp.path());
            let auth = if case.signed_in { AuthState::SignedIn } else { AuthState::SignedOut };
            check(
                Row { name: case.name, available, reason: why, auth: Some(auth), version },
                availability,
                // No Keychain entry in a test: the credential file decides.
                Some(crate::claude_adapter::auth_state_from_home(Some(home), AuthState::SignedOut)),
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn opencode_availability_by_state() {
        use crate::adapters::opencode_availability;
        use crate::opencode_adapter::{choose_executable, runtime_availability_of};
        // OpenCode's sign-in state comes from its live catalog (connected
        // providers) and is covered by `opencode_adapter`'s own tests; its
        // signed-out state is the "no connected models" row here.
        enum Runtime {
            Missing,
            ConfiguredGone,
            OnPath(&'static str, i32),
        }
        struct Case {
            name: &'static str,
            runtime: Runtime,
            models_ready: bool,
            catalog_present: bool,
            catalog_error: Option<&'static str>,
            expect: fn(&Path) -> (bool, Option<(String, UnavailableKind)>, Option<String>),
        }
        let cases = [
            Case { name: "opencode not installed", runtime: Runtime::Missing, models_ready: true, catalog_present: false, catalog_error: None,
                expect: |_| (false, why_text("opencode_not_installed"), None) },
            Case { name: "opencode configured path missing beside a copy on PATH", runtime: Runtime::ConfiguredGone, models_ready: true, catalog_present: true, catalog_error: None,
                expect: |temp| (false, why("opencode_configured_missing", Some(&temp.join("gone/opencode")), None), None) },
            Case { name: "opencode too old with cached models", runtime: Runtime::OnPath("1.17.0", 0), models_ready: true, catalog_present: false, catalog_error: None,
                expect: |_| (false, why("opencode_version_incompatible", None, Some("1.17.0")), Some("1.17.0".into())) },
            Case { name: "opencode version probe crashes", runtime: Runtime::OnPath("boom", 2), models_ready: true, catalog_present: false, catalog_error: None,
                expect: |temp| (false, why("opencode_version_unreadable", Some(&temp.join("opencode")), None), None) },
            Case { name: "opencode has no connected models (not signed in)", runtime: Runtime::OnPath("1.20.0", 0), models_ready: false, catalog_present: true, catalog_error: None,
                expect: |_| (false, why_text("opencode_no_models"), Some("1.20.0".into())) },
            Case { name: "opencode still starting", runtime: Runtime::OnPath("1.20.0", 0), models_ready: false, catalog_present: false, catalog_error: None,
                expect: |_| (false, why_text("opencode_starting"), Some("1.20.0".into())) },
            Case { name: "opencode discovery failed", runtime: Runtime::OnPath("1.20.0", 0), models_ready: false, catalog_present: false, catalog_error: Some("OpenCode server did not answer"),
                expect: |_| (false, Some(("OpenCode server did not answer".into(), UnavailableKind::NotReady)), Some("1.20.0".into())) },
            Case { name: "opencode healthy", runtime: Runtime::OnPath("1.20.0", 0), models_ready: true, catalog_present: true, catalog_error: None,
                expect: |_| (true, None, Some("1.20.0".into())) },
        ];
        for case in cases {
            let temp = tempfile::tempdir().unwrap();
            let resolved = match case.runtime {
                Runtime::Missing => choose_executable(None, &[], None),
                Runtime::ConfiguredGone => {
                    let on_path = script(temp.path(), "opencode", "1.20.0", 0);
                    let configured = temp.path().join("gone/opencode").display().to_string();
                    choose_executable(Some(&configured), &[], Some(on_path))
                }
                Runtime::OnPath(version, code) => choose_executable(None, &[], Some(script(temp.path(), "opencode", version, code))),
            };
            let runtime = runtime_availability_of(resolved, crate::binary::version_at);
            let availability = opencode_availability(&runtime, case.models_ready, case.catalog_present, case.catalog_error);
            let (available, why, version) = (case.expect)(temp.path());
            check(Row { name: case.name, available, reason: why, auth: None, version }, availability, None);
        }
    }

    /// The sentences the code builds are the fixture's, word for word, so the
    /// frontend tests that read the fixture test what the backend sends.
    #[test]
    fn built_sentences_match_the_fixture() {
        let path = Path::new("/opt/agents/bin/tool");
        assert_eq!(crate::codex_adapter::incompatible_version_message("codex-cli 0.1.0"), reason("codex_version_incompatible", None, Some("codex-cli 0.1.0")));
        assert_eq!(crate::codex_adapter::unreadable_version_message(path), reason("codex_version_unreadable", Some(path), None));
        assert_eq!(crate::codex_adapter::NOT_INSTALLED, reason_text("codex_not_installed"));
        assert_eq!(crate::claude_adapter::NODE_MISSING, reason_text("claude_node_missing"));
        assert_eq!(crate::claude_adapter::node_unreadable_message(path), reason("claude_node_unreadable", Some(path), None));
        assert_eq!(crate::claude_adapter::node_too_old_message(path, "v16.0.0"), reason("claude_node_too_old", Some(path), Some("v16.0.0")));
        assert_eq!(crate::claude_adapter::SIDECAR_MISSING, reason_text("claude_sidecar_missing"));
        assert_eq!(crate::opencode_adapter::incompatible_version_message("1.0.0"), reason("opencode_version_incompatible", None, Some("1.0.0")));
        assert_eq!(crate::opencode_adapter::unreadable_version_message(path), reason("opencode_version_unreadable", Some(path), None));
        assert_eq!(crate::opencode_adapter::NOT_INSTALLED, reason_text("opencode_not_installed"));
        assert_eq!(crate::opencode_adapter::configured_missing_message(path), reason("opencode_configured_missing", Some(path), None));
        assert_eq!(crate::adapters::OPENCODE_NO_MODELS, reason_text("opencode_no_models"));
        assert_eq!(crate::adapters::OPENCODE_STARTING, reason_text("opencode_starting"));
    }

    /// Every sentence in the fixture is one the code above builds, so the
    /// fixture cannot carry a stale sentence the backend no longer sends.
    #[test]
    fn the_fixture_holds_only_the_built_sentences() {
        let fixture = reasons();
        let mut keys = fixture["reasons"].as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        keys.sort();
        assert_eq!(keys, [
            "claude_node_missing", "claude_node_too_old", "claude_node_unreadable", "claude_sidecar_missing",
            "codex_not_installed", "codex_version_incompatible", "codex_version_unreadable",
            "opencode_configured_missing", "opencode_no_models", "opencode_not_installed", "opencode_starting",
            "opencode_version_incompatible", "opencode_version_unreadable",
        ]);
    }

    /// Signing in can only help with OpenCode's two readiness sentences; every
    /// other sentence in the fixture is one the agent cannot start past.
    #[test]
    fn the_fixture_gives_every_sentence_its_kind() {
        let fixture = reasons();
        for (key, entry) in fixture["reasons"].as_object().unwrap() {
            let expected = if key == "opencode_no_models" || key == "opencode_starting" { "not_ready" } else { "cannot_start" };
            assert_eq!(entry["kind"], expected, "{key}");
        }
        assert_eq!(serde_json::to_value(UnavailableKind::CannotStart).unwrap(), "cannot_start");
        assert_eq!(serde_json::to_value(UnavailableKind::NotReady).unwrap(), "not_ready");
    }

    #[test]
    #[cfg(unix)]
    fn the_node_memo_reads_once_and_again_after_it_is_dropped() {
        let temp = tempfile::tempdir().unwrap();
        let node = script(temp.path(), "node", "v20.0.0", 0);
        let memo = crate::binary::VersionCache::default();
        let runs = std::cell::Cell::new(0);
        let probe = |_: &Path| {
            runs.set(runs.get() + 1);
            Some("v20.0.0".to_owned())
        };
        assert_eq!(crate::claude_adapter::node_version_with(&memo, &node, probe).as_deref(), Some("v20.0.0"));
        assert_eq!(crate::claude_adapter::node_version_with(&memo, &node, probe).as_deref(), Some("v20.0.0"));
        assert_eq!(runs.get(), 1, "a repeat check starts no process");
        memo.clear();
        crate::claude_adapter::node_version_with(&memo, &node, probe);
        assert_eq!(runs.get(), 2, "a dropped memo reads the version again");
        // A replaced `node` is read again without a refresh.
        std::fs::write(&node, "#!/bin/sh\nprintf 'v22.1.0\\n'\n").unwrap();
        crate::claude_adapter::node_version_with(&memo, &node, probe);
        assert_eq!(runs.get(), 3);
    }
}
