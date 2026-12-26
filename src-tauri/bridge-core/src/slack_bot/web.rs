//! The Slack Web API calls the bot makes. No token, ticket address or message
//! text reaches an error.

use serde_json::{json, Value};
use std::time::Duration;

pub(super) const SLACK_API: &str = "https://slack.com/api";
const TIMEOUT: Duration = Duration::from_secs(20);
/// Read from a reply at most. A page of thread messages is well under this.
const MAX_REPLY: u64 = 8 * 1024 * 1024;
const DEFAULT_RETRY: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum SlackError {
    Unreachable,
    RateLimited(Duration),
    /// Slack's own error code, such as `invalid_auth`.
    Refused(String),
    /// The app lacks this permission.
    MissingScope(String),
    Malformed,
}

impl SlackError {
    /// The tokens, the app or its scopes are the problem: trying again cannot help.
    pub fn needs_person(&self) -> bool {
        matches!(self, Self::MissingScope(_)) || matches!(self, Self::Refused(code) if matches!(
            code.as_str(),
            "invalid_auth" | "not_authed" | "account_inactive" | "token_revoked" | "token_expired" | "no_permission"
                | "missing_scope" | "not_allowed_token_type" | "org_login_required" | "team_access_not_granted"
                | "ekm_access_denied" | "access_denied" | "socket_mode_disabled" | "forbidden_team"
        ))
    }

    pub fn message(&self) -> String {
        match self {
            Self::Unreachable => "Bridge could not reach Slack.".into(),
            Self::RateLimited(_) => "Slack is limiting requests. Bridge will try again.".into(),
            Self::Malformed => "Slack sent an answer Bridge cannot read.".into(),
            Self::MissingScope(scope) => format!("The Slack app needs the permission {scope}. Add it in the app's settings, install the app again, then connect again."),
            Self::Refused(code) => match code.as_str() {
                "invalid_auth" | "not_authed" => "Slack did not accept a token. Copy both tokens again.".into(),
                "token_revoked" | "token_expired" | "account_inactive" => "Slack turned off a token. Install the app again and copy the new token.".into(),
                "not_in_channel" | "channel_not_found" => "The bot is not in that channel. Invite it there with /invite and try again.".into(),
                "is_archived" => "That channel is archived.".into(),
                "thread_not_found" | "message_not_found" => "That Slack message is gone.".into(),
                "not_allowed_token_type" => "The tokens are in the wrong fields.".into(),
                "socket_mode_disabled" => "Turn on Socket Mode in the Slack app's settings.".into(),
                code => format!("Slack refused the request ({code})."),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Identity {
    pub team_id: String,
    pub team: String,
    pub bot_user_id: String,
    pub bot_name: String,
    pub bot_id: Option<String>,
    /// `https://<workspace>.slack.com/`, for links to messages.
    pub url: Option<String>,
    /// The bot token's scopes. None when Slack did not say.
    pub scopes: Option<Vec<String>>,
}

fn scope_list(header: &str) -> Vec<String> {
    header.split(',').map(str::trim).filter(|scope| !scope.is_empty()).map(str::to_owned).collect()
}

pub(super) struct Web {
    base: String,
    http: reqwest::blocking::Client,
}

/// Messages asked from Slack at once, and how many times at most.
const PAGE: usize = 200;
const MAX_PAGES: usize = 5;

fn list(value: &mut Value, key: &str) -> Vec<Value> {
    match value[key].take() {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

/// The name a person shows in Slack.
pub(super) fn name_of(user: &Value) -> Option<String> {
    text(&user["profile"], "display_name")
        .or_else(|| text(&user["profile"], "real_name"))
        .or_else(|| text(user, "real_name"))
        .or_else(|| text(user, "name"))
}

/// Whether Slack timestamp `ts` is later than `other`. The parts are compared
/// as numbers, since a float cannot hold them.
pub(super) fn is_after(ts: &str, other: &str) -> bool {
    let parts = |ts: &str| {
        let (seconds, micros) = ts.split_once('.').unwrap_or((ts, "0"));
        (seconds.parse::<u64>().unwrap_or(0), micros.parse::<u64>().unwrap_or(0))
    };
    parts(ts) > parts(other)
}

fn text(value: &Value, key: &str) -> Option<String> {
    value[key].as_str().filter(|text| !text.is_empty()).map(str::to_owned)
}

/// An error code is shown and logged, so only a plain one is kept.
fn code(value: &Value) -> SlackError {
    let scope = value["needed"].as_str().filter(|scope| scope.len() <= 128 && scope.bytes().all(|b| b.is_ascii_lowercase() || b":.,_".contains(&b)));
    match value["error"].as_str() {
        Some("missing_scope") => SlackError::MissingScope(scope.unwrap_or("connections:write").to_owned()),
        Some(code) if code.len() <= 64 && code.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') => SlackError::Refused(code.to_owned()),
        _ => SlackError::Malformed,
    }
}

impl Web {
    pub fn new(base: &str) -> Result<Self, SlackError> {
        let http = reqwest::blocking::Client::builder()
            .timeout(TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| SlackError::Unreachable)?;
        Ok(Self { base: base.trim_end_matches('/').to_owned(), http })
    }

    /// One method, form-encoded: Slack takes a form for every method, and JSON for only some.
    pub fn call(&self, method: &str, token: &str, fields: &[(&str, &str)]) -> Result<Value, SlackError> {
        self.send(method, token, fields).map(|(value, _)| value)
    }

    /// `call`, with the token's scopes when Slack names them.
    fn send(&self, method: &str, token: &str, fields: &[(&str, &str)]) -> Result<(Value, Option<Vec<String>>), SlackError> {
        use std::io::Read;
        let mut form = reqwest::Url::parse("form:").map_err(|_| SlackError::Malformed)?;
        form.query_pairs_mut().extend_pairs(fields);
        let response = self
            .http
            .post(format!("{}/{method}", self.base))
            .bearer_auth(token)
            .header("content-type", "application/x-www-form-urlencoded; charset=utf-8")
            .body(form.query().unwrap_or_default().to_owned())
            .send()
            .map_err(|_| SlackError::Unreachable)?;
        let status = response.status().as_u16();
        if status == 429 {
            let wait = response.headers().get("retry-after").and_then(|value| value.to_str().ok()).and_then(|value| value.parse().ok());
            return Err(SlackError::RateLimited(wait.map_or(DEFAULT_RETRY, Duration::from_secs)));
        }
        if status >= 500 {
            return Err(SlackError::Unreachable);
        }
        let scopes = response.headers().get("x-oauth-scopes").and_then(|value| value.to_str().ok()).map(scope_list);
        let mut body = Vec::new();
        response.take(MAX_REPLY).read_to_end(&mut body).map_err(|_| SlackError::Unreachable)?;
        let value: Value = serde_json::from_slice(&body).map_err(|_| SlackError::Malformed)?;
        if value["ok"] == json!(true) { Ok((value, scopes)) } else { Err(code(&value)) }
    }

    pub fn identity(&self, bot_token: &str) -> Result<Identity, SlackError> {
        let (value, scopes) = self.send("auth.test", bot_token, &[])?;
        Ok(Identity {
            scopes,
            team_id: text(&value, "team_id").ok_or(SlackError::Malformed)?,
            team: text(&value, "team").unwrap_or_else(|| "Slack".into()),
            bot_user_id: text(&value, "user_id").ok_or(SlackError::Malformed)?,
            bot_name: text(&value, "user").unwrap_or_else(|| "bot".into()),
            bot_id: text(&value, "bot_id"),
            url: text(&value, "url").filter(|url| url.starts_with("https://") && url.len() <= 200),
        })
    }

    /// The app a bot belongs to. None when Slack will not say.
    pub fn app_of_bot(&self, bot_token: &str, bot_id: &str) -> Option<String> {
        let value = self.call("bots.info", bot_token, &[("bot", bot_id)]).ok()?;
        text(&value["bot"], "app_id")
    }

    /// The address of a new Socket Mode connection. It carries a one-time
    /// ticket, so it goes only to Slack and is never logged.
    pub fn open_connection(&self, app_token: &str) -> Result<String, SlackError> {
        let value = self.call("apps.connections.open", app_token, &[])?;
        let url = text(&value, "url").ok_or(SlackError::Malformed)?;
        if self.base != SLACK_API || is_slack_socket(&url) { Ok(url) } else { Err(SlackError::Malformed) }
    }

    pub fn person_name(&self, bot_token: &str, user: &str) -> Result<String, SlackError> {
        Ok(name_of(&self.person(bot_token, user)?).unwrap_or_else(|| user.to_owned()))
    }

    pub fn person(&self, bot_token: &str, user: &str) -> Result<Value, SlackError> {
        self.call("users.info", bot_token, &[("user", user)]).map(|mut value| value["user"].take())
    }

    /// Post `message` and return the message's own timestamp, which names it.
    pub fn post(&self, bot_token: &str, channel: &str, thread_ts: Option<&str>, message: &str) -> Result<String, SlackError> {
        let mut fields = vec![("channel", channel), ("text", message), ("parse", "none"), ("unfurl_links", "false"), ("unfurl_media", "false")];
        if let Some(thread) = thread_ts {
            fields.push(("thread_ts", thread));
        }
        let value = self.call("chat.postMessage", bot_token, &fields)?;
        text(&value, "ts").ok_or(SlackError::Malformed)
    }

    /// Post standard Markdown that Slack renders itself. Returns the channel it
    /// landed in, which for a person is their direct message, and its timestamp.
    pub fn post_markdown(&self, bot_token: &str, channel: &str, thread_ts: Option<&str>, markdown: &str) -> Result<(String, String), SlackError> {
        let mut fields = vec![("channel", channel), ("markdown_text", markdown), ("unfurl_links", "false"), ("unfurl_media", "false")];
        if let Some(thread) = thread_ts {
            fields.push(("thread_ts", thread));
        }
        let value = self.call("chat.postMessage", bot_token, &fields)?;
        text(&value, "channel").zip(text(&value, "ts")).ok_or(SlackError::Malformed)
    }

    /// Replace one of the bot's own messages. `blocks` empty takes its buttons away.
    pub fn update(&self, bot_token: &str, channel: &str, ts: &str, message: &str, blocks: &str) -> Result<(), SlackError> {
        // Slack refuses an empty value, and keeps the old buttons without the field.
        let blocks = if blocks.is_empty() { "[]" } else { blocks };
        self.call("chat.update", bot_token, &[("channel", channel), ("ts", ts), ("text", message), ("blocks", blocks), ("parse", "none")]).map(drop)
    }

    /// Post what only `user` sees.
    pub fn whisper(&self, bot_token: &str, channel: &str, user: &str, thread_ts: Option<&str>, message: &str) -> Result<(), SlackError> {
        let mut fields = vec![("channel", channel), ("user", user), ("text", message)];
        fields.extend(thread_ts.map(|thread| ("thread_ts", thread)));
        self.call("chat.postEphemeral", bot_token, &fields).map(drop)
    }

    /// Post a message with buttons. `message` is what a notification shows.
    pub fn post_blocks(&self, bot_token: &str, channel: &str, thread_ts: Option<&str>, message: &str, blocks: &str) -> Result<String, SlackError> {
        let mut fields = vec![("channel", channel), ("text", message), ("blocks", blocks), ("unfurl_links", "false"), ("unfurl_media", "false")];
        if let Some(thread) = thread_ts {
            fields.push(("thread_ts", thread));
        }
        text(&self.call("chat.postMessage", bot_token, &fields)?, "ts").ok_or(SlackError::Malformed)
    }

    /// Start a message the bot writes while it works, in `thread`, with
    /// `chunks` (a JSON array) in it. In a channel Slack must know who asked.
    /// Returns the message's timestamp.
    pub fn start_stream(&self, bot_token: &str, channel: &str, thread: &str, asker: Option<(&str, &str)>, chunks: &str) -> Result<String, SlackError> {
        let mut fields = vec![("channel", channel), ("thread_ts", thread), ("chunks", chunks)];
        if let Some((user, team)) = asker {
            fields.extend([("recipient_user_id", user), ("recipient_team_id", team)]);
        }
        text(&self.call("chat.startStream", bot_token, &fields)?, "ts").ok_or(SlackError::Malformed)
    }

    /// Add `chunks` (a JSON array) to a message started with `start_stream`.
    pub fn append_stream(&self, bot_token: &str, channel: &str, ts: &str, chunks: &str) -> Result<(), SlackError> {
        self.call("chat.appendStream", bot_token, &[("channel", channel), ("ts", ts), ("chunks", chunks)]).map(drop)
    }

    /// End a streamed message, adding `chunks` (a JSON array) when given.
    pub fn stop_stream(&self, bot_token: &str, channel: &str, ts: &str, chunks: Option<&str>) -> Result<(), SlackError> {
        let mut fields = vec![("channel", channel), ("ts", ts)];
        fields.extend(chunks.map(|chunks| ("chunks", chunks)));
        self.call("chat.stopStream", bot_token, &fields).map(drop)
    }

    /// Tell Slack the agent is ready for the next prompt in `thread`, which
    /// ends the Stop button there.
    pub fn idle(&self, bot_token: &str, channel: &str, thread: &str) -> Result<(), SlackError> {
        self.call("agents.sessions.setStatus", bot_token, &[("channel_id", channel), ("thread_ts", thread), ("status", "active")]).map(drop)
    }

    pub fn delete(&self, bot_token: &str, channel: &str, ts: &str) -> Result<(), SlackError> {
        self.call("chat.delete", bot_token, &[("channel", channel), ("ts", ts)]).map(drop)
    }

    /// The newest messages of a conversation, or of one thread in it, oldest
    /// first. Only those after `after`, when given.
    pub fn messages(&self, bot_token: &str, channel: &str, thread: Option<&str>, after: Option<&str>, limit: usize) -> Result<Vec<Value>, SlackError> {
        let count = limit.clamp(1, PAGE).to_string();
        let Some(thread) = thread else {
            let mut fields = vec![("channel", channel), ("limit", count.as_str())];
            fields.extend(after.map(|after| ("oldest", after)));
            let mut found = list(&mut self.call("conversations.history", bot_token, &fields)?, "messages");
            found.reverse();
            return Ok(found);
        };
        // Slack pages a thread from its start, so the newest come last.
        let page = PAGE.to_string();
        let mut found = Vec::new();
        let mut cursor = String::new();
        for _ in 0..MAX_PAGES {
            let mut fields = vec![("channel", channel), ("ts", thread), ("limit", page.as_str())];
            fields.extend(after.map(|after| ("oldest", after)));
            if !cursor.is_empty() {
                fields.push(("cursor", cursor.as_str()));
            }
            let mut value = self.call("conversations.replies", bot_token, &fields)?;
            found.append(&mut list(&mut value, "messages"));
            match text(&value["response_metadata"], "next_cursor") {
                Some(next) => cursor = next,
                None => break,
            }
        }
        // Slack returns the thread's first message whatever `oldest` says.
        if let Some(after) = after {
            found.retain(|message| message["ts"].as_str().is_some_and(|ts| is_after(ts, after)));
        }
        let extra = found.len().saturating_sub(limit);
        Ok(found.split_off(extra))
    }

    /// The public channels that are in use.
    pub fn channels(&self, bot_token: &str) -> Result<Vec<Value>, SlackError> {
        self.pages("conversations.list", bot_token, &[("types", "public_channel"), ("exclude_archived", "true")], "channels")
    }

    /// Public channels, and the private ones too when the app may list them.
    pub fn all_channels(&self, bot_token: &str) -> Result<Vec<Value>, SlackError> {
        let all = [("types", "public_channel,private_channel"), ("exclude_archived", "true")];
        match self.pages("conversations.list", bot_token, &all, "channels") {
            Err(SlackError::MissingScope(_)) => self.channels(bot_token),
            found => found,
        }
    }

    pub fn people(&self, bot_token: &str) -> Result<Vec<Value>, SlackError> {
        self.pages("users.list", bot_token, &[], "members")
    }

    fn pages(&self, method: &str, bot_token: &str, fields: &[(&str, &str)], key: &str) -> Result<Vec<Value>, SlackError> {
        let mut found = Vec::new();
        let mut cursor = String::new();
        for _ in 0..MAX_PAGES {
            let page = [fields, &[("limit", "200"), ("cursor", cursor.as_str())]].concat();
            let mut value = self.call(method, bot_token, &page)?;
            found.append(&mut list(&mut value, key));
            match text(&value["response_metadata"], "next_cursor") {
                Some(next) => cursor = next,
                None => break,
            }
        }
        Ok(found)
    }

    pub fn channel(&self, bot_token: &str, channel: &str) -> Result<Value, SlackError> {
        self.call("conversations.info", bot_token, &[("channel", channel)]).map(|mut value| value["channel"].take())
    }

    /// Search messages in public channels with the token of the message that asked.
    pub fn search(&self, bot_token: &str, action_token: &str, query: &str) -> Result<Vec<Value>, SlackError> {
        let mut value = self.call(
            "assistant.search.context",
            bot_token,
            &[("query", query), ("action_token", action_token), ("channel_types", "public_channel"), ("content_types", "messages"), ("limit", "20")],
        )?;
        Ok(list(&mut value["results"], "messages"))
    }
}

fn is_slack_socket(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|url| {
        url.scheme() == "wss" && url.host_str().is_some_and(|host| host == "slack.com" || host.ends_with(".slack.com"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_socket_address_must_be_slacks_and_secure() {
        assert!(is_slack_socket("wss://wss-primary.slack.com/link/?ticket=1&app_id=2"));
        for bad in ["ws://wss-primary.slack.com/", "wss://slack.com.evil.test/", "wss://evilslack.com/", "https://slack.com/", "nonsense"] {
            assert!(!is_slack_socket(bad), "{bad}");
        }
    }

    #[test]
    fn an_error_code_that_is_not_plain_is_never_kept() {
        assert_eq!(code(&json!({ "ok": false, "error": "invalid_auth" })), SlackError::Refused("invalid_auth".into()));
        assert_eq!(code(&json!({ "ok": false, "error": "token xoxb-1 is bad" })), SlackError::Malformed);
        assert_eq!(code(&json!({ "ok": false })), SlackError::Malformed);
    }

    #[test]
    fn only_a_problem_with_the_app_stops_the_retries() {
        assert!(SlackError::Refused("invalid_auth".into()).needs_person());
        for error in [SlackError::Unreachable, SlackError::Malformed, SlackError::RateLimited(DEFAULT_RETRY), SlackError::Refused("internal_error".into())] {
            assert!(!error.needs_person(), "{error:?}");
        }
    }
}
