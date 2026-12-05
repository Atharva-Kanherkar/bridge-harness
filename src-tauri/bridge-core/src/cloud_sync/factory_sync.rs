//! Factory cards to and from Bridge Cloud's coordinator
//! (`cloud/src/factory.ts`): the desktop posts an owner's run summaries and
//! decision cards, and the answer carries what people did to them in the
//! cloud. Through the engine's call path, like evidence uploads: an expired
//! token is refreshed once and a change of signed-in person stops it.
//! Without a cloud address, an account or a signed-in person, nothing is
//! sent.

use std::sync::Arc;

use super::client::CallError;
use super::config::Config;
use super::engine::{Auth, PassError, Session};
use super::status::status_with;
use super::worker::AccountAuth;
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// What a sync came to.
#[derive(Debug, Clone, PartialEq)]
pub enum Synced {
    /// The cloud's answer: `{resolutions, cards}`.
    Answered(serde_json::Value),
    /// Bridge Cloud is not in use here.
    KeptLocal,
    /// The cloud refused it for good (its stable code).
    Refused(String),
}

fn failed(error: PassError) -> BridgeError {
    BridgeError::Invalid(error.message())
}

pub fn sync(core: &Arc<BridgeCore>, owner_id: &str, body: &serde_json::Value) -> Result<Synced, BridgeError> {
    // Without a cloud address the account is never consulted.
    let Some(config) = Config::resolve() else { return Ok(Synced::KeptLocal) };
    let account_available = crate::bridge_account::status(core)?.available;
    sync_with(core, Some(&config), account_available, &AccountAuth(core.clone()), owner_id, body)
}

/// Post `body` to `owner_id`'s coordinator. A device the cloud does not know
/// yet registers once and tries again. An error is worth retrying.
pub(crate) fn sync_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
    owner_id: &str,
    body: &serde_json::Value,
) -> Result<Synced, BridgeError> {
    let in_use = config.filter(|_| status_with(core, config, account_available).is_ok_and(|status| status.reason.is_none()));
    let Some(config) = in_use else { return Ok(Synced::KeptLocal) };
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    let post = |session: &mut Session<'_>| session.call(|client, token, device| client.factory_sync(token, device, owner_id, body));
    let mut answer = post(&mut session);
    if matches!(&answer, Ok(Err(refusal)) if refusal.code == "device_not_registered") {
        session.me().map_err(failed)?;
        answer = post(&mut session);
    }
    match answer {
        Ok(Ok(value)) => Ok(Synced::Answered(value)),
        // Busy or down: worth another try.
        Ok(Err(refusal)) if refusal.status >= 500 || refusal.status == 429 => {
            Err(BridgeError::Invalid(format!("Bridge Cloud answered {} to a Factory sync", refusal.status)))
        }
        Ok(Err(refusal)) => Ok(Synced::Refused(if refusal.code.is_empty() { format!("http_{}", refusal.status) } else { refusal.code })),
        Err(CallError::NotFound) => Ok(Synced::Refused("not_found".into())),
        Err(error) => Err(failed(error.into())),
    }
}
