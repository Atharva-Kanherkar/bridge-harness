//! The one table that says which source app is which Bridge connector, and
//! whether an operation reads or changes something.
//!
//! An app in this table can become a grant (when Claude holds a server for
//! its family); an app missing from it is never granted, only named in a note.

use crate::workflow_draft::asks_to_write;

/// A source app Bridge knows a connector family for.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct App {
    /// What a person calls it: "Google Calendar".
    pub label: &'static str,
    /// The name `resolve_server` looks for: a `WorkflowServerOption.family`
    /// (`slack`), or the tail of a server id (`google calendar`).
    pub family: &'static str,
    /// n8n node base names, after `n8n-nodes-base.` (`slack`, `slackTrigger`
    /// is the same name with `Trigger`).
    n8n: &'static [&'static str],
    /// Zapier `selected_api` names, before the `@version`.
    zapier: &'static [&'static str],
    /// The resource and operation an n8n node of this app has when the export
    /// leaves them out: n8n omits parameters that equal their default.
    pub n8n_default: (&'static str, &'static str),
}

pub(crate) const APPS: &[App] = &[
    App { label: "Slack", family: "slack", n8n: &["slack"], zapier: &["SlackCLIAPI", "SlackAPI"], n8n_default: ("message", "post") },
    App { label: "GitHub", family: "github", n8n: &["github"], zapier: &["GitHubCLIAPI", "GitHubAPI"], n8n_default: ("issue", "create") },
    App { label: "Gmail", family: "gmail", n8n: &["gmail"], zapier: &["GoogleMailV2CLIAPI", "GmailCLIAPI", "GmailAPI"], n8n_default: ("message", "send") },
    App { label: "Linear", family: "linear", n8n: &["linear"], zapier: &["LinearCLIAPI", "LinearAPI"], n8n_default: ("issue", "create") },
    App { label: "Notion", family: "notion", n8n: &["notion"], zapier: &["NotionCLIAPI", "NotionAPI"], n8n_default: ("block", "append") },
    App { label: "Google Calendar", family: "google calendar", n8n: &["googleCalendar"], zapier: &["GoogleCalendarCLIAPI", "GoogleCalendarAPI"], n8n_default: ("event", "create") },
    App { label: "Google Drive", family: "google drive", n8n: &["googleDrive"], zapier: &["GoogleDriveCLIAPI", "GoogleDriveAPI"], n8n_default: ("file", "upload") },
    App { label: "Google Sheets", family: "google sheets", n8n: &["googleSheets"], zapier: &["GoogleSheetsV2CLIAPI", "GoogleSheetsCLIAPI", "GoogleSheetsAPI"], n8n_default: ("sheet", "append") },
    App { label: "Jira", family: "jira", n8n: &["jira"], zapier: &["JiraSoftwareCloudCLIAPI", "JiraCLIAPI"], n8n_default: ("issue", "create") },
];

/// The app an n8n node base name belongs to (`slack` or `slackTrigger`).
pub(crate) fn n8n_app(base: &str) -> Option<&'static App> {
    let name = base.strip_suffix("Trigger").unwrap_or(base);
    APPS.iter().find(|app| app.n8n.contains(&name))
}

/// The app a Zapier `selected_api` belongs to (`SlackCLIAPI@1.2.3`).
pub(crate) fn zapier_app(selected_api: &str) -> Option<&'static App> {
    let name = zapier_api_name(selected_api);
    APPS.iter().find(|app| app.zapier.contains(&name))
}

/// `SlackCLIAPI@1.2.3` is `SlackCLIAPI`.
pub(crate) fn zapier_api_name(selected_api: &str) -> &str {
    selected_api.split('@').next().unwrap_or_default()
}

/// Verbs that only read. The first word of an operation decides.
const READ_VERBS: &[&str] = &[
    "get", "getall", "getmany", "list", "search", "read", "find", "lookup", "download", "fetch", "history", "info", "query", "retrieve", "export",
];

/// Write verbs `asks_to_write` misses. Any word of an operation may match.
const EXTRA_WRITE_VERBS: &[&str] = &[
    "upsert", "insert", "set", "remove", "patch", "edit", "append", "upload", "share", "invite", "rename", "star", "react", "transfer", "kick", "unarchive",
    "lock", "unlock", "approve", "reject", "submit", "schedule", "cancel", "mark",
];

/// Whether an operation reads, changes something, or cannot be told.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    Read,
    Write,
    /// Bridge cannot tell: read only, writes off, with a note.
    Unknown,
}

/// Split `getAll`, `send_channel_message` or `post` into lowercase words.
pub(crate) fn words(operation: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut previous_lower = false;
    for c in operation.chars() {
        if !c.is_ascii_alphanumeric() {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            previous_lower = false;
            continue;
        }
        if c.is_ascii_uppercase() && previous_lower && !current.is_empty() {
            out.push(std::mem::take(&mut current));
        }
        previous_lower = c.is_ascii_lowercase() || c.is_ascii_digit();
        current.push(c.to_ascii_lowercase());
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

/// Classify an operation by its verb: a read verb reads, a write-intent word
/// writes, anything else cannot be told.
pub(crate) fn classify(operation: &str) -> Access {
    let words = words(operation);
    let Some(first) = words.first() else { return Access::Unknown };
    if READ_VERBS.contains(&first.as_str()) {
        return Access::Read;
    }
    if asks_to_write(&words.join(" ")) || words.iter().any(|word| EXTRA_WRITE_VERBS.contains(&word.as_str())) {
        return Access::Write;
    }
    Access::Unknown
}

/// What a person reads for an n8n node that is not an app: `httpRequest` is
/// "HTTP Request". Unknown names are shown as they are.
pub(crate) fn n8n_node_label(base: &str) -> String {
    let known = match base {
        "code" | "function" | "functionItem" => "Code",
        "httpRequest" => "HTTP Request",
        "set" => "Edit Fields (Set)",
        "merge" => "Merge",
        "wait" => "Wait",
        "noOp" => "No Operation",
        "respondToWebhook" => "Respond to Webhook",
        "webhook" => "Webhook",
        "splitInBatches" => "Loop Over Items",
        "itemLists" | "splitOut" | "aggregate" => "Item Lists",
        "dateTime" => "Date & Time",
        "executeWorkflow" => "Execute Workflow",
        "executeCommand" => "Execute Command",
        "emailSend" => "Send Email",
        "formTrigger" => "Form",
        "linearTrigger" => "Linear Trigger",
        _ => "",
    };
    if known.is_empty() {
        base.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | '/')).take(60).collect()
    } else {
        known.to_owned()
    }
}

/// What a person reads for a Zapier app that is not in [`APPS`]:
/// `CodeAPI@1.0.0` is "Code by Zapier"; others drop the `CLIAPI` suffix.
pub(crate) fn zapier_label(selected_api: &str) -> String {
    let name = zapier_api_name(selected_api);
    let known = match name {
        "CodeAPI" | "CodeCLIAPI" => "Code by Zapier",
        "WebHookAPI" | "WebHookCLIAPI" => "Webhooks by Zapier",
        "FormatterAPI" | "FormatterCLIAPI" => "Formatter by Zapier",
        "DelayAPI" | "DelayCLIAPI" => "Delay by Zapier",
        "LooperAPI" | "LooperCLIAPI" => "Looping by Zapier",
        "FilterAPI" | "FilterCLIAPI" => "Filter by Zapier",
        "BranchingAPI" | "BranchingCLIAPI" => "Paths by Zapier",
        "ScheduleAPI" | "ScheduleCLIAPI" => "Schedule by Zapier",
        "EmailAPI" | "EmailCLIAPI" => "Email by Zapier",
        _ => "",
    };
    if !known.is_empty() {
        return known.to_owned();
    }
    let short = name.strip_suffix("CLIAPI").or_else(|| name.strip_suffix("API")).unwrap_or(name);
    let short: String = short.chars().filter(char::is_ascii_alphanumeric).take(60).collect();
    if short.is_empty() {
        "an unknown app".to_owned()
    } else {
        short
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_family_resolves_from_both_sources() {
        assert_eq!(n8n_app("slackTrigger").map(|app| app.family), Some("slack"));
        assert_eq!(n8n_app("slack").map(|app| app.family), Some("slack"));
        assert_eq!(n8n_app("googleCalendar").map(|app| app.family), Some("google calendar"));
        assert_eq!(zapier_app("SlackCLIAPI@1.17.0").map(|app| app.family), Some("slack"));
        assert_eq!(zapier_app("GitHubCLIAPI").map(|app| app.label), Some("GitHub"));
        assert!(n8n_app("httpRequest").is_none());
        assert!(n8n_app("Trigger").is_none());
        assert!(zapier_app("SlackCLIAPIX@1").is_none());
        for app in APPS {
            assert!(!app.n8n.is_empty() && !app.zapier.is_empty(), "{} maps from both tools", app.label);
        }
    }

    #[test]
    fn operations_split_into_words_and_classify_by_verb() {
        assert_eq!(words("getAll"), vec!["get", "all"]);
        assert_eq!(words("send_channel_message"), vec!["send", "channel", "message"]);
        assert_eq!(words("appendOrUpdate"), vec!["append", "or", "update"]);
        assert_eq!(words("HTTPRequest"), vec!["httprequest"]);
        assert_eq!(words("v2Get"), vec!["v2", "get"]);
        assert_eq!(classify("getAll"), Access::Read);
        assert_eq!(classify("search"), Access::Read);
        assert_eq!(classify("post"), Access::Write);
        assert_eq!(classify("appendOrUpdate"), Access::Write);
        assert_eq!(classify("send_channel_message"), Access::Write);
        assert_eq!(classify("upsert"), Access::Write);
        assert_eq!(classify("markAsRead"), Access::Write);
        assert_eq!(classify("frobnicate"), Access::Unknown);
        assert_eq!(classify(""), Access::Unknown);
        assert_eq!(classify("get_create"), Access::Read, "the first word decides");
    }

    #[test]
    fn node_labels_are_readable_and_bounded() {
        assert_eq!(n8n_node_label("httpRequest"), "HTTP Request");
        assert_eq!(n8n_node_label("functionItem"), "Code");
        assert_eq!(n8n_node_label("weird thing<>"), "weirdthing");
        assert_eq!(n8n_node_label(&"x".repeat(100)).len(), 60);
    }
}
