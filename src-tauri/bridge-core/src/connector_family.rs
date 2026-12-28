//! The connected services Bridge knows by name, and which links they may open.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// A connected service Bridge knows by name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorFamily {
    Slack,
    Gmail,
    GitHub,
    Linear,
    Notion,
}

impl ConnectorFamily {
    pub const ALL: [Self; 5] = [Self::Slack, Self::Gmail, Self::GitHub, Self::Linear, Self::Notion];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Slack => "slack",
            Self::Gmail => "gmail",
            Self::GitHub => "github",
            Self::Linear => "linear",
            Self::Notion => "notion",
        }
    }

    /// Hosts a permalink from this family may point at. An external target is only
    /// ever produced when Bridge resolved it *and* its host is on this list — the
    /// allowlist is what stops a result from turning into a link somewhere else.
    pub fn allowed_hosts(self) -> &'static [&'static str] {
        match self {
            Self::Slack => &["slack.com", "app.slack.com"],
            Self::Gmail => &["mail.google.com"],
            Self::GitHub => &["github.com"],
            Self::Linear => &["linear.app"],
            Self::Notion => &["notion.so", "www.notion.so"],
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|family| family.as_str() == value)
    }
}

/// Where something a connector returned can be opened. Bridge-derived in every variant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum EvidenceTarget {
    /// A permalink Bridge resolved and matched against the family's allowlist.
    ExternalLink { url: String, host: String },
    /// A local Bridge session. Needs no allowlist: it is not a link out.
    Session { session_id: String },
    /// Nothing safe to open. Not an error: plenty of results have no permalink.
    None,
}

/// Which connector family a harness-configured MCP server most plausibly is.
/// Used for labels, logos and link checks, never to decide what a run may
/// call. The match is on whole name tokens, not substrings, so `nonlinear-mcp`
/// is not Linear and `unslacker` is not Slack.
pub fn family_for_server(server: &str) -> Option<ConnectorFamily> {
    let lowered = server.to_lowercase();
    let tokens: Vec<&str> = lowered
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|token| !token.is_empty())
        .collect();
    ConnectorFamily::ALL
        .iter()
        .copied()
        .find(|family| tokens.iter().any(|token| *token == family.as_str()))
}

/// Serialize with object keys sorted, so two equal definitions digest equally
/// regardless of the order a provider happened to emit them in.
pub(crate) fn canonical_json(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Object(map) => {
            let sorted: BTreeMap<&String, &serde_json::Value> = map.iter().collect();
            let inner: Vec<String> = sorted
                .into_iter()
                .map(|(key, item)| format!("{}:{}", serde_json::to_string(key).unwrap_or_default(), canonical_json(item)))
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        serde_json::Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", inner.join(","))
        }
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// A permalink, but only one Bridge resolved and matched against the family's hosts.
///
/// A model-authored URL never reaches here — this reads the connector's own result —
/// but the connector's result is untrusted too, so the host check applies to it just
/// the same.
pub fn resolve_target(family: ConnectorFamily, result: &serde_json::Value) -> EvidenceTarget {
    let candidate = ["permalink", "html_url", "htmlUrl", "webUrl", "url"]
        .into_iter()
        .find_map(|key| result.get(key).and_then(serde_json::Value::as_str));
    let Some(url) = candidate.map(str::trim).filter(|value| !value.is_empty()) else {
        return EvidenceTarget::None;
    };
    match safe_external_link(family, url) {
        Some(target) => target,
        None => EvidenceTarget::None,
    }
}

/// Parse a URL and accept it only as https on an allowlisted host.
pub fn safe_external_link(family: ConnectorFamily, url: &str) -> Option<EvidenceTarget> {
    // Scheme first: a `javascript:` or `file:` target is not made safe by its host.
    let rest = url.strip_prefix("https://")?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    // Credentials in the authority would let `evil.example` hide behind a userinfo
    // segment that ends in an allowlisted name.
    if authority.contains('@') || authority.is_empty() {
        return None;
    }
    let host = authority.split(':').next().unwrap_or(authority).to_ascii_lowercase();
    // Slack publishes workspace permalinks at <workspace>.slack.com. Only
    // a single valid DNS label is accepted, never a substring/suffix lookalike.
    let slack_workspace = family == ConnectorFamily::Slack && host.strip_suffix(".slack.com").is_some_and(|label| {
        !label.is_empty() && label.len() <= 63 && !label.starts_with('-') && !label.ends_with('-')
            && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    });
    if !slack_workspace && !family.allowed_hosts().iter().any(|allowed| *allowed == host) {
        return None;
    }
    Some(EvidenceTarget::ExternalLink {
        url: url.to_owned(),
        host,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_server_name_maps_to_its_family_by_whole_words() {
        assert_eq!(family_for_server("slack-work"), Some(ConnectorFamily::Slack));
        assert_eq!(family_for_server("my-gmail"), Some(ConnectorFamily::Gmail));
        assert_eq!(family_for_server("GitHub"), Some(ConnectorFamily::GitHub));
        assert_eq!(family_for_server("linear"), Some(ConnectorFamily::Linear));
        assert_eq!(family_for_server("notion-team"), Some(ConnectorFamily::Notion));
        assert_eq!(family_for_server("internal-crm"), None);
        assert_eq!(family_for_server("nonlinear-mcp"), None);
        assert_eq!(family_for_server("unslacker"), None);
    }

    #[test]
    fn canonical_json_ignores_key_order_but_not_content() {
        let one = canonical_json(&json!({"a": 1, "b": {"c": 2, "d": 3}}));
        assert_eq!(one, canonical_json(&json!({"b": {"d": 3, "c": 2}, "a": 1})));
        assert_ne!(one, canonical_json(&json!({"a": "1", "b": {"c": 2, "d": 3}})));
    }

    #[test]
    fn a_target_outside_the_connector_allowlist_is_refused() {
        for url in [
            "https://evil.example/thread/1",
            "https://github.com.evil.example/x",  // suffix trick
            "https://evil.example/?slack.com",
            "http://slack.com/archives/1",        // not https
            "javascript:alert(1)",
            "file:///etc/passwd",
            "https://user@evil.example/x",        // userinfo
            "https://slack.com@evil.example/x",   // allowlisted name as userinfo
            "//slack.com/x",
            "",
        ] {
            assert_eq!(
                resolve_target(ConnectorFamily::Slack, &json!({"permalink": url})),
                EvidenceTarget::None,
                "{url:?} must not become a link"
            );
        }
    }

    #[test]
    fn an_allowlisted_permalink_becomes_a_link_with_its_host() {
        let target = resolve_target(
            ConnectorFamily::Slack,
            &json!({"permalink": "https://app.slack.com/archives/C1/p1723459200123"}),
        );
        assert_eq!(
            target,
            EvidenceTarget::ExternalLink {
                url: "https://app.slack.com/archives/C1/p1723459200123".into(),
                host: "app.slack.com".into(),
            }
        );
    }

    #[test]
    fn a_hosts_case_and_port_do_not_smuggle_it_past_the_allowlist() {
        // Case is normalised because hosts are case-insensitive, and a port is stripped
        // before matching so the host itself is what is compared. Both halves are fed
        // real inputs — found in review, the port claim had no test behind it.
        for allowed in [
            "https://GitHub.com/o/r/pull/1",
            "https://github.com:443/o/r/pull/1",
            "https://GITHUB.COM:8443/o/r",
        ] {
            assert!(
                matches!(safe_external_link(ConnectorFamily::GitHub, allowed), Some(EvidenceTarget::ExternalLink { .. })),
                "{allowed} is github.com whatever its case or port"
            );
        }
        for refused in [
            "https://notgithub.com/x",
            "https://notgithub.com:443/x",
            "https://github.com.evil.example:443/x",
        ] {
            assert!(
                safe_external_link(ConnectorFamily::GitHub, refused).is_none(),
                "{refused} is not github.com, port or no port"
            );
        }
        // The host recorded is the bare host, not the authority it arrived in.
        let Some(EvidenceTarget::ExternalLink { host, .. }) =
            safe_external_link(ConnectorFamily::GitHub, "https://github.com:443/o/r")
        else {
            panic!("expected a link");
        };
        assert_eq!(host, "github.com");
    }

    #[test]
    fn one_familys_host_is_not_anothers() {
        assert!(safe_external_link(ConnectorFamily::Slack, "https://github.com/o/r").is_none());
        assert!(safe_external_link(ConnectorFamily::GitHub, "https://slack.com/x").is_none());
    }

    #[test]
    fn a_result_with_no_permalink_has_no_target_and_that_is_not_an_error() {
        assert_eq!(resolve_target(ConnectorFamily::Notion, &json!({"pageId": "p1"})), EvidenceTarget::None);
    }

    #[test]
    fn every_family_declares_at_least_one_host() {
        // A family with an empty allowlist would silently produce no links at all,
        // which reads as "this connector has no permalinks" rather than as a gap.
        for family in ConnectorFamily::ALL {
            assert!(!family.allowed_hosts().is_empty(), "{family:?} needs hosts");
            assert!(ConnectorFamily::parse(family.as_str()) == Some(family));
        }
    }
    #[test]
    fn slack_workspace_links_are_openable_without_accepting_lookalikes() {
        assert!(safe_external_link(ConnectorFamily::Slack, "https://acme-work.slack.com/archives/C1/p1").is_some());
        for url in ["https://slack.com.evil.test/x", "https://evilslack.com/x", "https://acme.slack.com@evil.test/x", "https://acme.slack.com\\@evil.test/x", "https://.slack.com/x"] {
            assert!(safe_external_link(ConnectorFamily::Slack, url).is_none(), "{url}");
        }
    }

}
