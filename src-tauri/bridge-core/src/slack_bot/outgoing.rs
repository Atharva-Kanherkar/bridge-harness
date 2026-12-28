//! Drafts that the person approved in Bridge, posted by the bot. No model has a
//! part in it: the destination is looked up in Slack, shown for approval, and
//! the approved text is posted as it stands.

use super::web::{name_of, SlackError};
use super::{store, tools};
use crate::outgoing::send::{Receipt, Target};
use crate::outgoing::slack::{slack_id, thread_of_link};
use crate::BridgeCore;
use bridge_protocol::messages::{OutgoingDestination as To, OutgoingMessage};
use serde_json::Value;

/// Whether a person has connected the bot and linked themself to it.
pub(crate) fn is_ready(core: &BridgeCore) -> bool {
    core.try_db().and_then(|db| store::load(&db)).ok().flatten().is_some_and(|connected| connected.owner.is_some())
}

pub(crate) fn resolve(core: &BridgeCore, item: &OutgoingMessage) -> Result<Target, String> {
    if !item.attachments.is_empty() {
        return Err("The Slack bot sends text only. Remove the images, or use Copy.".into());
    }
    let bot = tools::bot(core).map_err(|error| error.message)?;
    let said = |error: SlackError| error.message();
    let (channel, thread, label) = match &item.destination {
        To::SlackChannel { channel } => {
            let (id, label) = own_channel(&bot, channel).map_err(said)??;
            (id, None, label)
        }
        To::SlackThread { channel, thread } => {
            let (linked, ts) = thread_of_link(thread).ok_or("Use the full link of a message in the thread.")?;
            if !bot.connected.url.as_deref().is_some_and(|url| thread.starts_with(url)) {
                return Err(format!("That thread is not in {}.", bot.connected.workspace.name));
            }
            let (id, label) = own_channel(&bot, channel).map_err(said)??;
            if id != linked {
                return Err(format!("That thread is not in {label}."));
            }
            (id, Some(ts), label)
        }
        To::SlackDm { user } => {
            let (id, label) = member(&bot, user).map_err(said)??;
            (id, None, label)
        }
        _ => return Err("not a Slack destination".into()),
    };
    Ok(Target::SlackBot {
        team: bot.connected.workspace.id,
        workspace: bot.connected.workspace.name,
        bot: bot.connected.workspace.bot_name,
        channel,
        thread,
        label,
    })
}

type Found = Result<(String, String), String>;

fn own_channel(bot: &tools::Bot, wanted: &str) -> Result<Found, SlackError> {
    let name = wanted.trim_start_matches('#');
    let channels = bot.web.all_channels(&bot.token)?;
    let found = channels.iter().find(|channel| channel["id"] == name || channel["name"] == name);
    let Some((id, title)) = found.and_then(|channel| Some((channel["id"].as_str()?, channel["name"].as_str()?))) else {
        return Ok(Err(format!("There is no channel #{name} in {} that the bot can see.", bot.connected.workspace.name)));
    };
    let channel = found.unwrap_or(&Value::Null);
    if channel["is_ext_shared"] == true {
        return Ok(Err(format!("#{title} is shared with another company, so the bot does not post in it.")));
    }
    if channel["is_member"] != true {
        return Ok(Err(format!("The bot is not in #{title}. Send /invite @{} there, then try again.", bot.connected.workspace.bot_name)));
    }
    Ok(Ok((id.to_owned(), format!("#{title}"))))
}

fn member(bot: &tools::Bot, wanted: &str) -> Result<Found, SlackError> {
    let name = wanted.trim_start_matches('@');
    let called = |user: &Value| {
        [&user["name"], &user["real_name"], &user["profile"]["display_name"], &user["profile"]["real_name"]]
            .into_iter()
            .filter_map(Value::as_str)
            .any(|known| known.eq_ignore_ascii_case(name))
    };
    let people = bot.web.people(&bot.token)?;
    let by_id = slack_id(name, true);
    let found: Vec<&Value> = people.iter().filter(|user| super::settings::is_member(user) && if by_id { user["id"] == name } else { called(user) }).collect();
    Ok(match found.as_slice() {
        [user] => match user["id"].as_str() {
            Some(id) => Ok((id.to_owned(), format!("@{}", name_of(user).unwrap_or_else(|| name.to_owned())))),
            None => Err(SlackError::Malformed.message()),
        },
        [] => Err(format!("Nobody in {} is called {name}.", bot.connected.workspace.name)),
        _ => Err(format!("More than one person in {} is called {name}. Use their Slack member ID.", bot.connected.workspace.name)),
    })
}

/// Post the approved text. An error after the request left says that the
/// message may be there, so nobody sends it twice without looking.
pub(crate) fn send(core: &BridgeCore, target: &Target, text: &str) -> Result<Receipt, String> {
    let Target::SlackBot { team, channel, thread, .. } = target else { return Err("not a Slack bot post".into()) };
    let bot = tools::bot(core).map_err(|error| error.message)?;
    if &bot.connected.workspace.id != team {
        return Err("The bot is now in another workspace. Check the destination again.".into());
    }
    let sent = bot.web.post_markdown(&bot.token, channel, thread.as_deref(), text).map_err(|error| match error {
        SlackError::Unreachable | SlackError::Malformed => "Slack did not confirm the message. Look in Slack before you send it again.".into(),
        SlackError::Refused(code) if code == "channel_not_found" && !channel.starts_with(['C', 'G']) => "Slack does not let the bot message that person.".into(),
        error => error.message(),
    })?;
    let permalink = tools::permalink(&bot.connected, &sent.0, &sent.1).unwrap_or_default();
    Ok(Receipt { remote_ref: sent.1, permalink })
}
