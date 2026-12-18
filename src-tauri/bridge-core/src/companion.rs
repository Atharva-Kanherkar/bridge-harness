//! Paired iPhones: Bridge's notifications and the menu bar's agent limits on
//! the phone, in its notifications and in a Live Activity on the Dynamic
//! Island and the Lock Screen.
//!
//! The path is this Mac → Bridge Cloud → Apple's push service → the phone.
//! The Mac never holds an Apple key, and the phone never holds a WorkOS
//! token: pairing gives it a credential that can only manage its own push
//! tokens, read the last status and unpair itself (`cloud/src/companion.ts`).
//!
//! Pairing is the person's: any Mac they are signed in on sees the same
//! phones and forwards to them. The forwarding switches are this Mac's own.
//!
//! The phone app is the first companion, not the last: a companion has a
//! `platform`, and what it may do grows by adding routes to the same pairing
//! rather than by pairing again.

mod cloud;
pub(crate) mod qr;
mod relay;
mod settings;
mod status;
#[cfg(test)]
mod tests;

pub use relay::{start_companion_relay, wake, CompanionRuntime};

use crate::cloud_sync::engine::Auth;
use crate::cloud_sync::{AccountAuth, Config};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{CompanionList, CompanionPairing, CompanionSettings, CompanionTestResult};
use chrono::Utc;
use cloud::Cloud;
use std::sync::Arc;

const NO_ADDRESS: &str = "This build of Bridge has no Bridge Cloud address, so it cannot reach an iPhone.";
const NO_ACCOUNT: &str = "Connecting an iPhone needs a Bridge sign-in, which this build of Bridge does not have.";
const SIGNED_OUT: &str = "Sign in to Bridge to connect your iPhone.";

/// Why the cloud cannot be used now, or `None` when it can.
fn unavailable(core: &BridgeCore, config: Option<&Config>, account_available: bool) -> Result<Option<&'static str>, BridgeError> {
    let signed_in = crate::bridge_account::stored_user(&*core.try_db()?)?.is_some();
    Ok(if config.is_none() {
        Some(NO_ADDRESS)
    } else if !account_available {
        Some(NO_ACCOUNT)
    } else if !signed_in {
        Some(SIGNED_OUT)
    } else {
        None
    })
}

struct Env {
    config: Option<Config>,
    account_available: bool,
    auth: AccountAuth,
}

fn env(core: &Arc<BridgeCore>) -> Result<Env, BridgeError> {
    Ok(Env {
        config: Config::resolve(),
        account_available: crate::bridge_account::status(core)?.available,
        auth: AccountAuth(core.clone()),
    })
}

pub fn list(core: &Arc<BridgeCore>) -> Result<CompanionList, BridgeError> {
    let env = env(core)?;
    list_with(core, env.config.as_ref(), env.account_available, &env.auth)
}

pub fn begin_pairing(core: &Arc<BridgeCore>) -> Result<CompanionPairing, BridgeError> {
    let env = env(core)?;
    begin_pairing_with(core, env.config.as_ref(), env.account_available, &env.auth)
}

pub fn remove(core: &Arc<BridgeCore>, companion_id: &str) -> Result<CompanionList, BridgeError> {
    let env = env(core)?;
    remove_with(core, env.config.as_ref(), env.account_available, &env.auth, companion_id)
}

pub fn save_settings(core: &Arc<BridgeCore>, settings: &CompanionSettings) -> Result<CompanionSettings, BridgeError> {
    let saved = settings::save(&*core.try_db()?, settings)?;
    wake(core);
    Ok(saved)
}

pub fn send_test(core: &Arc<BridgeCore>) -> Result<CompanionTestResult, BridgeError> {
    let env = env(core)?;
    send_test_with(core, env.config.as_ref(), env.account_available, &env.auth)
}

/// The phones as the cloud lists them, and this Mac's switches. Unavailable
/// answers at once, with the reason, and makes no request.
pub(crate) fn list_with(core: &BridgeCore, config: Option<&Config>, account_available: bool, auth: &dyn Auth) -> Result<CompanionList, BridgeError> {
    let settings = settings::load(&*core.try_db()?)?;
    let last_error = core.companion.last_error();
    let reason = unavailable(core, config, account_available)?;
    let (Some(config), None) = (config, reason) else {
        return Ok(CompanionList { available: false, reason: reason.map(str::to_owned), settings, ..Default::default() });
    };
    let companions = Cloud { config, auth }.list(core).map_err(|failure| BridgeError::Invalid(failure.message()))?;
    relay::note_phones(core, companions.len(), Utc::now());
    Ok(CompanionList { available: true, reason: None, companions, settings, last_error })
}

pub(crate) fn begin_pairing_with(core: &BridgeCore, config: Option<&Config>, account_available: bool, auth: &dyn Auth) -> Result<CompanionPairing, BridgeError> {
    let config = match (config, unavailable(core, config, account_available)?) {
        (Some(config), None) => config,
        (_, reason) => return Err(BridgeError::Invalid(reason.unwrap_or(NO_ADDRESS).into())),
    };
    let code = Cloud { config, auth }.begin_pairing(core).map_err(|failure| BridgeError::Invalid(failure.message()))?;
    let url = cloud::pairing_url(config, &code);
    Ok(CompanionPairing { qr: qr::matrix(&url)?, url, expires_at: code.expires_at })
}

pub(crate) fn remove_with(core: &BridgeCore, config: Option<&Config>, account_available: bool, auth: &dyn Auth, companion_id: &str) -> Result<CompanionList, BridgeError> {
    let config = match (config, unavailable(core, config, account_available)?) {
        (Some(config), None) => config,
        (_, reason) => return Err(BridgeError::Invalid(reason.unwrap_or(NO_ADDRESS).into())),
    };
    Cloud { config, auth }.remove(core, companion_id).map_err(|failure| BridgeError::Invalid(failure.message()))?;
    list_with(core, Some(config), account_available, auth)
}

pub(crate) fn send_test_with(core: &BridgeCore, config: Option<&Config>, account_available: bool, auth: &dyn Auth) -> Result<CompanionTestResult, BridgeError> {
    let config = match (config, unavailable(core, config, account_available)?) {
        (Some(config), None) => config,
        (_, reason) => return Err(BridgeError::Invalid(reason.unwrap_or(NO_ADDRESS).into())),
    };
    let status = relay::current_status(core, Utc::now())?;
    let delivery = Cloud { config, auth }
        .send(core, &relay::test_event(status.as_ref()))
        .map_err(|failure| BridgeError::Invalid(failure.message()))?;
    relay::note_phones(core, delivery.companions as usize, Utc::now());
    Ok(CompanionTestResult { companions: delivery.companions, delivered: delivery.delivered })
}
