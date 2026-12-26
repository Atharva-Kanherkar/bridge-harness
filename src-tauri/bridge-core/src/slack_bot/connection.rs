//! The Socket Mode connection: open, keep each event, acknowledge it, open
//! again when it drops.

use super::event::{self, Ask, Frame};
use super::links;
use super::store::{self, Connected, Tokens};
use super::web::{SlackError, Web};
use super::{locked, raise, show, wait, KEYCHAIN_REFUSED};
use crate::cloud_sync::engine::{backoff, jitter};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::SlackConnectionState as State;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tungstenite::Message;

const READ_WAIT: Duration = Duration::from_millis(500);
const WRITE_WAIT: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(15);
/// Nothing at all for this long, not even an answer to a ping: the network
/// went away without closing the connection.
const SILENT: Duration = Duration::from_secs(45);
const RETRY_BASE: Duration = Duration::from_secs(1);
const RETRY_CAP: Duration = Duration::from_secs(60);
/// How long to rest when only a person can help. A change wakes the thread.
const REST: Duration = Duration::from_secs(60 * 60);

pub(super) enum End {
    /// The tokens changed, or Bridge is closing.
    Changed,
    /// Slack asked for a new connection, which it does every few hours.
    Refresh,
    /// `was_up` starts the waits over.
    Lost { error: SlackError, was_up: bool },
}

pub(super) fn run(core: &Arc<BridgeCore>, api: &str) {
    let mut failures = 0u32;
    while !core.is_retired() {
        let seen = *locked(&core.slack.changed);
        let rest = |time| wait(&core.slack.changed, &core.slack.change, seen, time);
        let connected = match core.try_db().and_then(|db| store::load(&db)) {
            Ok(Some(connected)) => connected,
            Ok(None) => {
                failures = 0;
                show(core, State::Off, None);
                rest(REST);
                continue;
            }
            Err(error) => {
                eprintln!("[bridge] the Slack bot could not read its settings: {error}");
                rest(RETRY_CAP);
                continue;
            }
        };
        let Some(tokens) = store::read_tokens(&connected.id) else {
            show(core, State::Failed, Some(KEYCHAIN_REFUSED.into()));
            rest(REST);
            continue;
        };
        if failures == 0 {
            show(core, State::Connecting, None);
        }
        match serve(core, api, &connected, &tokens, seen) {
            End::Changed => failures = 0,
            End::Refresh => {
                failures = 0;
                rest(RETRY_BASE.mul_f64(jitter()));
            }
            End::Lost { error, .. } if error.needs_person() => {
                show(core, State::Failed, Some(error.message()));
                rest(REST);
            }
            End::Lost { error, was_up } => {
                failures = if was_up { 1 } else { failures.saturating_add(1) };
                show(core, State::Connecting, Some(error.message()));
                let retry = backoff(failures - 1, RETRY_BASE, RETRY_CAP, jitter());
                rest(match error {
                    SlackError::RateLimited(asked) => retry.max(asked),
                    _ => retry,
                });
            }
        }
    }
}

/// Channel talk that is not for the bot is never written down.
fn keep(db: &rusqlite::Connection, connected: &Connected, ask: &Ask) -> Result<bool, BridgeError> {
    if ask.reply {
        // Linked or changed since this connection opened.
        let owner = store::load(db)?.and_then(|now| now.owner);
        if !links::follows(db, ask, owner.as_ref().map(|owner| owner.id.as_str()), &connected.bot_user_id)? {
            return Ok(false);
        }
    }
    store::take(db, ask, chrono::Utc::now())
}

fn serve(core: &Arc<BridgeCore>, api: &str, connected: &Connected, tokens: &Tokens, seen: u64) -> End {
    let lost = |error, was_up| End::Lost { error, was_up };
    let opened = Web::new(api).and_then(|web| {
        // A reinstall can change the scopes under the same tokens.
        if let Ok(identity) = web.identity(&tokens.bot) {
            if core.slack.scopes(identity.scopes.as_deref()) {
                core.events.publish(crate::events::CoreEvent::StateChanged);
            }
        }
        web.open_connection(&tokens.app)
    });
    let url = match opened {
        Ok(url) => url,
        Err(error) => return lost(error, false),
    };
    let Ok(mut socket) = crate::web_socket::open(&url, &[], READ_WAIT) else { return lost(SlackError::Unreachable, false) };
    drop(socket.get_ref().tcp().set_write_timeout(Some(WRITE_WAIT)));
    let mut was_up = false;
    let mut heard = Instant::now();
    let mut pinged = Instant::now();
    loop {
        if core.is_retired() || *locked(&core.slack.changed) != seen {
            drop(socket.close(None));
            drop(socket.flush());
            return End::Changed;
        }
        if heard.elapsed() > SILENT {
            return lost(SlackError::Unreachable, was_up);
        }
        if pinged.elapsed() > PING_EVERY {
            pinged = Instant::now();
            if socket.send(Message::Ping(Vec::new().into())).is_err() {
                return lost(SlackError::Unreachable, was_up);
            }
        }
        let text = match socket.read() {
            Ok(message) => {
                heard = Instant::now();
                match message {
                    Message::Text(text) => text,
                    Message::Close(_) => return lost(SlackError::Unreachable, was_up),
                    _ => continue,
                }
            }
            Err(tungstenite::Error::Io(error)) if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => continue,
            Err(_) => return lost(SlackError::Unreachable, was_up),
        };
        match event::decode(&text) {
            Frame::Hello => {
                was_up = true;
                show(core, State::Connected, None);
            }
            Frame::Disconnect { disabled: true } => return lost(SlackError::Refused("socket_mode_disabled".into()), was_up),
            Frame::Disconnect { disabled: false } => return End::Refresh,
            Frame::Envelope { id, ask } => {
                if let Some(ask) = ask.filter(|ask| ask.team_id == connected.workspace.id) {
                    // An event that was not kept is not acknowledged, so
                    // Slack sends it again.
                    match core.try_db().and_then(|db| keep(&db, connected, &ask)) {
                        Ok(true) => raise(&core.slack.arrived, &core.slack.arrival),
                        Ok(false) => {}
                        Err(error) => {
                            eprintln!("[bridge] the Slack bot could not keep a message: {error}");
                            continue;
                        }
                    }
                }
                let answer = serde_json::json!({ "envelope_id": id }).to_string();
                if socket.send(Message::Text(answer.into())).is_err() {
                    return lost(SlackError::Unreachable, was_up);
                }
            }
            Frame::Other => {}
        }
    }
}
