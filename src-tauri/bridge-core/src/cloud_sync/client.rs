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
/// An evidence upload carries up to 25 MiB.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(300);
pub(crate) const PUSH_BATCH: usize = 100;
pub(crate) const PULL_PAGE: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CallError {
    /// 401: the token, its session or this device id is not accepted.
    Unauthorized,
    /// 401 `device_revoked`: this person's device, or the session it held,
    /// was revoked (from another device, or by their company).
    DeviceRevoked,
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
    /// The Bridge organization that manages this person, if one does.
    #[serde(default)]
    pub managed_org_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Owner {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub org_id: Option<String>,
    #[serde(default)]
    pub parent_owner_id: Option<String>,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub workos_organization_id: Option<String>,
    /// On an `org` owner: the organization's policy.
    #[serde(default)]
    pub policy: Option<super::policy::OrgPolicy>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct MeDevice {
    pub id: String,
    #[serde(default)]
    pub revoked_at: Option<String>,
}

/// One of the person's devices as `GET /v1/devices` lists it.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct CloudDevice {
    pub id: String,
    pub name: String,
    pub platform: String,
    #[serde(default)]
    pub last_seen_at: Option<String>,
    #[serde(default)]
    pub revoked_at: Option<String>,
}

#[derive(Deserialize)]
struct DevicesAnswer {
    devices: Vec<CloudDevice>,
}

#[derive(Deserialize)]
struct DeletedAnswer {
    deleted: bool,
    owner_id: String,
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
    /// Set by an organization: nothing below it may override it.
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Deserialize)]
struct PushAnswer {
    results: Vec<PushResult>,
}

/// A refusal on a route outside sync's own (the paired-phone routes): the
/// status and the API's stable error code, never its detail or a body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub status: u16,
    pub code: String,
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
            401 => Err(unauthorized(response)),
            404 => Err(CallError::NotFound),
            429 | 500..=599 => Err(CallError::Server(status)),
            _ => Err(CallError::Rejected(status)),
        }
    }

    /// A JSON call to `path` (which starts with `/v1/`). 401 is
    /// `Unauthorized`, so the session refreshes the token once as for any
    /// other call; any other refusal comes back as a [`Refusal`] for the
    /// caller to word.
    pub fn json_call(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
        device_id: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<Result<serde_json::Value, Refusal>, CallError> {
        let mut request = self.http.request(method, format!("{}{path}", self.base)).bearer_auth(token).header("x-bridge-device", device_id);
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().map_err(|_| CallError::Unreachable)?;
        let status = response.status().as_u16();
        match status {
            200..=299 => response.json().map(Ok).map_err(|_| CallError::Malformed),
            401 => Err(unauthorized(response)),
            _ => Ok(Err(refusal(status, response))),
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

    /// The person's devices, revoked ones included.
    pub fn list_devices(&self, token: &str, device_id: &str) -> Result<Vec<CloudDevice>, CallError> {
        let answer: DevicesAnswer = Self::parse(self.send(self.http.get(format!("{}/v1/devices", self.base)), token, device_id)?)?;
        Ok(answer.devices)
    }

    /// Revoke one of the person's devices. `NotFound` when it is not theirs;
    /// an already revoked one answers as a success.
    pub fn revoke_device(&self, token: &str, device_id: &str, revoke: &str) -> Result<(), CallError> {
        let url = format!("{}/v1/devices/{}", self.base, path_segment(revoke)?);
        self.send(self.http.delete(url), token, device_id).map(drop)
    }

    /// Delete everything the cloud holds under one owner, and the owner. The
    /// cloud takes it only for the person's own owner, from a registered
    /// device.
    pub fn delete_owner(&self, token: &str, device_id: &str, owner_id: &str) -> Result<(), CallError> {
        let url = format!("{}/v1/owners/{}", self.base, path_segment(owner_id)?);
        let answer: DeletedAnswer = Self::parse(self.send(self.http.delete(url), token, device_id)?)?;
        if answer.deleted && answer.owner_id == owner_id {
            Ok(())
        } else {
            Err(CallError::Malformed)
        }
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

    /// Upload one scrubbed Factory artifact by its SHA-256. A 4xx comes back
    /// as a [`Refusal`]; 429 and 5xx as `Server`, to try again later.
    #[allow(clippy::too_many_arguments)] // One request's headers.
    pub fn put_evidence(
        &self,
        token: &str,
        device_id: &str,
        owner_id: &str,
        sha256: &str,
        kind: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> Result<Result<(), Refusal>, CallError> {
        let url = format!("{}/v1/owners/{}/evidence/{}", self.base, path_segment(owner_id)?, digest_segment(sha256)?);
        let response = self
            .http
            .put(url)
            .timeout(UPLOAD_TIMEOUT)
            .bearer_auth(token)
            .header("x-bridge-device", device_id)
            .header("content-type", content_type)
            .header("x-bridge-evidence-kind", kind)
            .body(bytes.to_vec())
            .send()
            .map_err(|_| CallError::Unreachable)?;
        let status = response.status().as_u16();
        match status {
            200..=299 => Ok(Ok(())),
            401 => Err(unauthorized(response)),
            429 | 500..=599 => Err(CallError::Server(status)),
            _ => Ok(Err(refusal(status, response))),
        }
    }

    /// A short-lived link to an uploaded artifact: `{url, expires_at}`.
    pub fn evidence_link(&self, token: &str, device_id: &str, owner_id: &str, sha256: &str) -> Result<Result<serde_json::Value, Refusal>, CallError> {
        let path = format!("/v1/owners/{}/evidence/{}/link", path_segment(owner_id)?, digest_segment(sha256)?);
        self.json_call(reqwest::Method::POST, &path, token, device_id, None)
    }

    /// Sync a Factory owner's run summaries and decision cards; the answer
    /// carries cards answered, snoozed or escalated in the cloud.
    pub fn factory_sync(&self, token: &str, device_id: &str, owner_id: &str, body: &serde_json::Value) -> Result<Result<serde_json::Value, Refusal>, CallError> {
        let path = format!("/v1/owners/{}/factory/sync", path_segment(owner_id)?);
        self.json_call(reqwest::Method::POST, &path, token, device_id, Some(body))
    }

    /// Leave an organization or team owner. Returns `Ok(Err(Refusal))` for
    /// 4xx refusals like `last_org_owner` or `not_leavable`.
    pub fn leave_owner(&self, token: &str, device_id: &str, owner_id: &str) -> Result<Result<(), Refusal>, CallError> {
        let path = format!("/v1/owners/{}/leave", path_segment(owner_id)?);
        match self.json_call(reqwest::Method::POST, &path, token, device_id, None)? {
            Ok(_) => Ok(Ok(())),
            Err(refusal) => Ok(Err(refusal)),
        }
    }

    /// Share one personal record to a team owner. Returns the new shared record
    /// metadata or a structured `Refusal` (e.g. `approval_required`).
    pub fn share_record(
        &self,
        token: &str,
        device_id: &str,
        team_owner_id: &str,
        record_id: &str,
        source_owner_id: &str,
        source_rev: u64,
    ) -> Result<Result<SharedRecordAnswer, Refusal>, CallError> {
        let path = format!("/v1/owners/{}/records:share", path_segment(team_owner_id)?);
        let body = serde_json::json!({
            "collection": super::taste_rules::NAME,
            "record_id": record_id,
            "source_owner_id": source_owner_id,
            "source_rev": source_rev,
        });
        match self.json_call(reqwest::Method::POST, &path, token, device_id, Some(&body))? {
            Ok(value) => {
                let record = value.get("record").cloned().ok_or(CallError::Malformed)?;
                serde_json::from_value(record).map(Ok).map_err(|_| CallError::Malformed)
            }
            Err(refusal) => Ok(Err(refusal)),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SharedRecordAnswer {
    pub owner_id: String,
    pub id: String,
}

/// A 401, told apart only by the API's fixed error code. The body is read
/// for that code and dropped.
/// A refusal's status and stable code, never its detail.
fn refusal(status: u16, response: reqwest::blocking::Response) -> Refusal {
    let code = response
        .json::<serde_json::Value>()
        .ok()
        .and_then(|body| body.get("error")?.as_str().map(str::to_owned))
        .filter(|code| code.len() <= 64 && code.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'_'))
        .unwrap_or_default();
    Refusal { status, code }
}

/// A SHA-256 goes into a path only as 64 lowercase hex digits.
fn digest_segment(sha256: &str) -> Result<&str, CallError> {
    if sha256.len() == 64 && sha256.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(sha256)
    } else {
        Err(CallError::Rejected(400))
    }
}

fn unauthorized(response: reqwest::blocking::Response) -> CallError {
    let code = response.json::<serde_json::Value>().ok().and_then(|body| body.get("error")?.as_str().map(str::to_owned));
    if code.as_deref() == Some("device_revoked") {
        CallError::DeviceRevoked
    } else {
        CallError::Unauthorized
    }
}

/// An owner or device id goes into a path only if it is plainly an id.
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

/// The cloud refuses an `X-Bridge-Profile` header longer than this.
const MAX_PROFILE_HEADER: usize = 4096;

/// What the cloud accepts in a field: printable, and at most `max` UTF-16
/// units, since it measures with JavaScript's `.length` (an emoji is two).
fn printable(value: &str, max: usize) -> bool {
    let units = value.encode_utf16().count();
    units > 0 && units <= max && !value.chars().any(char::is_control)
}

/// `X-Bridge-Profile`: base64url JSON of the fields the cloud would accept.
/// A field it would refuse is left out, and if the whole header would be too
/// long the avatar goes first, then the name, then the email: display hints
/// must never make `/me` fail.
pub(crate) fn profile_hints(person: &AccountUser) -> Option<String> {
    let mut fields: Vec<(&str, &str)> = Vec::new();
    if printable(&person.email, 320) && person.email.contains('@') {
        fields.push(("email", &person.email));
    }
    if printable(&person.name, 200) {
        fields.push(("name", &person.name));
    }
    if let Some(avatar) = person.avatar_url.as_deref().filter(|url| printable(url, 2048) && url.starts_with("https://")) {
        fields.push(("avatar_url", avatar));
    }
    while !fields.is_empty() {
        let hints: serde_json::Map<String, serde_json::Value> =
            fields.iter().map(|(key, value)| ((*key).to_owned(), (*value).into())).collect();
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::Value::Object(hints).to_string());
        if header.len() <= MAX_PROFILE_HEADER {
            return Some(header);
        }
        fields.pop();
    }
    None
}
