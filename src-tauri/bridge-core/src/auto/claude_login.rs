//! The person's Claude login, for the model door of a sandbox run.
//!
//! Claude Code renews its login every few hours, and renewing ends the one
//! before. A run that kept a copy would stop working, so the door asks here
//! for each call. Claude Code alone renews; Bridge only reads.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::Value;
use zeroize::Zeroizing;

use crate::credential_policy::{self, AuthSource, CredentialPolicy};
use crate::factory::agent_gateway::{LoginSource, ModelCredential, ModelRoute};
use crate::runtime::BridgeCore;
use crate::BridgeError;

const ANTHROPIC_API: &str = "https://api.anthropic.com";
/// How long one reading is used before the next.
const KEEP: Duration = Duration::from_secs(30);
/// After a renewal that did not help, the next one waits this long.
const RENEW_AGAIN_AFTER: Duration = Duration::from_secs(60);
/// A login this close to its end is renewed first.
const EARLY_MS: i64 = 60_000;
const SIGN_IN: &str = "Your Claude Code login has ended. Sign in to Claude Code on this computer, then reply here to continue.";

/// A login as Claude Code stores it.
#[derive(Clone)]
pub struct StoredLogin {
    token: Zeroizing<String>,
    expires_at_ms: Option<i64>,
}

impl StoredLogin {
    fn parse(record: &Value) -> Option<Self> {
        let login = record.get("claudeAiOauth")?;
        let token = login.get("accessToken")?.as_str().filter(|token| !token.is_empty())?;
        Some(Self { token: Zeroizing::new(token.to_string()), expires_at_ms: login.get("expiresAt").and_then(Value::as_i64) })
    }

    fn usable(&self, refused: Option<&str>) -> bool {
        let live = self.expires_at_ms.is_none_or(|end| end > chrono::Utc::now().timestamp_millis() + EARLY_MS);
        live && refused != Some(self.token.as_str())
    }
}

type Read = Box<dyn Fn() -> Option<StoredLogin> + Send + Sync>;
type Renew = Box<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct Kept {
    login: Option<(StoredLogin, Instant)>,
    renewal_failed: Option<Instant>,
}

/// Reads the login Claude Code keeps, and has Claude Code renew it when it
/// ended. One caller at a time, so many sandboxes cause one renewal.
pub struct ClaudeLogin {
    read: Read,
    renew: Renew,
    kept: Mutex<Kept>,
}

impl ClaudeLogin {
    pub fn new(read: Read, renew: Renew) -> Self {
        Self { read, renew, kept: Mutex::default() }
    }
}

impl LoginSource for ClaudeLogin {
    fn current(&self, refused: Option<&str>) -> Result<Zeroizing<String>, String> {
        let mut kept = self.kept.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((login, _)) = kept.login.as_ref().filter(|(login, read_at)| read_at.elapsed() < KEEP && login.usable(refused)) {
            return Ok(login.token.clone());
        }
        let take = |kept: &mut Kept| {
            let login = (self.read)().filter(|login| login.usable(refused))?;
            let token = login.token.clone();
            *kept = Kept { login: Some((login, Instant::now())), renewal_failed: None };
            Some(token)
        };
        if let Some(token) = take(&mut kept) {
            return Ok(token);
        }
        if kept.renewal_failed.is_none_or(|at| at.elapsed() >= RENEW_AGAIN_AFTER) {
            (self.renew)();
            if let Some(token) = take(&mut kept) {
                return Ok(token);
            }
            kept.renewal_failed = Some(Instant::now());
        }
        Err(SIGN_IN.into())
    }
}

fn read_stored() -> Option<StoredLogin> {
    let in_file = |folder: PathBuf| StoredLogin::parse(&serde_json::from_slice(&std::fs::read(folder.join(".credentials.json")).ok()?).ok()?);
    // A person's own Claude folder has its own login, never the default one.
    if let Some(folder) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        return in_file(folder.into());
    }
    let in_keychain = crate::claude_adapter::keychain_login().ok().flatten();
    in_keychain.as_ref().and_then(StoredLogin::parse).or_else(|| in_file(PathBuf::from(std::env::var_os("HOME")?).join(".claude")))
}

/// How this computer's Claude Code reaches its model, or why a sandbox
/// cannot reach it the same way.
pub fn host_model(core: &Arc<BridgeCore>) -> Result<ModelRoute, BridgeError> {
    let env = |key: &str| std::env::var(key).ok().filter(|value| !value.trim().is_empty());
    let policy = credential_policy::active().credential_policy;
    let credential = match from_environment(policy, env)? {
        Some(credential) => credential,
        None => {
            let core = core.clone();
            let login = ClaudeLogin::new(
                Box::new(read_stored),
                Box::new(move || {
                    crate::provider_usage::renew_claude_login(&core);
                }),
            );
            // Asked for once here, so a person who is signed out hears it
            // before the plan is approved.
            login.current(None).map_err(BridgeError::Invalid)?;
            ModelCredential::Login(Arc::new(login))
        }
    };
    Ok(ModelRoute { upstream: ANTHROPIC_API.into(), credential })
}

/// The credential the environment names, in Claude Code's own order. `None`
/// means the stored login.
fn from_environment(policy: CredentialPolicy, env: impl Fn(&str) -> Option<String>) -> Result<Option<ModelCredential>, BridgeError> {
    let source = credential_policy::claude_auth_source(&env);
    credential_policy::admit("Claude", policy, source)?;
    let elsewhere = env("ANTHROPIC_BASE_URL").is_some_and(|url| url.trim_end_matches('/') != ANTHROPIC_API);
    if source == AuthSource::CloudProvider || elsewhere {
        return Err(BridgeError::Invalid(
            "Claude Code on this computer uses another model provider. A closed sandbox can only use Anthropic's API for now. Choose This Mac.".into(),
        ));
    }
    Ok(match source {
        AuthSource::ApiKey => env("ANTHROPIC_API_KEY").map(|key| ModelCredential::ApiKey(Zeroizing::new(key.trim().to_string()))),
        _ => env("CLAUDE_CODE_OAUTH_TOKEN").map(|token| ModelCredential::Bearer(Zeroizing::new(token.trim().to_string()))),
    })
}

#[cfg(test)]
#[path = "claude_login_tests.rs"]
mod tests;
