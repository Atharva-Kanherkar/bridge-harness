//! The phone link's Mac half in core: the setting, the host key, paired
//! phones, pairing offers, sign-in and its throttle. The socket lives in
//! `bridged`, which reports what it serves through [`PhoneLinkRuntime`] and
//! asks [`sign_in`] about every phone. See `docs/phone-link.md`.
//!
//! Off until a person turns it on. Revoking a phone, resetting pairing or
//! turning the link off moves an epoch every live phone connection watches,
//! so its socket closes within one poll.

mod endpoints;
pub mod host_key;
mod registry;
mod settings;
mod throttle;

#[cfg(test)]
mod tests;

pub use registry::SignInError;
pub use settings::DEFAULT_PORT;

use crate::runtime::BridgeCore;
use crate::BridgeError;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bridge_phone_link::{new_ticket, AuthRequest, Bytes32, HostKey, PairingOffer, LINK_VERSION, MIN_PHONE_API_VERSION, OFFER_TTL_MS};
use bridge_protocol::messages::{PhoneDevice, PhoneLinkSettings, PhoneLinkStatus, PhoneOffer};
use chrono::{TimeZone, Utc};
use rand_core::{OsRng, RngCore};
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// What the phone listener shares with the rest of the Mac.
#[derive(Default)]
pub struct PhoneLinkRuntime {
    host: Mutex<Option<Arc<HostKey>>>,
    listener: Mutex<Listener>,
    /// A listener supervisor runs in this process: only `bridged` has one.
    supervised: AtomicBool,
    connected: Mutex<HashMap<String, u32>>,
    epoch: AtomicU64,
    changed: Mutex<bool>,
    wake: Condvar,
    throttle: Mutex<throttle::Throttle>,
}

#[derive(Default)]
struct Listener {
    port: Option<u16>,
    last_error: Option<String>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// What an embedded host, which runs no listener, says while the link is on.
pub const NO_LISTENER_HERE: &str =
    "Bridge is running without its background service, which is what lets phones in. Quit and reopen Bridge to use this.";

impl PhoneLinkRuntime {
    /// Called by `bridged` before it supervises the listener. Without it the
    /// status says the listener cannot run here, instead of "not yet".
    pub fn mark_supervised(&self) {
        self.supervised.store(true, Ordering::SeqCst);
    }

    /// The listener's report: the port bound, or why there is none.
    pub fn report(&self, port: Option<u16>, last_error: Option<String>) {
        *locked(&self.listener) = Listener { port, last_error };
    }

    /// Block until the setting or the registry changes, or `timeout` passes.
    /// For the listener's supervisor; `true` when something changed.
    pub fn wait_for_change(&self, timeout: Duration) -> bool {
        let changed = locked(&self.changed);
        let (mut changed, _) =
            self.wake.wait_timeout_while(changed, timeout, |changed| !*changed).unwrap_or_else(std::sync::PoisonError::into_inner);
        std::mem::take(&mut *changed)
    }

    /// The number that moves whenever a live phone connection must check it
    /// may stay. Read it after signing in, then pass it to [`still_allowed`].
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    fn changed(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        self.wake_supervisor();
    }

    /// End the supervisor's wait now. The daemon calls it as it stops.
    pub fn wake_supervisor(&self) {
        *locked(&self.changed) = true;
        self.wake.notify_all();
    }

    /// May this address try to sign in now? Checked before its sign-in is.
    pub fn allows(&self, address: IpAddr) -> bool {
        locked(&self.throttle).allows(address, Instant::now())
    }

    pub fn sign_in_failed(&self, address: IpAddr) {
        locked(&self.throttle).failed(address, Instant::now());
    }

    /// Count a signed-in phone until the guard drops.
    pub fn connect(self: &Arc<Self>, device_id: &str) -> Connected {
        *locked(&self.connected).entry(device_id.to_owned()).or_default() += 1;
        Connected { runtime: self.clone(), device_id: device_id.to_owned() }
    }

    fn is_connected(&self, device_id: &str) -> bool {
        locked(&self.connected).get(device_id).is_some_and(|count| *count > 0)
    }

}

/// A signed-in phone, counted in `connected` while it lives.
pub struct Connected {
    runtime: Arc<PhoneLinkRuntime>,
    device_id: String,
}

impl Drop for Connected {
    fn drop(&mut self) {
        let mut connected = locked(&self.runtime.connected);
        if let Some(count) = connected.get_mut(&self.device_id) {
            *count -= 1;
            if *count == 0 {
                connected.remove(&self.device_id);
            }
        }
    }
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn rfc3339(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms).single().map(|at| at.to_rfc3339()).unwrap_or_default()
}

/// What the listener binds: the private and Tailscale addresses an offer
/// names. Never every interface, so a public network the Mac joins cannot
/// reach it.
pub fn listen_addresses() -> Vec<IpAddr> {
    endpoints::listen_addresses().into_iter().map(IpAddr::V4).collect()
}

pub fn settings(core: &BridgeCore) -> Result<PhoneLinkSettings, BridgeError> {
    settings::load(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner))
}

/// The host key, read from disk or made on first use, then kept in memory.
pub fn host_key(core: &BridgeCore) -> Result<Arc<HostKey>, BridgeError> {
    let mut host = locked(&core.phone_link.host);
    if let Some(key) = host.as_ref() {
        return Ok(key.clone());
    }
    let key = Arc::new(host_key::load_or_create(&crate::acp_agents::data_dir(core))?);
    *host = Some(key.clone());
    Ok(key)
}

/// Check what a phone sent after the handshake. `Ok` is its device id.
pub fn sign_in(core: &BridgeCore, request: &AuthRequest, transcript_hash: &Bytes32) -> Result<String, SignInError> {
    if request.protocol_version() < MIN_PHONE_API_VERSION {
        return Err(SignInError::Rejected(bridge_phone_link::RejectCode::Incompatible));
    }
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let device_id = registry::sign_in(&db, request, transcript_hash, now_ms())?;
    drop(db);
    if matches!(request, AuthRequest::Ticket { .. }) {
        // The page waiting on the QR code learns a phone paired.
        core.phone_link.changed();
    }
    Ok(device_id)
}

/// A successful sign-in from `address`: it is no longer counted against.
pub fn signed_in(core: &BridgeCore, address: IpAddr) {
    locked(&core.phone_link.throttle).succeeded(address);
}

/// May a phone signed in at `seen` epoch stay connected? Only rereads the
/// registry when something changed since `seen`, then moves `seen` on.
pub fn still_allowed(core: &BridgeCore, device_id: &str, seen: &mut u64) -> bool {
    let now = core.phone_link.epoch();
    if now == *seen {
        return true;
    }
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let allowed = settings::load(&db).is_ok_and(|settings| settings.enabled)
        && registry::is_active(&db, device_id).unwrap_or(false);
    drop(db);
    if allowed {
        *seen = now;
    }
    allowed
}

pub fn status(core: &BridgeCore) -> Result<PhoneLinkStatus, BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    registry::purge(&db, now_ms())?;
    let settings = settings::load(&db)?;
    let devices = registry::list(&db)?;
    drop(db);
    let (port, last_error) = {
        let listener = locked(&core.phone_link.listener);
        (listener.port, listener.last_error.clone())
    };
    let port = port.filter(|_| settings.enabled);
    let last_error = match last_error {
        None if port.is_none() && !core.phone_link.supervised.load(Ordering::SeqCst) => Some(NO_LISTENER_HERE.to_owned()),
        other => other,
    };
    Ok(PhoneLinkStatus {
        listening: port.is_some(),
        port,
        endpoints: port.map(endpoints::endpoints).unwrap_or_default(),
        devices: devices
            .into_iter()
            .map(|device| PhoneDevice {
                connected: core.phone_link.is_connected(&device.device_id),
                device_id: device.device_id,
                name: device.name,
                paired_at: rfc3339(device.paired_at),
                last_seen_at: device.last_seen_at.map(rfc3339),
            })
            .collect(),
        last_error: if settings.enabled { last_error } else { None },
        settings,
    })
}

/// Any phone paired and not revoked.
pub fn has_paired_phones(core: &BridgeCore) -> Result<bool, BridgeError> {
    Ok(!registry::list(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner))?.is_empty())
}

/// The listener found `from` busy with no phone paired and moved to `to`:
/// keep it there. Left alone if the setting changed in the meantime.
pub fn keep_port(core: &BridgeCore, from: u16, to: u16) -> Result<(), BridgeError> {
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let current = settings::load(&db)?;
    if current.enabled && current.port == from {
        settings::save(&db, &PhoneLinkSettings { port: to, ..current })?;
    }
    Ok(())
}

pub fn save_settings(core: &BridgeCore, settings: &PhoneLinkSettings) -> Result<PhoneLinkStatus, BridgeError> {
    if settings.enabled {
        // Made now, so a key file that is wrong is reported here, on the
        // switch the person just turned, rather than only in the status.
        host_key(core)?;
    }
    {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        settings::save(&db, settings)?;
        if !settings.enabled {
            registry::cancel_offers(&db)?;
        }
    }
    core.phone_link.changed();
    status(core)
}

/// A pairing offer for the next phone. Replaces any offer not yet redeemed.
pub fn create_offer(core: &BridgeCore) -> Result<PhoneOffer, BridgeError> {
    let status = status(core)?;
    if !status.settings.enabled {
        return Err(BridgeError::Invalid("Turn on \"Control from your iPhone\" first.".into()));
    }
    if !status.listening {
        return Err(BridgeError::Invalid(match status.last_error {
            Some(error) => format!("Bridge is not listening for phones yet: {error}"),
            None => "Bridge is not listening for phones yet. Try again in a moment.".into(),
        }));
    }
    if status.endpoints.is_empty() {
        return Err(BridgeError::Invalid(
            "This Mac has no address a phone on your network can reach. Connect to Wi-Fi or Tailscale and try again.".into(),
        ));
    }
    create_offer_with(core, status.endpoints)
}

/// An offer naming `endpoints` rather than this Mac's own addresses, for a
/// host that knows better ones (and for tests on a loopback listener).
pub fn create_offer_with(core: &BridgeCore, endpoints: Vec<String>) -> Result<PhoneOffer, BridgeError> {
    let host = host_key(core)?;
    let mut id = [0u8; 16];
    OsRng.fill_bytes(&mut id);
    let device_id = format!("ph_{}", URL_SAFE_NO_PAD.encode(id));
    let (ticket, ticket_hash) = new_ticket(&mut OsRng);
    let now = now_ms();
    let expires_at = now + OFFER_TTL_MS as i64;
    registry::insert_offer(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), &device_id, &ticket_hash, expires_at, now)?;
    let offer = PairingOffer {
        v: LINK_VERSION,
        mac_name: crate::cloud_sync::store::device_name(),
        endpoints,
        host_key: host.public_key_text(),
        device_id: device_id.clone(),
        ticket,
        expires_at: expires_at as u64,
        relay: None,
    };
    // Never hand out a code the phone would refuse.
    offer.validate(now as u64).map_err(|error| BridgeError::Invalid(format!("Bridge could not make a pairing code: {error}")))?;
    let link = offer.to_link();
    Ok(PhoneOffer { qr: crate::companion::qr::matrix(&link)?, link, expires_at: rfc3339(expires_at), device_id })
}

/// Withdraw an unredeemed offer: its ticket stops working now, not when it
/// expires. A phone already paired with it stays paired.
pub fn cancel_offer(core: &BridgeCore, device_id: &str) -> Result<PhoneLinkStatus, BridgeError> {
    registry::cancel_offer(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), device_id)?;
    status(core)
}

pub fn rename_device(core: &BridgeCore, device_id: &str, name: &str) -> Result<PhoneLinkStatus, BridgeError> {
    registry::rename(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), device_id, name)?;
    status(core)
}

pub fn revoke_device(core: &BridgeCore, device_id: &str) -> Result<PhoneLinkStatus, BridgeError> {
    registry::revoke(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner), device_id, now_ms())?;
    core.phone_link.changed();
    status(core)
}

/// A new host key, and no paired phones: every phone pairs again.
pub fn reset(core: &BridgeCore) -> Result<PhoneLinkStatus, BridgeError> {
    {
        let mut host = locked(&core.phone_link.host);
        *host = Some(Arc::new(host_key::replace(&crate::acp_agents::data_dir(core))?));
    }
    registry::clear(&core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner))?;
    core.phone_link.changed();
    status(core)
}

pub(crate) fn install_registry(tx: &rusqlite::Transaction<'_>) -> Result<(), BridgeError> {
    registry::install(tx)
}
