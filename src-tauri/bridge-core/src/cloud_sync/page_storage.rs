use std::sync::Arc;

use bridge_protocol::messages as wire;
use reqwest::Method;
use serde_json::{json, Value};

use super::comments::{sync_state, CommentCloud, LiveCloud, SyncState};
use super::engine::{PassError, Session};
use crate::artifacts::{ArtifactError, Result};
use crate::notes::publish::SharedState;
use crate::notes::service::NotesService;
use crate::runtime::BridgeCore;
use crate::BridgeError;

fn invalid(message: impl Into<String>) -> ArtifactError {
    ArtifactError::Runtime(BridgeError::Invalid(message.into()))
}

fn page_segment(id: &str) -> Result<&str> {
    if !id.is_empty() && id.len() <= 128 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_') {
        Ok(id)
    } else {
        Err(invalid("That is not a page in Notes."))
    }
}

fn block_id(id: &str) -> Result<&str> {
    if (1..=64).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_') {
        Ok(id)
    } else {
        Err(invalid("That is not a block on this page."))
    }
}

fn scope_name(scope: wire::BlockStorageScope) -> &'static str {
    match scope {
        wire::BlockStorageScope::Personal => "personal",
        wire::BlockStorageScope::Shared => "shared",
    }
}

fn encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn path(page_id: &str, fields: &[(&str, Option<String>)]) -> Result<String> {
    let query: Vec<String> = fields.iter().filter_map(|(name, value)| value.as_ref().map(|value| format!("{name}={}", encode(value)))).collect();
    Ok(format!("/v1/pages/{}/storage?{}", page_segment(page_id)?, query.join("&")))
}

pub(crate) fn refused(status: u16, body: &Value) -> ArtifactError {
    let code = body.get("error").and_then(Value::as_str).unwrap_or_default();
    let number = |field: &str| body.get(field).and_then(Value::as_u64).unwrap_or(0);
    match (status, code) {
        (409, "storage_conflict") => ArtifactError::StorageConflict {
            current_rev: number("current_rev"),
            current_value: body.get("current_value").and_then(Value::as_str).map(str::to_owned),
        },
        (413, "quota_exceeded") => ArtifactError::QuotaExceeded {
            resource: match body.get("resource").and_then(Value::as_str) {
                Some("storage_keys") => wire::ArtifactQuotaResource::StorageKeys,
                Some("storage_bytes") => wire::ArtifactQuotaResource::StorageBytes,
                _ => wire::ArtifactQuotaResource::PersonalBytes,
            },
            limit: number("limit"),
            used: number("used"),
        },
        (403, "storage_write_refused") => ArtifactError::PolicyRefused { reason: code.to_owned() },
        (403, code) if code.starts_with("policy_") => ArtifactError::PolicyRefused { reason: code.to_owned() },
        (404, _) => invalid("This page is not shared with you any more."),
        (400, code) => invalid(format!("Bridge Cloud did not accept that block's state ({code}).")),
        (503, _) => invalid("This Bridge Cloud cannot keep blocks' state yet."),
        (status, code) => invalid(format!("Bridge Cloud refused this (error {status}, {code}).")),
    }
}

fn call(cloud: &mut dyn CommentCloud, method: Method, path: &str, body: Option<&Value>) -> Result<Value> {
    match cloud.call(method, path, body).map_err(super::artifacts::call_error)? {
        (200..=299, value) => Ok(value),
        (status, value) => Err(refused(status, &value)),
    }
}

fn malformed() -> ArtifactError {
    invalid("Bridge Cloud answered with block state this version cannot read.")
}

pub(crate) fn get_with(cloud: &mut dyn CommentCloud, params: &wire::GetArtifactStorageParams) -> Result<wire::ArtifactStorageValue> {
    let path = path(
        &params.page_id,
        &[("block_id", Some(block_id(&params.block_id)?.to_owned())), ("scope", Some(scope_name(params.scope).to_owned())), ("key", Some(params.key.clone()))],
    )?;
    serde_json::from_value(call(cloud, Method::GET, &path, None)?).map_err(|_| malformed())
}

pub(crate) fn set_with(cloud: &mut dyn CommentCloud, params: &wire::SetArtifactStorageParams) -> Result<wire::ArtifactStorageWritten> {
    let path = format!("/v1/pages/{}/storage", page_segment(&params.page_id)?);
    let mut body = json!({"block_id": block_id(&params.block_id)?, "scope": scope_name(params.scope), "key": params.key, "value": params.value});
    if let Some(rev) = params.if_rev {
        body["if_rev"] = json!(rev);
    }
    serde_json::from_value(call(cloud, Method::PUT, &path, Some(&body))?).map_err(|_| malformed())
}

pub(crate) fn delete_with(cloud: &mut dyn CommentCloud, params: &wire::DeleteArtifactStorageParams) -> Result<wire::ArtifactStorageDeleted> {
    let path = path(
        &params.page_id,
        &[
            ("block_id", Some(block_id(&params.block_id)?.to_owned())),
            ("scope", Some(scope_name(params.scope).to_owned())),
            ("key", Some(params.key.clone())),
            ("if_rev", params.if_rev.map(|rev| rev.to_string())),
        ],
    )?;
    serde_json::from_value(call(cloud, Method::DELETE, &path, None)?).map_err(|_| malformed())
}

pub(crate) fn list_with(cloud: &mut dyn CommentCloud, params: &wire::ListArtifactStorageParams) -> Result<wire::ArtifactStorageList> {
    let path = path(
        &params.page_id,
        &[
            ("block_id", Some(block_id(&params.block_id)?.to_owned())),
            ("scope", Some(scope_name(params.scope).to_owned())),
            ("prefix", params.prefix.clone().filter(|prefix| !prefix.is_empty())),
            ("cursor", params.cursor.clone()),
            ("limit", params.limit.map(|limit| limit.to_string())),
        ],
    )?;
    serde_json::from_value(call(cloud, Method::GET, &path, None)?).map_err(|_| malformed())
}

pub(crate) fn snapshot_path(page_id: &str) -> Result<String> {
    Ok(format!("/v1/pages/{}/storage/snapshot", page_segment(page_id)?))
}

pub(crate) fn snapshot_answer(answer: &Value) -> Result<Option<SharedState>> {
    if answer.get("too_large").and_then(Value::as_bool) == Some(true) {
        return Ok(None);
    }
    serde_json::from_value(answer.get("blocks").cloned().unwrap_or_else(|| json!({}))).map(Some).map_err(|_| malformed())
}

fn synced(notes: &NotesService, page_id: &str) -> Result<()> {
    match sync_state(notes, page_id)? {
        SyncState::Synced => Ok(()),
        SyncState::Revoked => Err(invalid("This page is not shared with you any more.")),
        SyncState::NotSynced if local_page(notes, page_id)? => Err(ArtifactError::PageNotSynced),
        SyncState::NotSynced => Ok(()),
    }
}

fn local_page(notes: &NotesService, page_id: &str) -> Result<bool> {
    Ok(notes.with_db(|db| Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM pages WHERE id=?1 AND deleted_at IS NULL)", rusqlite::params![page_id], |row| row.get::<_, bool>(0))?))?)
}

fn with_cloud<T>(core: &Arc<BridgeCore>, page_id: &str, run: impl FnOnce(&mut dyn CommentCloud) -> Result<T>) -> Result<T> {
    synced(&core.notes, page_id)?;
    let config = super::Config::resolve().ok_or(ArtifactError::PageNotSynced)?;
    let auth = super::AccountAuth(core.clone());
    let session = match Session::open(core, &config, &auth) {
        Ok(session) => session,
        Err(PassError::PersonChanged) => return Err(invalid("Sign in to Bridge to use this block.")),
        Err(error) => return Err(invalid(error.message())),
    };
    run(&mut LiveCloud { session })
}

pub(crate) fn get(core: &Arc<BridgeCore>, params: &wire::GetArtifactStorageParams) -> Result<wire::ArtifactStorageValue> {
    with_cloud(core, &params.page_id, |cloud| get_with(cloud, params))
}

pub(crate) fn set(core: &Arc<BridgeCore>, params: &wire::SetArtifactStorageParams) -> Result<wire::ArtifactStorageWritten> {
    with_cloud(core, &params.page_id, |cloud| set_with(cloud, params))
}

pub(crate) fn delete(core: &Arc<BridgeCore>, params: &wire::DeleteArtifactStorageParams) -> Result<wire::ArtifactStorageDeleted> {
    with_cloud(core, &params.page_id, |cloud| delete_with(cloud, params))
}

pub(crate) fn list(core: &Arc<BridgeCore>, params: &wire::ListArtifactStorageParams) -> Result<wire::ArtifactStorageList> {
    with_cloud(core, &params.page_id, |cloud| list_with(cloud, params))
}

#[cfg(test)]
#[path = "page_storage/tests.rs"]
mod tests;
