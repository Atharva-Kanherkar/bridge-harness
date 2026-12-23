use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

fn login(token: &str, expires_in_ms: i64) -> StoredLogin {
    StoredLogin::parse(&serde_json::json!({ "claudeAiOauth": { "accessToken": token, "expiresAt": chrono::Utc::now().timestamp_millis() + expires_in_ms } })).unwrap()
}

const HOUR: i64 = 3_600_000;

struct Host {
    source: ClaudeLogin,
    stored: Arc<Mutex<Option<StoredLogin>>>,
    reads: Arc<AtomicUsize>,
    renewals: Arc<AtomicUsize>,
}

/// A host whose Claude Code stores `after` when it renews.
fn host(stored: Option<StoredLogin>, after: Option<StoredLogin>) -> Host {
    let stored = Arc::new(Mutex::new(stored));
    let (reads, renewals) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let source = ClaudeLogin::new(
        Box::new({
            let (stored, reads) = (stored.clone(), reads.clone());
            move || {
                reads.fetch_add(1, Ordering::SeqCst);
                stored.lock().unwrap().clone()
            }
        }),
        Box::new({
            let (stored, renewals) = (stored.clone(), renewals.clone());
            move || {
                renewals.fetch_add(1, Ordering::SeqCst);
                if after.is_some() {
                    *stored.lock().unwrap() = after.clone();
                }
            }
        }),
    );
    Host { source, stored, reads, renewals }
}

impl Host {
    fn ask(&self, refused: Option<&str>) -> Result<String, String> {
        self.source.current(refused).map(|token| token.to_string())
    }

    fn counts(&self) -> (usize, usize) {
        (self.reads.load(Ordering::SeqCst), self.renewals.load(Ordering::SeqCst))
    }
}

#[test]
fn a_live_login_is_read_once_and_kept_for_a_moment() {
    let host = host(Some(login("one", HOUR)), None);
    assert_eq!(host.ask(None).unwrap(), "one");
    assert_eq!(host.ask(None).unwrap(), "one");
    assert_eq!(host.counts(), (1, 0));
}

#[test]
fn a_refused_login_is_read_again_before_anything_is_renewed() {
    let host = host(Some(login("one", HOUR)), None);
    host.ask(None).unwrap();
    // Claude Code renewed it on the host meanwhile.
    *host.stored.lock().unwrap() = Some(login("two", HOUR));
    assert_eq!(host.ask(Some("one")).unwrap(), "two");
    // Another sandbox still held the old one: the new one is already here.
    assert_eq!(host.ask(Some("one")).unwrap(), "two");
    assert_eq!(host.counts(), (2, 0));
}

#[test]
fn an_ended_login_is_renewed_by_claude_code() {
    let host = host(Some(login("old", -HOUR)), Some(login("new", HOUR)));
    assert_eq!(host.ask(None).unwrap(), "new");
    assert_eq!(host.counts(), (2, 1));
}

#[test]
fn a_person_who_is_signed_out_is_told_and_not_probed_again_and_again() {
    let host = host(None, None);
    for _ in 0..3 {
        let reason = host.ask(None).unwrap_err();
        assert!(reason.contains("Sign in to Claude Code"), "{reason}");
    }
    assert_eq!(host.counts().1, 1);
}

fn choose(policy: CredentialPolicy, pairs: &[(&str, &str)]) -> Result<&'static str, String> {
    let read = |key: &str| pairs.iter().find(|(name, _)| *name == key).map(|(_, value)| value.to_string());
    from_environment(policy, read).map_err(|error| error.to_string()).map(|chosen| match chosen {
        Some(ModelCredential::ApiKey(_)) => "key",
        Some(ModelCredential::Bearer(_)) => "token",
        Some(ModelCredential::Login(_)) => "login",
        None => "stored",
    })
}

#[test]
fn the_environment_is_read_in_claude_codes_own_order() {
    let open = CredentialPolicy::UserManaged;
    assert_eq!(choose(open, &[]).unwrap(), "stored");
    assert_eq!(choose(open, &[("CLAUDE_CODE_OAUTH_TOKEN", "t")]).unwrap(), "token");
    assert_eq!(choose(open, &[("CLAUDE_CODE_OAUTH_TOKEN", "t"), ("ANTHROPIC_API_KEY", "k")]).unwrap(), "key");
    assert_eq!(choose(open, &[("ANTHROPIC_BASE_URL", "https://api.anthropic.com/")]).unwrap(), "stored");
    for elsewhere in [("ANTHROPIC_BASE_URL", "https://gateway.example"), ("CLAUDE_CODE_USE_BEDROCK", "1")] {
        assert!(choose(open, &[elsewhere]).unwrap_err().contains("another model provider"));
    }
}

#[test]
fn a_deployment_that_forbids_subscriptions_gets_none() {
    for subscription in [&[][..], &[("CLAUDE_CODE_OAUTH_TOKEN", "t")]] {
        assert!(choose(CredentialPolicy::ApiKeyOnly, subscription).is_err());
    }
    assert_eq!(choose(CredentialPolicy::ApiKeyOnly, &[("ANTHROPIC_API_KEY", "k")]).unwrap(), "key");
}
