//! What Slack sends over the socket, decoded. Everything here is untrusted:
//! an envelope this module does not understand is acknowledged and dropped.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Slack allows 40,000 characters; a longer question is cut.
pub(super) const MAX_TEXT_CHARS: usize = 12_000;
const MAX_ID: usize = 64;
const MAX_FILES: usize = 10;
const MAX_FILE_NAME: usize = 120;

/// One frame from the socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame {
    Hello,
    /// Slack is about to close this connection. `disabled` means the person
    /// turned Socket Mode off, so a new one would be refused.
    Disconnect { disabled: bool },
    Envelope { id: String, ask: Option<Ask> },
    Other,
}

/// A message to the bot: a mention in a channel, a reply in a channel's thread
/// or a direct message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub event_id: String,
    pub team_id: String,
    pub user: String,
    pub channel: String,
    /// The message's own timestamp, which names it in its channel.
    pub ts: String,
    /// The thread it was written in. Absent for a message outside a thread.
    pub thread_ts: Option<String>,
    pub direct: bool,
    /// Written in a channel's thread without a mention, so it is for the bot
    /// only in a thread that the bot follows.
    #[serde(default)]
    pub reply: bool,
    /// The channel is shared with another company.
    pub shared: bool,
    /// Slack's markup as it came, cut to `MAX_TEXT_CHARS`.
    pub text: String,
    /// The names of attached files. The bot does not open them.
    #[serde(default)]
    pub files: Vec<String>,
    /// Lets the bot search Slack once for this message, as its writer may.
    #[serde(default)]
    pub search_token: Option<String>,
    /// A button on one of the bot's own messages, instead of a message.
    #[serde(default)]
    pub press: Option<Press>,
    /// Slack's Stop button on a running answer, instead of a message. Slack
    /// already stopped showing the answer.
    #[serde(default)]
    pub stopped: bool,
}

/// A click on a plan's button.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Press {
    pub choice: Choice,
    pub plan: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Choice {
    Approve,
    Change,
    Stop,
}

impl Choice {
    pub fn action(self) -> &'static str {
        match self {
            Self::Approve => "bridge_plan_approve",
            Self::Change => "bridge_plan_change",
            Self::Stop => "bridge_plan_stop",
        }
    }

    fn of(action: &str) -> Option<Self> {
        [Self::Approve, Self::Change, Self::Stop].into_iter().find(|choice| choice.action() == action)
    }
}

impl Ask {
    /// The conversation it belongs to: the thread it is in, or the one it starts.
    pub fn thread(&self) -> &str {
        self.thread_ts.as_deref().unwrap_or(&self.ts)
    }

    /// Where a short reply goes: in the thread, or straight under a direct
    /// message that is in none.
    pub fn reply_thread(&self) -> Option<&str> {
        if self.direct { self.thread_ts.as_deref() } else { Some(self.thread()) }
    }
}

/// An id or timestamp from Slack. It goes back into requests and rows, so
/// anything but plain characters makes the event unreadable.
fn id(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= MAX_ID && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')))
        .map(str::to_owned)
}

pub fn decode(text: &str) -> Frame {
    let Ok(value) = serde_json::from_str::<Value>(text) else { return Frame::Other };
    match value["type"].as_str() {
        Some("hello") => Frame::Hello,
        Some("disconnect") => Frame::Disconnect { disabled: value["reason"] == "link_disabled" },
        Some(kind) => match id(&value["envelope_id"]) {
            Some(envelope) => {
                let ask = match kind {
                    "events_api" => ask(&value["payload"]),
                    "interactive" => press(&envelope, &value["payload"]),
                    _ => None,
                };
                Frame::Envelope { id: envelope, ask }
            }
            None => Frame::Other,
        },
        None => Frame::Other,
    }
}

fn ask(payload: &Value) -> Option<Ask> {
    let event = &payload["event"];
    if event["type"] == "agent_session_stopped" {
        return stopped(payload);
    }
    let (direct, reply) = match event["type"].as_str()? {
        "app_mention" => (false, false),
        "message" if event["channel_type"] == "im" => (true, false),
        "message" if (event["channel_type"] == "channel" || event["channel_type"] == "group") && !event["thread_ts"].is_null() => (false, true),
        _ => return None,
    };
    // Edits, deletions, joins and messages from bots (this one included) are
    // not questions. A bot answering a bot would never end.
    let plain = event["subtype"].is_null() || event["subtype"] == "file_share" || event["subtype"] == "thread_broadcast";
    if !plain || !event["bot_id"].is_null() || !event["bot_profile"].is_null() || event["hidden"] == true {
        return None;
    }
    let thread_ts = match &event["thread_ts"] {
        Value::Null => None,
        value => Some(id(value)?),
    };
    Some(Ask {
        event_id: id(&payload["event_id"])?,
        team_id: id(&payload["team_id"])?,
        user: id(&event["user"])?,
        channel: id(&event["channel"])?,
        ts: id(&event["ts"])?,
        thread_ts,
        direct,
        reply,
        shared: payload["is_ext_shared_channel"] == true,
        text: event["text"].as_str().unwrap_or_default().chars().take(MAX_TEXT_CHARS).collect(),
        files: file_names(event),
        search_token: search_token(event),
        press: None,
        stopped: false,
    })
}

/// A Stop press has no message of its own: the time of the press names it.
fn stopped(payload: &Value) -> Option<Ask> {
    let event = &payload["event"];
    let channel = id(&event["channel"])?;
    Some(Ask {
        event_id: id(&payload["event_id"])?,
        team_id: id(&payload["team_id"])?,
        user: id(&event["user"])?,
        direct: channel.starts_with('D'),
        reply: false,
        channel,
        ts: id(&event["event_ts"])?,
        thread_ts: Some(id(&event["thread_ts"])?),
        shared: payload["is_ext_shared_channel"] == true,
        text: String::new(),
        files: Vec::new(),
        search_token: None,
        press: None,
        stopped: true,
    })
}

fn search_token(event: &Value) -> Option<String> {
    let token = event["assistant_thread"]["action_token"].as_str().or_else(|| event["action_token"].as_str())?;
    (!token.is_empty() && token.len() <= 512 && token.bytes().all(|b| b.is_ascii_graphic())).then(|| token.to_owned())
}

fn file_names(event: &Value) -> Vec<String> {
    let name = |file: &Value| -> String { file["name"].as_str().unwrap_or("a file with no name").chars().filter(|c| !c.is_control()).take(MAX_FILE_NAME).collect() };
    event["files"].as_array().into_iter().flatten().take(MAX_FILES).map(name).collect()
}

/// A click has no event id of its own. The envelope's id names it, and a plan
/// takes only one decision, so a repeat changes nothing.
fn press(envelope: &str, payload: &Value) -> Option<Ask> {
    if payload["type"] != "block_actions" {
        return None;
    }
    let action = &payload["actions"][0];
    let choice = Choice::of(action["action_id"].as_str()?)?;
    let channel = id(&payload["channel"]["id"])?;
    let message = &payload["message"];
    let thread_ts = match &message["thread_ts"] {
        Value::Null => None,
        value => Some(id(value)?),
    };
    Some(Ask {
        event_id: envelope.to_owned(),
        team_id: id(&payload["team"]["id"])?,
        user: id(&payload["user"]["id"])?,
        direct: channel.starts_with('D'),
        reply: false,
        channel,
        ts: id(&message["ts"])?,
        thread_ts,
        shared: false,
        text: String::new(),
        files: Vec::new(),
        search_token: None,
        press: Some(Press { choice, plan: id(&action["value"])? }),
        stopped: false,
    })
}

/// What the person wrote, without the mention that woke the bot and with
/// Slack's three escapes undone.
pub fn plain_text(text: &str, bot_user_id: &str) -> String {
    text.replace(&format!("<@{bot_user_id}>"), " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
        .trim()
        .to_owned()
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use serde_json::json;

    pub fn envelope(event_id: &str, event: Value) -> Value {
        json!({
            "envelope_id": format!("env-{event_id}"),
            "type": "events_api",
            "payload": { "type": "event_callback", "team_id": "T1", "event_id": event_id, "event": event },
        })
    }

    pub fn direct(event_id: &str, user: &str, text: &str) -> Value {
        envelope(event_id, json!({ "type": "message", "channel_type": "im", "user": user, "channel": "D1", "ts": "1700000000.000100", "text": text }))
    }

    fn asked(value: &Value) -> Option<Ask> {
        match decode(&value.to_string()) {
            Frame::Envelope { ask, .. } => ask,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_direct_message_and_a_mention_are_questions() {
        let direct = asked(&direct("Ev1", "U1", "hello")).unwrap();
        assert!(direct.direct);
        assert_eq!(direct.thread(), "1700000000.000100");
        let mention = asked(&envelope("Ev2", json!({ "type": "app_mention", "user": "U1", "channel": "C1", "ts": "2.2", "thread_ts": "1.1", "text": "<@UBOT> why?" }))).unwrap();
        assert!(!mention.direct);
        assert_eq!(mention.thread(), "1.1");
        assert_eq!(plain_text(&mention.text, "UBOT"), "why?");
        for kind in ["channel", "group"] {
            let reply = asked(&envelope("Ev3", json!({ "type": "message", "channel_type": kind, "user": "U1", "channel": "C1", "ts": "2.3", "thread_ts": "1.1", "text": "and now?" }))).unwrap();
            assert!(reply.reply && !reply.direct && !mention.reply);
        }
    }

    #[test]
    fn everything_else_is_acknowledged_and_dropped() {
        let message = |extra: Value| {
            let mut event = json!({ "type": "message", "channel_type": "im", "user": "U1", "channel": "D1", "ts": "1.1", "text": "hi" });
            event.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            asked(&envelope("Ev", event))
        };
        assert!(message(json!({})).is_some());
        assert!(message(json!({ "subtype": "file_share" })).is_some());
        for dropped in [
            json!({ "subtype": "message_changed" }),
            json!({ "bot_id": "B1" }),
            json!({ "bot_profile": {} }),
            json!({ "hidden": true }),
            json!({ "channel_type": "channel" }),
            json!({ "type": "reaction_added" }),
            json!({ "user": null }),
            json!({ "thread_ts": 5 }),
            json!({ "channel": "D1&token=x" }),
        ] {
            assert_eq!(message(dropped.clone()), None, "{dropped}");
        }
    }

    #[test]
    fn a_click_on_a_plan_is_told_from_any_other_click() {
        let click = |action: &str, plan: &str| {
            json!({ "envelope_id": "env-1", "type": "interactive", "payload": {
                "type": "block_actions", "team": { "id": "T1" }, "user": { "id": "U1" }, "channel": { "id": "C1" },
                "message": { "ts": "2.1", "thread_ts": "1.1" }, "actions": [{ "action_id": action, "value": plan }]
            } })
        };
        let ask = asked(&click("bridge_plan_approve", "plan-1")).unwrap();
        assert_eq!(ask.press, Some(Press { choice: Choice::Approve, plan: "plan-1".into() }));
        assert_eq!((ask.event_id.as_str(), ask.thread(), ask.direct), ("env-1", "1.1", false));
        assert_eq!(asked(&click("bridge_plan_merge", "plan-1")), None);
        assert_eq!(asked(&click("bridge_plan_approve", "plan 1; drop")), None);
        let mut other = click("bridge_plan_approve", "plan-1");
        other["payload"]["type"] = json!("view_submission");
        assert_eq!(asked(&other), None);
    }

    #[test]
    fn a_click_keeps_who_where_and_which_message() {
        let mut click = json!({ "envelope_id": "env-1", "type": "interactive", "payload": {
            "type": "block_actions", "team": { "id": "T1" }, "user": { "id": "U1" }, "channel": { "id": "D1" },
            "message": { "ts": "2.1" }, "actions": [{ "action_id": "bridge_plan_stop", "value": "plan-1" }]
        } });
        let ask = asked(&click).unwrap();
        assert_eq!((ask.team_id.as_str(), ask.user.as_str(), ask.channel.as_str(), ask.ts.as_str()), ("T1", "U1", "D1", "2.1"));
        assert_eq!((ask.direct, ask.thread_ts.as_deref(), ask.reply_thread()), (true, None, None));
        click["payload"]["message"]["thread_ts"] = json!("1 1");
        assert_eq!(asked(&click), None);
    }

    #[test]
    fn slacks_stop_button_stops_its_thread() {
        let press = |extra: Value| {
            let mut event = json!({ "type": "agent_session_stopped", "user": "U1", "channel": "D1", "thread_ts": "1.1", "event_ts": "3.3", "streaming_message_ts": ["2.1"] });
            event.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            asked(&envelope("Ev9", event))
        };
        let ask = press(json!({})).unwrap();
        assert!(ask.stopped && ask.direct && !ask.reply && ask.press.is_none());
        assert_eq!((ask.event_id.as_str(), ask.team_id.as_str(), ask.user.as_str(), ask.ts.as_str()), ("Ev9", "T1", "U1", "3.3"));
        assert_eq!((ask.thread(), ask.reply_thread()), ("1.1", Some("1.1")));
        let channel = press(json!({ "channel": "C1" })).unwrap();
        assert_eq!((channel.direct, channel.reply_thread()), (false, Some("1.1")));
        assert!(!asked(&direct("Ev1", "U1", "stop")).unwrap().stopped);
        for dropped in [json!({ "user": null }), json!({ "thread_ts": null }), json!({ "event_ts": "3 3" }), json!({ "channel": "D1&x" })] {
            assert_eq!(press(dropped.clone()), None, "{dropped}");
        }
    }

    #[test]
    fn a_search_token_is_taken_only_as_plain_characters() {
        let token = |event: Value| search_token(&event);
        assert_eq!(token(json!({ "action_token": "tok-1" })).as_deref(), Some("tok-1"));
        assert_eq!(token(json!({ "assistant_thread": { "action_token": "tok-2" }, "action_token": "tok-1" })).as_deref(), Some("tok-2"));
        assert_eq!(token(json!({ "action_token": "x".repeat(512) })).map(|token| token.len()), Some(512));
        for refused in [json!(null), json!(""), json!(7), json!("a b"), json!("a\r\nb"), json!("é"), json!("x".repeat(513))] {
            assert_eq!(token(json!({ "action_token": refused })), None, "{refused}");
        }
    }

    #[test]
    fn the_other_frames_are_told_apart() {
        assert_eq!(decode(r#"{"type":"hello"}"#), Frame::Hello);
        assert_eq!(decode(r#"{"type":"disconnect","reason":"refresh_requested"}"#), Frame::Disconnect { disabled: false });
        assert_eq!(decode(r#"{"type":"disconnect","reason":"link_disabled"}"#), Frame::Disconnect { disabled: true });
        assert_eq!(decode(r#"{"type":"slash_commands","envelope_id":"e1"}"#), Frame::Envelope { id: "e1".into(), ask: None });
        for other in ["", "[]", "7", r#"{"type":"events_api"}"#, r#"{"envelope_id":"e"}"#] {
            assert_eq!(decode(other), Frame::Other, "{other}");
        }
    }

    #[test]
    fn a_long_question_is_cut_and_escapes_are_undone_once() {
        assert_eq!(asked(&direct("Ev", "U1", &"é".repeat(20_000))).unwrap().text.chars().count(), MAX_TEXT_CHARS);
        assert_eq!(plain_text("a &lt;b&gt; &amp;lt;", "UBOT"), "a <b> &lt;");
    }
}
