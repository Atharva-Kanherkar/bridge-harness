use bridge_protocol::messages::{AppPreferenceValues, AppPreferences};
use rusqlite::{params, Connection, OptionalExtension};

use crate::BridgeError;

const KIND: &str = "app_preferences_v1";
const ID: &str = "application";

pub fn read(db: &Connection) -> Result<AppPreferences, BridgeError> {
    let payload: Option<String> = db
        .query_row("SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2", params![KIND, ID], |row| row.get(0))
        .optional()?;
    Ok(payload.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default())
}

pub fn warm_start_on(values: &AppPreferenceValues, harness: &str) -> bool {
    values.warm_start.as_ref().and_then(|choices| choices.get(harness)).copied() == Some(true)
}

pub fn save(db: &Connection, values: &AppPreferenceValues) -> Result<(AppPreferences, bool), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let current = read(&transaction)?;
    let mut next = current.values.clone();
    macro_rules! merge {
        ($($field:ident),*) => { $(if values.$field.is_some() { next.$field = values.$field; })* };
    }
    merge!(theme, skin, show_thinking, auto_expand_edits, tool_calls_in_chat, allow_opencode_app_courier, allow_device_tools);
    if let Some(choices) = &values.warm_start {
        next.warm_start.get_or_insert_with(Default::default).extend(choices.iter().map(|(id, on)| (id.clone(), *on)));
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
    use bridge_protocol::messages::{ThemePreference, ThemeSkin, ToolCallsInChat};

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
        let db = crate::store::open(std::path::Path::new(":memory:")).unwrap();
        let all = AppPreferenceValues {
            theme: Some(ThemePreference::Light),
            skin: Some(ThemeSkin::Graphite),
            effort_selector: (),
            show_thinking: Some(false),
            auto_expand_edits: Some(true),
            tool_calls_in_chat: Some(ToolCallsInChat::Zen),
            allow_opencode_app_courier: Some(true),
            allow_device_tools: Some(true),
            warm_start: Some([("antigravity-acp".to_owned(), true)].into()),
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
}
