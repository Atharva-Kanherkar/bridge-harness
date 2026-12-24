//! Calls to the Cloud API (`cloud/` in this repo). Every call carries the
//! WorkOS access token and this install's device id. No response body, header
//! or token ever reaches an error string or a log.

use super::config::Config;
use crate::cloud_sync::store::Device;
use base64::Engine;
use bridge_protocol::messages::AccountUser;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Read as _;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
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
    /// No answer: offline, a refused connection, a connection that would not open in time.
    Unreachable,
    /// Connected, but no answer in time: the cloud is busy, not out of reach.
    TimedOut,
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
    /// On an `org` owner: what it records of this person's agent work.
    #[serde(default, deserialize_with = "lenient_telemetry")]
    pub telemetry: Option<super::policy::OwnerTelemetry>,
}

/// A `telemetry` this build cannot read is absent, which reads as Off.
fn lenient_telemetry<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<super::policy::OwnerTelemetry>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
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

/// A refusal on a route outside sync's own (or an asset upload): the status,
/// the API's stable error code, optional `Retry-After`, and for `quota_exceeded`,
/// its structured quota numbers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub status: u16,
    pub code: String,
    /// The answer's `Retry-After`, in whole seconds, when it gave one.
    pub retry_after: Option<Duration>,
    /// What a `quota_exceeded` refusal said ran out.
    pub quota: Option<QuotaNumbers>,
}

/// The numbers of a `quota_exceeded` refusal (A12).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct QuotaNumbers {
    pub resource: String,
    pub limit: u64,
    pub used: u64,
}

impl Refusal {
    pub fn new(status: u16, code: impl Into<String>) -> Self {
        Self { status, code: code.into(), retry_after: None, quota: None }
    }

    /// A refusal from its status, `Retry-After` and JSON body. Only a stable
    /// error code and, for a quota, its resource and numbers are kept.
    pub fn from_body(status: u16, retry_after: Option<Duration>, body: Option<serde_json::Value>) -> Self {
        let stable = |text: &str, max: usize| !text.is_empty() && text.len() <= max && text.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'_');
        let code = body
            .as_ref()
            .and_then(|body| body.get("error")?.as_str())
            .filter(|code| stable(code, 64))
            .unwrap_or_default()
            .to_owned();
        let quota = body.as_ref().filter(|_| code == "quota_exceeded").and_then(|body| {
            let resource = body.get("resource")?.as_str().filter(|resource| stable(resource, 32))?.to_owned();
            Some(QuotaNumbers { resource, limit: body.get("limit")?.as_u64()?, used: body.get("used")?.as_u64()? })
        });
        // A proxy may drop or rewrite `Retry-After`; the body's `retry_after_s` says the same.
        let retry_after = retry_after.or_else(|| body.as_ref()?.get("retry_after_s")?.as_u64().map(Duration::from_secs));
        Self { status, code, retry_after, quota }
    }
}

/// Why a request got no answer. A request that connected and then ran out of
/// time is `TimedOut`, so a busy cloud is not worded as an offline Mac.
fn no_answer(error: reqwest::Error) -> CallError {
    if error.is_timeout() && !error.is_connect() {
        CallError::TimedOut
    } else {
        CallError::Unreachable
    }
}

/// `Retry-After` given in seconds; an HTTP date is not read.
fn retry_after(response: &reqwest::blocking::Response) -> Option<Duration> {
    let value = response.headers().get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    value.trim().parse::<u64>().ok().map(Duration::from_secs)
}

pub(crate) struct Client {
    http: reqwest::blocking::Client,
    base: String,
}

impl Client {
    pub fn new(config: &Config) -> Result<Self, CallError> {
        Self::with_timeouts(config, CONNECT_TIMEOUT, HTTP_TIMEOUT)
    }

    /// A client whose requests give up sooner, for a check someone waits on.
    pub fn with_timeouts(config: &Config, connect: Duration, total: Duration) -> Result<Self, CallError> {
        let http = reqwest::blocking::Client::builder()
            .connect_timeout(connect)
            .timeout(total)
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
            .map_err(no_answer)?;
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
        self.json_call_with(method, path, token, device_id, &[], body)
    }

    /// [`Self::json_call`] with extra headers.
    pub fn json_call_with(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
        device_id: &str,
        headers: &[(&str, String)],
        body: Option<&serde_json::Value>,
    ) -> Result<Result<serde_json::Value, Refusal>, CallError> {
        let mut request = self.http.request(method, format!("{}{path}", self.base)).bearer_auth(token).header("x-bridge-device", device_id);
        for (name, value) in headers {
            request = request.header(*name, value.as_str());
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().map_err(no_answer)?;
        let status = response.status().as_u16();
        match status {
            200..=299 => response.json().map(Ok).map_err(|_| CallError::Malformed),
            401 => Err(unauthorized(response)),
            _ => {
                let retry_after = retry_after(&response);
                Ok(Err(Refusal::from_body(status, retry_after, response.json::<serde_json::Value>().ok())))
            }
        }
    }

    /// A GET that names nobody: no token and no device id go with it.
    pub fn public_json(&self, path: &str) -> Result<Result<serde_json::Value, Refusal>, CallError> {
        let response = self.http.get(format!("{}{path}", self.base)).send().map_err(no_answer)?;
        let status = response.status().as_u16();
        if matches!(status, 200..=299) {
            return response.json().map(Ok).map_err(|_| CallError::Malformed);
        }
        let retry_after = retry_after(&response);
        Ok(Err(Refusal::from_body(status, retry_after, response.json().ok())))
    }

    /// A JSON call that keeps the body of a refusal too: its status and
    /// whatever JSON came back. A 401 still ends the call so a session
    /// refreshes its token, as [`Self::json_call`] does.
    pub fn json_answer(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
        device_id: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<(u16, serde_json::Value), CallError> {
        self.json_answer_with(method, path, token, device_id, body, &[])
    }

    /// [`Self::json_answer`] with extra headers, such as the `x-bridge-via`
    /// stamp an agent's approved organization change carries.
    pub fn json_answer_with(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
        device_id: &str,
        body: Option<&serde_json::Value>,
        headers: &[(&str, &str)],
    ) -> Result<(u16, serde_json::Value), CallError> {
        let mut request = self.http.request(method, format!("{}{path}", self.base)).bearer_auth(token).header("x-bridge-device", device_id);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request.send().map_err(no_answer)?;
        let status = response.status().as_u16();
        match status {
            200..=299 => response.json().map(|value| (status, value)).map_err(|_| CallError::Malformed),
            401 => Err(unauthorized(response)),
            _ => Ok((status, response.json().unwrap_or(serde_json::Value::Null))),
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
        collection: &str,
        record_id: &str,
        source_owner_id: &str,
        source_rev: u64,
    ) -> Result<Result<SharedRecordAnswer, Refusal>, CallError> {
        let path = format!("/v1/owners/{}/records:share", path_segment(team_owner_id)?);
        let body = serde_json::json!({
            "collection": collection,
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

// ---------------------------------------------------------------- notes pages (A1) and artifacts (A2)

/// One Yjs update as `/v1/pages/:id/updates:push` takes it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct WireUpdate {
    pub update_id: String,
    /// Standard base64 of the Yjs v1 update.
    pub bytes: String,
    pub hlc: String,
    pub actor: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PagePushAnswer {
    #[serde(default)]
    pub results: Vec<PushedUpdate>,
}

/// Where one pushed update landed: a new seq, or the one it already had.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PushedUpdate {
    pub seq: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PulledUpdate {
    pub seq: u64,
    pub update_id: String,
    pub bytes: String,
    pub hlc: String,
    #[serde(default)]
    pub person_id: Option<String>,
    pub actor: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SnapshotAnswer {
    pub sha256: String,
    pub upto_seq: u64,
    pub last_actor: String,
    #[serde(default)]
    pub last_person_id: Option<String>,
    pub last_hlc: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PagePullAnswer {
    pub compacted: bool,
    #[serde(default)]
    pub has_more: bool,
    #[serde(default)]
    pub updates: Vec<PulledUpdate>,
    #[serde(default)]
    pub snapshot: Option<SnapshotAnswer>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PageHead {
    pub page_id: String,
    pub head_seq: u64,
    /// Requests for the agent still open on the page (A8).
    #[serde(default)]
    pub pending_dispatches: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct ChangesAnswer {
    pub changes: Vec<PageHead>,
    pub feed_seq: u64,
    pub has_more: bool,
    pub latest_feed_seq: u64,
}

/// What `:presign` answered: already there, or where to put the bytes.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PresignAnswer {
    pub status: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

/// A downloaded image.
#[derive(Debug, Clone)]
pub(crate) struct AssetDownload {
    pub mime: String,
    pub bytes: Vec<u8>,
}

impl Client {
    pub fn page_push(&self, token: &str, device_id: &str, page_id: &str, owner_id: &str, updates: &[WireUpdate]) -> Result<PagePushAnswer, CallError> {
        let url = format!("{}/v1/pages/{}/updates:push", self.base, path_segment(page_id)?);
        let body = serde_json::json!({ "owner_id": owner_id, "updates": updates });
        Self::parse(self.send(self.http.post(url).json(&body), token, device_id)?)
    }

    pub fn page_pull(&self, token: &str, device_id: &str, page_id: &str, after: u64) -> Result<PagePullAnswer, CallError> {
        let url = format!("{}/v1/pages/{}/updates?after={after}&limit=200", self.base, path_segment(page_id)?);
        Self::parse(self.send(self.http.get(url), token, device_id)?)
    }

    pub fn page_state(&self, token: &str, device_id: &str, page_id: &str, sha256: &str) -> Result<Vec<u8>, CallError> {
        let url = format!("{}/v1/pages/{}/state/{}", self.base, path_segment(page_id)?, path_segment(sha256)?);
        let response = self.send(self.http.get(url), token, device_id)?;
        response.bytes().map(|bytes| bytes.to_vec()).map_err(|_| CallError::Unreachable)
    }

    pub fn page_changes(&self, token: &str, device_id: &str, owner_id: &str, after: u64) -> Result<ChangesAnswer, CallError> {
        let url = format!("{}/v1/owners/{}/pages/changes?after={after}&limit=200", self.base, path_segment(owner_id)?);
        Self::parse(self.send(self.http.get(url), token, device_id)?)
    }

    pub fn asset_presign(
        &self,
        token: &str,
        device_id: &str,
        page_id: &str,
        sha256: &str,
        mime: &str,
        size: u64,
    ) -> Result<Result<PresignAnswer, Refusal>, CallError> {
        let path = format!("/v1/pages/{}/assets:presign", path_segment(page_id)?);
        let body = serde_json::json!({ "sha256": sha256, "mime": mime, "size_bytes": size });
        match self.json_call(reqwest::Method::POST, &path, token, device_id, Some(&body))? {
            Ok(value) => serde_json::from_value(value).map(Ok).map_err(|_| CallError::Malformed),
            Err(refusal) => Ok(Err(refusal)),
        }
    }

    pub fn asset_commit(&self, token: &str, device_id: &str, page_id: &str, sha256: &str) -> Result<Result<(), Refusal>, CallError> {
        let path = format!("/v1/pages/{}/assets:commit", path_segment(page_id)?);
        let body = serde_json::json!({ "sha256": sha256 });
        match self.json_call(reqwest::Method::POST, &path, token, device_id, Some(&body))? {
            Ok(_) => Ok(Ok(())),
            Err(refusal) => Ok(Err(refusal)),
        }
    }

    /// An image by its full SHA-256 or the 16-hex prefix a page names it by.
    pub fn asset_get(&self, token: &str, device_id: &str, page_id: &str, hash: &str) -> Result<AssetDownload, CallError> {
        let url = format!("{}/v1/pages/{}/assets/{}", self.base, path_segment(page_id)?, path_segment(hash)?);
        let response = self.send(self.http.get(url), token, device_id)?;
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .map(|value| value.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let bytes = response.bytes().map_err(|_| CallError::Unreachable)?.to_vec();
        Ok(AssetDownload { mime, bytes })
    }

    /// An anonymous GET on the pages host (`origin`, which the caller takes
    /// from its configuration): a public link's bundle or image. No token or
    /// device id goes with it. A redirect is a refusal, not followed.
    pub fn pages_get(&self, origin: &str, path: &str) -> Result<AssetDownload, CallError> {
        let response = self.http.get(format!("{origin}{path}")).send().map_err(no_answer)?;
        match response.status().as_u16() {
            200..=299 => {}
            404 => return Err(CallError::NotFound),
            status @ (429 | 500..=599) => return Err(CallError::Server(status)),
            status => return Err(CallError::Rejected(status)),
        }
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .map(|value| value.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let bytes = response.bytes().map_err(|_| CallError::Unreachable)?.to_vec();
        Ok(AssetDownload { mime, bytes })
    }

    /// PUT to a presigned R2 URL. No token: the signature is the credential.
    /// Only `https://*.r2.cloudflarestorage.com` is accepted, so a bad answer
    /// cannot send this Mac's bytes elsewhere.
    pub fn upload_presigned(&self, url: &str, headers: &BTreeMap<String, String>, bytes: Vec<u8>) -> Result<(), CallError> {
        let parsed = reqwest::Url::parse(url).map_err(|_| CallError::Malformed)?;
        let host = parsed.host_str().unwrap_or_default();
        if parsed.scheme() != "https" || !host.ends_with(".r2.cloudflarestorage.com") {
            return Err(CallError::Malformed);
        }
        let mut request = self.http.put(parsed).body(bytes);
        for (name, value) in headers {
            if name.eq_ignore_ascii_case("content-length") {
                continue;
            }
            request = request.header(name.as_str(), value.as_str());
        }
        let response = request.send().map_err(no_answer)?;
        match response.status().as_u16() {
            // 412: an earlier try already put these exact bytes.
            200..=299 | 412 => Ok(()),
            status @ (429 | 500..=599) => Err(CallError::Server(status)),
            status => Err(CallError::Rejected(status)),
        }
    }

    /// A raw body to `path`, with extra headers; refusals carry their code.
    pub fn bytes_call(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
        device_id: &str,
        headers: &[(&str, String)],
        body: Vec<u8>,
    ) -> Result<Result<serde_json::Value, Refusal>, CallError> {
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(token)
            .header("x-bridge-device", device_id)
            .header("content-type", "application/json")
            .body(body);
        for (name, value) in headers {
            request = request.header(*name, value.as_str());
        }
        let response = request.send().map_err(no_answer)?;
        let status = response.status().as_u16();
        match status {
            200..=299 => response.json().map(Ok).map_err(|_| CallError::Malformed),
            401 => Err(unauthorized(response)),
            _ => {
                let retry_after = retry_after(&response);
                Ok(Err(Refusal::from_body(status, retry_after, response.json::<serde_json::Value>().ok())))
            }
        }
    }

    /// A raw GET whose body is returned as bytes (a version bundle, a picture).
    /// A body over `most` bytes is no answer: it is not read further.
    pub fn get_bytes(&self, path: &str, token: &str, device_id: &str, most: usize) -> Result<Vec<u8>, CallError> {
        let response = self.send(self.http.get(format!("{}{path}", self.base)), token, device_id)?;
        let mut bytes = Vec::new();
        response.take(most as u64 + 1).read_to_end(&mut bytes).map_err(|_| CallError::Unreachable)?;
        if bytes.len() > most {
            return Err(CallError::Malformed);
        }
        Ok(bytes)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SharedRecordAnswer {
    pub owner_id: String,
    pub id: String,
}

/// A 401, told apart only by the API's fixed error code. The body is read
/// for that code and dropped.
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
