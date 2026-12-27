//! The `settings` collection: a short, hand-picked list of settings, one
//! record per key, so a second Mac looks and behaves the same.
//!
//! The registry below is the whole list. A setting that is not on it never
//! leaves, including one added later, and
//! `every_settings_key_is_synced_or_kept_local_on_purpose` fails until a new
//! setting is put on one list or the other.

use super::collection::{Applied, Collection, LocalChange, LocalChanges, PulledRecord};
use super::store;
use crate::events::CoreEvent;
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::{AppPreferenceValues, ChatDefaults};
use rusqlite::{Connection, Transaction};
use serde_json::{json, Map, Value};
use std::sync::Mutex;

pub(crate) const NAME: &str = "settings";
const SCHEMA_VERSION: u32 = 1;
const SCOPE: &str = "account";

/// The module that owns a synced setting, and so reads and writes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Owner {
    /// `app_preferences`: look and transcript display.
    AppPreferences,
    /// `chat_defaults`: the application-wide new-chat defaults. A project's
    /// own defaults are keyed by a local project id and stay local.
    ChatDefaults,
}

impl Owner {
    /// The change-log id the triggers write for the owner's record.
    fn logged_as(self) -> &'static str {
        match self {
            Owner::AppPreferences => "app_preferences_v1",
            Owner::ChatDefaults => "chat_defaults_v1",
        }
    }
}

/// One synced setting: its record id, its owner, the field in the owner's
/// record (its wire name), and what values it takes.
pub(crate) struct Synced {
    pub id: &'static str,
    pub owner: Owner,
    pub field: &'static str,
    pub values: &'static str,
}

pub(crate) const SYNCED: &[Synced] = &[
    Synced { id: "app.theme", owner: Owner::AppPreferences, field: "theme", values: "system, light or dark" },
    Synced { id: "app.skin", owner: Owner::AppPreferences, field: "skin", values: "graphite, vibrancy or omarchy" },
    Synced { id: "app.show_thinking", owner: Owner::AppPreferences, field: "showThinking", values: "true or false" },
    Synced { id: "app.auto_expand_edits", owner: Owner::AppPreferences, field: "autoExpandEdits", values: "true or false" },
    Synced { id: "app.tool_calls_in_chat", owner: Owner::AppPreferences, field: "toolCallsInChat", values: "showAll, hideSuccessful, hideAll or zen" },
    Synced { id: "app.caret", owner: Owner::AppPreferences, field: "caret", values: "{style, blinking, motion, width, color}: the composer caret" },
    Synced { id: "chat.create_worktree", owner: Owner::ChatDefaults, field: "createWorktree", values: "true or false" },
    Synced { id: "chat.active_turn_input", owner: Owner::ChatDefaults, field: "activeTurnInput", values: "steer or queue" },
];

/// Settings that stay on this Mac: (where, field, why). `*` is every column
/// of a settings table.
pub(crate) const STAYS_LOCAL: &[(&str, &str, &str)] = &[
    ("app_preferences", "allowDeviceTools", "lets chats drive the Android devices on this Mac: a security choice made per Mac"),
    ("app_preferences", "allowOpencodeAppCourier", "lets personal apps reach servers only OpenCode connects to: a security choice made per Mac"),
    ("app_preferences", "benchProof", "makes benchmarks on this Mac spend more: a cost choice made per Mac"),
    ("app_preferences", "warmStart", "names agents installed on this Mac"),
    ("app_preferences", "folderTrust", "lets a folder on this Mac run its own hooks: a security choice made per Mac"),
    ("chat_defaults", "target", "can name an agent defined only on this Mac"),
    ("chat_defaults", "model", "names this Mac's model install and login"),
    ("chat_defaults", "effort", "belongs to the model, which stays local"),
    ("chat_defaults", "access", "execution authority is never imported from another device"),
    ("memory_model_settings", "*", "names a harness and model installed on this Mac"),
    ("memory_extraction_settings", "*", "names a harness and model installed on this Mac"),
    ("memory_consolidation_settings", "*", "names a harness and model, and budgets this Mac's own jobs"),
    ("memory_retention_settings", "*", "local retention thresholds and proposal limits for this Mac"),
    ("memory_injection_settings", "*", "controls whether this Mac injects memories into local chats"),
    ("routing_evaluation_settings", "*", "names a harness and model installed on this Mac"),
    ("configuration_entries/phone_link", "*", "letting phones on the network into this Mac, and its port, are chosen per Mac"),
    ("configuration_entries/slack_bot", "*", "one Slack app answers from one Mac, whose Keychain holds its tokens"),
    ("configuration_entries/theme_v1", "*", "a theme stays on this Mac until the person shares it"),
    ("configuration_entries/theme_state_v1", "*", "names themes saved on this Mac"),
    ("configuration_entries/theme_draft_v1", "*", "a theme a chat proposed on this Mac, not saved yet"),
    ("configuration_entries/theme_page_v1", "*", "which page a theme of this Mac was shared on"),
    ("configuration_entries/theme_local_css_v1", "*", "the CSS of a theme from when Bridge said it stays on this Mac"),
    ("configuration_entries/theme_damaged_v1", "*", "copies of records this Mac could not read"),
];

fn owner_values(db: &Connection, owner: Owner) -> Result<Map<String, Value>, BridgeError> {
    let value = match owner {
        Owner::AppPreferences => serde_json::to_value(crate::app_preferences::read(db)?.values),
        Owner::ChatDefaults => serde_json::to_value(crate::chat_defaults::application_defaults(db)?),
    }
    .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    Ok(match value {
        Value::Object(map) => map,
        _ => Map::new(),
    })
}

/// Write `values` back through the owner. `Err` with a refusal when the owner
/// does not accept them; `Ok(true)` when something changed.
fn write_owner(db: &Connection, owner: Owner, values: Map<String, Value>) -> Result<Result<bool, String>, BridgeError> {
    let refused = || "A setting from another device has a value this version of Bridge does not accept, so it was not applied.".to_owned();
    Ok(match owner {
        Owner::AppPreferences => match serde_json::from_value::<AppPreferenceValues>(Value::Object(values)) {
            Ok(values) => Ok(crate::app_preferences::replace_values(db, values)?),
            Err(_) => Err(refused()),
        },
        Owner::ChatDefaults => match serde_json::from_value::<ChatDefaults>(Value::Object(values)) {
            Ok(defaults) => match crate::chat_defaults::replace_application_defaults(db, defaults) {
                Ok(changed) => Ok(changed),
                Err(BridgeError::Invalid(_)) => Err(refused()),
                Err(error) => return Err(error),
            },
            Err(_) => Err(refused()),
        },
    })
}

#[derive(Default)]
pub(crate) struct Settings {
    /// Owners written by the page being applied, for `applied`.
    touched: Mutex<Vec<Owner>>,
}

impl Settings {
    fn apply(&self, tx: &Transaction<'_>, record_id: &str, scope_key: &str, value: Option<&Value>) -> Result<Applied, BridgeError> {
        // A key a newer Bridge syncs and this one does not know: ignored.
        let Some(setting) = SYNCED.iter().find(|setting| setting.id == record_id) else { return Ok(Applied::Done) };
        if scope_key != SCOPE {
            return Ok(Applied::Refused("A setting from another device came with a scope this version of Bridge does not use, so it was not applied.".into()));
        }
        let mut values = owner_values(tx, setting.owner)?;
        match value {
            Some(value) => values.insert(setting.field.into(), value.clone()),
            None => values.remove(setting.field),
        };
        match write_owner(tx, setting.owner, values)? {
            Ok(changed) => {
                if changed {
                    let mut touched = self.touched.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    if !touched.contains(&setting.owner) {
                        touched.push(setting.owner);
                    }
                }
                Ok(Applied::Done)
            }
            Err(refusal) => Ok(Applied::Refused(refusal)),
        }
    }
}

impl Collection for Settings {
    fn name(&self) -> &'static str {
        NAME
    }

    fn schema_version(&self) -> u32 {
        SCHEMA_VERSION
    }

    fn changes_since(&self, db: &Connection, watermark: Option<&str>) -> Result<LocalChanges, BridgeError> {
        let (owners, top): (Vec<&str>, i64) = match watermark.and_then(|mark| mark.parse::<i64>().ok()) {
            Some(after) => {
                let (logged, top) = store::local_changes(db, NAME, after)?;
                let owners = [Owner::AppPreferences, Owner::ChatDefaults]
                    .into_iter()
                    .map(Owner::logged_as)
                    .filter(|name| logged.iter().any(|logged| logged == name))
                    .collect();
                (owners, top)
            }
            None => (vec![Owner::AppPreferences.logged_as(), Owner::ChatDefaults.logged_as()], store::latest_change(db, NAME)?),
        };
        let mut changes = Vec::new();
        for owner in [Owner::AppPreferences, Owner::ChatDefaults].into_iter().filter(|owner| owners.contains(&owner.logged_as())) {
            let values = owner_values(db, owner)?;
            for setting in SYNCED.iter().filter(|setting| setting.owner == owner) {
                changes.push(LocalChange {
                    record_id: setting.id.into(),
                    scope_key: SCOPE.into(),
                    payload: values.get(setting.field).filter(|value| !value.is_null()).map(|value| json!({ "value": value })),
                });
            }
        }
        Ok(LocalChanges { changes, refused: Vec::new(), watermark: Some(top.to_string()) })
    }

    fn apply_record(&self, tx: &Transaction<'_>, record: &PulledRecord<'_>) -> Result<Applied, BridgeError> {
        match record.payload.get("value") {
            Some(value) if !value.is_null() => self.apply(tx, record.record_id, record.scope_key, Some(value)),
            _ => Ok(Applied::Refused("A setting from another device came without a value, so it was not applied.".into())),
        }
    }

    fn apply_tombstone(&self, tx: &Transaction<'_>, record_id: &str) -> Result<Applied, BridgeError> {
        self.apply(tx, record_id, SCOPE, None)
    }

    fn applied(&self, core: &BridgeCore) {
        let owners = std::mem::take(&mut *self.touched.lock().unwrap_or_else(|poisoned| poisoned.into_inner()));
        for owner in owners {
            core.events.publish(match owner {
                Owner::AppPreferences => CoreEvent::AppPreferencesChanged,
                Owner::ChatDefaults => CoreEvent::StateChanged,
            });
        }
    }
}
