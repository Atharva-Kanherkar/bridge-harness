//! Production credential resolution for unattended Auto sandbox runs.
//!
//! Resolves placeholder-only [`ScopedSecretGrant`] entries for each supported
//! harness from host environment variables, Bridge's OS keychain store, or the
//! local CLI credential caches (`~/.codex/auth.json`, OpenCode's read-only
//! SQLite store), plus optional GitHub remote metadata and delivery tokens.
//!
//! Security invariants:
//! - GitHub tokens are NEVER placed inside `ScopedSecretGrant.git_token` for
//!   microsandbox or E2B VMs; they remain strictly on the host for bundle push
//!   and GitHub REST PR creation.
//! - Antigravity OAuth tokens are NEVER forwarded into a sandbox; only an
//!   explicit `GEMINI_API_KEY` is injected for `agy`.
//! - Every resolved secret is wrapped in `Zeroizing<String>` and returned in
//!   `extra_redaction_values` when appropriate so output scrubbing catches it.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::oauth_proxy::{FormOAuthRefresher, OAuthTokenManager, OAuthTokenState};
use crate::factory::git_tokens::RepoSlug;
use crate::factory::sandbox::{run_process, InjectedSecret, ScopedSecretGrant};

const GH_TOKEN_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_REMOTE_TIMEOUT: Duration = Duration::from_secs(5);
const CLAUDE_KEYCHAIN_SERVICE: &str = "Claude Code-credentials";
const CLAUDE_REFRESH_URL: &str = "https://console.anthropic.com/v1/oauth/token";
const CLAUDE_CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CODEX_REFRESH_URL: &str = "https://auth.openai.com/oauth/token";

/// Output of resolving host credentials for one Auto sandbox run.
#[derive(Default)]
pub struct ResolvedAutoSecrets {
    pub grant: ScopedSecretGrant,
    /// Optional host-managed token state for harnesses authenticating via OAuth.
    pub oauth_manager: Option<std::sync::Arc<OAuthTokenManager>>,
    /// Extra literal secrets to include in host redactors.
    pub extra_redaction_values: Vec<String>,
    /// Optional Codex `~/.codex/auth.json` payload (contains placeholder JWT only,
    /// never the real access or refresh token).
    pub codex_vm_auth_json: Option<String>,
}

/// Discovered GitHub origin repository metadata for a local git checkout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OriginGithubRepo {
    pub slug: RepoSlug,
    pub base_branch: String,
}

/// Resolves host credentials for `harness_id` using the current process
/// environment and standard user home credential stores.
///
/// Missing credentials produce an empty [`ScopedSecretGrant`] rather than
/// hard-failing so local-only/stubbed/offline runs or explicitly configured
/// providers can still proceed.
pub fn resolve_harness_secrets(harness_id: &str) -> ResolvedAutoSecrets {
    let home = std::env::var("HOME").ok();
    resolve_harness_secrets_with(
        harness_id,
        |key| std::env::var(key).ok().filter(|v| !v.trim().is_empty()),
        home.as_deref().map(Path::new),
    )
}

pub(crate) fn resolve_harness_secrets_with(
    harness_id: &str,
    read_env: impl Fn(&str) -> Option<String>,
    home: Option<&Path>,
) -> ResolvedAutoSecrets {
    match harness_id.to_ascii_lowercase().as_str() {
        "claude" | "claude-code" => resolve_claude(&read_env),
        "codex" => resolve_codex(&read_env, home),
        "opencode" => resolve_opencode(&read_env, home),
        "antigravity" | "antigravity-acp" | "antigravity-cli" | "agy" => {
            resolve_antigravity(&read_env)
        }
        _ => ResolvedAutoSecrets::default(),
    }
}

fn resolve_claude(read_env: &impl Fn(&str) -> Option<String>) -> ResolvedAutoSecrets {
    if let Some(api_key) = read_env("ANTHROPIC_API_KEY") {
        return single_secret("ANTHROPIC_API_KEY", api_key, &["api.anthropic.com"]);
    }
    if let Some(token) = read_env("CLAUDE_CODE_OAUTH_TOKEN") {
        return single_secret("CLAUDE_CODE_OAUTH_TOKEN", token, &["api.anthropic.com"]);
    }
    let Some(raw) = read_claude_keychain_json() else {
        return ResolvedAutoSecrets::default();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(raw.trim()) else {
        return ResolvedAutoSecrets::default();
    };
    let oauth = &parsed["claudeAiOauth"];
    let Some(access) = oauth["accessToken"].as_str().filter(|s| !s.is_empty()) else {
        return ResolvedAutoSecrets::default();
    };
    let refresh = oauth["refreshToken"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| Zeroizing::new(s.to_string()));
    let expires_at = oauth["expiresAt"]
        .as_i64()
        .and_then(DateTime::<Utc>::from_timestamp_millis);

    let refresher = std::sync::Arc::new(FormOAuthRefresher {
        token_url: CLAUDE_REFRESH_URL.into(),
        client_id: Some(CLAUDE_CLIENT_ID.into()),
        timeout: Duration::from_secs(10),
    });
    let state = OAuthTokenState {
        access_token: Zeroizing::new(access.to_string()),
        refresh_token: refresh,
        expires_at,
    };
    let manager = std::sync::Arc::new(OAuthTokenManager::new(state, Some(refresher)));
    let current = manager
        .current_token()
        .unwrap_or_else(|_| Zeroizing::new(access.to_string()));
    let extra = manager
        .sensitive_values()
        .into_iter()
        .map(|z| z.to_string())
        .collect();
    ResolvedAutoSecrets {
        grant: ScopedSecretGrant {
            git_token: None,
            injected: vec![InjectedSecret {
                env: "CLAUDE_CODE_OAUTH_TOKEN".into(),
                value: current,
                hosts: vec!["api.anthropic.com".into()],
                placeholder: None,
            }],
        },
        oauth_manager: Some(manager),
        extra_redaction_values: extra,
        codex_vm_auth_json: None,
    }
}

fn resolve_codex(
    read_env: &impl Fn(&str) -> Option<String>,
    home: Option<&Path>,
) -> ResolvedAutoSecrets {
    if let Some(api_key) = read_env("OPENAI_API_KEY") {
        return single_secret("OPENAI_API_KEY", api_key, &["api.openai.com"]);
    }
    let Some(home_dir) = home else {
        return ResolvedAutoSecrets::default();
    };
    let auth_path = home_dir.join(".codex").join("auth.json");
    let Ok(raw) = std::fs::read_to_string(&auth_path) else {
        return ResolvedAutoSecrets::default();
    };
    let raw = Zeroizing::new(raw);
    let Ok(auth) = serde_json::from_str::<Value>(&raw) else {
        return ResolvedAutoSecrets::default();
    };
    if let Some(api_key) = auth["OPENAI_API_KEY"].as_str().filter(|s| !s.is_empty()) {
        return single_secret("OPENAI_API_KEY", api_key.to_string(), &["api.openai.com"]);
    }
    build_codex_chatgpt_secrets(&auth).unwrap_or_default()
}

pub(crate) fn build_codex_chatgpt_secrets(auth: &Value) -> Option<ResolvedAutoSecrets> {
    let tokens = &auth["tokens"];
    let access_raw = tokens["access_token"].as_str().filter(|s| !s.is_empty())?;
    let id_token_raw = tokens["id_token"].as_str().filter(|s| !s.is_empty())?;
    let refresh_raw = tokens["refresh_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| Zeroizing::new(s.to_string()));
    let access_claims = decode_jwt_claims(access_raw)?;
    let id_claims = decode_jwt_claims(id_token_raw)?;
    let exp = access_claims["exp"].as_i64().unwrap_or(0);
    let expires_at = (exp > 0).then(|| DateTime::<Utc>::from_timestamp(exp, 0)).flatten();

    let refresher = std::sync::Arc::new(FormOAuthRefresher {
        token_url: CODEX_REFRESH_URL.into(),
        client_id: None,
        timeout: Duration::from_secs(10),
    });
    let manager = std::sync::Arc::new(OAuthTokenManager::new(
        OAuthTokenState {
            access_token: Zeroizing::new(access_raw.to_string()),
            refresh_token: refresh_raw,
            expires_at,
        },
        Some(refresher),
    ));
    let current = manager
        .current_token()
        .unwrap_or_else(|_| Zeroizing::new(access_raw.to_string()));
    let current_claims = decode_jwt_claims(&current).unwrap_or(access_claims);
    let current_exp = current_claims["exp"].as_i64().unwrap_or(exp);

    let identity = |claims: &Value| {
        let claim = &claims["https://api.openai.com/auth"];
        json!({
            "chatgpt_account_id": claim["chatgpt_account_id"],
            "chatgpt_plan_type": claim["chatgpt_plan_type"],
            "chatgpt_user_id": claim["chatgpt_user_id"],
            "user_id": claim["user_id"],
        })
    };
    let placeholder_id = unsigned_jwt(
        &json!({
            "email": "auto@bridge.invalid",
            "exp": 4_102_444_800_i64,
            "https://api.openai.com/auth": identity(&id_claims),
        }),
        "eA",
    );
    let placeholder_access = unsigned_jwt(
        &json!({
            "exp": current_exp,
            "iat": current_claims["iat"],
            "https://api.openai.com/auth": identity(&current_claims),
        }),
        "cGxhY2Vob2xkZXI",
    );
    let vm_auth = json!({
        "auth_mode": "chatgpt",
        "OPENAI_API_KEY": null,
        "tokens": {
            "id_token": placeholder_id,
            "access_token": placeholder_access,
            "refresh_token": "",
            "account_id": tokens["account_id"],
        },
        "last_refresh": Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true),
    });
    let extra = manager
        .sensitive_values()
        .into_iter()
        .map(|z| z.to_string())
        .collect();
    Some(ResolvedAutoSecrets {
        grant: ScopedSecretGrant {
            git_token: None,
            injected: vec![InjectedSecret {
                env: "FACTORY_CHATGPT_TOKEN".into(),
                value: current,
                hosts: vec!["chatgpt.com".into()],
                placeholder: Some(placeholder_access),
            }],
        },
        oauth_manager: Some(manager),
        extra_redaction_values: extra,
        codex_vm_auth_json: Some(vm_auth.to_string()),
    })
}

fn resolve_opencode(
    read_env: &impl Fn(&str) -> Option<String>,
    home: Option<&Path>,
) -> ResolvedAutoSecrets {
    if let Some(key) = read_env("OPENCODE_API_KEY") {
        return single_secret("OPENCODE_API_KEY", key, &["opencode.ai"]);
    }
    let Some(home_dir) = home else {
        return ResolvedAutoSecrets::default();
    };
    let db_path = home_dir
        .join(".local")
        .join("share")
        .join("opencode")
        .join("opencode.db");
    let Ok(conn) = rusqlite::Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    ) else {
        return ResolvedAutoSecrets::default();
    };
    let Ok(raw) = conn.query_row(
        "SELECT value FROM credential WHERE integration_id = 'opencode'",
        [],
        |row| row.get::<_, String>(0),
    ) else {
        return ResolvedAutoSecrets::default();
    };
    let raw = Zeroizing::new(raw);
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return ResolvedAutoSecrets::default();
    };
    let Some(access) = parsed["access"].as_str().filter(|s| !s.is_empty()) else {
        return ResolvedAutoSecrets::default();
    };
    let expires_at = parsed["expires"].as_i64().and_then(|ts| {
        let millis = if ts < 1_000_000_000_000 {
            ts.saturating_mul(1000)
        } else {
            ts
        };
        DateTime::<Utc>::from_timestamp_millis(millis)
    });
    let refresh = parsed["refresh"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(|s| Zeroizing::new(s.to_string()));
    let manager = std::sync::Arc::new(OAuthTokenManager::new(
        OAuthTokenState {
            access_token: Zeroizing::new(access.to_string()),
            refresh_token: refresh,
            expires_at,
        },
        None,
    ));
    let extra = manager
        .sensitive_values()
        .into_iter()
        .map(|z| z.to_string())
        .collect();
    ResolvedAutoSecrets {
        grant: ScopedSecretGrant {
            git_token: None,
            injected: vec![InjectedSecret {
                env: "OPENCODE_API_KEY".into(),
                value: Zeroizing::new(access.to_string()),
                hosts: vec!["opencode.ai".into()],
                placeholder: None,
            }],
        },
        oauth_manager: Some(manager),
        extra_redaction_values: extra,
        codex_vm_auth_json: None,
    }
}

fn resolve_antigravity(read_env: &impl Fn(&str) -> Option<String>) -> ResolvedAutoSecrets {
    // Bridge never forwards Antigravity OAuth tokens into a sandbox.
    if let Some(key) = read_env("GEMINI_API_KEY") {
        return single_secret(
            "GEMINI_API_KEY",
            key,
            &["generativelanguage.googleapis.com"],
        );
    }
    ResolvedAutoSecrets::default()
}

fn single_secret(env: &str, value: String, hosts: &[&str]) -> ResolvedAutoSecrets {
    ResolvedAutoSecrets {
        grant: ScopedSecretGrant {
            git_token: None,
            injected: vec![InjectedSecret {
                env: env.to_string(),
                value: Zeroizing::new(value.clone()),
                hosts: hosts.iter().map(|h| (*h).to_string()).collect(),
                placeholder: None,
            }],
        },
        oauth_manager: None,
        extra_redaction_values: vec![value],
        codex_vm_auth_json: None,
    }
}

fn decode_jwt_claims(jwt: &str) -> Option<Value> {
    let payload = jwt.split('.').nth(1)?;
    let decoded = URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    serde_json::from_slice(&decoded).ok()
}

fn unsigned_jwt(claims: &Value, signature: &str) -> String {
    let part = |value: &Value| URL_SAFE_NO_PAD.encode(value.to_string());
    format!(
        "{}.{}.{signature}",
        part(&json!({"alg": "none", "typ": "JWT"})),
        part(claims),
    )
}

#[cfg(target_os = "macos")]
fn read_claude_keychain_json() -> Option<Zeroizing<String>> {
    if let Ok(bytes) = crate::provider_usage::credentials::keychain(CLAUDE_KEYCHAIN_SERVICE, None) {
        if let Ok(text) = String::from_utf8(bytes) {
            if !text.trim().is_empty() {
                return Some(Zeroizing::new(text));
            }
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
fn read_claude_keychain_json() -> Option<Zeroizing<String>> {
    None
}

/// Resolves a host-side GitHub token for pushing task branches and opening draft
/// PRs via `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`.
pub fn resolve_github_token() -> Option<Zeroizing<String>> {
    for key in ["GITHUB_TOKEN", "GH_TOKEN"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(Zeroizing::new(trimmed.to_string()));
            }
        }
    }
    let mut cmd = Command::new("gh");
    cmd.args(["auth", "token"]).env("GH_PROMPT_DISABLED", "1");
    let out = run_process(cmd, None, GH_TOKEN_TIMEOUT, 4096).ok()?;
    if !out.success() {
        return None;
    }
    let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!token.is_empty()).then(|| Zeroizing::new(token))
}

/// Inspects `origin` in `repo_path` and returns its GitHub slug and base branch
/// when the remote points at `github.com`.
pub fn resolve_origin_github_repo(repo_path: &Path) -> Option<OriginGithubRepo> {
    let mut cmd = crate::git::git_command(repo_path);
    cmd.args(["remote", "get-url", "origin"]);
    let out = run_process(cmd, None, GIT_REMOTE_TIMEOUT, 4096).ok()?;
    if !out.success() {
        return None;
    }
    let url = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let slug = parse_github_slug(&url)?;

    let mut head_cmd = crate::git::git_command(repo_path);
    head_cmd.args(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    let base_branch = run_process(head_cmd, None, GIT_REMOTE_TIMEOUT, 1024)
        .ok()
        .filter(|res| res.success())
        .map(|res| String::from_utf8_lossy(&res.stdout).trim().to_string())
        .and_then(|r| r.strip_prefix("origin/").map(str::to_string))
        .filter(|b| !b.is_empty())
        .unwrap_or_else(|| "main".to_string());

    Some(OriginGithubRepo { slug, base_branch })
}

/// Parses `https://github.com/owner/repo(.git)` or `git@github.com:owner/repo(.git)`.
pub fn parse_github_slug(remote_url: &str) -> Option<RepoSlug> {
    let trimmed = remote_url.trim().trim_end_matches('/');
    let path = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("git@github.com:"))
        .or_else(|| trimmed.strip_prefix("ssh://git@github.com/"))?;
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, name) = path.split_once('/')?;
    if owner.is_empty() || name.is_empty() || name.contains('/') {
        return None;
    }
    RepoSlug::parse(&format!("{owner}/{name}")).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_https_and_ssh_github_remotes() {
        let https = parse_github_slug("https://github.com/acme/bridge.git").unwrap();
        assert_eq!(https.owner(), "acme");
        assert_eq!(https.name(), "bridge");

        let ssh = parse_github_slug("git@github.com:acme/bridge").unwrap();
        assert_eq!(ssh.owner(), "acme");
        assert_eq!(ssh.name(), "bridge");

        assert!(parse_github_slug("https://gitlab.com/acme/bridge.git").is_none());
        assert!(parse_github_slug("https://github.com/only-owner").is_none());
    }

    #[test]
    fn antigravity_only_forwards_explicit_gemini_api_key() {
        let empty = resolve_harness_secrets_with("antigravity", |_| None, None);
        assert!(empty.grant.injected.is_empty());

        let with_key = resolve_harness_secrets_with(
            "antigravity-acp",
            |k| (k == "GEMINI_API_KEY").then(|| "gem-test-key".into()),
            None,
        );
        assert_eq!(with_key.grant.injected.len(), 1);
        assert_eq!(with_key.grant.injected[0].env, "GEMINI_API_KEY");
        assert_eq!(
            with_key.grant.injected[0].hosts,
            vec!["generativelanguage.googleapis.com"]
        );
        assert!(with_key.grant.git_token.is_none());
    }

    #[test]
    fn codex_chatgpt_auth_builds_placeholder_jwt_without_leaking_real_tokens() {
        let future_exp = Utc::now().timestamp() + 7200;
        let encode = |v: Value| {
            format!(
                "{}.{}.sig",
                URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256"}"#),
                URL_SAFE_NO_PAD.encode(v.to_string())
            )
        };
        let access = encode(json!({
            "exp": future_exp,
            "iat": future_exp - 3600,
            "https://api.openai.com/auth": {
                "chatgpt_account_id": "acc_1",
                "chatgpt_plan_type": "pro",
                "chatgpt_user_id": "usr_1",
                "user_id": "usr_1"
            }
        }));
        let id = encode(json!({
            "email": "real@example.com",
            "https://api.openai.com/auth": {
                "chatgpt_account_id": "acc_1",
                "chatgpt_plan_type": "pro",
                "chatgpt_user_id": "usr_1",
                "user_id": "usr_1"
            }
        }));
        let auth = json!({
            "tokens": {
                "access_token": access,
                "id_token": id,
                "refresh_token": "secret-refresh-token",
                "account_id": "acc_1"
            }
        });
        let resolved = build_codex_chatgpt_secrets(&auth).unwrap();
        let vm_auth = resolved.codex_vm_auth_json.unwrap();
        assert!(!vm_auth.contains(&access));
        assert!(!vm_auth.contains("secret-refresh-token"));
        assert!(!vm_auth.contains("real@example.com"));
        assert_eq!(resolved.grant.injected.len(), 1);
        assert!(resolved.grant.injected[0].placeholder.is_some());
        assert!(resolved
            .extra_redaction_values
            .iter()
            .any(|v| v == "secret-refresh-token"));
    }

    #[test]
    fn opencode_reads_readonly_sqlite_store() {
        let dir = tempfile::tempdir().unwrap();
        let db_dir = dir.path().join(".local/share/opencode");
        std::fs::create_dir_all(&db_dir).unwrap();
        let db = rusqlite::Connection::open(db_dir.join("opencode.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE credential (integration_id TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO credential VALUES ('opencode', ?1)",
            [r#"{"access":"oc-live-tok","refresh":"oc-ref","expires":4102444800}"#],
        )
        .unwrap();
        drop(db);

        let resolved = resolve_harness_secrets_with("opencode", |_| None, Some(dir.path()));
        assert_eq!(resolved.grant.injected.len(), 1);
        assert_eq!(resolved.grant.injected[0].value.as_str(), "oc-live-tok");
        assert!(resolved.extra_redaction_values.iter().any(|v| v == "oc-ref"));
    }
}
