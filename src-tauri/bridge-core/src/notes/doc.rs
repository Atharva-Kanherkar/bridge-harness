//! One page as a `yrs` document, and its change log in `notes.db`.
//!
//! `Y.Text("body")` holds Your words as Bridge Markdown; `Y.Map("props")`
//! holds the page's properties. Every write returns the Yjs update it made,
//! which the service appends to `page_updates` beside the index row. A doc is
//! rebuilt by replaying that log from the newest snapshot at or before the
//! wanted sequence.
//!
//! A page is two documents. The shared one is what another install or another
//! person receives. The local one holds what only this install can resolve:
//! the project and the chats a page is linked to ([`LOCAL_KEYS`]). Both are
//! logged in `page_updates`, told apart by [`Scope`], and only shared rows
//! ever leave the device.
//!
//! A person's save carries the full text and the `seq` the editor started
//! from. [`merge_save`] replays the page to that `seq`, applies the text
//! difference there as a fresh client, and returns that update; applied to the
//! current doc it merges with whatever an agent wrote in the meantime instead
//! of overwriting it. Every doc instance gets a random client id, so the
//! rebuilt base and the live doc never share one.
//!
//! Database records are one map entry per property, per view and per value, so
//! edits to different entries merge. A property's options live inside that
//! property's entry: two people changing the same property at once are
//! last-writer-wins, and the later update is the one a replay ends with.

use std::ops::Range;
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use similar::{DiffTag, TextDiff};
use yrs::updates::decoder::Decode;
use yrs::{Any, Doc, GetString, In, Map, Out, ReadTxn, StateVector, Text, Transact, TransactionMut, Update};

use crate::BridgeError;

pub const BODY: &str = "body";
pub const PROPS: &str = "props";
/// Database pages: one map entry per property, per view, and the scope.
pub const DATABASE: &str = "database";
pub const SCHEMA: &str = "schema";
pub const VIEWS: &str = "views";
/// A value a person cleared in Bridge, held until a projection has removed the
/// stale line from the row's file. Keyed by property id.
pub const CLEARED: &str = "cleared";
/// Old property names a rename or a delete retired, mapping the name to the
/// property id. Files still carrying the old line drop it on their next write.
pub const RETIRED: &str = "retired";
/// Row pages: one map entry per property id, holding its JSON value.
pub const VALUES: &str = "values";
/// The one entry of `Y.Map("database")`.
pub const SCOPE: &str = "scope";
/// The one map of the local document.
pub const LOCAL: &str = "local";
/// Properties that name things only this install has. They are written to the
/// local document and never to the shared one.
pub const LOCAL_KEYS: [&str; 2] = [key::WORKSPACE, key::SESSIONS];
/// Updates between snapshots of one page.
pub const SNAPSHOT_EVERY: i64 = 500;
/// A replay that reads more than this many bytes of updates is checked for a
/// snapshot that would make the next one cheaper.
pub const HEAVY_REPLAY_BYTES: usize = 128 * 1024;

/// Which of a page's two documents a logged change belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// Part of the page everyone with the page sees.
    Shared,
    /// This install's own links. Never exported.
    Local,
}

impl Scope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Local => "local",
        }
    }

    pub fn parse(raw: &str) -> Self {
        if raw == "local" {
            Self::Local
        } else {
            Self::Shared
        }
    }
}

/// A change's identity on every install: a hash of its bytes. The same change
/// delivered twice has the same id, and applying it twice changes nothing.
pub fn update_id(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().take(16).map(|byte| format!("{byte:02x}")).collect()
}

/// A page's properties as the doc holds them. Everything the index needs to
/// rebuild a page lives here, so `pages` can be reconstructed from the log.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Props {
    pub space_id: Option<String>,
    pub title: Option<String>,
    pub kind: Option<String>,
    pub tags: Vec<String>,
    pub workspace_id: Option<String>,
    pub state: Option<String>,
    pub parent_id: Option<String>,
    pub source_id: Option<String>,
    pub session_ids: Vec<String>,
    pub source_excerpt: Option<String>,
    pub created_by: Option<String>,
    pub created_at: Option<String>,
    pub deleted_at: Option<String>,
}

/// Property keys, as stored in `Y.Map("props")`. List values are JSON arrays.
pub mod key {
    pub const SPACE: &str = "spaceId";
    pub const TITLE: &str = "title";
    pub const KIND: &str = "kind";
    pub const TAGS: &str = "tags";
    pub const WORKSPACE: &str = "workspaceId";
    pub const STATE: &str = "state";
    pub const PARENT: &str = "parentId";
    pub const SOURCE: &str = "sourceId";
    pub const SESSIONS: &str = "sessionIds";
    pub const EXCERPT: &str = "sourceExcerpt";
    pub const CREATED_BY: &str = "createdBy";
    pub const CREATED_AT: &str = "createdAt";
    pub const DELETED_AT: &str = "deletedAt";
}

/// A change to properties: each key set to a value, or cleared with `None`.
#[derive(Debug, Clone, Default)]
pub struct PropsPatch(pub Vec<(&'static str, Option<String>)>);

impl PropsPatch {
    pub fn set(mut self, key: &'static str, value: impl Into<String>) -> Self {
        self.0.push((key, Some(value.into())));
        self
    }
    pub fn clear(mut self, key: &'static str) -> Self {
        self.0.push((key, None));
        self
    }
    pub fn maybe(mut self, key: &'static str, value: Option<String>) -> Self {
        self.0.push((key, value));
        self
    }
    /// A list value; an empty list clears the key.
    pub fn list(self, key: &'static str, values: &[String]) -> Self {
        let encoded = (!values.is_empty()).then(|| serde_json::to_string(values).unwrap_or_else(|_| "[]".into()));
        self.maybe(key, encoded)
    }

    /// The patch as its shared part and its local part.
    fn split(&self) -> (Self, Self) {
        let (local, shared) = self.0.iter().cloned().partition(|(name, _)| LOCAL_KEYS.contains(name));
        (Self(shared), Self(local))
    }
}

/// A property's type. The wire and file spelling is camelCase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PropertyType {
    Text,
    Number,
    Select,
    MultiSelect,
    Date,
    Checkbox,
    Url,
    Relation,
    Status,
}

impl PropertyType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Number => "number",
            Self::Select => "select",
            Self::MultiSelect => "multiSelect",
            Self::Date => "date",
            Self::Checkbox => "checkbox",
            Self::Url => "url",
            Self::Relation => "relation",
            Self::Status => "status",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        [
            Self::Text,
            Self::Number,
            Self::Select,
            Self::MultiSelect,
            Self::Date,
            Self::Checkbox,
            Self::Url,
            Self::Relation,
            Self::Status,
        ]
        .into_iter()
        .find(|kind| kind.as_str() == raw.trim())
    }

    /// `select`, `multiSelect` and `status` hold options.
    pub fn options(self) -> bool {
        matches!(self, Self::Select | Self::MultiSelect | Self::Status)
    }
}

/// One choice of a `select`, `multiSelect` or `status` property. Ids are
/// UUIDv7, so renaming an option touches no value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionDef {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// `status` only: `todo`, `inProgress` or `done`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

/// A `relation` property points at another database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationDef {
    pub database_id: String,
}

/// One column of a database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PropertyDef {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: PropertyType,
    pub order: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<OptionDef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relation: Option<RelationDef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_format: Option<String>,
}

impl PropertyDef {
    pub fn option(&self, id: &str) -> Option<&OptionDef> {
        self.options.iter().find(|option| option.id == id)
    }

    pub fn option_by_name(&self, name: &str) -> Option<&OptionDef> {
        let name = name.trim().to_lowercase();
        self.options.iter().find(|option| option.name.to_lowercase() == name)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ViewType {
    Table,
    Board,
    Calendar,
    List,
}

impl ViewType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Table => "table",
            Self::Board => "board",
            Self::Calendar => "calendar",
            Self::List => "list",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        [Self::Table, Self::Board, Self::Calendar, Self::List].into_iter().find(|kind| kind.as_str() == raw.trim())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortDef {
    pub property: String,
    /// `asc` or `desc`.
    pub direction: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupByDef {
    pub property: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_bucket: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewPropertyDef {
    pub id: String,
    pub visible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<i64>,
}

/// One saved view: how a database is shown, not what it holds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewDef {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: ViewType,
    pub order: i64,
    /// Stored and validated only as JSON here; the grammar is #888's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sorts: Vec<SortDef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_by: Option<GroupByDef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_property: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub properties: Vec<ViewPropertyDef>,
}

/// A change to a page's record maps: each entry set to a JSON string, or
/// removed with `None`. `scope` is `Some(None)` to clear it.
#[derive(Debug, Clone, Default)]
pub struct RecordsPatch {
    pub scope: Option<Option<String>>,
    pub schema: Vec<(String, Option<String>)>,
    pub views: Vec<(String, Option<String>)>,
    pub values: Vec<(String, Option<String>)>,
    /// Retired property names, keyed by the name, holding the property id.
    pub retired: Vec<(String, Option<String>)>,
    /// A cleared cell's property id, holding the value that was cleared.
    pub cleared: Vec<(String, Option<String>)>,
}

impl RecordsPatch {
    pub fn scope(mut self, scope: &str) -> Self {
        self.scope = Some(Some(scope.to_owned()));
        self
    }

    pub fn put_schema(mut self, id: &str, def: &PropertyDef) -> Self {
        self.schema.push((id.to_owned(), Some(json_string(def))));
        self
    }

    pub fn remove_schema(mut self, id: &str) -> Self {
        self.schema.push((id.to_owned(), None));
        self
    }

    pub fn put_view(mut self, id: &str, view: &ViewDef) -> Self {
        self.views.push((id.to_owned(), Some(json_string(view))));
        self
    }

    pub fn remove_view(mut self, id: &str) -> Self {
        self.views.push((id.to_owned(), None));
        self
    }

    /// Remember an old property name so files stop writing it.
    pub fn retire(mut self, name: &str, prop: &str) -> Self {
        self.retired.push((name.to_owned(), Some(json_string(&prop))));
        self
    }

    /// Forget a retired name once no schema uses it and no file should.
    pub fn restore_name(mut self, name: &str) -> Self {
        self.retired.push((name.to_owned(), None));
        self
    }

    /// Hold the value a clear removed, so a stale file line goes even when the
    /// write that cleared it could not project.
    pub fn clear_value(mut self, id: &str, value: &serde_json::Value) -> Self {
        self.cleared.push((id.to_owned(), Some(json_string(value))));
        self
    }

    /// Drop the hold: the cell has a value again.
    pub fn settle_value(mut self, id: &str) -> Self {
        self.cleared.push((id.to_owned(), None));
        self
    }

    /// Set (`Some`) or clear (`None`) one property's value.
    pub fn put_value(mut self, id: &str, value: Option<&serde_json::Value>) -> Self {
        self.values.push((id.to_owned(), value.map(json_string)));
        self
    }

    pub fn is_empty(&self) -> bool {
        self.scope.is_none() && self.schema.is_empty() && self.views.is_empty() && self.values.is_empty() && self.retired.is_empty() && self.cleared.is_empty()
    }
}

/// The byte index of a UTF-16 offset into `text`, or `None` past its end.
/// An offset inside a surrogate pair rounds down to the character's start.
pub(crate) fn byte_of_utf16(text: &str, utf16: usize) -> Option<usize> {
    let mut units = 0usize;
    for (byte, ch) in text.char_indices() {
        if units >= utf16 {
            return Some(byte);
        }
        units += ch.len_utf16();
        if units > utf16 {
            return Some(byte);
        }
    }
    (units >= utf16).then_some(text.len())
}

/// The UTF-16 offset of a byte index into `text`, clamped to its end.
pub(crate) fn utf16_of_byte(text: &str, byte: usize) -> usize {
    let end = byte.min(text.len());
    let end = (0..=end).rev().find(|&index| text.is_char_boundary(index)).unwrap_or(0);
    text[..end].encode_utf16().count()
}

fn json_string(value: &impl Serialize) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".into())
}

pub struct PageDoc {
    doc: Doc,
    /// This install's links for the page. See [`LOCAL_KEYS`].
    local: Doc,
    /// The local change made since the last [`PageDoc::take_local`], for the
    /// write path to log beside the shared one.
    pending_local: std::sync::Mutex<Option<Vec<u8>>>,
}

fn yrs_error(error: impl std::fmt::Display) -> BridgeError {
    BridgeError::Invalid(format!("page document: {error}"))
}

impl Default for PageDoc {
    fn default() -> Self {
        Self { doc: Doc::new(), local: Doc::new(), pending_local: std::sync::Mutex::new(None) }
    }
}

impl PageDoc {
    pub fn new() -> Self {
        Self::default()
    }

    /// Rebuild from an optional snapshot and the updates that follow it.
    pub fn load<'a>(snapshot: Option<&[u8]>, updates: impl IntoIterator<Item = &'a [u8]>) -> Result<Self, BridgeError> {
        let page = Self::new();
        if let Some(state) = snapshot {
            page.apply(state)?;
        }
        for update in updates {
            page.apply(update)?;
        }
        Ok(page)
    }

    /// Apply a change to the shared document.
    pub fn apply(&self, update: &[u8]) -> Result<(), BridgeError> {
        self.apply_scoped(Scope::Shared, update)
    }

    /// Apply a logged change to the document its row names.
    pub fn apply_scoped(&self, scope: Scope, update: &[u8]) -> Result<(), BridgeError> {
        let update = Update::decode_v1(update).map_err(yrs_error)?;
        let target = match scope {
            Scope::Shared => &self.doc,
            Scope::Local => &self.local,
        };
        target.transact_mut().apply_update(update).map_err(yrs_error)
    }

    /// The local change made by the edits since the last call, if any.
    pub fn take_local(&self) -> Option<Vec<u8>> {
        self.pending_local.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take()
    }

    /// Change local properties and hold the update for [`Self::take_local`].
    fn change_local(&self, patch: &PropsPatch) -> Result<(), BridgeError> {
        if patch.0.is_empty() {
            return Ok(());
        }
        let map = self.local.get_or_insert_map(LOCAL);
        let bytes = {
            let mut txn = self.local.transact_mut();
            apply_props(&mut txn, &map, patch);
            txn.encode_update_v1()
        };
        let Some(bytes) = self.some_update(bytes)? else { return Ok(()) };
        let mut pending = self.pending_local.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        *pending = Some(match pending.take() {
            Some(earlier) => yrs::merge_updates_v1([earlier.as_slice(), bytes.as_slice()]).map_err(yrs_error)?,
            None => bytes,
        });
        Ok(())
    }

    /// Project and chat links an older build wrote to the shared document:
    /// the raw `workspaceId` and `sessionIds` values still there.
    pub fn legacy_local(&self) -> Vec<(&'static str, String)> {
        let map = self.doc.get_or_insert_map(PROPS);
        let txn = self.doc.transact();
        LOCAL_KEYS
            .into_iter()
            .filter_map(|name| match map.get(&txn, name) {
                Some(Out::Any(Any::String(value))) => Some((name, value.to_string())),
                _ => None,
            })
            .collect()
    }

    /// Move those links to the local document and take them out of the shared
    /// one. Returns the shared update; the local one waits in
    /// [`Self::take_local`]. `None` when the shared document holds neither.
    pub fn move_legacy_local(&self) -> Result<Option<Vec<u8>>, BridgeError> {
        let legacy = self.legacy_local();
        if legacy.is_empty() {
            return Ok(None);
        }
        self.change_local(&PropsPatch(legacy.iter().map(|(name, value)| (*name, Some(value.clone()))).collect()))?;
        let scrub = PropsPatch(legacy.iter().map(|(name, _)| (*name, None)).collect());
        self.change(|txn, _, map| apply_props(txn, map, &scrub))
    }

    pub fn body(&self) -> String {
        let text = self.doc.get_or_insert_text(BODY);
        let txn = self.doc.transact();
        text.get_string(&txn)
    }

    /// A position in the body that follows edits around it (a Yjs relative
    /// position, v1 bytes), from a UTF-16 offset as the editor counts.
    /// `None` past the end.
    pub fn sticky_at_utf16(&self, utf16: u32) -> Option<Vec<u8>> {
        use yrs::updates::encoder::Encode;
        use yrs::IndexedSequence;
        let text = self.doc.get_or_insert_text(BODY);
        let txn = self.doc.transact();
        let body = text.get_string(&txn);
        let byte = byte_of_utf16(&body, utf16 as usize)?;
        // Ties to the character after the caret. At the very end there is
        // none, so the position is the end of the text itself.
        let sticky = if byte < body.len() {
            text.sticky_index(&txn, u32::try_from(byte).ok()?, yrs::Assoc::After)?
        } else {
            yrs::StickyIndex::from_type(&txn, &text, yrs::Assoc::After)
        };
        Some(sticky.encode_v1())
    }

    /// Where a position from [`Self::sticky_at_utf16`] (from any install) is
    /// in the body now, as a UTF-16 offset. `None` for bytes that are not one.
    pub fn utf16_of_sticky(&self, bytes: &[u8]) -> Option<u32> {
        let sticky = yrs::StickyIndex::decode_v1(bytes).ok()?;
        let text = self.doc.get_or_insert_text(BODY);
        let txn = self.doc.transact();
        let offset = sticky.get_offset(&txn)?;
        let body = text.get_string(&txn);
        u32::try_from(utf16_of_byte(&body, offset.index as usize)).ok()
    }

    pub fn props(&self) -> Props {
        let map = self.doc.get_or_insert_map(PROPS);
        let txn = self.doc.transact();
        let string = |name: &str| match map.get(&txn, name) {
            Some(Out::Any(Any::String(value))) => Some(value.to_string()),
            _ => None,
        };
        let list = |name: &str| string(name).and_then(|json| serde_json::from_str(&json).ok()).unwrap_or_default();
        // The project and chat links are read from the local document alone:
        // a shared document that names them (an older build's, or another
        // install's) says nothing about this one.
        let local_map = self.local.get_or_insert_map(LOCAL);
        let local_txn = self.local.transact();
        let local = |name: &str| match local_map.get(&local_txn, name) {
            Some(Out::Any(Any::String(value))) => Some(value.to_string()),
            _ => None,
        };
        Props {
            space_id: string(key::SPACE),
            title: string(key::TITLE),
            kind: string(key::KIND),
            tags: list(key::TAGS),
            workspace_id: local(key::WORKSPACE),
            state: string(key::STATE),
            parent_id: string(key::PARENT),
            source_id: string(key::SOURCE),
            session_ids: local(key::SESSIONS).and_then(|json| serde_json::from_str(&json).ok()).unwrap_or_default(),
            source_excerpt: string(key::EXCERPT),
            created_by: string(key::CREATED_BY),
            created_at: string(key::CREATED_AT),
            deleted_at: string(key::DELETED_AT),
        }
    }

    /// The whole shared document as one update, for a snapshot.
    pub fn encode_state(&self) -> Vec<u8> {
        self.doc.transact().encode_state_as_update_v1(&StateVector::default())
    }

    /// The whole local document as one update, for a snapshot.
    pub fn encode_local_state(&self) -> Vec<u8> {
        self.local.transact().encode_state_as_update_v1(&StateVector::default())
    }

    /// Run one transaction and return its update, or `None` if it changed nothing.
    fn change(&self, edit: impl FnOnce(&mut TransactionMut, &yrs::TextRef, &yrs::MapRef)) -> Result<Option<Vec<u8>>, BridgeError> {
        let text = self.doc.get_or_insert_text(BODY);
        let map = self.doc.get_or_insert_map(PROPS);
        let bytes = {
            let mut txn = self.doc.transact_mut();
            edit(&mut txn, &text, &map);
            txn.encode_update_v1()
        };
        let empty = Update::decode_v1(&bytes).map_err(yrs_error)?.is_empty();
        Ok((!empty).then_some(bytes))
    }

    /// Replace the body with `next`, as the edits that turn one into the other.
    pub fn set_body(&self, next: &str) -> Result<Option<Vec<u8>>, BridgeError> {
        let current = self.body();
        if current == next {
            return Ok(None);
        }
        self.change(|txn, text, _| apply_text_diff(txn, text, &current, next))
    }

    pub fn insert_body(&self, byte_index: usize, chunk: &str) -> Result<Option<Vec<u8>>, BridgeError> {
        if chunk.is_empty() {
            return Ok(None);
        }
        self.change(|txn, text, _| text.insert(txn, byte_index as u32, chunk))
    }

    pub fn set_props(&self, patch: &PropsPatch) -> Result<Option<Vec<u8>>, BridgeError> {
        self.edit(None, patch)
    }

    /// Change the body (when `body` is given) and properties in one transaction.
    ///
    /// Only the shared update is returned. Local properties in `patch` change
    /// the local document, and that update waits in [`Self::take_local`].
    pub fn edit(&self, body: Option<&str>, patch: &PropsPatch) -> Result<Option<Vec<u8>>, BridgeError> {
        let (patch, local) = patch.split();
        self.change_local(&local)?;
        let current = body.map(|_| self.body());
        self.change(|txn, text, map| {
            if let (Some(next), Some(current)) = (body, current.as_deref()) {
                if next != current {
                    apply_text_diff(txn, text, current, next);
                }
            }
            apply_props(txn, map, &patch);
        })
    }

    /// The database page's scope: `children` or `space`.
    pub fn scope(&self) -> Option<String> {
        let map = self.doc.get_or_insert_map(DATABASE);
        let txn = self.doc.transact();
        match map.get(&txn, SCOPE) {
            Some(Out::Any(Any::String(value))) => Some(value.to_string()),
            _ => None,
        }
    }

    /// One record map's entries as the JSON strings they are stored as,
    /// keyed by property or view id. Unparseable entries are left out.
    fn records(&self, name: &str) -> std::collections::BTreeMap<String, String> {
        let map = self.doc.get_or_insert_map(name);
        let txn = self.doc.transact();
        map.iter(&txn)
            .filter_map(|(key, value)| match value {
                Out::Any(Any::String(value)) => Some((key.to_string(), value.to_string())),
                _ => None,
            })
            .collect()
    }

    pub fn schema(&self) -> std::collections::BTreeMap<String, PropertyDef> {
        self.records(SCHEMA).into_iter().filter_map(|(id, json)| Some((id, serde_json::from_str(&json).ok()?))).collect()
    }

    pub fn views(&self) -> std::collections::BTreeMap<String, ViewDef> {
        self.records(VIEWS).into_iter().filter_map(|(id, json)| Some((id, serde_json::from_str(&json).ok()?))).collect()
    }

    pub fn values(&self) -> std::collections::BTreeMap<String, serde_json::Value> {
        self.records(VALUES).into_iter().filter_map(|(id, json)| Some((id, serde_json::from_str(&json).ok()?))).collect()
    }

    /// The old property names a rename or a delete retired.
    pub fn retired(&self) -> std::collections::BTreeMap<String, String> {
        self.records(RETIRED).into_iter().filter_map(|(name, json)| Some((name, serde_json::from_str(&json).ok()?))).collect()
    }

    /// Values a clear removed, by property id, until a file has dropped them.
    pub fn cleared(&self) -> std::collections::BTreeMap<String, serde_json::Value> {
        self.records(CLEARED).into_iter().filter_map(|(id, json)| Some((id, serde_json::from_str(&json).ok()?))).collect()
    }

    /// Change the scope, schema, views or values in one transaction. Maps a
    /// patch does not touch are not created, so a plain page never grows empty
    /// shared types.
    pub fn edit_records(&self, patch: &RecordsPatch) -> Result<Option<Vec<u8>>, BridgeError> {
        if patch.is_empty() {
            return Ok(None);
        }
        let maps = self.record_maps(patch);
        let bytes = {
            let mut txn = self.doc.transact_mut();
            apply_records(&mut txn, &maps, patch);
            txn.encode_update_v1()
        };
        self.some_update(bytes)
    }

    /// Change the body, properties and records in one transaction, for a page
    /// created as a database with its seeded views.
    pub fn edit_page(&self, body: Option<&str>, patch: &PropsPatch, records: &RecordsPatch) -> Result<Option<Vec<u8>>, BridgeError> {
        let (patch, local) = patch.split();
        let patch = &patch;
        self.change_local(&local)?;
        let text = self.doc.get_or_insert_text(BODY);
        let props = self.doc.get_or_insert_map(PROPS);
        let maps = self.record_maps(records);
        let current = body.map(|_| self.body());
        let bytes = {
            let mut txn = self.doc.transact_mut();
            if let (Some(next), Some(current)) = (body, current.as_deref()) {
                if next != current {
                    apply_text_diff(&mut txn, &text, current, next);
                }
            }
            apply_props(&mut txn, &props, patch);
            apply_records(&mut txn, &maps, records);
            txn.encode_update_v1()
        };
        self.some_update(bytes)
    }

    fn record_maps(&self, patch: &RecordsPatch) -> RecordMaps {
        RecordMaps {
            database: patch.scope.is_some().then(|| self.doc.get_or_insert_map(DATABASE)),
            schema: (!patch.schema.is_empty()).then(|| self.doc.get_or_insert_map(SCHEMA)),
            views: (!patch.views.is_empty()).then(|| self.doc.get_or_insert_map(VIEWS)),
            values: (!patch.values.is_empty()).then(|| self.doc.get_or_insert_map(VALUES)),
            retired: (!patch.retired.is_empty()).then(|| self.doc.get_or_insert_map(RETIRED)),
            cleared: (!patch.cleared.is_empty()).then(|| self.doc.get_or_insert_map(CLEARED)),
        }
    }

    fn some_update(&self, bytes: Vec<u8>) -> Result<Option<Vec<u8>>, BridgeError> {
        let empty = Update::decode_v1(&bytes).map_err(yrs_error)?.is_empty();
        Ok((!empty).then_some(bytes))
    }
}

struct RecordMaps {
    database: Option<yrs::MapRef>,
    schema: Option<yrs::MapRef>,
    views: Option<yrs::MapRef>,
    values: Option<yrs::MapRef>,
    retired: Option<yrs::MapRef>,
    cleared: Option<yrs::MapRef>,
}

fn apply_records(txn: &mut TransactionMut, maps: &RecordMaps, patch: &RecordsPatch) {
    if let (Some(map), Some(scope)) = (&maps.database, &patch.scope) {
        let was = match map.get(&*txn, SCOPE) {
            Some(Out::Any(Any::String(current))) => Some(current.to_string()),
            _ => None,
        };
        if *scope != was {
            match scope {
                Some(scope) => {
                    map.insert(txn, SCOPE, In::from(scope.clone()));
                }
                None => {
                    map.remove(txn, SCOPE);
                }
            }
        }
    }
    for (map, entries) in [
        (&maps.schema, &patch.schema),
        (&maps.views, &patch.views),
        (&maps.values, &patch.values),
        (&maps.retired, &patch.retired),
        (&maps.cleared, &patch.cleared),
    ] {
        let Some(map) = map else { continue };
        for (key, value) in entries {
            let was = match map.get(&*txn, key.as_str()) {
                Some(Out::Any(Any::String(current))) => Some(current.to_string()),
                _ => None,
            };
            if *value == was {
                continue;
            }
            match value {
                Some(value) => {
                    map.insert(txn, key.as_str(), In::from(value.clone()));
                }
                None => {
                    map.remove(txn, key.as_str());
                }
            }
        }
    }
}

fn apply_props(txn: &mut TransactionMut, map: &yrs::MapRef, patch: &PropsPatch) {
    for (name, value) in &patch.0 {
        let was = match map.get(&*txn, name) {
            Some(Out::Any(Any::String(current))) => Some(current.to_string()),
            _ => None,
        };
        if *value == was {
            continue;
        }
        match value {
            Some(value) => {
                map.insert(txn, *name, In::from(value.clone()));
            }
            None => {
                map.remove(txn, name);
            }
        }
    }
}

/// Apply the difference between `old` (the text's current content) and `new`.
///
/// Each changed run is one operation. One operation per character would make
/// one Yjs item per character: quadratic to build, quadratic to replay, and
/// many times the size of the text in the log. The last edit goes first, so
/// the offsets of the ones before it still hold.
fn apply_text_diff(txn: &mut TransactionMut, text: &yrs::TextRef, old: &str, new: &str) {
    for edit in text_edits(old, new, DIFF_BUDGET).iter().rev() {
        let at = edit.old.start as u32;
        if !edit.old.is_empty() {
            text.remove_range(txn, at, edit.old.len() as u32);
        }
        if !edit.new.is_empty() {
            text.insert(txn, at, &new[edit.new.clone()]);
        }
    }
}

/// `old` bytes replaced by `new` bytes. Either side may be empty.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TextEdit {
    old: Range<usize>,
    new: Range<usize>,
}

/// How long one save may spend looking for a finer difference. Past it the
/// rest of the text is compared more coarsely: still the right text, in
/// larger pieces.
const DIFF_BUDGET: Duration = Duration::from_millis(150);
/// Changed text up to this many bytes, old and new together, is compared by
/// character. More than that is compared by word.
const CHAR_DIFF_BYTES: usize = 16 * 1024;
/// A changed run of lines split into more pieces than this is a rewrite, and
/// is kept in pieces only while that is the smaller update.
const MAX_PIECES: usize = 64;
/// Roughly what one more inserted piece adds to an update besides its text.
const PIECE_BYTES: usize = 24;

/// The edits that turn `old` into `new`, in order and not overlapping, on
/// character boundaries of both. Lines are compared first, then the words or
/// characters of the lines that changed, so a small fix stays a small edit
/// and merges with someone else's on the same line.
fn text_edits(old: &str, new: &str, budget: Duration) -> Vec<TextEdit> {
    let prefix = common_prefix(old, new);
    let suffix = common_suffix(&old[prefix..], &new[prefix..]);
    let whole = TextEdit { old: prefix..old.len() - suffix, new: prefix..new.len() - suffix };
    if whole.old.is_empty() && whole.new.is_empty() {
        return Vec::new();
    }
    if whole.old.is_empty() || whole.new.is_empty() {
        return vec![whole];
    }
    let deadline = Instant::now() + budget;
    let (old_text, new_text) = (&old[whole.old.clone()], &new[whole.new.clone()]);
    let lines = changed_runs(&TextDiff::configure().deadline(deadline).diff_lines(old_text, new_text), &whole);
    let mut edits = Vec::with_capacity(lines.len());
    for run in lines {
        if run.old.is_empty() || run.new.is_empty() {
            edits.push(run);
            continue;
        }
        let (old_text, new_text) = (&old[run.old.clone()], &new[run.new.clone()]);
        let mut config = TextDiff::configure();
        config.deadline(deadline);
        let pieces = if old_text.len() + new_text.len() <= CHAR_DIFF_BYTES {
            changed_runs(&config.diff_chars(old_text, new_text), &run)
        } else {
            changed_runs(&config.diff_words(old_text, new_text), &run)
        };
        let size = pieces.iter().map(|piece| piece.new.len() + PIECE_BYTES).sum::<usize>();
        if pieces.len() > MAX_PIECES && size > run.new.len() + PIECE_BYTES {
            edits.push(run);
        } else {
            edits.extend(pieces);
        }
    }
    edits
}

/// The changed runs of a diff of `within`, as byte ranges of the full texts.
fn changed_runs(diff: &TextDiff<'_, '_, '_, str>, within: &TextEdit) -> Vec<TextEdit> {
    let offsets = |start: usize, tokens: &[&str]| -> Vec<usize> {
        std::iter::once(start)
            .chain(tokens.iter().scan(start, |at, token| {
                *at += token.len();
                Some(*at)
            }))
            .collect()
    };
    let old = offsets(within.old.start, diff.old_slices());
    let new = offsets(within.new.start, diff.new_slices());
    let mut runs: Vec<TextEdit> = Vec::new();
    // Positions are counted here, not read from the ops: once `similar` has
    // shifted a delete or an insert, the index it gives for the side with
    // nothing on it can be off.
    let (mut from, mut to) = (0, 0);
    for op in diff.ops() {
        let (next_from, next_to) = (from + op.old_range().len(), to + op.new_range().len());
        if op.tag() != DiffTag::Equal {
            let run = TextEdit { old: old[from]..old[next_from], new: new[to]..new[next_to] };
            match runs.last_mut() {
                // A delete and an insert at the same place are one edit.
                Some(last) if last.old.end == run.old.start && last.new.end == run.new.start => {
                    last.old.end = run.old.end;
                    last.new.end = run.new.end;
                }
                _ => runs.push(run),
            }
        }
        (from, to) = (next_from, next_to);
    }
    runs
}

/// Bytes both texts start with, ending on a character boundary.
fn common_prefix(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(a, b)| a == b).map(|(a, _)| a.len_utf8()).sum()
}

/// Bytes both texts end with, starting on a character boundary.
fn common_suffix(a: &str, b: &str) -> usize {
    a.chars().rev().zip(b.chars().rev()).take_while(|(a, b)| a == b).map(|(a, _)| a.len_utf8()).sum()
}

/// One row of the change log.
#[derive(Debug, Clone)]
pub struct LoggedUpdate {
    pub seq: i64,
    pub scope: Scope,
    pub bytes: Vec<u8>,
}

/// A change about to be logged.
#[derive(Debug, Clone, Copy)]
pub struct NewUpdate<'a> {
    pub page_id: &'a str,
    pub bytes: &'a [u8],
    pub scope: Scope,
    /// The space the page belongs to. The same on every row of a page.
    pub space: &'a str,
    pub actor: &'a str,
    pub hlc: &'a str,
    pub device: &'a str,
    /// The Bridge account signed in where the change was made, if any.
    pub person: Option<&'a str>,
}

/// Append one update for its page and return its sequence number.
pub fn append_update(db: &Connection, update: &NewUpdate<'_>) -> Result<i64, BridgeError> {
    let seq: i64 = db.query_row(
        "SELECT COALESCE(MAX(seq), 0) + 1 FROM page_updates WHERE page_id=?1",
        params![update.page_id],
        |row| row.get(0),
    )?;
    db.execute(
        "INSERT INTO page_updates(page_id, seq, hlc, actor, device_id, update_bytes, scope, space_id, update_id, person_id)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            update.page_id,
            seq,
            update.hlc,
            update.actor,
            update.device,
            update.bytes,
            update.scope.as_str(),
            update.space,
            update_id(update.bytes),
            update.person
        ],
    )?;
    Ok(seq)
}

/// The space a page's log rows put it in, or `None` for a page with no rows.
pub fn page_space(db: &Connection, page_id: &str) -> Result<Option<String>, BridgeError> {
    Ok(db
        .query_row("SELECT space_id FROM page_updates WHERE page_id=?1 ORDER BY seq LIMIT 1", params![page_id], |row| row.get(0))
        .optional()?)
}

/// Rebuild a page as of `upto` (inclusive; `None` = the latest).
///
/// A page whose log is much larger than the page itself, which is what builds
/// that logged one item per character left behind, gets a snapshot here, so
/// only the first load pays for it. The log rows stay as they are: their
/// bytes are their identity on every other install.
pub fn load_page(db: &Connection, page_id: &str, upto: Option<i64>) -> Result<(PageDoc, i64), BridgeError> {
    let limit = upto.unwrap_or(i64::MAX);
    let snapshot: Option<(i64, Vec<u8>, Option<Vec<u8>>)> = db
        .query_row(
            "SELECT seq, state, local_state FROM page_snapshots WHERE page_id=?1 AND seq<=?2 ORDER BY seq DESC LIMIT 1",
            params![page_id, limit],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let from = snapshot.as_ref().map(|(seq, _, _)| *seq).unwrap_or(0);
    let mut statement = db.prepare(
        "SELECT seq, scope, update_bytes FROM page_updates WHERE page_id=?1 AND seq>?2 AND seq<=?3 ORDER BY seq",
    )?;
    let updates: Vec<LoggedUpdate> = statement
        .query_map(params![page_id, from, limit], |row| {
            Ok(LoggedUpdate { seq: row.get(0)?, scope: Scope::parse(&row.get::<_, String>(1)?), bytes: row.get(2)? })
        })?
        .collect::<Result<_, _>>()?;
    let last = updates.last().map(|update| update.seq).unwrap_or(from);
    let page = PageDoc::new();
    if let Some((_, state, local)) = &snapshot {
        page.apply_scoped(Scope::Shared, state)?;
        if let Some(local) = local {
            page.apply_scoped(Scope::Local, local)?;
        }
    }
    for update in &updates {
        page.apply_scoped(update.scope, &update.bytes)?;
    }
    let replayed: usize = updates.iter().map(|update| update.bytes.len()).sum();
    if replayed > HEAVY_REPLAY_BYTES {
        // The page is loaded either way; a failure here costs only time.
        if let Err(error) = snapshot_if_smaller(db, page_id, last, &page, replayed) {
            eprintln!("[notes] could not store a snapshot of {page_id}: {error}");
        }
    }
    Ok((page, last))
}

/// Snapshot a page at `seq` when its state is at most half the `replayed`
/// bytes of updates it took to rebuild it.
fn snapshot_if_smaller(db: &Connection, page_id: &str, seq: i64, page: &PageDoc, replayed: usize) -> Result<bool, BridgeError> {
    let (state, local) = (page.encode_state(), page.encode_local_state());
    if (state.len() + local.len()) * 2 > replayed {
        return Ok(false);
    }
    write_snapshot(db, page_id, seq, &state, &local)?;
    Ok(true)
}

fn write_snapshot(db: &Connection, page_id: &str, seq: i64, state: &[u8], local: &[u8]) -> Result<(), BridgeError> {
    db.execute(
        "INSERT OR REPLACE INTO page_snapshots(page_id, seq, state, local_state) VALUES(?1,?2,?3,?4)",
        params![page_id, seq, state, local],
    )?;
    Ok(())
}

/// Write a snapshot when `seq` crosses a [`SNAPSHOT_EVERY`] boundary.
pub fn maybe_snapshot(db: &Connection, page_id: &str, seq: i64, page: &PageDoc) -> Result<bool, BridgeError> {
    if seq % SNAPSHOT_EVERY != 0 {
        return Ok(false);
    }
    write_snapshot(db, page_id, seq, &page.encode_state(), &page.encode_local_state())?;
    Ok(true)
}

/// The update a person's save makes: `text` typed against the page as of
/// `base_seq`. `None` when the text equals the page at that point.
pub fn merge_save(db: &Connection, page_id: &str, base_seq: i64, text: &str) -> Result<Option<Vec<u8>>, BridgeError> {
    let (base, _) = load_page(db, page_id, Some(base_seq))?;
    base.set_body(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::store;

    fn db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let connection = store::open(&dir.path().join(store::FILE_NAME)).unwrap();
        (dir, connection)
    }

    fn log(db: &Connection, page: &str, bytes: Option<Vec<u8>>) -> i64 {
        let bytes = bytes.expect("a change");
        append_update(db, &NewUpdate { page_id: page, bytes: &bytes, scope: Scope::Shared, space: "space", actor: "person", hlc: "0000000000001-000000-dev", device: "dev", person: None }).unwrap()
    }

    #[test]
    fn local_properties_replay_from_their_own_rows() {
        let (_dir, db) = db();
        let page = PageDoc::new();
        let patch = PropsPatch::default().set(key::TITLE, "Launch").set(key::WORKSPACE, "ws-1").list(key::SESSIONS, &["chat-1".into()]);
        let shared = page.set_props(&patch).unwrap().expect("the title is shared");
        let local = page.take_local().expect("the project and the chat are local");
        assert!(page.take_local().is_none(), "a local change is handed over once");
        // The shared update names neither; the local one names both.
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();
        assert!(!text(&shared).contains("ws-1") && !text(&shared).contains("chat-1"));
        assert!(text(&local).contains("ws-1") && text(&local).contains("chat-1"));
        log(&db, "p1", Some(shared));
        append_update(&db, &NewUpdate { page_id: "p1", bytes: &local, scope: Scope::Local, space: "space", actor: "person", hlc: "0000000000002-000000-dev", device: "dev", person: None }).unwrap();
        let (replayed, seq) = load_page(&db, "p1", None).unwrap();
        assert_eq!((seq, replayed.props().workspace_id.as_deref(), replayed.props().session_ids.len()), (2, Some("ws-1"), 1));
        assert!(replayed.legacy_local().is_empty());
        // Before the local row, the page had no project.
        assert_eq!(load_page(&db, "p1", Some(1)).unwrap().0.props().workspace_id, None);
        // A local-only patch makes no shared update at all.
        assert!(replayed.set_props(&PropsPatch::default().clear(key::WORKSPACE)).unwrap().is_none());
        assert!(replayed.take_local().is_some());
        assert_eq!(page_space(&db, "p1").unwrap().as_deref(), Some("space"));
        assert_eq!(page_space(&db, "nobody").unwrap(), None);
    }

    #[test]
    fn a_snapshot_keeps_local_properties() {
        let (_dir, db) = db();
        let page = PageDoc::new();
        page.set_props(&PropsPatch::default().set(key::WORKSPACE, "ws-1")).unwrap();
        let local = page.take_local().unwrap();
        append_update(&db, &NewUpdate { page_id: "p1", bytes: &local, scope: Scope::Local, space: "space", actor: "person", hlc: "0000000000001-000000-dev", device: "dev", person: None }).unwrap();
        let mut seq = 1;
        while seq < SNAPSHOT_EVERY {
            seq = log(&db, "p1", page.insert_body(page.body().len(), "x").unwrap());
        }
        assert!(maybe_snapshot(&db, "p1", seq, &page).unwrap());
        // Replay starts at the snapshot, so the rows before it are not read.
        db.execute("UPDATE page_updates SET update_bytes=x'00' WHERE page_id='p1' AND seq<?1", params![seq]).unwrap();
        let (replayed, last) = load_page(&db, "p1", None).unwrap();
        assert_eq!((last, replayed.props().workspace_id.as_deref(), replayed.body().len()), (SNAPSHOT_EVERY, Some("ws-1"), (SNAPSHOT_EVERY - 1) as usize));
    }

    #[test]
    fn a_change_that_arrives_before_the_one_it_builds_on_waits_for_it() {
        let author = PageDoc::new();
        let first = author.set_body("ship").unwrap().unwrap();
        let second = author.insert_body(4, " it").unwrap().unwrap();
        let late = PageDoc::new();
        late.apply(&second).unwrap();
        assert_eq!(late.body(), "");
        // A snapshot taken while it waits still carries it.
        let resumed = PageDoc::new();
        resumed.apply(&late.encode_state()).unwrap();
        resumed.apply(&first).unwrap();
        late.apply(&first).unwrap();
        assert_eq!((late.body().as_str(), resumed.body().as_str()), ("ship it", "ship it"));
        assert_eq!(update_id(&first), update_id(&first.clone()));
        assert_ne!(update_id(&first), update_id(&second));
        assert_eq!(update_id(&first).len(), 32);
    }

    #[test]
    fn replay_reproduces_body_and_props() {
        let (_dir, db) = db();
        let page = PageDoc::new();
        log(&db, "p1", page.set_body("helo wrld, a typo stays").unwrap());
        log(&db, "p1", page.set_props(&PropsPatch::default().set(key::TITLE, "Launch").set(key::KIND, "idea").list(key::TAGS, &["launch".into(), "q4".into()]).clear(key::WORKSPACE).set(key::STATE, "inbox")).unwrap());
        log(&db, "p1", page.insert_body(page.body().len(), "\n- one more line ✨").unwrap());
        let (replayed, seq) = load_page(&db, "p1", None).unwrap();
        assert_eq!(seq, 3);
        assert_eq!(replayed.body(), "helo wrld, a typo stays\n- one more line ✨");
        assert_eq!(replayed.body(), page.body());
        assert_eq!(replayed.props(), page.props());
        assert_eq!(replayed.props().tags, vec!["launch", "q4"]);
        assert_eq!(replayed.props().workspace_id, None);
        log(&db, "p1", page.set_body("café ✨ wörld, naïve edits").unwrap());
        assert_eq!(page.body(), "café ✨ wörld, naïve edits");
        assert_eq!(load_page(&db, "p1", None).unwrap().0.body(), "café ✨ wörld, naïve edits");
        let (at_one, _) = load_page(&db, "p1", Some(1)).unwrap();
        assert_eq!(at_one.body(), "helo wrld, a typo stays");
        assert_eq!(at_one.props(), Props::default());
    }

    #[test]
    fn snapshot_replay_equals_full_replay() {
        let (_dir, db) = db();
        let page = PageDoc::new();
        let mut seq = 0;
        for line in 0..(SNAPSHOT_EVERY + 7) {
            let at = page.body().len();
            seq = log(&db, "p1", page.insert_body(at, &format!("line {line}\n")).unwrap());
            maybe_snapshot(&db, "p1", seq, &page).unwrap();
        }
        let snapshots: i64 = db.query_row("SELECT COUNT(*) FROM page_snapshots", [], |row| row.get(0)).unwrap();
        assert_eq!(snapshots, 1);
        let (from_snapshot, last) = load_page(&db, "p1", None).unwrap();
        assert_eq!(last, seq);
        db.execute("DELETE FROM page_snapshots", []).unwrap();
        let (full, _) = load_page(&db, "p1", None).unwrap();
        assert_eq!(from_snapshot.body(), full.body());
        assert_eq!(full.body(), page.body());
    }

    #[test]
    fn stale_save_merges_with_a_concurrent_append() {
        let (_dir, db) = db();
        let live = PageDoc::new();
        let base_seq = log(&db, "p1", live.set_body("Plan\n- research sync libs\n").unwrap());

        // An agent appends while the person is still typing against base_seq.
        let agent = live.insert_body(live.body().len(), "- agent: compare yrs and automerge\n").unwrap();
        log(&db, "p1", agent);

        // The person's save, typed against the old version, fixes a word at the top.
        let save = merge_save(&db, "p1", base_seq, "Plan for Q4\n- research sync libs\n").unwrap().expect("a change");
        live.apply(&save).unwrap();
        log(&db, "p1", Some(save));

        let (replayed, _) = load_page(&db, "p1", None).unwrap();
        for page in [&live, &replayed] {
            assert_eq!(page.body(), "Plan for Q4\n- research sync libs\n- agent: compare yrs and automerge\n");
        }
    }

    /// A long page with prose, lists and characters of every UTF-8 width.
    fn long_body(bytes: usize) -> String {
        let mut body = String::new();
        let mut line = 0;
        while body.len() < bytes {
            line += 1;
            body.push_str(&format!("## Part {line}\n\nThe café plan, step {line}: 漢字 and 😀 stay whole.\n- [ ] check item {}\n\n", line * 7));
        }
        body
    }

    /// What earlier builds logged for one save: an item for every character.
    fn one_item_per_character(body: &str) -> Vec<u8> {
        let page = PageDoc::new();
        let mut at = 0;
        let updates: Vec<Vec<u8>> = body
            .chars()
            .map(|character| {
                let update = page.insert_body(at, character.encode_utf8(&mut [0; 4])).unwrap().unwrap();
                at += character.len_utf8();
                update
            })
            .collect();
        yrs::merge_updates_v1(updates.iter().map(Vec::as_slice)).unwrap()
    }

    fn snapshot_seqs(db: &Connection) -> Vec<i64> {
        let mut statement = db.prepare("SELECT seq FROM page_snapshots ORDER BY seq").unwrap();
        let seqs = statement.query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
        seqs
    }

    #[test]
    fn a_long_body_is_logged_at_about_its_own_size() {
        let (_dir, db) = db();
        for (id, size) in [("p1", 64 * 1024), ("p2", 100 * 1024)] {
            let body = long_body(size);
            let started = Instant::now();
            let update = PageDoc::new().set_body(&body).unwrap().unwrap();
            assert!(update.len() < body.len() + body.len() / 20, "{} bytes logged for {}", update.len(), body.len());
            log(&db, id, Some(update));
            assert_eq!(load_page(&db, id, None).unwrap().0.body(), body);
            // One item per character took minutes here in a debug build.
            assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        }
        assert!(snapshot_seqs(&db).is_empty(), "a compact log needs no snapshot");
    }

    #[test]
    fn edits_to_a_long_page_stay_small_and_quick() {
        let old = long_body(100 * 1024);
        let typo = old.replacen("step 40:", "stage 40:", 1);
        let everywhere = old.replace("check item", "verify item");
        let rewritten: String = old.lines().map(|line| format!("{}\n", line.chars().rev().collect::<String>())).collect();
        for (name, new, most) in [("one word", &typo, 200), ("a word on every item", &everywhere, 125 * 1024), ("every line", &rewritten, 125 * 1024), ("cleared", &String::new(), 100)] {
            let page = PageDoc::new();
            page.set_body(&old).unwrap();
            let started = Instant::now();
            let update = page.set_body(new).unwrap().unwrap();
            assert!(started.elapsed() < Duration::from_secs(5), "{name}: {:?}", started.elapsed());
            assert_eq!(&page.body(), new, "{name}");
            assert!(update.len() <= most, "{name}: {} bytes", update.len());
        }
    }

    #[test]
    fn edits_name_only_what_changed() {
        let edits = |old: &str, new: &str| -> Vec<(String, String)> {
            text_edits(old, new, DIFF_BUDGET).into_iter().map(|edit| (old[edit.old].to_owned(), new[edit.new].to_owned())).collect()
        };
        let pair = |old: &str, new: &str| (old.to_owned(), new.to_owned());
        assert!(edits("same", "same").is_empty() && edits("", "").is_empty());
        assert_eq!(edits("", "all new"), [pair("", "all new")]);
        assert_eq!(edits("all gone", ""), [pair("all gone", "")]);
        assert_eq!(edits("one\ntwo\nthree\n", "one\nthree\n").iter().map(|(old, new)| (old.len(), new.len())).collect::<Vec<_>>(), [(4, 0)]);
        assert_eq!(edits("a b c\nkeep\nd e f\n", "a X c\nkeep\nd Y f\n"), [pair("b", "X"), pair("e", "Y")]);
        // These share their first three bytes, which are not a character.
        assert_eq!(edits("a 😀 b", "a 😁 b"), [pair("😀", "😁")]);
        // A combining accent is added to the letter already there.
        assert_eq!(edits("cafe", "cafe\u{301}"), [pair("", "\u{301}")]);
    }

    #[test]
    fn a_shifted_delete_lands_where_it_belongs() {
        // `similar` reports a wrong index for a delete in this pair.
        let old = "é字\na\n字漢\n\u{301}\n字\r漢字漢漢 漢\r 漢漢\u{301}\n 漢漢 😀a\na \u{301}字ß 字漢😁a\n\n漢é\né";
        let new = "\u{301}ßééé  漢漢\u{301}ß字é\néa\n漢漢 \n😀字😀";
        let page = PageDoc::new();
        page.set_body(old).unwrap();
        page.set_body(new).unwrap();
        assert_eq!(page.body(), new);
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(400))]
        #[test]
        fn any_edit_gives_the_new_text_and_replays(
            old in "[ab \\n\\réß漢字😀😁\u{301}]{0,60}",
            new in "[ab \\n\\réß漢字😀😁\u{301}]{0,60}",
        ) {
            // With time to spare, and with none at all.
            for budget in [DIFF_BUDGET, Duration::ZERO] {
                let mut end = (0, 0);
                for edit in text_edits(&old, &new, budget) {
                    proptest::prop_assert!(edit.old.start >= end.0 && edit.new.start >= end.1, "edits are in order");
                    proptest::prop_assert_eq!(&old[end.0..edit.old.start], &new[end.1..edit.new.start], "what is between them is shared");
                    end = (edit.old.end, edit.new.end);
                }
                proptest::prop_assert_eq!(&old[end.0..], &new[end.1..], "and what follows them");
            }
            let page = PageDoc::new();
            let base = page.set_body(&old).unwrap();
            let update = page.set_body(&new).unwrap();
            proptest::prop_assert_eq!(&page.body(), &new);
            let replayed = PageDoc::load(None, [base.as_deref(), update.as_deref()].into_iter().flatten()).unwrap();
            proptest::prop_assert_eq!(&replayed.body(), &new);
        }
    }

    #[test]
    fn two_people_fixing_one_line_of_a_long_page_both_keep_their_fix() {
        let (_dir, db) = db();
        let live = PageDoc::new();
        let body = long_body(64 * 1024);
        let base_seq = log(&db, "p1", live.set_body(&body).unwrap());
        let theirs = live.set_body(&body.replacen("step 90: 漢字", "step 90: 漢字!", 1)).unwrap();
        log(&db, "p1", theirs);
        let mine = merge_save(&db, "p1", base_seq, &body.replacen("café plan, step 90:", "cafe plan, step 90:", 1)).unwrap().unwrap();
        live.apply(&mine).unwrap();
        log(&db, "p1", Some(mine));
        let both = body.replacen("café plan, step 90: 漢字", "cafe plan, step 90: 漢字!", 1);
        assert_ne!(both, body);
        assert_eq!(live.body(), both);
        assert_eq!(load_page(&db, "p1", None).unwrap().0.body(), both);
    }

    #[test]
    fn a_page_logged_one_character_at_a_time_heals_on_its_first_load() {
        let (_dir, db) = db();
        // Over the limit even when the page draws a short random client id.
        let body = long_body(16 * 1024);
        let bloated = one_item_per_character(&body);
        assert!(bloated.len() > HEAVY_REPLAY_BYTES, "{}", bloated.len());
        let first = log(&db, "p1", Some(bloated.clone()));
        let before = load_page(&db, "p1", None).unwrap().0;
        assert_eq!(before.body(), body);
        assert_eq!(snapshot_seqs(&db), [first]);
        let stored: i64 = db.query_row("SELECT length(state) FROM page_snapshots", [], |row| row.get(0)).unwrap();
        assert!((stored as usize) < body.len() + body.len() / 20, "{stored} bytes for {}", body.len());
        // What another install has, or will be sent, is as it was.
        let (bytes, id): (Vec<u8>, String) = db.query_row("SELECT update_bytes, update_id FROM page_updates", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!((&bytes, id), (&bloated, update_id(&bloated)));

        // The next load starts from the snapshot: the row is not read again.
        db.execute("UPDATE page_updates SET update_bytes=x'00'", []).unwrap();
        let (healed, seq) = load_page(&db, "p1", None).unwrap();
        assert_eq!((seq, healed.body()), (first, body.clone()));
        // A change made on the healed page fits a copy that never healed, and
        // one made there fits the healed page.
        let other = PageDoc::load(None, [bloated.as_slice()]).unwrap();
        let here = healed.set_body(&format!("Top\n{body}")).unwrap().unwrap();
        let there = other.set_body(&format!("{body}End\n")).unwrap().unwrap();
        healed.apply(&there).unwrap();
        other.apply(&here).unwrap();
        assert_eq!(healed.body(), format!("Top\n{body}End\n"));
        assert_eq!(other.body(), healed.body());
        // A small change after it does not store another.
        log(&db, "p1", Some(here));
        load_page(&db, "p1", None).unwrap();
        assert_eq!(snapshot_seqs(&db), [first]);
    }

    #[test]
    fn a_long_page_that_is_already_compact_stores_no_snapshot() {
        let (_dir, db) = db();
        let body = long_body(HEAVY_REPLAY_BYTES + 1024);
        log(&db, "p1", PageDoc::new().set_body(&body).unwrap());
        assert_eq!(load_page(&db, "p1", None).unwrap().0.body(), body);
        assert!(snapshot_seqs(&db).is_empty());
    }

    #[test]
    fn unchanged_save_writes_no_update() {
        let (_dir, db) = db();
        let live = PageDoc::new();
        let base_seq = log(&db, "p1", live.set_body("same words").unwrap());
        assert!(merge_save(&db, "p1", base_seq, "same words").unwrap().is_none());
        assert!(live.set_props(&PropsPatch::default()).unwrap().is_none());
        assert!(live.set_props(&PropsPatch::default().clear(key::TITLE).list(key::TAGS, &[])).unwrap().is_none());
    }

    #[test]
    fn concurrent_schema_edits_to_different_properties_both_survive() {
        let number = PropertyDef { name: "Rating".into(), kind: PropertyType::Number, order: 0, options: vec![], relation: None, date_format: None };
        let status = PropertyDef {
            name: "Status".into(),
            kind: PropertyType::Status,
            order: 1,
            options: vec![OptionDef { id: "reading".into(), name: "Reading".into(), color: None, group: Some("todo".into()) }],
            relation: None,
            date_format: None,
        };
        // Two devices, the same database: one renames a property, the other
        // adds an option to a different one. Both start from the page as it
        // stands, which is what a replay from `page_updates` gives each of them.
        let base = PageDoc::new();
        let base_update = base
            .edit_records(&RecordsPatch::default().scope("children").put_schema("rating", &number).put_schema("status", &status))
            .unwrap()
            .expect("a base");
        let left = PageDoc::new();
        let right = PageDoc::new();
        left.apply(&base_update).unwrap();
        right.apply(&base_update).unwrap();
        let rename = left
            .edit_records(&RecordsPatch::default().put_schema("rating", &PropertyDef { name: "Score".into(), ..number.clone() }))
            .unwrap()
            .expect("a rename");
        let added = right
            .edit_records(&RecordsPatch::default().put_schema(
                "status",
                &PropertyDef {
                    options: vec![status.options[0].clone(), OptionDef { id: "done".into(), name: "Done".into(), color: None, group: Some("done".into()) }],
                    ..status.clone()
                },
            ))
            .unwrap()
            .expect("an option");
        left.apply(&added).unwrap();
        right.apply(&rename).unwrap();
        for page in [&left, &right] {
            let schema = page.schema();
            assert_eq!(schema.len(), 2);
            assert_eq!(schema["rating"].name, "Score", "the rename survives");
            assert_eq!(schema["status"].options.len(), 2, "the new option survives");
            assert_eq!(page.scope().as_deref(), Some("children"));
        }
    }

    #[test]
    fn same_property_edits_are_last_writer_wins() {
        let status = PropertyDef {
            name: "Status".into(),
            kind: PropertyType::Status,
            order: 0,
            options: vec![OptionDef { id: "todo".into(), name: "To do".into(), color: None, group: Some("todo".into()) }],
            relation: None,
            date_format: None,
        };
        let base = PageDoc::new();
        let base_update = base.edit_records(&RecordsPatch::default().put_schema("status", &status)).unwrap().expect("a base");
        let left = PageDoc::new();
        let right = PageDoc::new();
        left.apply(&base_update).unwrap();
        right.apply(&base_update).unwrap();
        let renamed = left.edit_records(&RecordsPatch::default().put_schema("status", &PropertyDef { name: "State".into(), ..status.clone() })).unwrap().unwrap();
        let more = right
            .edit_records(&RecordsPatch::default().put_schema(
                "status",
                &PropertyDef { options: vec![status.options[0].clone(), OptionDef { id: "done".into(), name: "Done".into(), color: None, group: Some("done".into()) }], ..status.clone() },
            ))
            .unwrap()
            .unwrap();
        left.apply(&more).unwrap();
        right.apply(&renamed).unwrap();
        assert_eq!(left.schema(), right.schema(), "two clients converge on one value");
        let def = left.schema().remove("status").unwrap();
        assert!(def.name == "Status" || def.name == "State", "one of the two edits wins the entry: {def:?}");
        assert!(def.options.len() == 1 || def.options.len() == 2, "{def:?}");
    }

    #[test]
    fn records_replay_and_a_plain_page_grows_no_empty_maps() {
        let (_dir, db) = db();
        let page = PageDoc::new();
        log(&db, "p1", page.set_body("words").unwrap());
        assert!(page.edit_records(&RecordsPatch::default()).unwrap().is_none(), "an empty patch writes nothing");
        let mut records = RecordsPatch::default().scope("space");
        records = records.put_value("rating", Some(&serde_json::json!(5)));
        log(&db, "p1", page.edit_records(&records).unwrap());
        assert!(page.edit_records(&records).unwrap().is_none(), "the same values write no update");
        records = records.put_value("rating", None);
        log(&db, "p1", page.edit_records(&records).unwrap());
        let (replayed, seq) = load_page(&db, "p1", None).unwrap();
        assert_eq!(seq, 3);
        assert_eq!(replayed.scope().as_deref(), Some("space"));
        assert!(replayed.values().is_empty());
        assert_eq!(replayed.body(), "words");
    }
}
