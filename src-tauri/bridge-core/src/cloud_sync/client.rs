//! Calls to the Cloud API (`cloud/` in this repo). Every call carries the
//! WorkOS access token and this install's device id. No response body, header
//! or token ever reaches an error string or a log.

use super::config::Config;
use crate::cloud_sync::store::Device;
use base64::Engine;
use bridge_protocol::messages::AccountUser;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const PUSH_BATCH: usize = 100;
pub(crate) const PULL_PAGE: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CallError {
    /// 401: the token, its session or this device id is not accepted.
    Unauthorized,
    /// 404 on an owner: not a member any more, or the owner is gone.
    NotFound,
    /// No answer: offline, a timeout, a refused connection.
    Unreachable,
    /// 5xx or 429: the cloud's problem; try again later.
    Server(u16),
    /// Any other 4xx: this build sent something the cloud does not take.
    Rejected(u16),
    /// An answer that is not the contract.
    Malformed,
    /// Not from the cloud: someone else signed in while the call was out, so
    /// it was not retried with their token.
    PersonChanged,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Me {
    pub person: MePerson,
    #[serde(default)]
    pub owners: Vec<Owner>,
    #[serde(default)]
    pub devices: Vec<MeDevice>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct MePerson {
    pub id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Owner {
    pub id: String,
    pub kind: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct MeDevice {
    pub id: String,
    #[serde(default)]
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct WireChange {
    pub collection: String,
    pub id: String,
    pub scope_key: String,
    pub schema_version: u32,
    pub payload: Option<serde_json::Value>,
    pub base_rev: u64,
    pub deleted: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PushResult {
    pub status: String,
    #[serde(default)]
    pub rev: Option<u64>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Page {
    pub records: Vec<WireRecord>,
    pub next_after: u64,
    pub has_more: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct WireRecord {
    pub collection: String,
    pub id: String,
    pub scope_key: String,
    pub schema_version: u32,
    #[serde(default)]
    pub payload: serde_json::Value,
    pub rev: u64,
    pub seq: u64,
    pub deleted: bool,
}

#[derive(Deserialize)]
struct PushAnswer {
    results: Vec<PushResult>,
}

pub(crate) struct Client {
    http: reqwest::blocking::Client,
    base: String,
}

impl Client {
    pub fn new(config: &Config) -> Result<Self, CallError> {
        let http = reqwest::blocking::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| CallError::Unreachable)?;
        Ok(Self { http, base: config.base_url.clone() })
    }

    fn send(&self, request: reqwest::blocking::RequestBuilder, token: &str, device_id: &str) -> Result<reqwest::blocking::Response, CallError> {
        let response = request
            .bearer_auth(token)
            .header("x-bridge-device", device_id)
            .send()
            .map_err(|_| CallError::Unreachable)?;
        let status = response.status().as_u16();
        match status {
            200..=299 => Ok(response),
            401 => Err(CallError::Unauthorized),
            404 => Err(CallError::NotFound),
            429 | 500..=599 => Err(CallError::Server(status)),
            _ => Err(CallError::Rejected(status)),
        }
    }

    fn parse<T: serde::de::DeserializeOwned>(response: reqwest::blocking::Response) -> Result<T, CallError> {
        response.json().map_err(|_| CallError::Malformed)
    }

    /// Who the token belongs to, their owners and their devices. Display
    /// hints ride along so the cloud can show a name; they decide nothing.
    pub fn me(&self, token: &str, device_id: &str, person: &AccountUser) -> Result<Me, CallError> {
        let mut request = self.http.get(format!("{}/v1/me", self.base));
        if let Some(hints) = profile_hints(person) {
            request = request.header("x-bridge-profile", hints);
        }
        Self::parse(self.send(request, token, device_id)?)
    }

    /// Register this install as a device. It registers only itself: the id in
    /// the body is the one in the header.
    pub fn register_device(&self, token: &str, device: &Device) -> Result<(), CallError> {
        let body = serde_json::json!({ "id": device.id, "name": device.name, "platform": platform() });
        self.send(self.http.post(format!("{}/v1/devices", self.base)).json(&body), token, &device.id).map(drop)
    }

    pub fn push(&self, token: &str, device_id: &str, owner_id: &str, changes: &[WireChange]) -> Result<Vec<PushResult>, CallError> {
        let body = serde_json::json!({ "device_id": device_id, "changes": changes });
        let url = format!("{}/v1/owners/{}/records:push", self.base, path_segment(owner_id)?);
        let answer: PushAnswer = Self::parse(self.send(self.http.post(url).json(&body), token, device_id)?)?;
        if answer.results.len() == changes.len() {
            Ok(answer.results)
        } else {
            Err(CallError::Malformed)
        }
    }

    pub fn pull(&self, token: &str, device_id: &str, owner_id: &str, after: u64) -> Result<Page, CallError> {
        let url = format!("{}/v1/owners/{}/records?after={after}&limit={PULL_PAGE}", self.base, path_segment(owner_id)?);
        Self::parse(self.send(self.http.get(url), token, device_id)?)
    }
}

/// An owner id from the cloud goes into a path only if it is plainly an id.
fn path_segment(id: &str) -> Result<&str, CallError> {
    let plain = !id.is_empty() && id.len() <= 128 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    if plain {
        Ok(id)
    } else {
        Err(CallError::Malformed)
    }
}

pub(crate) fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "linux" => "linux",
        "windows" => "windows",
        _ => "other",
    }
}

fn printable(value: &str, max: usize) -> bool {
    !value.is_empty() && value.chars().count() <= max && !value.chars().any(char::is_control)
}

/// `X-Bridge-Profile`: base64url JSON of the fields the cloud would accept.
/// One it would refuse is left out rather than failing `/me`.
fn profile_hints(person: &AccountUser) -> Option<String> {
    let mut hints = serde_json::Map::new();
    if printable(&person.email, 320) && person.email.contains('@') {
        hints.insert("email".into(), person.email.clone().into());
    }
    if printable(&person.name, 200) {
        hints.insert("name".into(), person.name.clone().into());
    }
    if let Some(avatar) = person.avatar_url.as_deref().filter(|url| printable(url, 2048) && url.starts_with("https://")) {
        hints.insert("avatar_url".into(), avatar.into());
    }
    (!hints.is_empty()).then(|| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::Value::Object(hints).to_string()))
}
