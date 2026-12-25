//! What the person sets for the bot in Bridge: the project of each channel, the
//! teammates who may ask, and the key their questions run on.

use super::{links, locked, status, store, tools, web};
use crate::{BridgeCore, BridgeError};
use bridge_protocol::messages::{SlackChannel, SlackDirectory, SlackPerson, SlackStatus};
use serde_json::Value;
use std::sync::Arc;

const NOT_CONNECTED: &str = "Slack is not connected. Connect it first.";

fn connected(core: &BridgeCore) -> Result<store::Connected, BridgeError> {
    store::load(&*core.try_db()?)?.ok_or_else(|| BridgeError::Invalid(NOT_CONNECTED.into()))
}

fn bot(core: &Arc<BridgeCore>) -> Result<tools::Bot, BridgeError> {
    connected(core)?;
    tools::bot(core).map_err(|_| BridgeError::Invalid("Bridge cannot read the Slack tokens from the Keychain. Connect Slack again.".into()))
}

fn named(mut found: Vec<(String, String)>) -> Vec<(String, String)> {
    found.sort_by_key(|(_, name)| name.to_lowercase());
    found
}

fn id(value: &Value) -> Option<String> {
    value["id"].as_str().map(str::to_owned)
}

/// A person of this workspace. A guest or a person from another company can
/// never be given the owner's code.
pub(super) fn is_member(user: &Value) -> bool {
    let flagged = |key: &str| user[key].as_bool().unwrap_or(false);
    !["deleted", "is_bot", "is_restricted", "is_ultra_restricted", "is_stranger"].into_iter().any(flagged) && user["id"] != "USLACKBOT"
}

pub(crate) fn directory(core: &Arc<BridgeCore>) -> Result<SlackDirectory, BridgeError> {
    let bot = bot(core)?;
    let owner = bot.connected.owner.as_ref().map(|owner| owner.id.clone());
    let channels = bot.web.all_channels(&bot.token).map_err(super::refused)?;
    let people = bot.web.people(&bot.token).map_err(super::refused)?;
    let channels = channels
        .iter()
        .filter(|channel| channel["is_member"] == true && !is_shared(channel))
        .filter_map(|channel| Some((id(channel)?, channel["name"].as_str()?.to_owned())))
        .collect();
    let people = people
        .iter()
        .filter(|user| is_member(user) && user["id"].as_str() != owner.as_deref())
        .filter_map(|user| Some((id(user)?, web::name_of(user)?)))
        .collect();
    Ok(SlackDirectory {
        channels: named(channels).into_iter().map(|(id, name)| SlackChannel { id, name }).collect(),
        people: named(people).into_iter().map(|(id, name)| SlackPerson { id, name }).collect(),
    })
}

fn is_shared(channel: &Value) -> bool {
    channel["is_ext_shared"] == true
}

fn changed(core: &Arc<BridgeCore>) -> Result<SlackStatus, BridgeError> {
    core.events.publish(crate::events::CoreEvent::StateChanged);
    status(core)
}

pub(crate) fn set_channel(core: &Arc<BridgeCore>, channel: &str, project: Option<&str>) -> Result<SlackStatus, BridgeError> {
    let Some(project) = project else {
        links::set_channel(&*core.try_db()?, channel, "", None)?;
        return changed(core);
    };
    let bot = bot(core)?;
    let found = bot.web.channel(&bot.token, channel).map_err(super::refused)?;
    if is_shared(&found) {
        return Err(BridgeError::Invalid("That channel is shared with another company, so the bot does not answer in it.".into()));
    }
    let _changing = locked(&core.slack.changing);
    let db = core.try_db()?;
    same(&db, &bot.connected)?;
    let known: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)", [project], |row| row.get(0))?;
    if !known {
        return Err(BridgeError::Invalid("That project is no longer in Bridge. Choose another one.".into()));
    }
    links::set_channel(&db, channel, found["name"].as_str().unwrap_or(channel), Some(project))?;
    drop(db);
    changed(core)
}

pub(crate) fn set_person(core: &Arc<BridgeCore>, person: &str, allowed: bool) -> Result<SlackStatus, BridgeError> {
    if !allowed {
        links::remove_person(&*core.try_db()?, person)?;
        return changed(core);
    }
    let bot = bot(core)?;
    let found = bot.web.person(&bot.token, person).map_err(super::refused)?;
    if !is_member(&found) {
        return Err(BridgeError::Invalid("Only full members of your workspace can be added, not guests or bots.".into()));
    }
    let _changing = locked(&core.slack.changing);
    let db = core.try_db()?;
    same(&db, &bot.connected)?;
    links::add_person(&db, &SlackPerson { id: person.into(), name: web::name_of(&found).unwrap_or_else(|| person.into()) })?;
    drop(db);
    changed(core)
}

/// An answer from one workspace must not land in the next one's settings.
fn same(db: &rusqlite::Connection, before: &store::Connected) -> Result<(), BridgeError> {
    match store::load(db)? {
        Some(now) if now.id == before.id => Ok(()),
        _ => Err(BridgeError::Invalid("The Slack connection changed. Try again.".into())),
    }
}

pub(crate) fn set_team_key(core: &Arc<BridgeCore>, key: Option<&str>) -> Result<SlackStatus, BridgeError> {
    let _changing = locked(&core.slack.changing);
    let connected = connected(core)?;
    match key.map(str::trim) {
        None => store::delete_team_key(&connected.id)?,
        Some(key) => {
            let plain = key.len() <= super::MAX_TOKEN && key.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
            // A sign-in token also starts with sk-ant-, and belongs to a personal plan.
            if !plain || !key.starts_with("sk-ant-api") {
                return Err(BridgeError::Invalid("A Claude API key starts with sk-ant-api. Create one in the Claude Console.".into()));
            }
            store::save_team_key(&connected.id, key)?;
        }
    }
    changed(core)
}
