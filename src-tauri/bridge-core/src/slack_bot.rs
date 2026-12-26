//! The person's own Slack app, connected from this Mac over Socket Mode.
//!
//! One thread holds the connection: it keeps each event, acknowledges it, and
//! opens a new connection when one drops. A second thread takes the kept
//! events in order and answers them, so a slow answer never delays an
//! acknowledgement. Bridge listens on no port, and the two tokens stay in the
//! Keychain. What a person writes in Slack is data: it can ask a question,
//! never change who the bot obeys.

mod answers;
pub(crate) mod chats;
mod connection;
pub mod event;
mod format;
pub(crate) mod links;
pub(crate) mod outgoing;
pub(crate) mod settings;
pub(crate) mod store;
pub(crate) mod tools;
mod reply;
mod steps;
mod stream;
mod turn;
mod web;
mod work;

use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{ConnectSlackParams, SlackConnectionState, SlackStatus, SlackWorkspace};
use std::sync::atomic::{AtomicBool, Ordering};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, OnceLock, PoisonError};
use std::time::Duration;
use web::{SlackError, Web, SLACK_API};

const MAX_TOKEN: usize = 512;
/// The bot scopes the app's manifest asks for, which Bridge needs.
pub(crate) const SCOPES: &[&str] = &[
    "app_mentions:read",
    "chat:write",
    "im:history",
    "channels:read",
    "channels:history",
    "groups:read",
    "groups:history",
    "users:read",
    "search:read.public",
    "assistant:write",
];
pub(crate) const KEYCHAIN_REFUSED: &str = "Bridge could not read the Slack tokens from the Keychain. Connect again.";

#[derive(Default)]
struct Live {
    state: SlackConnectionState,
    last_error: Option<String>,
}

#[derive(Default)]
pub struct SlackRuntime {
    /// Goes up when the connection must be looked at again.
    changed: Mutex<u64>,
    change: Condvar,
    /// Goes up when an event was kept.
    arrived: Mutex<u64>,
    arrival: Condvar,
    live: Mutex<Live>,
    started: AtomicBool,
    /// Slack's address: a local one in tests.
    api: OnceLock<&'static str>,
    /// The question each chat is answering now, by session id.
    turns: Mutex<HashMap<String, turn::Turn>>,
    /// Stands in for the agent in tests.
    #[cfg(test)]
    agent: OnceLock<Box<dyn Fn(&Arc<BridgeCore>, &str, &str) + Send + Sync>>,
    /// Slack names already looked up, by user id.
    names: Mutex<HashMap<String, String>>,
    /// One connect or disconnect at a time.
    changing: Mutex<()>,
    /// Why Slack refused to show an answer while it is written.
    stream_error: Mutex<Option<String>>,
    /// The scopes in `SCOPES` that the bot token lacks.
    missing_scopes: Mutex<Vec<String>>,
    appends: stream::Gate,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn raise(count: &Mutex<u64>, signal: &Condvar) {
    let mut count = locked(count);
    *count = count.wrapping_add(1);
    signal.notify_all();
}

/// Wait until `count` moves past `seen`, or `timeout`. A move made before the
/// wait began is not missed.
fn wait(count: &Mutex<u64>, signal: &Condvar, seen: u64, timeout: Duration) {
    drop(signal.wait_timeout_while(locked(count), timeout, |now| *now == seen));
}

impl SlackRuntime {
    /// Note which scopes the bot lacks. An app may have more than Bridge
    /// asks for; those are not Bridge's to judge.
    fn scopes(&self, scopes: Option<&[String]>) -> bool {
        let missing: Vec<String> = scopes.map_or_else(Vec::new, |scopes| SCOPES.iter().filter(|scope| !scopes.iter().any(|have| have == *scope)).map(|scope| (*scope).to_owned()).collect());
        let mut known = locked(&self.missing_scopes);
        let moved = *known != missing;
        *known = missing;
        moved
    }

    fn show(&self, state: SlackConnectionState, last_error: Option<String>) -> bool {
        let mut live = locked(&self.live);
        let moved = live.state != state || live.last_error != last_error;
        *live = Live { state, last_error };
        moved
    }
}

/// Show a state in Settings. An unchanged one publishes nothing.
fn show(core: &BridgeCore, state: SlackConnectionState, last_error: Option<String>) {
    if core.slack.show(state, last_error) {
        core.events.publish(crate::events::CoreEvent::StateChanged);
    }
}

/// Look at the connection again now. Cheap and never blocks.
pub fn wake(core: &BridgeCore) {
    raise(&core.slack.changed, &core.slack.change);
    raise(&core.slack.arrived, &core.slack.arrival);
}

/// Start both threads. A second call does nothing.
pub fn start_slack_bot(core: Arc<BridgeCore>) {
    start_with(core, SLACK_API);
}

fn start_with(core: Arc<BridgeCore>, api: &'static str) {
    if core.slack.started.swap(true, Ordering::SeqCst) {
        return;
    }
    core.slack.api.set(api).ok();
    let answering = core.clone();
    let threads = [
        std::thread::Builder::new().name("bridge-slack-socket".into()).spawn(move || connection::run(&core, api)),
        std::thread::Builder::new().name("bridge-slack-answers".into()).spawn(move || answers::run(&answering, api)),
    ];
    for error in threads.into_iter().filter_map(Result::err) {
        eprintln!("[bridge] the Slack bot could not start: {error}");
    }
}

pub fn status(core: &Arc<BridgeCore>) -> Result<SlackStatus, BridgeError> {
    let (connected, channels, people) = {
        let db = core.try_db()?;
        (store::load(&db)?, links::channels(&db)?, links::people(&db)?)
    };
    let live = locked(&core.slack.live);
    let base = SlackStatus { can_save: store::keychain_supported(), ..Default::default() };
    let Some(connected) = connected else { return Ok(base) };
    Ok(SlackStatus {
        // Saved but not yet looked at by the connection thread.
        state: if live.state == SlackConnectionState::Off { SlackConnectionState::Connecting } else { live.state },
        team_key: store::read_team_key(&connected.id).is_some(),
        channels,
        people,
        workspace: Some(connected.workspace),
        owner: connected.owner,
        link_code: connected.link_code,
        last_error: live.last_error.clone(),
        stream_error: locked(&core.slack.stream_error).clone(),
        missing_scopes: locked(&core.slack.missing_scopes).clone(),
        ..base
    })
}

pub fn connect(core: &Arc<BridgeCore>, params: &ConnectSlackParams) -> Result<SlackStatus, BridgeError> {
    connect_with(core, params, SLACK_API)
}

fn token<'a>(value: &'a str, prefix: &str, what: &str) -> Result<&'a str, BridgeError> {
    let value = value.trim();
    let plain = value.len() <= MAX_TOKEN && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    if plain && value.len() > prefix.len() && value.starts_with(prefix) {
        return Ok(value);
    }
    Err(BridgeError::Invalid(format!("The {what} starts with {prefix}. Copy it again from the Slack app's settings.")))
}

/// The app an app token belongs to: `xapp-1-<app id>-…`.
fn app_of_token(app_token: &str) -> Option<&str> {
    app_token.split('-').nth(2).filter(|id| id.starts_with('A'))
}

fn refused(error: SlackError) -> BridgeError {
    BridgeError::Invalid(error.message())
}

fn connect_with(core: &Arc<BridgeCore>, params: &ConnectSlackParams, api: &str) -> Result<SlackStatus, BridgeError> {
    if !store::keychain_supported() {
        return Err(BridgeError::Invalid("Connecting Slack needs the macOS Keychain, which this build does not have.".into()));
    }
    let app_token = token(&params.app_token, "xapp-", "app token")?;
    let bot_token = token(&params.bot_token, "xoxb-", "bot token")?;
    let _changing = locked(&core.slack.changing);

    let web = Web::new(api).map_err(refused)?;
    let identity = web.identity(bot_token).map_err(refused)?;
    core.slack.scopes(identity.scopes.as_deref());
    // Slack answers this only for a working app token with the right scope.
    // The address it returns expires unused.
    web.open_connection(app_token).map_err(refused)?;
    let bot_app = identity.bot_id.as_deref().and_then(|bot| web.app_of_bot(bot_token, bot));
    if let (Some(bot_app), Some(app)) = (bot_app.as_deref(), app_of_token(app_token)) {
        if bot_app != app {
            return Err(BridgeError::Invalid("The two tokens belong to different Slack apps.".into()));
        }
    }

    let before = store::load(&*core.try_db()?)?;
    // New tokens for the same bot keep its owner.
    let owner = before
        .as_ref()
        .filter(|before| before.workspace.id == identity.team_id && before.bot_user_id == identity.bot_user_id)
        .and_then(|before| before.owner.clone());
    let connected = store::Connected {
        id: uuid::Uuid::new_v4().to_string(),
        workspace: SlackWorkspace { id: identity.team_id, name: identity.team, bot_name: identity.bot_name },
        bot_user_id: identity.bot_user_id,
        url: identity.url,
        link_code: owner.is_none().then(store::new_link_code),
        owner,
    };
    store::save_tokens(&connected.id, app_token, bot_token)?;
    // The key belongs to the person, so new tokens for the same bot keep it.
    let key = before
        .as_ref()
        .filter(|before| before.workspace.id == connected.workspace.id && before.bot_user_id == connected.bot_user_id)
        .and_then(|before| store::read_team_key(&before.id));
    let saved = key
        .map_or(Ok(()), |key| store::save_team_key(&connected.id, &key))
        .and_then(|()| core.try_db().and_then(|db| store::replace(&db, &connected)));
    if let Err(error) = saved {
        store::delete_tokens(&connected.id).ok();
        return Err(error);
    }
    if let Some(before) = before {
        store::delete_tokens(&before.id).ok();
    }
    locked(&core.slack.names).clear();
    core.slack.show(SlackConnectionState::Connecting, None);
    wake(core);
    status(core)
}

/// Forget the workspace first: with no row nothing reads the tokens again,
/// even when the Keychain refuses to delete them.
pub fn disconnect(core: &Arc<BridgeCore>) -> Result<SlackStatus, BridgeError> {
    let _changing = locked(&core.slack.changing);
    let before = {
        let db = core.try_db()?;
        let before = store::load(&db)?;
        store::clear(&db)?;
        before
    };
    core.slack.show(SlackConnectionState::Off, None);
    locked(&core.slack.stream_error).take();
    locked(&core.slack.missing_scopes).clear();
    wake(core);
    if let Some(before) = before {
        store::delete_tokens(&before.id)?;
    }
    status(core)
}

#[cfg(test)]
mod flow_tests;
#[cfg(test)]
mod tests;
