//! Org insights over Bridge Cloud (#1437): a scope's digest, posting the
//! report written from it, and the reports the person may read. The run
//! itself (the hidden turn and the check) is `crate::org_insights`; this is
//! only the HTTP, through a `Session` so an expired token is refreshed once
//! and a change of signed-in person stops it.

use std::sync::Arc;
use std::time::Duration;

use bridge_protocol::messages as wire;
use reqwest::Method;
use serde_json::Value;

use super::artifacts::camel_keys;
use super::client::{CallError, Refusal};
use super::config::Config;
use super::engine::{PassError, Session};
use super::worker::AccountAuth;
use crate::runtime::BridgeCore;

pub(crate) const NOT_SET_UP: &str = "Bridge Cloud is not set up in this version of Bridge, so org insights cannot run.";
pub(crate) const SIGN_IN: &str = "Sign in to Bridge to generate and read org insights.";

/// What the cloud answered: a body, or a refusal with its status and code.
pub(crate) type Answer = Result<Value, Refusal>;

/// One signed-in session's insight calls.
pub(crate) struct InsightCloud<'a> {
    session: Session<'a>,
    sign_in: &'static str,
}

fn pass_message_with(sign_in: &str, error: PassError) -> String {
    match error {
        PassError::PersonChanged => sign_in.to_owned(),
        other => other.message(),
    }
}

/// Run `body` on a session of the signed-in person. `Err` is why there is no
/// session: Bridge Cloud not set up, or nobody signed in.
pub(crate) fn with_cloud<T>(core: &Arc<BridgeCore>, body: impl FnOnce(&mut InsightCloud<'_>) -> T) -> Result<T, String> {
    with_signed_in(core, NOT_SET_UP, SIGN_IN, body)
}

/// [`with_cloud`] with the reasons there is no session in the caller's words.
pub(crate) fn with_signed_in<T>(
    core: &Arc<BridgeCore>,
    not_set_up: &str,
    sign_in: &'static str,
    body: impl FnOnce(&mut InsightCloud<'_>) -> T,
) -> Result<T, String> {
    let message = |error: PassError| pass_message_with(sign_in, error);
    // Tests point the core at a fake cloud, as the membership check does.
    #[cfg(test)]
    if let Some(access) = core.sync.access() {
        let config = access.config.ok_or_else(|| not_set_up.to_owned())?;
        let session = Session::open(core, &config, access.auth.as_ref()).map_err(message)?;
        return Ok(body(&mut InsightCloud { session, sign_in }));
    }
    let config = Config::resolve().ok_or_else(|| not_set_up.to_owned())?;
    let auth = AccountAuth(core.clone());
    let session = Session::open(core, &config, &auth).map_err(message)?;
    let mut cloud = InsightCloud { session, sign_in };
    Ok(body(&mut cloud))
}

/// [`with_signed_in`] on another of Bridge Cloud's servers: the one `place`
/// names for the configured API. `limits` are how long to wait for it to
/// connect and to answer.
pub(crate) fn with_signed_in_at<T>(
    core: &Arc<BridgeCore>,
    place: impl Fn(&Config) -> Option<Config>,
    limits: (Duration, Duration),
    not_set_up: &str,
    sign_in: &'static str,
    body: impl FnOnce(&mut InsightCloud<'_>) -> T,
) -> Result<T, String> {
    let message = |error: PassError| pass_message_with(sign_in, error);
    #[cfg(test)]
    if let Some(access) = core.sync.access() {
        // One fake server stands in for all of them.
        let config = access.config.ok_or_else(|| not_set_up.to_owned())?;
        let session = Session::open(core, &config, access.auth.as_ref()).map_err(message)?;
        return Ok(body(&mut InsightCloud { session, sign_in }));
    }
    let config = Config::resolve().ok_or_else(|| not_set_up.to_owned())?;
    let server = place(&config).ok_or_else(|| not_set_up.to_owned())?;
    let auth = AccountAuth(core.clone());
    let session = Session::open(core, &config, &auth).and_then(|session| session.with_timeouts(&server, limits.0, limits.1)).map_err(message)?;
    Ok(body(&mut InsightCloud { session, sign_in }))
}

impl InsightCloud<'_> {
    pub fn person_id(&self) -> String {
        self.session.person_id().to_owned()
    }

    fn map_pass(&self, error: PassError) -> String {
        pass_message_with(self.sign_in, error)
    }

    fn map_call(&self, error: CallError) -> String {
        pass_message_with(self.sign_in, PassError::from(error))
    }

    /// A JSON call. A Mac that never synced is registered as the person's
    /// device once, then asked again.
    pub fn json(&mut self, method: Method, path: &str, body: Option<&Value>) -> Result<Answer, String> {
        let answer = self.send(&method, path, body)?;
        if matches!(&answer, Err(refusal) if refusal.status == 403 && refusal.code == "device_not_registered") {
            self.session.me().map_err(|error| self.map_pass(error))?;
            return self.send(&method, path, body);
        }
        Ok(answer)
    }

    /// A JSON call answered with its status and body, refusals included, so
    /// the caller can read a refusal's `detail`.
    pub fn answer(&mut self, method: Method, path: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
        self.answer_with(method, path, body, &[])
    }

    /// [`Self::answer`] with extra headers.
    pub fn answer_with(&mut self, method: Method, path: &str, body: Option<&Value>, headers: &[(&str, &str)]) -> Result<(u16, Value), String> {
        let send = |cloud: &mut Self| {
            cloud
                .session
                .call(|client, token, device| client.json_answer_with(method.clone(), path, token, device, body, headers))
                .map_err(|error| cloud.map_call(error))
        };
        let answer = send(self)?;
        if answer.0 == 403 && answer.1["error"] == "device_not_registered" {
            self.session.me().map_err(|error| self.map_pass(error))?;
            return send(self);
        }
        Ok(answer)
    }

    fn send(&mut self, method: &Method, path: &str, body: Option<&Value>) -> Result<Answer, String> {
        self.session
            .call(|client, token, device| client.json_call(method.clone(), path, token, device, body))
            .map_err(|error| self.map_call(error))
    }
}

/// A query value, percent-encoded but for the unreserved characters.
pub(crate) fn query_value(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// A path segment the cloud's ids are made of, or `None`.
pub(crate) fn segment(id: &str) -> Option<&str> {
    (!id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')).then_some(id)
}

/// The console's Insights page for `org_id`, when this build knows the console.
pub(crate) fn console_url(org_id: &str) -> Option<String> {
    let console = Config::resolve()?.console_origin()?;
    Some(format!("{}/{}/insights", console.trim_end_matches('/'), segment(org_id)?))
}

/// The cloud's insight (snake_case keys) as the protocol's.
pub(crate) fn wire_insight(value: &Value) -> Option<wire::OrgInsight> {
    serde_json::from_value(camel_keys(value.clone())).ok()
}

/// The cloud's insight list as the protocol's.
pub(crate) fn wire_list(value: &Value) -> Option<wire::UsageListOrgInsightsResult> {
    // The first page is what the panel shows; older pages stay in the console.
    serde_json::from_value(camel_keys(value.clone())).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_cloud_insight_reads_as_the_protocol_one() {
        let cloud = json!({
            "insight_id": "ins_0123456789abcdef0123456789abcdef",
            "scope": "team:own_0123456789abcdef0123456789abcdef",
            "scope_name": "Platform",
            "period": { "from": "2026-12-07", "to": "2026-12-13" },
            "harness": "claude",
            "model": "claude-sonnet-5-5",
            "report": {
                "headline": "Sessions up 50%",
                "summary": "Person 1 led.",
                "highlights": [{ "title": "Up", "detail": "120 sessions.", "tone": "watch" }],
                "risks": [],
                "recommendations": [{ "title": "Seats", "why": "Limits.", "action": "Ask.", "target": "Platform" }]
            },
            "names": { "Person 1": { "person_id": "user_ada", "name": "Ada" }, "Person 2": { "person_id": "user_ben", "name": null } },
            "created_by": { "person_id": "user_ada", "name": "Ada" },
            "created_at": "2026-12-14T09:00:00.000Z"
        });
        let insight = wire_insight(&cloud).expect("the cloud's insight decodes");
        assert_eq!(insight.scope_name, "Platform");
        assert_eq!(insight.report.highlights[0].tone, wire::UsageInsightTone::Watch);
        assert_eq!(insight.names["Person 1"].person_id, "user_ada");
        assert_eq!(insight.names["Person 2"].name, None);
        assert_eq!(insight.created_by.name.as_deref(), Some("Ada"));
    }

    #[test]
    fn a_cloud_list_reads_as_the_protocol_one() {
        let list = wire_list(&json!({ "level": 2, "may_generate": { "org": false, "teams": ["own_a"] }, "insights": [], "next_cursor": null })).unwrap();
        assert_eq!(list.level, 2);
        assert_eq!(list.may_generate.teams.as_deref(), Some(&["own_a".to_owned()][..]));
        let any = wire_list(&json!({ "level": 1, "may_generate": { "org": true, "teams": null }, "insights": [], "next_cursor": null })).unwrap();
        assert_eq!(any.may_generate.teams, None);
        assert_eq!(any.console_url, None, "the core adds the console's address, never the cloud");
    }

    #[test]
    fn query_values_and_segments_are_safe() {
        assert_eq!(query_value("team:own_ab"), "team%3Aown_ab");
        assert_eq!(query_value("person:a|b c"), "person%3Aa%7Cb%20c");
        assert_eq!(segment("org_0123"), Some("org_0123"));
        assert_eq!(segment("org/../x"), None);
        assert_eq!(segment(""), None);
    }
}
