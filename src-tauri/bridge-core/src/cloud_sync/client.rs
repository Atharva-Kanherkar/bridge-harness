use super::config::Config;
use crate::cloud_sync::store::Device;
use base64::Engine;
use bridge_protocol::messages::AccountUser;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
pub(crate) const PUSH_BATCH: usize = 100;
pub(crate) const PULL_PAGE: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CallError {
    Unauthorized,
    DeviceRevoked,
    NotFound,
    Unreachable,
    TimedOut,
    Server(u16),
    Rejected(u16),
    Malformed,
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
    #[serde(default)]
    pub policy: Option<super::policy::OrgPolicy>,
    #[serde(default, deserialize_with = "lenient_telemetry")]
    pub telemetry: Option<super::policy::OwnerTelemetry>,
}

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
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Deserialize)]
struct PushAnswer {
    results: Vec<PushResult>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub status: u16,
    pub code: String,
    pub retry_after: Option<Duration>,
    pub quota: Option<QuotaNumbers>,
}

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
        let retry_after = retry_after.or_else(|| body.as_ref()?.get("retry_after_s")?.as_u64().map(Duration::from_secs));
        Self { status, code, retry_after, quota }
    }
}

fn no_answer(error: reqwest::Error) -> CallError {
    if error.is_timeout() && !error.is_connect() {
        CallError::TimedOut
    } else {
        CallError::Unreachable
    }
}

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

    pub fn json_answer(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
        device_id: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<(u16, serde_json::Value), CallError> {
        let mut request = self.http.request(method, format!("{}{path}", self.base)).bearer_auth(token).header("x-bridge-device", device_id);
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

    pub fn me(&self, token: &str, device_id: &str, person: &AccountUser) -> Result<Me, CallError> {
        let mut request = self.http.get(format!("{}/v1/me", self.base));
        if let Some(hints) = profile_hints(person) {
            request = request.header("x-bridge-profile", hints);
        }
        Self::parse(self.send(request, token, device_id)?)
    }

    pub fn register_device(&self, token: &str, device: &Device) -> Result<(), CallError> {
        let body = serde_json::json!({ "id": device.id, "name": device.name, "platform": platform() });
        self.send(self.http.post(format!("{}/v1/devices", self.base)).json(&body), token, &device.id).map(drop)
    }

    pub fn list_devices(&self, token: &str, device_id: &str) -> Result<Vec<CloudDevice>, CallError> {
        let answer: DevicesAnswer = Self::parse(self.send(self.http.get(format!("{}/v1/devices", self.base)), token, device_id)?)?;
        Ok(answer.devices)
    }

    pub fn revoke_device(&self, token: &str, device_id: &str, revoke: &str) -> Result<(), CallError> {
        let url = format!("{}/v1/devices/{}", self.base, path_segment(revoke)?);
        self.send(self.http.delete(url), token, device_id).map(drop)
    }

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

    pub fn leave_owner(&self, token: &str, device_id: &str, owner_id: &str) -> Result<Result<(), Refusal>, CallError> {
        let path = format!("/v1/owners/{}/leave", path_segment(owner_id)?);
        match self.json_call(reqwest::Method::POST, &path, token, device_id, None)? {
            Ok(_) => Ok(Ok(())),
            Err(refusal) => Ok(Err(refusal)),
        }
    }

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

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct WireUpdate {
    pub update_id: String,
    pub bytes: String,
    pub hlc: String,
    pub actor: String,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PagePushAnswer {
    #[serde(default)]
    pub results: Vec<PushedUpdate>,
}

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

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct PresignAnswer {
    pub status: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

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

    /// Only `https://*.r2.cloudflarestorage.com` is accepted, so a bad answer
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
            200..=299 | 412 => Ok(()),
            status @ (429 | 500..=599) => Err(CallError::Server(status)),
            status => Err(CallError::Rejected(status)),
        }
    }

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

    pub fn get_bytes(&self, path: &str, token: &str, device_id: &str) -> Result<Vec<u8>, CallError> {
        let response = self.send(self.http.get(format!("{}{path}", self.base)), token, device_id)?;
        response.bytes().map(|bytes| bytes.to_vec()).map_err(|_| CallError::Unreachable)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct SharedRecordAnswer {
    pub owner_id: String,
    pub id: String,
}

fn unauthorized(response: reqwest::blocking::Response) -> CallError {
    let code = response.json::<serde_json::Value>().ok().and_then(|body| body.get("error")?.as_str().map(str::to_owned));
    if code.as_deref() == Some("device_revoked") {
        CallError::DeviceRevoked
    } else {
        CallError::Unauthorized
    }
}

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

const MAX_PROFILE_HEADER: usize = 4096;

fn printable(value: &str, max: usize) -> bool {
    let units = value.encode_utf16().count();
    units > 0 && units <= max && !value.chars().any(char::is_control)
}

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
