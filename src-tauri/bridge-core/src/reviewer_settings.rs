use crate::{delegation, BridgeError};
use bridge_protocol::messages::{self as wire, ReviewerHarnessSettings, ReviewerSettings};
use rusqlite::{params, Connection, OptionalExtension};

const KIND: &str = "reviewer_settings";
const ID: &str = "global";
const MAX_PROMPT_CHARS: usize = 20_000;

pub fn load(db: &Connection) -> Result<ReviewerSettings, BridgeError> {
    let payload: Option<String> = db
        .query_row(
            "SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2",
            params![KIND, ID],
            |row| row.get(0),
        )
        .optional()?;
    payload
        .map(|payload| serde_json::from_str(&payload).map_err(|error| BridgeError::Invalid(error.to_string())))
        .unwrap_or_else(|| Ok(ReviewerSettings::default()))
}

pub fn canonical_harness(id: &str) -> Option<String> {
    let lower = id.trim().to_ascii_lowercase();
    if matches!(lower.as_str(), "bugbot" | "cursor-bugbot" | "cursor_bugbot") {
        return Some("cursor-bugbot".into());
    }
    crate::delegation::normalize_harness(id)
}

pub fn save(db: &Connection, settings: &ReviewerSettings) -> Result<ReviewerSettings, BridgeError> {
    let mut canonical: std::collections::BTreeMap<String, ReviewerHarnessSettings> =
        std::collections::BTreeMap::new();
    for (id, entry) in &settings.harnesses {
        match canonical_harness(id) {
            Some(canonical_id) => {
                canonical
                    .entry(canonical_id)
                    .and_modify(|existing: &mut ReviewerHarnessSettings| {
                        if existing.model.is_none() {
                            existing.model = entry.model.clone();
                        }
                        if existing.effort.is_none() {
                            existing.effort = entry.effort;
                        }
                    })
                    .or_insert_with(|| entry.clone());
            }
            None => {
                return Err(BridgeError::Invalid(format!(
                    "Unknown reviewer harness `{id}`"
                )));
            }
        }
    }
    if settings.system_prompt.chars().count() > MAX_PROMPT_CHARS {
        return Err(BridgeError::Invalid(format!(
            "The reviewer prompt is longer than {MAX_PROMPT_CHARS} characters"
        )));
    }
    let mut normalized = settings.clone();
    normalized.system_prompt = normalized.system_prompt.trim().to_owned();
    normalized.harnesses = canonical;
    for entry in normalized.harnesses.values_mut() {
        if entry.model.as_deref().is_some_and(|model| model.trim().is_empty()) {
            entry.model = None;
        }
    }
    normalized
        .harnesses
        .retain(|_, entry| *entry != ReviewerHarnessSettings::default());
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?4) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![
            KIND,
            ID,
            serde_json::to_string(&normalized).map_err(|error| BridgeError::Invalid(error.to_string()))?,
            chrono::Utc::now().to_rfc3339()
        ],
    )?;
    load(db)
}

pub fn view(settings: ReviewerSettings) -> wire::ReviewerSettingsResult {
    wire::ReviewerSettingsResult {
        settings,
        default_system_prompt: crate::reviews::session::REVIEW_INSTRUCTIONS.into(),
    }
}

pub fn effort_from_wire(effort: wire::Effort) -> delegation::Effort {
    match effort {
        wire::Effort::Low => delegation::Effort::Low,
        wire::Effort::Medium => delegation::Effort::Medium,
        wire::Effort::High => delegation::Effort::High,
        wire::Effort::Xhigh => delegation::Effort::Xhigh,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> (tempfile::TempDir, Connection) {
        let scratch = tempfile::tempdir().unwrap();
        let db = crate::store::open(&scratch.path().join("test.db")).unwrap();
        (scratch, db)
    }

    #[test]
    fn round_trips_and_defaults() {
        let (_scratch, db) = db();
        assert_eq!(load(&db).unwrap(), ReviewerSettings::default());
        let mut settings = ReviewerSettings::default();
        settings.harnesses.insert(
            "codex".into(),
            ReviewerHarnessSettings { model: Some("gpt-5-codex".into()), effort: Some(wire::Effort::Xhigh) },
        );
        settings.harnesses.insert("claude".into(), ReviewerHarnessSettings { model: Some("  ".into()), effort: None });
        settings.system_prompt = "  Review #{number} for security only.  ".into();
        let stored = save(&db, &settings).unwrap();
        assert_eq!(stored.harnesses.len(), 1);
        assert_eq!(stored.harnesses["codex"].model.as_deref(), Some("gpt-5-codex"));
        assert_eq!(stored.system_prompt, "Review #{number} for security only.");
        assert_eq!(load(&db).unwrap(), stored);
    }

    #[test]
    fn rejects_unknown_harnesses_and_oversized_prompts() {
        let (_scratch, db) = db();
        let mut unknown = ReviewerSettings::default();
        unknown.harnesses.insert("shell".into(), ReviewerHarnessSettings::default());
        assert!(save(&db, &unknown).unwrap_err().to_string().contains("Unknown reviewer harness"));
        let long = ReviewerSettings { system_prompt: "x".repeat(MAX_PROMPT_CHARS + 1), ..Default::default() };
        assert!(save(&db, &long).unwrap_err().to_string().contains("longer than"));
        assert_eq!(load(&db).unwrap(), ReviewerSettings::default(), "a refused save stores nothing");
    }

    #[test]
    fn harness_keys_are_canonicalized_through_the_shared_normalizer() {
        let (_scratch, db) = db();
        let mut settings = ReviewerSettings::default();
        settings.harnesses.insert(
            "claude-code".into(),
            ReviewerHarnessSettings { model: Some("m".into()), effort: None },
        );
        settings.harnesses.insert(
            "bugbot".into(),
            ReviewerHarnessSettings { model: None, effort: Some(wire::Effort::High) },
        );
        let stored = save(&db, &settings).unwrap();
        assert!(stored.harnesses.contains_key("claude"), "aliases fold to the canonical id");
        assert!(stored.harnesses.contains_key("cursor-bugbot"), "the bugbot github_review accepts is not rejected");
        assert!(!stored.harnesses.contains_key("claude-code"));
        assert!(!stored.harnesses.contains_key("bugbot"));
    }

    #[test]
    fn the_default_instructions_shown_are_the_reviewers() {
        let shown = view(ReviewerSettings::default());
        assert_eq!(shown.default_system_prompt, crate::reviews::session::REVIEW_INSTRUCTIONS);
        assert!(!shown.default_system_prompt.contains("gh pr"), "the reviewer never runs gh");
    }
}
