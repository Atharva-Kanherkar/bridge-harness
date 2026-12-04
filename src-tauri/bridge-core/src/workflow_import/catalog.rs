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
    /// The resource an n8n node of this app has when the export leaves it out:
    /// n8n omits parameters that equal their default.
    pub n8n_resource: &'static str,
    /// That resource's default operation, and the node `typeVersion`s
    /// (inclusive, in hundredths: 230 is 2.3) for which Bridge is certain of
    /// it. Outside them, or with no entry, a node that leaves out its
    /// operation is [`Access::Unknown`]: read only, writes off, with a note.
    /// A default never becomes a write by guesswork.
    n8n_operation: Option<(&'static str, u32, u32)>,
}

impl App {
    /// The operation an n8n node of `version` runs when it names none, when
    /// Bridge is certain of it.
    pub(crate) fn n8n_default_operation(&self, version: f64) -> Option<&'static str> {
        if !version.is_finite() || !(0.0..=1000.0).contains(&version) {
            return None;
        }
        // In range and finite: the cast cannot truncate meaningfully.
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let hundredths = (version * 100.0).round() as u32;
        self.n8n_operation.filter(|(_, low, high)| (*low..=*high).contains(&hundredths)).map(|(operation, ..)| operation)
    }
}

/// Defaults as n8n's node descriptions set them, for the versions checked.
pub(crate) const APPS: &[App] = &[
    // Slack 1-2.7: message, post. Source: Slack/Slack.node.ts (versions 1, 2-2.7),
    // Slack/V1/SlackV1.node.ts and V1/MessageDescription.ts, Slack/V2/SlackV2.node.ts
    // (resource default 'message') and V2/MessageDescription.ts (operation default 'post').
    App { label: "Slack", family: "slack", n8n: &["slack"], zapier: &["SlackCLIAPI", "SlackAPI"], n8n_resource: "message", n8n_operation: Some(("post", 100, 270)) },
    // GitHub 1-1.1: issue, create. Source: Github/Github.node.ts (version [1, 1.1];
    // resource default 'issue'; the issue operation default is 'create').
    App { label: "GitHub", family: "github", n8n: &["github"], zapier: &["GitHubCLIAPI", "GitHubAPI"], n8n_resource: "issue", n8n_operation: Some(("create", 100, 110)) },
    // Gmail 2-2.2: message, send. Source: Google/Gmail/Gmail.node.ts (versions 1, 2-2.2),
    // Google/Gmail/v2/GmailV2.node.ts (resource default 'message') and
    // v2/MessageDescription.ts (operation default 'send'). Gmail 1 is v1: not checked, unknown.
    App { label: "Gmail", family: "gmail", n8n: &["gmail"], zapier: &["GoogleMailV2CLIAPI", "GmailCLIAPI", "GmailAPI"], n8n_resource: "message", n8n_operation: Some(("send", 200, 220)) },
    // Linear 1-1.1: issue, create. Source: Linear/Linear.node.ts (version [1, 1.1];
    // resource default 'issue') and Linear/IssueDescription.ts (operation default 'create').
    App { label: "Linear", family: "linear", n8n: &["linear"], zapier: &["LinearCLIAPI", "LinearAPI"], n8n_resource: "issue", n8n_operation: Some(("create", 100, 110)) },
    // Notion's default operation differs across versions: never assumed.
    App { label: "Notion", family: "notion", n8n: &["notion"], zapier: &["NotionCLIAPI", "NotionAPI"], n8n_resource: "page", n8n_operation: None },
    // Google Calendar 1-1.4: event, create. Source: Google/Calendar/GoogleCalendar.node.ts
    // (version [1 .. 1.4]; resource default 'event') and Google/Calendar/EventDescription.ts
    // (operation default 'create').
    App { label: "Google Calendar", family: "google calendar", n8n: &["googleCalendar"], zapier: &["GoogleCalendarCLIAPI", "GoogleCalendarAPI"], n8n_resource: "event", n8n_operation: Some(("create", 100, 140)) },
    // Google Drive's default operation differs across versions: never assumed.
    App { label: "Google Drive", family: "google drive", n8n: &["googleDrive"], zapier: &["GoogleDriveCLIAPI", "GoogleDriveAPI"], n8n_resource: "file", n8n_operation: None },
    // Google Sheets 3-4.7: sheet, read. Source: Google/Sheet/GoogleSheets.node.ts (3-4.7 are
    // GoogleSheetsV2; 1-2 are V1, not checked: unknown), Google/Sheet/v2/actions/versionDescription.ts
    // (resource default 'sheet') and v2/actions/sheet/Sheet.resource.ts (operation default 'read').
    App { label: "Google Sheets", family: "google sheets", n8n: &["googleSheets"], zapier: &["GoogleSheetsV2CLIAPI", "GoogleSheetsCLIAPI", "GoogleSheetsAPI"], n8n_resource: "sheet", n8n_operation: Some(("read", 300, 470)) },
    // Jira 1: issue, create. Source: Jira/Jira.node.ts (version 1; resource default 'issue')
    // and Jira/IssueDescription.ts (operation default 'create').
    App { label: "Jira", family: "jira", n8n: &["jira"], zapier: &["JiraSoftwareCloudCLIAPI", "JiraCLIAPI"], n8n_resource: "issue", n8n_operation: Some(("create", 100, 100)) },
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
        // Scrubbed whole, then cut: a cut token no longer looks like one.
        super::secrets::scrub(base).0.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | '/' | '[' | ']')).take(60).collect()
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
    let short: String = super::secrets::scrub(short).0.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '[' | ']')).take(60).collect();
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
