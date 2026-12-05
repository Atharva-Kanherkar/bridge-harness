//! Factory evidence to and from Bridge Cloud (`cloud/src/evidence-vault.ts`):
//! uploading a scrubbed artifact by its digest, and asking for a short-lived
//! link to one. Both go through the engine's call path, so an expired token
//! is refreshed once and a change of signed-in person stops them. Without a
//! cloud address, an account or a signed-in person, nothing is sent and the
//! artifact stays on this Mac.

use std::sync::Arc;

use bridge_protocol::messages::FactoryEvidence;

use super::client::{CallError, Refusal};
use super::config::Config;
use super::engine::{Auth, PassError, Session};
use super::status::status_with;
use super::worker::AccountAuth;
use crate::runtime::BridgeCore;
use crate::BridgeError;

/// What an upload came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Upload {
    Uploaded,
    /// Bridge Cloud is not in use here; the artifact stays local.
    KeptLocal,
    /// The cloud refused it for good (its stable code, such as `not_found`
    /// or `role_required`). Trying again would not help.
    Refused(String),
}

/// A link to an uploaded artifact, or the cloud's refusal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Link {
    Url { url: String, expires_at: String },
    Refused(Refusal),
}

fn failed(error: PassError) -> BridgeError {
    BridgeError::Invalid(error.message())
}

fn call_failed(error: CallError) -> BridgeError {
    failed(error.into())
}

/// The config to call with, or `None` when Bridge Cloud is not in use.
fn in_use<'c>(core: &BridgeCore, config: Option<&'c Config>, account_available: bool) -> Result<Option<&'c Config>, BridgeError> {
    Ok(config.filter(|_| status_with(core, config, account_available).is_ok_and(|status| status.reason.is_none())))
}

pub fn upload(core: &Arc<BridgeCore>, owner_id: &str, artifact: &FactoryEvidence, bytes: &[u8]) -> Result<Upload, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    upload_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()), owner_id, artifact, bytes)
}

/// Upload `bytes` (the artifact's scrubbed content) to `owner_id`. A device
/// the cloud does not know yet registers once and tries again. An error is
/// worth retrying: offline, the cloud's own failure, a sign-in to renew.
pub(crate) fn upload_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
    owner_id: &str,
    artifact: &FactoryEvidence,
    bytes: &[u8],
) -> Result<Upload, BridgeError> {
    let Some(config) = in_use(core, config, account_available)? else { return Ok(Upload::KeptLocal) };
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    let put = |session: &mut Session<'_>| {
        session.call(|client, token, device| {
            client.put_evidence(token, device, owner_id, &artifact.sha256, artifact.kind.as_str(), &artifact.content_type, bytes)
        })
    };
    let mut answer = put(&mut session);
    if matches!(&answer, Ok(Err(refusal)) if refusal.code == "device_not_registered") {
        session.me().map_err(failed)?;
        answer = put(&mut session);
    }
    match answer {
        Ok(Ok(())) => Ok(Upload::Uploaded),
        Ok(Err(refusal)) => Ok(Upload::Refused(if refusal.code.is_empty() { format!("http_{}", refusal.status) } else { refusal.code })),
        Err(CallError::NotFound) => Ok(Upload::Refused("not_found".into())),
        Err(error) => Err(call_failed(error)),
    }
}

fn same_origin(url: &str, base: &str) -> bool {
    match (reqwest::Url::parse(url), reqwest::Url::parse(base)) {
        (Ok(url), Ok(base)) => url.origin() == base.origin(),
        _ => false,
    }
}

pub(crate) fn link(core: &Arc<BridgeCore>, owner_id: &str, sha256: &str) -> Result<Option<Link>, BridgeError> {
    let account_available = crate::bridge_account::status(core)?.available;
    link_with(core, Config::resolve().as_ref(), account_available, &AccountAuth(core.clone()), owner_id, sha256)
}

/// A link valid for at most 15 minutes. `None` when Bridge Cloud is not in
/// use here.
pub(crate) fn link_with(
    core: &BridgeCore,
    config: Option<&Config>,
    account_available: bool,
    auth: &dyn Auth,
    owner_id: &str,
    sha256: &str,
) -> Result<Option<Link>, BridgeError> {
    let Some(config) = in_use(core, config, account_available)? else { return Ok(None) };
    let mut session = Session::open(core, config, auth).map_err(failed)?;
    match session.call(|client, token, device| client.evidence_link(token, device, owner_id, sha256)) {
        Ok(Ok(body)) => {
            let text = |field: &str| body.get(field).and_then(serde_json::Value::as_str).map(str::to_owned);
            match (text("url"), text("expires_at")) {
                // Only a link to the cloud this install talks to.
                (Some(url), Some(expires_at)) if same_origin(&url, &config.base_url) => Ok(Some(Link::Url { url, expires_at })),
                _ => Err(call_failed(CallError::Malformed)),
            }
        }
        Ok(Err(refusal)) => Ok(Some(Link::Refused(refusal))),
        Err(error) => Err(call_failed(error)),
    }
}
