//! Ported sandbox harness launch recipes and base snapshot cache helpers.
//!
//! Secrets never enter the VM directly: callers convert a recipe's secret
//! metadata into a [`ScopedSecretGrant`] whose placeholder is swapped by the
//! sandbox provider outside the guest on requests to the listed hosts.

use std::collections::BTreeMap;

use serde_json::json;
use zeroize::Zeroizing;

use crate::factory::canonical::{canonical_json, sha256_hex};
use crate::factory::sandbox::{InjectedSecret, Lockfile, ScopedSecretGrant, SnapshotRecipe};

/// Broad default base image for unattended Auto runs (node 22 + apt + curl + git).
pub const DEFAULT_AUTO_BASE_IMAGE: &str = "node:22-bookworm";

/// Base system packages installed by [`default_base_snapshot_recipe`].
pub const DEFAULT_BASE_PACKAGES: &[&str] = &["python3", "python3-pip", "python3-venv", "build-essential", "git", "ca-certificates", "curl"];

/// Launch recipe for running one coding harness unattended inside a sandbox VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarnessRecipe {
    pub harness_id: &'static str,
    /// Non-interactive install command run before the agent if the CLI is missing.
    pub install_cmd: String,
    /// Shell invocation receiving the task prompt via `$FACTORY_PROMPT`.
    pub launch_cmd: String,
    /// Extra environment variables passed to the harness process (never secrets).
    pub env: BTreeMap<String, String>,
    /// Environment variable name holding the provider-injected secret placeholder.
    pub secret_env: &'static str,
    /// Hostnames permitted to receive the swapped secret value outside the VM.
    pub secret_hosts: Vec<String>,
}

impl HarnessRecipe {
    /// Builds a [`ScopedSecretGrant`] using the recipe's placeholder env var and
    /// host allowlist. Never stores a git token.
    pub fn secret_grant(&self, token: Zeroizing<String>) -> ScopedSecretGrant {
        ScopedSecretGrant {
            git_token: None,
            injected: vec![InjectedSecret {
                env: self.secret_env.to_string(),
                value: token,
                hosts: self.secret_hosts.clone(),
                placeholder: None,
            }],
        }
    }
}

fn env_map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect()
}

fn shell_quote(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "'\\''"))
}

/// Claude Code recipe: `IS_SANDBOX=1`, `--dangerously-skip-permissions`,
/// placeholder secret `CLAUDE_CODE_OAUTH_TOKEN` scoped to `api.anthropic.com`.
/// Only sets `--max-turns` when explicitly requested so the runner's wall-clock
/// budget remains the sole hard stop, and disables AI commit trailers.
pub fn claude_recipe(model: Option<&str>, max_turns: Option<u32>) -> HarnessRecipe {
    let model_arg = model.filter(|m| !m.trim().is_empty()).unwrap_or("sonnet");
    let turns_flag = max_turns
        .filter(|&n| n > 0)
        .map(|n| format!(" --max-turns {n}"))
        .unwrap_or_default();
    HarnessRecipe {
        harness_id: "claude",
        install_cmd: "command -v claude >/dev/null 2>&1 || npm install -g --no-fund --no-audit @anthropic-ai/claude-code >/dev/null 2>&1; claude --version".into(),
        launch_cmd: format!(
            concat!(
                "cfg=\"${{HOME:-/root}}/.claude/settings.json\"; ",
                "mkdir -p \"$(dirname \"$cfg\")\"; ",
                "[ -f \"$cfg\" ] || printf '{{\"includeCoAuthoredBy\":false,\"attribution\":{{\"commit\":\"\",\"pr\":\"\"}}}}\\n' > \"$cfg\"; ",
                "claude -p \"$FACTORY_PROMPT\" --dangerously-skip-permissions{turns_flag} --model {model}"
            ),
            turns_flag = turns_flag,
            model = shell_quote(model_arg)
        ),
        env: env_map(&[
            ("IS_SANDBOX", "1"),
            ("DISABLE_TELEMETRY", "1"),
            ("DISABLE_ERROR_REPORTING", "1"),
            ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
        ]),
        secret_env: "CLAUDE_CODE_OAUTH_TOKEN",
        secret_hosts: vec!["api.anthropic.com".into()],
    }
}

/// Codex recipe: `codex exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox`.
pub fn codex_recipe(model: Option<&str>) -> HarnessRecipe {
    let model_flag = model
        .filter(|m| !m.trim().is_empty())
        .map(|m| format!(" --model {}", shell_quote(m)))
        .unwrap_or_default();
    HarnessRecipe {
        harness_id: "codex",
        install_cmd: "command -v codex >/dev/null 2>&1 || npm install -g --no-fund --no-audit @openai/codex >/dev/null 2>&1; codex --version".into(),
        launch_cmd: format!(
            "codex exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox{model_flag} \"$FACTORY_PROMPT\""
        ),
        env: BTreeMap::new(),
        secret_env: "OPENAI_API_KEY",
        secret_hosts: vec!["api.openai.com".into()],
    }
}

/// OpenCode recipe: `opencode run` with allow-all `OPENCODE_PERMISSION` inside
/// the isolated sandbox.
pub fn opencode_recipe(model: Option<&str>) -> HarnessRecipe {
    let model_arg = model.filter(|m| !m.trim().is_empty()).unwrap_or("opencode/big-pickle");
    HarnessRecipe {
        harness_id: "opencode",
        install_cmd: "command -v opencode >/dev/null 2>&1 || npm install -g --no-fund --no-audit opencode-ai >/dev/null 2>&1; opencode --version".into(),
        launch_cmd: format!("opencode run -m {} \"$FACTORY_PROMPT\"", shell_quote(model_arg)),
        env: env_map(&[(
            "OPENCODE_PERMISSION",
            r#"{"edit":"allow","bash":"allow","webfetch":"allow","external_directory":"allow"}"#,
        )]),
        secret_env: "OPENCODE_API_KEY",
        secret_hosts: vec!["opencode.ai".into()],
    }
}

/// Antigravity CLI (`agy`) recipe: installs the standalone native binary from
/// `antigravity.google/cli/install.sh` into `$HOME/.local/bin`, enables Gemini
/// API key mode (`modelProvider: "gemini"`) when `GEMINI_API_KEY` is injected,
/// and invokes headless print mode with `--dangerously-skip-permissions`.
pub fn antigravity_recipe(model: Option<&str>) -> HarnessRecipe {
    let model_flag = model
        .filter(|m| !m.trim().is_empty())
        .map(|m| format!(" --model {}", shell_quote(m)))
        .unwrap_or_default();
    HarnessRecipe {
        harness_id: "antigravity",
        install_cmd: concat!(
            "export PATH=\"${HOME:-/root}/.local/bin:$PATH\"; ",
            "command -v agy >/dev/null 2>&1 || curl -fsSL https://antigravity.google/cli/install.sh | bash; ",
            "agy --version"
        )
        .into(),
        launch_cmd: format!(
            concat!(
                "export PATH=\"${{HOME:-/root}}/.local/bin:$PATH\"; ",
                "if [ -n \"${{GEMINI_API_KEY:-}}\" ]; then ",
                "cfg=\"${{HOME:-/root}}/.gemini/antigravity-cli/settings.json\"; ",
                "mkdir -p \"$(dirname \"$cfg\")\"; ",
                "[ -f \"$cfg\" ] || printf '{{\"modelProvider\":\"gemini\"}}\\n' > \"$cfg\"; ",
                "fi; ",
                "agy -p \"$FACTORY_PROMPT\" --dangerously-skip-permissions{model_flag}"
            ),
            model_flag = model_flag
        ),
        env: BTreeMap::new(),
        secret_env: "GEMINI_API_KEY",
        secret_hosts: vec!["generativelanguage.googleapis.com".into()],
    }
}

/// Resolves a launch recipe for a known harness identifier.
pub fn recipe_for_harness(harness_id: &str, model: Option<&str>) -> Option<HarnessRecipe> {
    match harness_id.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" | "claude_code" => Some(claude_recipe(model, None)),
        "codex" | "openai-codex" => Some(codex_recipe(model)),
        "opencode" | "open-code" => Some(opencode_recipe(model)),
        "antigravity" | "antigravity-acp" | "antigravity-cli" | "agy" => {
            Some(antigravity_recipe(model))
        }
        _ => None,
    }
}

/// Builds the broad default [`SnapshotRecipe`] installing python3, uv,
/// build-essential, and git atop a pinned `node:22-bookworm@sha256:...` image.
pub fn default_base_snapshot_recipe(pinned_base_image: &str) -> SnapshotRecipe {
    let manifest = format!(
        "base={DEFAULT_AUTO_BASE_IMAGE}\npackages={}\ntools=uv\n",
        DEFAULT_BASE_PACKAGES.join(",")
    );
    let install_script = format!(
        "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends {} && rm -rf /var/lib/apt/lists/* && (command -v uv >/dev/null 2>&1 || pip3 install --break-system-packages --quiet uv)",
        DEFAULT_BASE_PACKAGES.join(" ")
    );
    SnapshotRecipe {
        base_image: pinned_base_image.to_string(),
        lockfiles: vec![Lockfile {
            path: ".bridge/auto-base.lock".into(),
            contents: manifest.into_bytes(),
        }],
        install: vec!["sh".into(), "-lc".into(), install_script],
        registries: vec![
            "deb.debian.org".into(),
            "security.debian.org".into(),
            "pypi.org".into(),
            "files.pythonhosted.org".into(),
            "registry.npmjs.org".into(),
        ],
    }
}

/// Computes the deterministic snapshot cache key from the base recipe digest
/// and the post-run toolchain ledger digest:
/// `sha256(canonical_json({ "recipeDigest": ..., "ledgerDigest": ... }))`.
pub fn snapshot_cache_digest(recipe_digest: &str, ledger_digest: &str) -> String {
    let payload = json!({
        "recipeDigest": recipe_digest,
        "ledgerDigest": ledger_digest,
    });
    sha256_hex(canonical_json(&payload).as_bytes())
}
