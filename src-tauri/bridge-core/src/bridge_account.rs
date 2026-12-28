//! The Bridge account: who is signed in to Bridge itself, through WorkOS
//! AuthKit.
//!
//! This is not a provider account. `provider_accounts` models a vendor's own
//! login (Claude, Codex and the rest); nothing here reads, stores or forwards
//! one of those.
//!
//! Bridge is a public OAuth client. Sign-in opens AuthKit in the person's own
//! browser, receives the code on a one-shot `127.0.0.1` listener and exchanges
//! it with PKCE, so the build carries a client id and nothing secret. The
//! refresh token lives in the OS keychain, the access token in this process's
//! memory, and the store keeps only who is signed in. Neither token is ever
//! returned by a function a protocol method reaches.
//!
//! Signed out is a normal state: every failure here ends there, and none of
//! it runs on the boot path.

use crate::events::CoreEvent;
use crate::runtime::BridgeCore;
use crate::BridgeError;
use base64::Engine;
use bridge_protocol::messages::{AccountState, AccountStatus, AccountUser, BeginAccountSignIn};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

/// The keychain service the refresh token lives under. Deliberately absent
/// from the services `bridged`'s keychain read helper serves: that helper can
/// be run by anything that can run `bridged`, and this item is read in process
/// only.
pub const KEYCHAIN_SERVICE: &str = "dev.bridge.deck.account";
const KEYCHAIN_ITEM: &str = "refresh-token";

/// Overrides the client id baked in at build time, to develop against a
/// WorkOS staging environment.
pub const CLIENT_ID_ENV: &str = "BRIDGE_WORKOS_CLIENT_ID";
const BAKED_CLIENT_ID: Option<&str> = option_env!("BRIDGE_WORKOS_CLIENT_ID");
const WORKOS_API: &str = "https://api.workos.com";

const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_TOKEN_BYTES: usize = 16 * 1024;

const NOT_SET_UP: &str = "Sign-in is not set up in this build of Bridge.";
const NO_KEYCHAIN: &str = "Signing in to Bridge needs the macOS Keychain, which this build does not have.";
const EXPIRED: &str = "Your Bridge sign-in expired. Sign in again.";
const ORG_REFUSED: &str = "Your company's sign-in no longer accepts this Bridge account, so Bridge signed you out. Sign in again.";
const TIMED_OUT: &str = "Sign-in timed out. Try again.";
const MISMATCH: &str = "The sign-in response did not match this request. Try again.";
const REFUSED: &str = "WorkOS did not accept the sign-in. Try again.";
const UNREACHABLE: &str = "Bridge could not reach the sign-in service. Check your connection and try again.";

/// Where sign-in talks to, and as which client.
#[derive(Clone)]
pub struct Config {
    pub client_id: String,
    pub api_base: String,
}

impl Config {
    /// The configured client, or `None` when this build has no client id.
    pub fn resolve() -> Option<Self> {
        Self::from_values(std::env::var(CLIENT_ID_ENV).ok().as_deref(), BAKED_CLIENT_ID)
    }

    fn from_values(env: Option<&str>, baked: Option<&str>) -> Option<Self> {
        let client_id = [env, baked]
            .into_iter()
            .flatten()
            .map(str::trim)
            .find(|value| !value.is_empty())?;
        // A client id is public and looks like `client_01H…`. A secret key
        // (`sk_…`) set here by mistake must never be sent as one.
        let plausible = client_id.len() <= 128
            && !client_id.starts_with("sk_")
            && client_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
        plausible.then(|| Self { client_id: client_id.to_owned(), api_base: WORKOS_API.to_owned() })
    }
}

/// Whether this build can keep a session past a restart.
fn keychain_supported() -> bool {
    cfg!(any(target_os = "macos", test))
}

/// The refresh token's home. Saves and deletes share the store saved API keys
/// use; the read is in process, with keychain prompts off, so a rebuilt binary
/// that the item's access list does not name gets "missing" instead of a
/// dialog.
mod keychain {
    use super::{BridgeError, Zeroizing, KEYCHAIN_ITEM, KEYCHAIN_SERVICE};
    use crate::account_secrets::keychain as store;

    pub fn save(token: &str) -> Result<(), BridgeError> {
        // Replacing in place needs the old item's access list to name this
        // binary; a delete does not.
        store::delete(KEYCHAIN_SERVICE, KEYCHAIN_ITEM).ok();
        store::save(KEYCHAIN_SERVICE, KEYCHAIN_ITEM, token)
    }

    pub fn delete() -> Result<(), BridgeError> {
        store::delete(KEYCHAIN_SERVICE, KEYCHAIN_ITEM)
    }

    #[cfg(all(target_os = "macos", not(test)))]
    pub fn read() -> Option<Zeroizing<String>> {
        crate::provider_usage::credentials::keychain_in_process(KEYCHAIN_SERVICE, KEYCHAIN_ITEM)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .map(Zeroizing::new)
            .filter(|token| !token.is_empty())
    }

    #[cfg(not(all(target_os = "macos", not(test))))]
    pub fn read() -> Option<Zeroizing<String>> {
        store::read(KEYCHAIN_SERVICE, KEYCHAIN_ITEM).ok().flatten()
    }
}

// ---------------------------------------------------------------------------
// Store: who is signed in. No token columns, by construction and by test.

pub fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS bridge_account (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            user_id TEXT NOT NULL,
            email TEXT NOT NULL,
            name TEXT NOT NULL,
            avatar_url TEXT,
            organization_id TEXT,
            signed_in_at TEXT NOT NULL
        );",
    )?;
    Ok(())
}

/// Migration 128: who last signed in to Bridge on this Mac. One row, an id
/// and nothing else; signing out never clears it. Workflow approvals and
/// grants belong to a person, and a signed-out Mac acts as the last person
/// who signed in on it (see [`acting_person_id`]).
pub fn install_last_person(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS bridge_last_person (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            user_id TEXT NOT NULL
        );
        INSERT OR IGNORE INTO bridge_last_person(id, user_id) SELECT 1, user_id FROM bridge_account WHERE id = 1;",
    )?;
    Ok(())
}

/// The person acting on this Mac: whoever is signed in, else whoever last
/// signed in here, else `None` (nobody ever has).
pub fn acting_person_id(db: &Connection) -> Result<Option<String>, BridgeError> {
    if let Some(user) = stored_user(db)? {
        return Ok(Some(user.id));
    }
    Ok(db
        .query_row("SELECT user_id FROM bridge_last_person WHERE id = 1", [], |row| row.get(0))
        .optional()?)
}

pub fn stored_user(db: &Connection) -> Result<Option<AccountUser>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT user_id, email, name, avatar_url, organization_id FROM bridge_account WHERE id = 1",
            [],
            |row| {
                Ok(AccountUser {
                    id: row.get(0)?,
                    email: row.get(1)?,
                    name: row.get(2)?,
                    avatar_url: row.get(3)?,
                    organization_id: row.get(4)?,
                })
            },
        )
        .optional()?)
}

/// Record who is signed in. A refresh keeps the original sign-in time.
pub(crate) fn store_user(db: &Connection, user: &AccountUser) -> Result<(), BridgeError> {
    // Someone else's reader app blocks stop running when another person
    // signs in; their approvals stay, keyed by them.
    if stored_user(db)?.is_some_and(|before| before.id != user.id) {
        crate::apps::artifact_open::remove_opens(db)?;
    }
    db.execute(
        "INSERT INTO bridge_account(id, user_id, email, name, avatar_url, organization_id, signed_in_at)
         VALUES(1, ?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
            signed_in_at = CASE WHEN bridge_account.user_id = excluded.user_id THEN bridge_account.signed_in_at ELSE excluded.signed_in_at END,
            user_id = excluded.user_id, email = excluded.email, name = excluded.name,
            avatar_url = excluded.avatar_url, organization_id = excluded.organization_id",
        params![user.id, user.email, user.name, user.avatar_url, user.organization_id, chrono::Utc::now().to_rfc3339()],
    )?;
    db.execute(
        "INSERT INTO bridge_last_person(id, user_id) VALUES(1, ?1) ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id",
        params![user.id],
    )?;
    // Workflow approvals and grants given while signed out on this Mac
    // become this person's, so signing in does not ask for them again.
    crate::workflows::claim_local(db, &user.id)?;
    Ok(())
}

pub(crate) fn clear_user(db: &Connection) -> Result<(), BridgeError> {
    remove_user(db)?;
    // Nothing done until the next sign-in is ever sent as agent telemetry.
    crate::team_telemetry::outbox::forget_everyone(db)?;
    Ok(())
}

/// The sign-in ran out; the person did not ask to leave. Their organization's
/// usage waits for them, so an update of Bridge leaves no gap in it.
pub(crate) fn expire_user(db: &Connection, now: chrono::DateTime<chrono::Utc>) -> Result<(), BridgeError> {
    if let Some(user) = stored_user(db)? {
        crate::team_telemetry::outbox::hold(db, &user.id, now)?;
    }
    remove_user(db)
}

fn remove_user(db: &Connection) -> Result<(), BridgeError> {
    db.execute("DELETE FROM bridge_account", [])?;
    // A reader app block open now can call nothing more for anyone.
    crate::apps::artifact_open::remove_opens(db)
}

// ---------------------------------------------------------------------------
// PKCE and the authorization URL.

/// 244 bits from the OS generator, in PKCE's unreserved alphabet.
fn random_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn code_challenge(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn redirect_uri(port: u16) -> String {
    // The literal address, not `localhost`: a name can be resolved elsewhere.
    format!("http://127.0.0.1:{port}/callback")
}

fn authorization_url(config: &Config, redirect_uri: &str, state: &str, verifier: &str) -> Result<String, BridgeError> {
    reqwest::Url::parse_with_params(
        &format!("{}/user_management/authorize", config.api_base),
        [
            ("response_type", "code"),
            ("client_id", config.client_id.as_str()),
            ("redirect_uri", redirect_uri),
            ("provider", "authkit"),
            // Always mint a fresh WorkOS session: Bridge Cloud blocks the
            // session a revoked device last used, so signing in again after a
            // revoke (or switching accounts) must not silently reuse the
            // browser's old AuthKit session cookie.
            ("prompt", "login"),
            ("state", state),
            ("code_challenge", code_challenge(verifier).as_str()),
            ("code_challenge_method", "S256"),
        ],
    )
    .map(String::from)
    .map_err(|_| BridgeError::Invalid(NOT_SET_UP.into()))
}

// ---------------------------------------------------------------------------
// The loopback callback.

#[derive(Debug, PartialEq, Eq)]
enum Callback {
    /// Not the callback at all (a favicon request, a port scan). Keep waiting.
    Ignore,
    Code(String),
    /// The callback arrived and cannot be used. The flow ends.
    Rejected(&'static str),
}

/// Read one request target against the `state` this flow issued.
fn read_callback(target: &str, expected_state: &str) -> Callback {
    let Ok(url) = reqwest::Url::parse(&format!("http://127.0.0.1{target}")) else {
        return Callback::Ignore;
    };
    if url.path() != "/callback" {
        return Callback::Ignore;
    }
    let param = |name: &str| url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
    if param("state").as_deref() != Some(expected_state) {
        return Callback::Rejected(MISMATCH);
    }
    if param("error").is_some() {
        return Callback::Rejected("Sign-in was cancelled in the browser.");
    }
    match param("code") {
        Some(code) if !code.is_empty() && code.len() <= 2048 => Callback::Code(code),
        _ => Callback::Rejected(MISMATCH),
    }
}

fn page(heading: &str, detail: &str) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Bridge</title>\
         <body style=\"font:16px -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#111;color:#eee\">\
         <main style=\"text-align:center\"><h1 style=\"font-size:20px\">{heading}</h1><p style=\"opacity:.7\">{detail}</p></main>"
    );
    let mut response = tiny_http::Response::from_string(body);
    for (name, value) in [("Content-Type", "text/html; charset=utf-8"), ("Cache-Control", "no-store"), ("Referrer-Policy", "no-referrer")] {
        if let Ok(header) = tiny_http::Header::from_bytes(name, value) {
            response.add_header(header);
        }
    }
    response
}

/// Serve the listener until the callback arrives, the person cancels, or the
/// deadline passes. Consumes the server, so the port is closed on every path
/// out and a second callback finds nothing listening.
fn wait_for_code(server: tiny_http::Server, expected_state: &str, cancelled: &AtomicBool, timeout: Duration) -> Result<String, &'static str> {
    let deadline = Instant::now() + timeout;
    loop {
        if cancelled.load(Ordering::SeqCst) {
            return Err("");
        }
        if Instant::now() >= deadline {
            return Err(TIMED_OUT);
        }
        let Ok(Some(request)) = server.recv_timeout(Duration::from_millis(100)) else {
            continue;
        };
        if *request.method() != tiny_http::Method::Get {
            request.respond(tiny_http::Response::empty(405)).ok();
            continue;
        }
        match read_callback(request.url(), expected_state) {
            Callback::Ignore => {
                request.respond(tiny_http::Response::empty(404)).ok();
            }
            Callback::Code(code) => {
                request.respond(page("You're signed in", "You can close this tab and return to Bridge.")).ok();
                return Ok(code);
            }
            Callback::Rejected(reason) => {
                request.respond(page("Sign-in did not finish", "Return to Bridge and try again.").with_status_code(400)).ok();
                return Err(reason);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// The token endpoint.

/// What a successful exchange or refresh hands back. Not `Debug`, not
/// `Serialize`: it can only be taken apart on purpose.
struct Session {
    user: AccountUser,
    access_token: Zeroizing<String>,
    refresh_token: Zeroizing<String>,
}

enum AuthError {
    /// WorkOS answered and said no: a spent or wrong code, or a refresh token
    /// that expired or was revoked.
    Rejected,
    /// No answer worth acting on: offline, a timeout, a 5xx. Says nothing
    /// about whether the session is still good.
    Unreachable,
}

#[derive(Deserialize)]
struct WireUser {
    id: String,
    email: String,
    #[serde(default)]
    first_name: Option<String>,
    #[serde(default)]
    last_name: Option<String>,
    #[serde(default)]
    profile_picture_url: Option<String>,
}

#[derive(Deserialize)]
struct WireSession {
    user: WireUser,
    #[serde(default)]
    organization_id: Option<String>,
    access_token: String,
    refresh_token: String,
}

fn display_name(user: &WireUser) -> String {
    let name = [user.first_name.as_deref(), user.last_name.as_deref()]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if name.is_empty() { user.email.clone() } else { name }
}

fn http_client() -> Result<reqwest::blocking::Client, AuthError> {
    reqwest::blocking::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| AuthError::Unreachable)
}

/// POST one grant to `/user_management/authenticate`. The response body is
/// parsed and dropped; no part of it reaches an error string.
fn authenticate(config: &Config, grant: serde_json::Value) -> Result<Session, AuthError> {
    let response = http_client()?
        .post(format!("{}/user_management/authenticate", config.api_base))
        .json(&grant)
        .send()
        .map_err(|_| AuthError::Unreachable)?;
    let status = response.status();
    if status.is_client_error() && status != reqwest::StatusCode::TOO_MANY_REQUESTS && status != reqwest::StatusCode::REQUEST_TIMEOUT {
        return Err(AuthError::Rejected);
    }
    if !status.is_success() {
        return Err(AuthError::Unreachable);
    }
    let wire: WireSession = response.json().map_err(|_| AuthError::Unreachable)?;
    let sane = |token: &str| !token.is_empty() && token.len() <= MAX_TOKEN_BYTES && !token.chars().any(char::is_control);
    if !sane(&wire.access_token) || !sane(&wire.refresh_token) || wire.user.id.is_empty() {
        return Err(AuthError::Unreachable);
    }
    Ok(Session {
        user: AccountUser {
            name: display_name(&wire.user),
            id: wire.user.id,
            email: wire.user.email,
            avatar_url: wire.user.profile_picture_url.filter(|url| url.starts_with("https://")),
            organization_id: wire.organization_id,
        },
        access_token: Zeroizing::new(wire.access_token),
        refresh_token: Zeroizing::new(wire.refresh_token),
    })
}

fn exchange_code(config: &Config, code: &str, verifier: &str) -> Result<Session, AuthError> {
    authenticate(config, serde_json::json!({
        "client_id": config.client_id,
        "grant_type": "authorization_code",
        "code": code,
        "code_verifier": verifier,
    }))
}

fn exchange_refresh(config: &Config, refresh_token: &str, organization_id: Option<&str>) -> Result<Session, AuthError> {
    let mut grant = serde_json::json!({
        "client_id": config.client_id,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
    });
    if let Some(org_id) = organization_id.map(str::trim).filter(|id| !id.is_empty()) {
        grant["organization_id"] = serde_json::Value::String(org_id.to_owned());
    }
    authenticate(config, grant)
}

/// Refresh with `organization_id` when known; if WorkOS refuses the
/// org-scoped grant (for example, the user left that organization), fall back
/// once to an unscoped refresh so the personal session survives.
fn exchange_refresh_with_fallback(config: &Config, refresh_token: &str, organization_id: Option<&str>) -> Result<Session, AuthError> {
    let scoped = organization_id.map(str::trim).filter(|id| !id.is_empty());
    match exchange_refresh(config, refresh_token, scoped) {
        Err(AuthError::Rejected) if scoped.is_some() => exchange_refresh(config, refresh_token, None),
        other => other,
    }
}

/// The WorkOS session id (`sid`) inside an access token, for sign-out. Read
/// without verifying the signature: it only names which session to end.
fn session_id(access_token: &str) -> Option<String> {
    let payload = access_token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let sid = claims.get("sid")?.as_str()?;
    (sid.len() <= 128 && sid.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')).then(|| sid.to_owned())
}

/// Ask WorkOS to end the session. Best effort: signing out locally never waits
/// on it or fails because of it.
fn revoke(config: &Config, session_id: &str) {
    let Ok(client) = http_client() else { return };
    let Ok(url) = reqwest::Url::parse_with_params(
        &format!("{}/user_management/sessions/logout", config.api_base),
        [("session_id", session_id)],
    ) else {
        return;
    };
    client.get(url).send().ok();
}

// ---------------------------------------------------------------------------
// Runtime state.

#[derive(Default)]
pub struct AccountRuntime {
    inner: Mutex<Inner>,
    /// One refresh at a time. WorkOS refresh tokens are single-use, so two
    /// refreshes racing with the same token can end with the slower one
    /// rejected, and a rejected refresh signs the person out.
    refreshing: Mutex<()>,
}

#[derive(Default)]
struct Inner {
    /// Bumped by everything that changes who is signed in, so a slow exchange
    /// or refresh that finishes after a sign-out or a newer sign-in is dropped.
    epoch: u64,
    pending: Option<Pending>,
    access_token: Option<Zeroizing<String>>,
    error: Option<String>,
}

struct Pending {
    epoch: u64,
    cancelled: Arc<AtomicBool>,
}

impl AccountRuntime {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn refresh_turn(&self) -> std::sync::MutexGuard<'_, ()> {
        self.refreshing.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Who is signed in changed: tell clients, and wake Bridge Cloud sync, which
/// starts or stops with the account.
fn announce(core: &BridgeCore) {
    core.events.publish(CoreEvent::AccountChanged);
    crate::cloud_sync::wake(core);
}

fn available(config: Option<&Config>) -> bool {
    config.is_some() && keychain_supported()
}

pub fn status(core: &BridgeCore) -> Result<AccountStatus, BridgeError> {
    status_with(core, Config::resolve().as_ref())
}

fn status_with(core: &BridgeCore, config: Option<&Config>) -> Result<AccountStatus, BridgeError> {
    let (signing_in, error) = {
        let inner = core.account.lock();
        (inner.pending.is_some(), inner.error.clone())
    };
    let (user, counting) = {
        let db = core.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        (stored_user(&db)?, crate::team_telemetry::outbox::held_org(&db, chrono::Utc::now())?)
    };
    // Said for as long as it is so, also after Bridge was restarted.
    let error = match counting {
        Some(org) => Some(format!("{EXPIRED} Until you do, Bridge keeps counting your work for {org} and sends it when you are back.")),
        None => error,
    };
    let state = match (signing_in, &user) {
        (true, _) => AccountState::SigningIn,
        (false, Some(_)) => AccountState::SignedIn,
        (false, None) => AccountState::SignedOut,
    };
    Ok(AccountStatus {
        state,
        user: (state == AccountState::SignedIn).then_some(user).flatten(),
        error: (state == AccountState::SignedOut).then_some(error).flatten(),
        available: available(config),
        pages_origin: crate::cloud_sync::Config::resolve().and_then(|cloud| cloud.pages_origin()),
    })
}

/// The access token for a Bridge Cloud call, when signed in and refreshed this
/// run. For host code only: no protocol method returns it.
pub fn access_token(core: &BridgeCore) -> Option<Zeroizing<String>> {
    core.account.lock().access_token.clone()
}

/// The access token, but only while `person_id` is the one signed in. The
/// token is read before the profile: a sign-in stores the profile first, so
/// a token read in the middle of someone else signing in is refused here.
pub fn access_token_for_person(core: &BridgeCore, person_id: &str) -> Option<Zeroizing<String>> {
    let token = access_token(core)?;
    let user = stored_user(&core.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner())).ok().flatten()?;
    (user.id == person_id).then_some(token)
}

/// What a Bridge Cloud call gets from a refresh.
pub enum CloudToken {
    /// A token for the person asked about, never the one the cloud refused.
    Token(Zeroizing<String>),
    /// WorkOS could not be reached. Says nothing about the session: try
    /// again later, and do not tell the person to sign in again.
    Unreachable,
    /// Nobody, or someone else, is signed in, or WorkOS ended the session.
    SignedOut,
}

/// How a refresh ended.
enum Refresh {
    Refreshed,
    Unreachable,
    SignedOut,
    /// Nothing to refresh, or a sign-in or sign-out overtook it.
    Superseded,
}

/// Start a sign-in: bind the loopback listener and hand back the page to open.
/// A sign-in already under way is abandoned for the new one.
pub fn begin_sign_in(core: &Arc<BridgeCore>) -> Result<BeginAccountSignIn, BridgeError> {
    let config = Config::resolve().ok_or_else(|| BridgeError::Invalid(NOT_SET_UP.into()))?;
    begin_sign_in_with(core, config, SIGN_IN_TIMEOUT)
}

fn begin_sign_in_with(core: &Arc<BridgeCore>, config: Config, timeout: Duration) -> Result<BeginAccountSignIn, BridgeError> {
    if !keychain_supported() {
        return Err(BridgeError::Invalid(NO_KEYCHAIN.into()));
    }
    let server = tiny_http::Server::http("127.0.0.1:0")
        .map_err(|_| BridgeError::Invalid("Bridge could not open a local port for sign-in.".into()))?;
    let port = server
        .server_addr()
        .to_ip()
        .map(|address| address.port())
        .ok_or_else(|| BridgeError::Invalid("Bridge could not open a local port for sign-in.".into()))?;
    let state = random_token();
    let verifier = Zeroizing::new(random_token());
    let redirect = redirect_uri(port);
    let authorization_url = authorization_url(&config, &redirect, &state, &verifier)?;

    let cancelled = Arc::new(AtomicBool::new(false));
    let epoch = {
        let mut inner = core.account.lock();
        if let Some(previous) = inner.pending.take() {
            previous.cancelled.store(true, Ordering::SeqCst);
        }
        inner.epoch += 1;
        inner.error = None;
        inner.pending = Some(Pending { epoch: inner.epoch, cancelled: cancelled.clone() });
        inner.epoch
    };
    announce(core);

    let worker = core.clone();
    let spawned = std::thread::Builder::new().name("bridge-account-sign-in".into()).spawn(move || {
        let outcome = wait_for_code(server, &state, &cancelled, timeout).and_then(|code| {
            exchange_code(&config, &code, &verifier).map_err(|error| match error {
                AuthError::Rejected => REFUSED,
                AuthError::Unreachable => UNREACHABLE,
            })
        });
        finish_sign_in(&worker, epoch, outcome);
    });
    if spawned.is_err() {
        finish_sign_in(core, epoch, Err("Bridge could not start sign-in. Try again."));
        return Err(BridgeError::Invalid("Bridge could not start sign-in. Try again.".into()));
    }
    Ok(BeginAccountSignIn { authorization_url })
}

/// Land a finished flow, unless something newer replaced it meanwhile.
fn finish_sign_in(core: &BridgeCore, epoch: u64, outcome: Result<Session, &'static str>) {
    {
        let mut inner = core.account.lock();
        if inner.pending.as_ref().map(|pending| pending.epoch) != Some(epoch) {
            return;
        }
        inner.pending = None;
        match outcome {
            Ok(session) => match adopt(core, &mut inner, session) {
                Ok(()) => {
                    core.sync.readings.clear();
                    inner.error = None;
                }
                Err(error) => inner.error = Some(error.to_string()),
            },
            Err(reason) => inner.error = (!reason.is_empty()).then(|| reason.to_owned()),
        }
    }
    announce(core);
}

/// Make `session` the signed-in one: token to the keychain first, so a profile
/// is never shown for a session that could not be kept.
fn adopt(core: &BridgeCore, inner: &mut Inner, session: Session) -> Result<(), BridgeError> {
    keychain::save(&session.refresh_token)
        .map_err(|_| BridgeError::Invalid("Bridge could not save your sign-in in the macOS Keychain.".into()))?;
    {
        let db = core.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Err(error) = store_user(&db, &session.user) {
            keychain::delete().ok();
            return Err(error);
        }
        // An organization that already records this person's agent work
        // here does so from this moment, not from the collector's next tick.
        if let Err(error) = crate::team_telemetry::begin_on_sign_in(core, &db, chrono::Utc::now()) {
            eprintln!("bridge team telemetry: could not start at sign-in: {error}");
        }
    }
    // Notes records which account made each change from here on.
    core.notes.set_person(Some(session.user.id.clone()));
    core.sync.readings.retain_person(&session.user.id);
    inner.epoch += 1;
    inner.access_token = Some(session.access_token);
    Ok(())
}

pub fn cancel_sign_in(core: &BridgeCore) -> Result<AccountStatus, BridgeError> {
    let cancelled = {
        let mut inner = core.account.lock();
        let pending = inner.pending.take();
        if let Some(pending) = &pending {
            pending.cancelled.store(true, Ordering::SeqCst);
            inner.epoch += 1;
        }
        pending.is_some()
    };
    if cancelled {
        announce(core);
    }
    status(core)
}

/// Send the agent telemetry captured so far, forget the session here, then
/// ask WorkOS to end it without waiting.
pub fn sign_out(core: &Arc<BridgeCore>) -> Result<AccountStatus, BridgeError> {
    // While the token still works; bounded, and never fails the sign-out.
    crate::team_telemetry::flush_before_sign_out(core);
    sign_out_with(core, Config::resolve())
}

fn sign_out_with(core: &BridgeCore, config: Option<Config>) -> Result<AccountStatus, BridgeError> {
    let access_token = {
        let mut inner = core.account.lock();
        if let Some(pending) = inner.pending.take() {
            pending.cancelled.store(true, Ordering::SeqCst);
        }
        inner.epoch += 1;
        inner.error = None;
        inner.access_token.take()
    };
    let removed = keychain::delete();
    clear_user(&core.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))?;
    core.notes.set_person(None);
    core.sync.readings.clear();
    crate::org_changes::clear_on_sign_out();
    announce(core);
    if let (Some(config), Some(session_id)) = (config.clone(), access_token.as_deref().and_then(|token| session_id(token))) {
        std::thread::Builder::new()
            .name("bridge-account-sign-out".into())
            .spawn(move || revoke(&config, &session_id))
            .ok();
    }
    removed?;
    status_with(core, config.as_ref())
}

/// Trade the stored refresh token for a fresh access token. Quiet by design:
/// no network leaves a signed-in profile on screen, and only WorkOS saying no
/// signs the person out.
pub fn refresh(core: &BridgeCore) {
    if let Some(config) = Config::resolve() {
        let _turn = core.account.refresh_turn();
        // Startup's refresh: whatever happened is in the status already.
        drop(refresh_with(core, &config));
    }
}

/// A fresh access token for a Bridge Cloud call that found none, or was
/// refused `rejected`. Waits its turn behind any refresh already running and
/// reuses what that one got rather than spending the refresh token again.
pub fn refresh_for_cloud(core: &BridgeCore, person_id: &str, rejected: Option<&str>) -> CloudToken {
    match Config::resolve() {
        Some(config) => refresh_for_cloud_with(core, &config, person_id, rejected),
        None => CloudToken::SignedOut,
    }
}

fn refresh_for_cloud_with(core: &BridgeCore, config: &Config, person_id: &str, rejected: Option<&str>) -> CloudToken {
    let _turn = core.account.refresh_turn();
    let fresh = |core: &BridgeCore| access_token_for_person(core, person_id).filter(|token| Some(token.as_str()) != rejected);
    if let Some(current) = fresh(core) {
        return CloudToken::Token(current);
    }
    let still_them = stored_user(&core.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
        .ok()
        .flatten()
        .is_some_and(|user| user.id == person_id);
    if !still_them {
        return CloudToken::SignedOut;
    }
    match refresh_with(core, config) {
        Refresh::Unreachable => CloudToken::Unreachable,
        Refresh::SignedOut => CloudToken::SignedOut,
        Refresh::Refreshed | Refresh::Superseded => fresh(core).map_or(CloudToken::SignedOut, CloudToken::Token),
    }
}

/// Trade the stored refresh token for a fresh access token scoped to
/// `organization_id` (falling back to an unscoped refresh if WorkOS refuses
/// the org scope).
pub fn refresh_for_org(core: &BridgeCore, organization_id: Option<&str>) {
    if let Some(config) = Config::resolve() {
        let _turn = core.account.refresh_turn();
        drop(refresh_with_org(core, &config, organization_id));
    }
}

fn refresh_with(core: &BridgeCore, config: &Config) -> Refresh {
    refresh_with_org(core, config, None)
}

fn refresh_with_org(core: &BridgeCore, config: &Config, organization_id: Option<&str>) -> Refresh {
    let Ok(Some(user)) = stored_user(&core.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner())) else {
        return Refresh::Superseded;
    };
    let effective_org = organization_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .or(user.organization_id.as_deref());
    let epoch = core.account.lock().epoch;
    // The keychain read and the request both run without the runtime lock.
    let outcome = match keychain::read() {
        Some(token) => exchange_refresh_with_fallback(config, &token, effective_org),
        // The profile outlived its token: another build's keychain item, or
        // one the person removed. Nothing to refresh with.
        None => Err(AuthError::Rejected),
    };
    let signed_out = {
        let mut inner = core.account.lock();
        if inner.epoch != epoch || inner.pending.is_some() {
            return Refresh::Superseded;
        }
        match outcome {
            Ok(session) => {
                if let Err(error) = adopt(core, &mut inner, session) {
                    eprintln!("bridge account: could not keep the refreshed session: {error}");
                    return Refresh::Unreachable;
                }
                false
            }
            Err(AuthError::Unreachable) => return Refresh::Unreachable,
            Err(AuthError::Rejected) => {
                end_session(core, &mut inner, End::Expired);
                true
            }
        }
    };
    if signed_out {
        announce(core);
        Refresh::SignedOut
    } else {
        // The same person, with a fresh token. Clients may reread, but sync
        // is not woken: a sync pass that asked for this refresh would
        // otherwise wake itself straight away, and never back off.
        core.events.publish(CoreEvent::AccountChanged);
        Refresh::Refreshed
    }
}

/// Why Bridge ended a session the person did not.
enum End {
    /// The sign-in ran out, or this build cannot read the one another kept.
    Expired,
    OrgRefused,
}

/// WorkOS said no: forget the session here and say why.
fn end_session(core: &BridgeCore, inner: &mut Inner, end: End) {
    inner.epoch += 1;
    inner.access_token = None;
    keychain::delete().ok();
    {
        let db = core.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (message, cleared) = match end {
            End::Expired => (EXPIRED, expire_user(&db, chrono::Utc::now())),
            End::OrgRefused => (ORG_REFUSED, clear_user(&db)),
        };
        inner.error = Some(message.into());
        cleared.ok();
    }
    core.notes.set_person(None);
    core.sync.readings.clear();
    crate::org_changes::clear_on_sign_out();
}

/// What scoping the session to an organization came to.
pub enum OrgSession {
    /// The session is scoped to it now; a token from that session.
    Token(Zeroizing<String>),
    /// WorkOS refused the organization. The person was signed out with a
    /// message that says why.
    Refused,
    /// WorkOS could not be reached. Nothing changed; try again later.
    Unreachable,
    /// Nobody, or someone else, is signed in.
    SignedOut,
}

/// Make the session `person_id`'s session in `organization_id` (a WorkOS
/// organization id), for a person that organization manages. Unlike
/// [`refresh_for_org`] there is no unscoped fallback: a company that no
/// longer accepts the account ends the session here.
pub fn select_organization(core: &BridgeCore, person_id: &str, organization_id: &str) -> OrgSession {
    match Config::resolve() {
        Some(config) => select_organization_with(core, &config, person_id, organization_id),
        None => OrgSession::SignedOut,
    }
}

pub(crate) fn select_organization_with(core: &BridgeCore, config: &Config, person_id: &str, organization_id: &str) -> OrgSession {
    let _turn = core.account.refresh_turn();
    let Ok(Some(user)) = stored_user(&core.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner())) else {
        return OrgSession::SignedOut;
    };
    if user.id != person_id {
        return OrgSession::SignedOut;
    }
    if user.organization_id.as_deref() == Some(organization_id) {
        // Someone else's turn already scoped it.
        return access_token_for_person(core, person_id).map_or(OrgSession::SignedOut, OrgSession::Token);
    }
    let epoch = core.account.lock().epoch;
    let outcome = match keychain::read() {
        Some(token) => exchange_refresh(config, &token, Some(organization_id)),
        None => Err(AuthError::Rejected),
    };
    let answer = {
        let mut inner = core.account.lock();
        if inner.epoch != epoch || inner.pending.is_some() {
            return OrgSession::SignedOut;
        }
        match outcome {
            Ok(session) if session.user.id == person_id => {
                if let Err(error) = adopt(core, &mut inner, session) {
                    eprintln!("bridge account: could not keep the organization session: {error}");
                    return OrgSession::Unreachable;
                }
                inner.access_token.clone().map_or(OrgSession::SignedOut, OrgSession::Token)
            }
            Err(AuthError::Unreachable) => return OrgSession::Unreachable,
            // A rejection, or WorkOS answering for another user.
            Ok(_) | Err(AuthError::Rejected) => {
                end_session(core, &mut inner, End::OrgRefused);
                OrgSession::Refused
            }
        }
    };
    match answer {
        OrgSession::Refused => announce(core),
        _ => core.events.publish(CoreEvent::AccountChanged),
    }
    answer
}

/// Refresh once, off the boot path. Startup never waits on WorkOS.
pub fn start_account_refresh(core: Arc<BridgeCore>) {
    std::thread::Builder::new()
        .name("bridge-account-refresh".into())
        .spawn(move || refresh(&core))
        .ok();
}

/// For live tests against Bridge Cloud staging only: one real sign-in in the
/// browser, through the same loopback flow as the app, that keeps the access
/// token in memory and drops the refresh token. Nothing reaches the Keychain
/// or any core, so a signed-in Bridge on this Mac is not touched.
#[cfg(test)]
pub(crate) fn sign_in_in_browser_for_live_test(timeout: Duration) -> Result<(AccountUser, Zeroizing<String>), String> {
    let config = Config::resolve().ok_or(NOT_SET_UP)?;
    let server = tiny_http::Server::http("127.0.0.1:0").map_err(|_| "no local port")?;
    let port = server.server_addr().to_ip().map(|address| address.port()).ok_or("no local port")?;
    let state = random_token();
    let verifier = Zeroizing::new(random_token());
    let url = authorization_url(&config, &redirect_uri(port), &state, &verifier).map_err(|error| error.to_string())?;
    eprintln!("live test: sign in to Bridge in the browser tab that just opened ({url})");
    std::process::Command::new("open").arg(&url).status().ok();
    let code = wait_for_code(server, &state, &AtomicBool::new(false), timeout)?;
    let session = exchange_code(&config, &code, &verifier).map_err(|error| match error {
        AuthError::Rejected => REFUSED,
        AuthError::Unreachable => UNREACHABLE,
    })?;
    Ok((session.user, session.access_token))
}

/// Ends the WorkOS session a live test signed in with.
#[cfg(test)]
pub(crate) fn end_live_test_session(access_token: &str) {
    if let (Some(config), Some(session)) = (Config::resolve(), session_id(access_token)) {
        revoke(&config, &session);
    }
}

#[cfg(test)]
mod tests;
