//! Saved color themes and which one is used for light and for dark.
//!
//! One record per theme and one for the choice, all in `configuration_entries`,
//! so an older Bridge still opens the database and ignores them. They are kept
//! out of the app preferences record on purpose: an older Bridge resets that
//! whole record when it holds a field it does not know.
//!
//! Every write names the revision it was based on and lands only if that is
//! still the current one, so two windows cannot undo each other.

pub mod check;
pub mod draft;
pub mod link;
pub mod open_vsx;
pub mod lists;
pub mod share;

use bridge_protocol::messages::{ThemeAppearance, ThemeFile, ThemeLibrary, ThemeState, ThemeWriteOutcome, ThemeWriteResult};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::BridgeError;

const THEME: &str = "theme_v1";
const STATE: &str = "theme_state_v1";
const STATE_ID: &str = "application";
/// Copies of records that could not be read, made before writing over them.
const DAMAGED: &str = "theme_damaged_v1";
/// The CSS of a saved theme from when Bridge said it stays on this Mac, apart
/// from the theme. It is worn and edited as part of it, and leaves this Mac
/// only once the person changed it or said so ([`let_css_out`]).
const CSS_APART: &str = "theme_local_css_v1";
/// Every kind of theme record, for `agent_config::reset_all` to leave alone.
pub(crate) const KINDS: [&str; 6] = [THEME, STATE, DAMAGED, CSS_APART, draft::DRAFT, share::PAGE];
pub const MAX_THEMES: usize = 100;
/// The largest whole number every client can hold.
const MAX_REVISION: u64 = (1 << 53) - 1;

/// The state record. Read leniently: a newer Bridge may add to it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Stored {
    revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    light: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dark: Option<String>,
}

/// The payload of one record. `None` when there is no such record, and
/// `Some(None)` when it holds something other than text.
fn payload(db: &Connection, kind: &str, id: &str) -> Result<Option<Option<String>>, BridgeError> {
    Ok(db
        .query_row("SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2", params![kind, id], |row| {
            Ok(row.get_ref(0)?.as_str().ok().map(str::to_owned))
        })
        .optional()?)
}

fn readable(id: &str, payload: Option<&str>) -> Option<ThemeFile> {
    check::check_text(payload?).ok().filter(|theme| theme.id == id)
}

fn theme(db: &Connection, id: &str) -> Result<Option<ThemeFile>, BridgeError> {
    payload(db, THEME, id)?.and_then(|payload| readable(id, payload.as_deref())).map(|theme| with_css(db, theme).map(|(theme, _)| theme)).transpose()
}

/// A saved theme as it may leave this Mac: without CSS that is kept here.
fn outgoing(db: &Connection, id: &str) -> Result<Option<ThemeFile>, BridgeError> {
    Ok(payload(db, THEME, id)?.and_then(|payload| readable(id, payload.as_deref())))
}

/// The person let the CSS kept here go with its theme: it is part of it from
/// now on. False when there is none.
pub(crate) fn let_css_out(db: &Connection, id: &str) -> Result<bool, BridgeError> {
    let transaction = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let Some(saved) = outgoing(&transaction, id)? else { return Ok(false) };
    let (theme, true) = with_css(&transaction, saved)? else { return Ok(false) };
    write(&transaction, THEME, id, &theme)?;
    transaction.execute("DELETE FROM configuration_entries WHERE kind=?1 AND id=?2", params![CSS_APART, id])?;
    let mut stored = current(&transaction)?;
    stored.revision += 1;
    write(&transaction, STATE, STATE_ID, &stored)?;
    transaction.commit()?;
    Ok(true)
}

/// Whether this is, to the letter, CSS that some theme here keeps on this Mac.
fn is_kept_here(db: &Connection, css: &str) -> Result<bool, BridgeError> {
    let payload = serde_json::to_string(css).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM configuration_entries WHERE kind=?1 AND payload=?2)", params![CSS_APART, payload], |row| row.get(0))?)
}

/// `None` when the state record is there but cannot be read.
fn stored(db: &Connection) -> Result<Option<Stored>, BridgeError> {
    Ok(match payload(db, STATE, STATE_ID)? {
        None => Some(Stored::default()),
        Some(payload) => payload.and_then(|text| serde_json::from_str::<Stored>(&text).ok()).filter(|stored| stored.revision <= MAX_REVISION),
    })
}

fn has_colors_for(theme: &ThemeFile, appearance: ThemeAppearance) -> bool {
    theme.appearance == appearance
        || theme.variants.as_ref().is_some_and(|variants| match appearance {
            ThemeAppearance::Light => variants.light.is_some(),
            ThemeAppearance::Dark => variants.dark.is_some(),
        })
}

fn usable(db: &Connection, id: &str, appearance: ThemeAppearance) -> Result<bool, BridgeError> {
    let shipped = check::BUILT_IN_IDS.contains(&id) || (appearance == ThemeAppearance::Dark && check::SCENE_IDS.contains(&id));
    Ok(shipped || theme(db, id)?.is_some_and(|theme| has_colors_for(&theme, appearance)))
}

/// What clients see: a choice that names a theme they could not draw is
/// Bridge's own look. The record keeps the choice, for a theme that a newer
/// Bridge can read.
fn visible(db: &Connection, stored: &Stored) -> Result<ThemeState, BridgeError> {
    let choice = |id: &Option<String>, appearance| -> Result<Option<String>, BridgeError> {
        match id {
            Some(id) if usable(db, id, appearance)? => Ok(Some(id.clone())),
            _ => Ok(None),
        }
    };
    Ok(ThemeState { revision: stored.revision, light: choice(&stored.light, ThemeAppearance::Light)?, dark: choice(&stored.dark, ThemeAppearance::Dark)? })
}

/// Everything saved. `None` when the state record is damaged, which takes a
/// write to put right: [`repair`], then read again.
pub fn library(db: &Connection) -> Result<Option<ThemeLibrary>, BridgeError> {
    // One snapshot, so the revision is never newer than the themes beside it.
    let snapshot = db.unchecked_transaction()?;
    let Some(stored) = stored(&snapshot)? else { return Ok(None) };
    let Saved { themes, damaged, css_kept_here } = saved(&snapshot)?;
    Ok(Some(ThemeLibrary { state: visible(&snapshot, &stored)?, themes, damaged, css_kept_here }))
}

/// Puts the CSS that is kept apart into its theme, if a theme can hold it, and
/// says whether it did.
fn with_css(db: &Connection, theme: ThemeFile) -> Result<(ThemeFile, bool), BridgeError> {
    if theme.css.is_some() {
        return Ok((theme, false));
    }
    let Some(css) = payload(db, CSS_APART, &theme.id)?.flatten().and_then(|css| serde_json::from_str::<String>(&css).ok()) else { return Ok((theme, false)) };
    let whole = serde_json::to_value(ThemeFile { css: Some(css), ..theme.clone() }).ok().and_then(|file| check::check(&file).ok());
    Ok(whole.map_or((theme, false), |whole| (whole, true)))
}

/// The saved themes, the ids of those that cannot be read, and of those whose
/// CSS is kept on this Mac.
#[derive(Default)]
struct Saved {
    themes: Vec<ThemeFile>,
    damaged: Vec<String>,
    css_kept_here: Vec<String>,
}

fn saved(db: &Connection) -> Result<Saved, BridgeError> {
    let Saved { mut themes, mut damaged, mut css_kept_here } = Saved::default();
    let mut statement = db.prepare("SELECT CAST(id AS TEXT),payload FROM configuration_entries WHERE kind=?1 ORDER BY created_at,id")?;
    let mut rows = statement.query([THEME])?;
    while let Some(row) = rows.next()? {
        let id = String::from_utf8_lossy(row.get_ref(0)?.as_bytes().unwrap_or_default()).into_owned();
        match readable(&id, row.get_ref(1)?.as_str().ok()) {
            Some(theme) => {
                let (theme, kept) = with_css(db, theme)?;
                if kept {
                    css_kept_here.push(id);
                }
                themes.push(theme);
            }
            None => damaged.push(id),
        }
    }
    Ok(Saved { themes, damaged, css_kept_here })
}

/// Put a damaged state record aside and start again from the default look. The
/// new revision is the time in milliseconds, which is past any revision a
/// window can still hold.
pub fn repair(db: &Connection) -> Result<(), BridgeError> {
    let transaction = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    current(&transaction)?;
    transaction.commit()?;
    Ok(())
}

fn current(transaction: &Transaction<'_>) -> Result<Stored, BridgeError> {
    if let Some(stored) = stored(transaction)? {
        return Ok(stored);
    }
    put_aside(transaction, STATE, STATE_ID)?;
    let fresh = Stored { revision: chrono::Utc::now().timestamp_millis().unsigned_abs(), ..Default::default() };
    write(transaction, STATE, STATE_ID, &fresh)?;
    Ok(fresh)
}

fn put_aside(transaction: &Transaction<'_>, kind: &str, id: &str) -> Result<(), BridgeError> {
    transaction.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) SELECT ?1,?2,payload,created_at,updated_at FROM configuration_entries WHERE kind=?3 AND id=?4",
        params![DAMAGED, format!("{kind}/{id}/{}", uuid::Uuid::now_v7()), kind, id],
    )?;
    Ok(())
}

fn write(transaction: &Transaction<'_>, kind: &str, id: &str, value: &impl Serialize) -> Result<(), BridgeError> {
    let payload = serde_json::to_string(value).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    transaction.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at) VALUES(?1,?2,?3,?4,?4) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![kind, id, payload, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

/// Run `change` on the current state if `expected` is still its revision, and
/// commit what it did together with the next revision.
fn change(
    db: &Connection,
    expected: u64,
    change: impl FnOnce(&Transaction<'_>, &mut Stored) -> Result<ThemeWriteOutcome, BridgeError>,
) -> Result<ThemeWriteResult, BridgeError> {
    let transaction = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let mut stored = current(&transaction)?;
    let outcome = if stored.revision == expected { change(&transaction, &mut stored)? } else { ThemeWriteOutcome::Stale };
    if outcome == ThemeWriteOutcome::Applied {
        stored.revision += 1;
        write(&transaction, STATE, STATE_ID, &stored)?;
    }
    let state = visible(&transaction, &stored)?;
    transaction.commit()?;
    Ok(ThemeWriteResult { outcome, state })
}

/// Save a theme file under its id.
pub fn save(db: &Connection, expected: u64, file: &Value, replace: bool) -> Result<ThemeWriteResult, BridgeError> {
    let theme = check::check(file).map_err(|fault| BridgeError::Invalid(fault.to_string()))?;
    change(db, expected, |transaction, stored| {
        if let Some(payload) = payload(transaction, THEME, &theme.id)? {
            if !replace {
                return Ok(ThemeWriteOutcome::Exists);
            }
            if readable(&theme.id, payload.as_deref()).is_none() {
                put_aside(transaction, THEME, &theme.id)?;
            }
        }
        // CSS nobody touched keeps the promise it was saved under, in a copy as well.
        let kept = match &theme.css {
            Some(css) if is_kept_here(transaction, css)? => Some(css),
            _ => None,
        };
        if let Some(css) = kept {
            write(transaction, THEME, &theme.id, &ThemeFile { css: None, ..theme.clone() })?;
            write(transaction, CSS_APART, &theme.id, css)?;
        } else {
            write(transaction, THEME, &theme.id, &theme)?;
            transaction.execute("DELETE FROM configuration_entries WHERE kind=?1 AND id=?2", params![CSS_APART, theme.id])?;
        }
        within_limit(transaction)?;
        for (choice, appearance) in [(&mut stored.light, ThemeAppearance::Light), (&mut stored.dark, ThemeAppearance::Dark)] {
            if choice.as_ref() == Some(&theme.id) && !has_colors_for(&theme, appearance) {
                *choice = None;
            }
        }
        Ok(ThemeWriteOutcome::Applied)
    })
}

/// Called after writing. The error takes back everything the write did.
fn within_limit(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    let saved: usize = transaction.query_row("SELECT count(*) FROM configuration_entries WHERE kind=?1", [THEME], |row| row.get(0))?;
    if saved > MAX_THEMES {
        return Err(BridgeError::Invalid(format!("Bridge keeps up to {MAX_THEMES} themes. Remove one to save another.")));
    }
    Ok(())
}

/// Make `files` everything there is of one collection. A choice of a theme
/// that stays is kept, so adding a pack again does not change how Bridge looks.
pub fn save_pack(db: &Connection, expected: u64, collection: &str, files: &[Value]) -> Result<ThemeWriteResult, BridgeError> {
    let refused = |reason: &str| Err(BridgeError::Invalid(format!("These themes were not accepted: {reason}.")));
    let mut themes: Vec<ThemeFile> = Vec::new();
    for file in files {
        let theme = check::check(file).map_err(|fault| BridgeError::Invalid(fault.to_string()))?;
        let source = theme.source.as_ref();
        if theme.collection.as_ref().map(|own| own.id.as_str()) != Some(collection) {
            return refused("one belongs to another collection");
        }
        if source.and_then(|source| source.publisher.as_ref()).is_none() || !source.and_then(|source| source.license.as_deref()).is_some_and(|license| open_vsx::pack::LICENSES.contains(&license)) {
            return refused("one does not say who made it and that it may be copied");
        }
        if themes.iter().any(|other| other.id == theme.id) {
            return refused("two have the same id");
        }
        themes.push(theme);
    }
    change(db, expected, |transaction, stored| {
        let mut before = Vec::new();
        for saved in saved(transaction)?.themes {
            let own = saved.collection.as_ref().is_some_and(|own| own.id == collection);
            if own {
                before.push(saved.id);
            } else if themes.iter().any(|theme| theme.id == saved.id) {
                return Ok(ThemeWriteOutcome::Exists);
            }
        }
        for id in before.iter().filter(|id| !themes.iter().any(|theme| theme.id == **id)) {
            transaction.execute("DELETE FROM configuration_entries WHERE kind=?1 AND id=?2", params![THEME, id])?;
            transaction.execute("DELETE FROM configuration_entries WHERE kind=?1 AND id=?2", params![CSS_APART, id])?;
            share::forget(transaction, id)?;
        }
        for theme in &themes {
            if !before.contains(&theme.id) && payload(transaction, THEME, &theme.id)?.is_some() {
                put_aside(transaction, THEME, &theme.id)?;
            }
            write(transaction, THEME, &theme.id, theme)?;
        }
        within_limit(transaction)?;
        for (choice, appearance) in [(&mut stored.light, ThemeAppearance::Light), (&mut stored.dark, ThemeAppearance::Dark)] {
            let lost = |id: &String| before.contains(id) && !themes.iter().any(|theme| theme.id == *id && has_colors_for(theme, appearance));
            if choice.as_ref().is_some_and(lost) {
                *choice = None;
            }
        }
        Ok(ThemeWriteOutcome::Applied)
    })
}

/// Remove a saved theme. Where it was in use, Bridge's own look returns.
pub fn remove(db: &Connection, expected: u64, id: &str) -> Result<ThemeWriteResult, BridgeError> {
    change(db, expected, |transaction, stored| {
        if transaction.execute("DELETE FROM configuration_entries WHERE kind=?1 AND id=?2", params![THEME, id])? == 0 {
            return Err(BridgeError::Invalid("That theme is not saved.".into()));
        }
        transaction.execute("DELETE FROM configuration_entries WHERE kind=?1 AND id=?2", params![CSS_APART, id])?;
        share::forget(transaction, id)?;
        for choice in [&mut stored.light, &mut stored.dark] {
            if choice.as_deref() == Some(id) {
                *choice = None;
            }
        }
        Ok(ThemeWriteOutcome::Applied)
    })
}

/// Choose the theme for light and the theme for dark. `None` is Bridge's own look.
pub fn select(db: &Connection, expected: u64, light: Option<&str>, dark: Option<&str>) -> Result<ThemeWriteResult, BridgeError> {
    change(db, expected, |transaction, stored| {
        for (field, id, appearance) in [("light", light, ThemeAppearance::Light), ("dark", dark, ThemeAppearance::Dark)] {
            if let Some(id) = id {
                if !usable(transaction, id, appearance)? {
                    return Err(BridgeError::Invalid(format!("{field}: there is no saved theme \"{id}\" with {field} colors.")));
                }
            }
        }
        stored.light = light.map(str::to_owned);
        stored.dark = dark.map(str::to_owned);
        Ok(ThemeWriteOutcome::Applied)
    })
}

#[cfg(test)]
pub(crate) mod tests;
