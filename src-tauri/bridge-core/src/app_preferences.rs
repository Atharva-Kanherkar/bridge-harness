//! The app preferences record: theme, skin and transcript display. The app draws these itself, but the core keeps the record of them
//! so a chat (through `settings_change`), a second window or the web client can
//! change them. Each window caches the values in localStorage only to paint its
//! first frame, and follows `config/app_preferences_changed` after that.

use bridge_protocol::messages::{AppPreferenceValues, AppPreferences};
use rusqlite::{params, Connection, OptionalExtension};

use crate::BridgeError;

const KIND: &str = "app_preferences_v1";
const ID: &str = "application";

pub fn read(db: &Connection) -> Result<AppPreferences, BridgeError> {
    let payload: Option<String> = db
        .query_row("SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2", params![KIND, ID], |row| row.get(0))
        .optional()?;
    // A record this build cannot read is treated as unset rather than failing
    // the app: every value has a built-in default.
    Ok(payload.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default())
}

/// Whether the person chose to start `harness` while a new chat's first
/// message is typed. False when they said no or were never asked.
pub fn warm_start_on(values: &AppPreferenceValues, harness: &str) -> bool {
    values.warm_start.as_ref().and_then(|choices| choices.get(harness)).copied() == Some(true)
}

/// Merge the keys `values` sets into the record. A save that changes nothing
/// keeps the revision, so a window echoing what it was just sent is a no-op.
pub fn save(db: &Connection, values: &AppPreferenceValues) -> Result<(AppPreferences, bool), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let current = read(&transaction)?;
    let mut next = current.values.clone();
    macro_rules! merge {
        ($($field:ident),*) => { $(if values.$field.is_some() { next.$field = values.$field; })* };
    }
    merge!(theme, skin, show_thinking, auto_expand_edits, tool_calls_in_chat, caret, allow_opencode_app_courier, allow_device_tools, bench_proof);
    // One agent's choice at a time: a window that saves one never undoes
    // another window's choice for a different agent.
    if let Some(choices) = &values.warm_start {
        next.warm_start.get_or_insert_with(Default::default).extend(choices.iter().map(|(id, on)| (id.clone(), *on)));
    }
    // One folder's answer at a time, for the same reason.
    if let Some(answers) = &values.folder_trust {
        next.folder_trust.get_or_insert_with(Default::default).extend(answers.iter().map(|(folder, trusted)| (folder.clone(), *trusted)));
    }
    if next == current.values {
        return Ok((current, false));
    }
    let record = AppPreferences {
        revision: current.revision.checked_add(1).ok_or_else(|| BridgeError::Invalid("App preferences revision exhausted".into()))?,
        values: next,
    };
    let payload = serde_json::to_string(&record).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    transaction.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,?3,datetime('now'),datetime('now')) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![KIND, ID, payload],
    )?;
    transaction.commit()?;
    Ok((record, true))
}

/// Replace the values with `values` as a whole, for a value synced from
/// another Mac (which may unset a key, as `save` cannot). Bumps the revision
/// only on a change. `true` when something changed.
pub(crate) fn replace_values(db: &Connection, values: AppPreferenceValues) -> Result<bool, BridgeError> {
    let current = read(db)?;
    if values == current.values {
        return Ok(false);
    }
    let record = AppPreferences {
        revision: current.revision.checked_add(1).ok_or_else(|| BridgeError::Invalid("App preferences revision exhausted".into()))?,
        values,
    };
    let payload = serde_json::to_string(&record).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,?3,datetime('now'),datetime('now')) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![KIND, ID, payload],
    )?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_protocol::messages::{CaretBlinking, CaretColor, CaretMotion, CaretPreference, CaretStyle, CaretWidth, ThemePreference, ThemeSkin, ToolCallsInChat};

    #[test]
    fn save_merges_present_keys_and_bumps_the_revision_only_on_change() {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        assert_eq!(read(&db).unwrap(), AppPreferences::default());

        let (saved, changed) = save(&db, &AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() }).unwrap();
        assert!(changed);
        assert_eq!(saved.revision, 1);

        let (saved, changed) = save(&db, &AppPreferenceValues { skin: Some(ThemeSkin::Vibrancy), ..Default::default() }).unwrap();
        assert!(changed);
        assert_eq!(saved.revision, 2);
        assert_eq!(saved.values.theme, Some(ThemePreference::Dark), "an absent key keeps its value");
        assert_eq!(saved.values.skin, Some(ThemeSkin::Vibrancy));

        let (again, changed) = save(&db, &AppPreferenceValues { theme: Some(ThemePreference::Dark), ..Default::default() }).unwrap();
        assert!(!changed, "an echo of the current value is not a change");
        assert_eq!(again.revision, 2);
        assert_eq!(read(&db).unwrap(), again);
    }

    #[test]
    fn every_preference_a_save_carries_is_kept() {
        // A field left out of `merge!` is accepted, answered and lost.
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        let all = AppPreferenceValues {
            theme: Some(ThemePreference::Light),
            skin: Some(ThemeSkin::Graphite),
            effort_selector: (),
            show_thinking: Some(false),
            auto_expand_edits: Some(true),
            tool_calls_in_chat: Some(ToolCallsInChat::Zen),
            caret: Some(CaretPreference {
                style: CaretStyle::Underline,
                blinking: CaretBlinking::Expand,
                motion: CaretMotion::On,
                width: CaretWidth::try_from(4).unwrap(),
                color: CaretColor::Accent,
            }),
            allow_opencode_app_courier: Some(true),
            allow_device_tools: Some(true),
            bench_proof: Some(true),
            warm_start: Some([("antigravity-acp".to_owned(), true)].into()),
            folder_trust: Some([("/work/repo".to_owned(), true)].into()),
        };
        assert_eq!(save(&db, &all).unwrap().0.values, all);
        assert_eq!(read(&db).unwrap().values, all);
    }

    #[test]
    fn a_warm_start_choice_merges_by_agent_and_unasked_is_off() {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        let choose = |id: &str, on: bool| AppPreferenceValues { warm_start: Some([(id.to_owned(), on)].into()), ..Default::default() };
        assert!(!warm_start_on(&read(&db).unwrap().values, "antigravity-acp"), "never asked is off");
        save(&db, &choose("antigravity-acp", true)).unwrap();
        save(&db, &choose("gemini", false)).unwrap();
        let values = read(&db).unwrap().values;
        assert_eq!(values.warm_start, Some([("antigravity-acp".to_owned(), true), ("gemini".to_owned(), false)].into()), "one agent's save keeps the other's");
        assert!(warm_start_on(&values, "antigravity-acp"));
        assert!(!warm_start_on(&values, "gemini"));
        let (_, changed) = save(&db, &choose("antigravity-acp", true)).unwrap();
        assert!(!changed, "the same choice again is no change");
        save(&db, &choose("antigravity-acp", false)).unwrap();
        assert!(!warm_start_on(&read(&db).unwrap().values, "antigravity-acp"), "turned off");
    }

    #[test]
    fn a_folder_trust_answer_merges_by_folder() {
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        let answer = |folder: &str, trusted: bool| AppPreferenceValues { folder_trust: Some([(folder.to_owned(), trusted)].into()), ..Default::default() };
        save(&db, &answer("/work/a", true)).unwrap();
        save(&db, &answer("/work/b", false)).unwrap();
        save(&db, &answer("/work/a", false)).unwrap();
        assert_eq!(read(&db).unwrap().values.folder_trust, Some([("/work/a".to_owned(), false), ("/work/b".to_owned(), false)].into()));
    }
}
