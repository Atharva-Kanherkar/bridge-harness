//! Everywhere's settings: one JSON blob in `configuration_entries`, like the
//! composer's suggestion settings, read with safe defaults when absent.

use bridge_protocol::messages::{
    AppshotDestination, EverywhereAccess, EverywhereCaptureLevel, EverywhereConnectorLookups, EverywhereSettings,
};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};

use crate::BridgeError;

const SETTINGS_KIND: &str = "everywhere";
const SETTINGS_ID: &str = "settings";

pub const DEFAULT_PROVIDER: &str = "claude";
pub const DEFAULT_MODEL: &str = "haiku";
pub const DEFAULT_PAUSE_MS: u32 = 450;
pub const MIN_PAUSE_MS: u32 = 200;
pub const MAX_PAUSE_MS: u32 = 2_000;
/// The edge handle's pause.
pub const HANDLE_PAUSE_MINUTES: i64 = 60;

/// A fresh install: off, with every other choice already sensible so turning
/// it on is the only step.
pub fn default_settings() -> EverywhereSettings {
    EverywhereSettings {
        enabled: false,
        provider: DEFAULT_PROVIDER.into(),
        model: DEFAULT_MODEL.into(),
        tab_twice: true,
        ask_enabled: true,
        ask_include_front_app: true,
        hide_from_screen_share: true,
        capture_level: EverywhereCaptureLevel::Shared,
        default_access: EverywhereAccess::Suggest,
        pause_ms: DEFAULT_PAUSE_MS,
        paused: false,
        paused_until: None,
        show_edge_handle: true,
        apps: Vec::new(),
        connector_lookups: EverywhereConnectorLookups::Ask,
        connectors: Vec::new(),
        unrestricted_harnesses: Vec::new(),
        appshots: false,
        appshot_destination: AppshotDestination::Automatic,
    }
}

/// The stored settings, or `None` before the first save.
pub fn stored(db: &Connection) -> Result<Option<EverywhereSettings>, BridgeError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2",
            params![SETTINGS_KIND, SETTINGS_ID],
            |row| row.get(0),
        )
        .optional()?;
    // A payload this build cannot read (written by a newer one, or damaged)
    // reads as defaults rather than failing every keystroke: off is safe.
    Ok(payload.and_then(|payload| serde_json::from_str(&payload).ok()))
}

/// The settings to act on: stored, or the defaults.
pub fn read(db: &Connection) -> Result<(bool, EverywhereSettings), BridgeError> {
    Ok(match stored(db)? {
        Some(settings) => (true, settings),
        None => (false, default_settings()),
    })
}

pub fn validate(settings: &EverywhereSettings) -> Result<(), String> {
    if settings.provider.trim().is_empty() {
        return Err("Everywhere needs a model provider".into());
    }
    if settings.model.trim().is_empty() {
        return Err("Everywhere needs a model".into());
    }
    if !(MIN_PAUSE_MS..=MAX_PAUSE_MS).contains(&settings.pause_ms) {
        return Err(format!(
            "the typing pause must be between {MIN_PAUSE_MS} and {MAX_PAUSE_MS} ms, not {}",
            settings.pause_ms
        ));
    }
    if let Some(until) = &settings.paused_until {
        DateTime::parse_from_rfc3339(until).map_err(|_| format!("the pause end `{until}` is not a date and time"))?;
    }
    for rule in &settings.apps {
        if rule.bundle_id.trim().is_empty() {
            return Err("an app rule needs a bundle identifier".into());
        }
        if super::policy::is_hard_skipped(&rule.bundle_id) && rule.access != EverywhereAccess::Off {
            return Err(format!(
                "{} is a password manager; Everywhere never reads it",
                if rule.name.trim().is_empty() { rule.bundle_id.as_str() } else { rule.name.as_str() }
            ));
        }
    }
    let mut seen = std::collections::HashSet::new();
    for rule in &settings.apps {
        if !seen.insert(rule.bundle_id.trim().to_ascii_lowercase()) {
            return Err(format!("{} has two rules", rule.bundle_id));
        }
    }
    for rule in &settings.connectors {
        if rule.harness.trim().is_empty() || rule.server.trim().is_empty() {
            return Err("a connector switch needs its harness and server".into());
        }
    }
    let mut allowed = std::collections::HashSet::new();
    for harness in &settings.unrestricted_harnesses {
        if !super::connectors::runs_unrestricted(harness) {
            return Err(format!("Everywhere cannot use {harness}'s connectors without read-only limits"));
        }
        if !allowed.insert(harness.as_str()) {
            return Err(format!("{harness} is allowed twice"));
        }
    }
    Ok(())
}

pub fn write(db: &Connection, settings: &EverywhereSettings) -> Result<(), BridgeError> {
    validate(settings).map_err(BridgeError::Invalid)?;
    let payload = serde_json::to_string(settings)
        .map_err(|error| BridgeError::Invalid(format!("Everywhere settings could not be saved: {error}")))?;
    let now = Utc::now().to_rfc3339();
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?4)
         ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![SETTINGS_KIND, SETTINGS_ID, payload, now],
    )?;
    Ok(())
}

/// Paused right now: by hand with no end, or until a time still ahead.
pub fn is_paused(settings: &EverywhereSettings, now: DateTime<Utc>) -> bool {
    if !settings.paused {
        return false;
    }
    match settings.paused_until.as_deref().map(DateTime::parse_from_rfc3339) {
        None => true,
        Some(Ok(until)) => until.with_timezone(&Utc) > now,
        // Unreadable ends are refused on save; one that got in anyway pauses,
        // which is the safe reading.
        Some(Err(_)) => true,
    }
}

/// Why a request is refused before anything is read, if it is.
pub fn refusal(settings: &EverywhereSettings, now: DateTime<Utc>) -> Option<&'static str> {
    if !settings.enabled {
        return Some("Everywhere is turned off");
    }
    if is_paused(settings, now) {
        return Some("Everywhere is paused");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_protocol::messages::{EverywhereAppRule, EverywhereConnectorRule};

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE configuration_entries(kind TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,
             created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(kind,id));",
        )
        .unwrap();
        db
    }

    #[test]
    fn fresh_install_reads_safe_defaults() {
        let db = db();
        let (configured, settings) = read(&db).unwrap();
        assert!(!configured);
        assert!(!settings.enabled);
        assert_eq!((settings.provider.as_str(), settings.model.as_str()), ("claude", "haiku"));
        assert!(settings.tab_twice && settings.ask_enabled && settings.ask_include_front_app && settings.hide_from_screen_share);
        assert_eq!(settings.capture_level, EverywhereCaptureLevel::Shared);
        assert_eq!(settings.default_access, EverywhereAccess::Suggest);
        assert_eq!(settings.pause_ms, 450);
        assert!(!settings.paused && settings.paused_until.is_none() && settings.apps.is_empty());
        assert_eq!(settings.connector_lookups, EverywhereConnectorLookups::Ask);
        assert!(settings.connectors.is_empty() && settings.show_edge_handle);
        assert!(settings.unrestricted_harnesses.is_empty(), "no harness runs without read-only limits until the person allows it");

        let mut saved = settings.clone();
        saved.enabled = true;
        write(&db, &saved).unwrap();
        assert_eq!(read(&db).unwrap(), (true, saved));
        // A payload a newer build wrote that this one cannot read is off.
        db.execute("UPDATE configuration_entries SET payload='{\"enabled\":true,\"novel\":1}'", []).unwrap();
        assert_eq!(read(&db).unwrap(), (false, default_settings()));
    }

    #[test]
    fn validation_rejects_bad_values() {
        let good = default_settings();
        assert!(validate(&good).is_ok());
        let check = |edit: &dyn Fn(&mut EverywhereSettings)| {
            let mut settings = default_settings();
            edit(&mut settings);
            validate(&settings)
        };
        assert!(check(&|s| s.provider = " ".into()).is_err());
        assert!(check(&|s| s.model = String::new()).is_err());
        assert!(check(&|s| s.pause_ms = 199).is_err());
        assert!(check(&|s| s.pause_ms = 2_001).is_err());
        assert!(check(&|s| s.pause_ms = 200).is_ok());
        assert!(check(&|s| s.pause_ms = 2_000).is_ok());
        assert!(check(&|s| s.paused_until = Some("tomorrow".into())).is_err());
        assert!(check(&|s| s.paused_until = Some("2026-12-05T10:00:00Z".into())).is_ok());
        let app = |bundle: &str, access| EverywhereAppRule { bundle_id: bundle.into(), name: "App".into(), access };
        assert!(check(&|s| s.apps = vec![app(" ", EverywhereAccess::Suggest)]).is_err());
        assert!(check(&|s| s.apps = vec![app("com.bitwarden.desktop", EverywhereAccess::Suggest)]).is_err());
        assert!(check(&|s| s.apps = vec![app("com.bitwarden.desktop", EverywhereAccess::Off)]).is_ok(), "turning one off is allowed");
        assert!(check(&|s| s.apps = vec![app("com.apple.mail", EverywhereAccess::Off), app("COM.APPLE.MAIL", EverywhereAccess::Remember)]).is_err());
        let connector = |harness: &str, server: &str| EverywhereConnectorRule { harness: harness.into(), server: server.into(), enabled: false };
        assert!(check(&|s| s.connectors = vec![connector("claude", "")]).is_err());
        assert!(check(&|s| s.connectors = vec![connector("", "linear")]).is_err());
        assert!(check(&|s| s.connectors = vec![connector("claude", "claude.ai Linear")]).is_ok());
        assert!(check(&|s| s.unrestricted_harnesses = vec!["codex".into()]).is_ok());
        assert!(check(&|s| s.unrestricted_harnesses = vec!["codex".into(), "codex".into()]).is_err());
        for harness in ["claude", "opencode", "Codex", " codex", ""] {
            assert!(check(&|s| s.unrestricted_harnesses = vec![harness.into()]).is_err(), "{harness:?}");
        }
        let db = db();
        let mut bad = default_settings();
        bad.pause_ms = 5;
        assert!(write(&db, &bad).is_err());
        assert_eq!(read(&db).unwrap().0, false, "a refused save stores nothing");
    }

    #[test]
    fn pause_is_active_until_its_end() {
        let now = DateTime::parse_from_rfc3339("2026-12-05T10:00:00Z").unwrap().with_timezone(&Utc);
        let mut settings = default_settings();
        settings.enabled = true;
        assert!(!is_paused(&settings, now));
        assert_eq!(refusal(&settings, now), None);
        settings.paused = true;
        assert!(is_paused(&settings, now), "paused with no end lasts until resumed");
        settings.paused_until = Some("2026-12-05T10:00:01Z".into());
        assert!(is_paused(&settings, now));
        assert_eq!(refusal(&settings, now), Some("Everywhere is paused"));
        settings.paused_until = Some("2026-12-05T10:00:00Z".into());
        assert!(!is_paused(&settings, now), "a pause ends at its end");
        settings.paused_until = Some("2026-12-05T09:00:00Z".into());
        assert!(!is_paused(&settings, now));
        settings.paused = false;
        settings.paused_until = Some("2026-12-05T11:00:00Z".into());
        assert!(!is_paused(&settings, now), "an end without the pause flag is not a pause");
        settings.enabled = false;
        assert_eq!(refusal(&settings, now), Some("Everywhere is turned off"));
    }
}
