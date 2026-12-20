use crate::workflow_draft::asks_to_write;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct App {
    pub label: &'static str,
    pub family: &'static str,
    n8n: &'static [&'static str],
    zapier: &'static [&'static str],
    pub n8n_resource: &'static str,
    n8n_operation: Option<(&'static str, u32, u32)>,
}

impl App {
    pub(crate) fn n8n_default_operation(&self, version: f64) -> Option<&'static str> {
        if !version.is_finite() || !(0.0..=1000.0).contains(&version) {
            return None;
        }
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let hundredths = (version * 100.0).round() as u32;
        self.n8n_operation.filter(|(_, low, high)| (*low..=*high).contains(&hundredths)).map(|(operation, ..)| operation)
    }
}

pub(crate) const APPS: &[App] = &[
    App { label: "Slack", family: "slack", n8n: &["slack"], zapier: &["SlackCLIAPI", "SlackAPI"], n8n_resource: "message", n8n_operation: Some(("post", 100, 270)) },
    App { label: "GitHub", family: "github", n8n: &["github"], zapier: &["GitHubCLIAPI", "GitHubAPI"], n8n_resource: "issue", n8n_operation: Some(("create", 100, 110)) },
    App { label: "Gmail", family: "gmail", n8n: &["gmail"], zapier: &["GoogleMailV2CLIAPI", "GmailCLIAPI", "GmailAPI"], n8n_resource: "message", n8n_operation: Some(("send", 200, 220)) },
    App { label: "Linear", family: "linear", n8n: &["linear"], zapier: &["LinearCLIAPI", "LinearAPI"], n8n_resource: "issue", n8n_operation: Some(("create", 100, 110)) },
    App { label: "Notion", family: "notion", n8n: &["notion"], zapier: &["NotionCLIAPI", "NotionAPI"], n8n_resource: "page", n8n_operation: None },
    App { label: "Google Calendar", family: "google calendar", n8n: &["googleCalendar"], zapier: &["GoogleCalendarCLIAPI", "GoogleCalendarAPI"], n8n_resource: "event", n8n_operation: Some(("create", 100, 140)) },
    App { label: "Google Drive", family: "google drive", n8n: &["googleDrive"], zapier: &["GoogleDriveCLIAPI", "GoogleDriveAPI"], n8n_resource: "file", n8n_operation: None },
    App { label: "Google Sheets", family: "google sheets", n8n: &["googleSheets"], zapier: &["GoogleSheetsV2CLIAPI", "GoogleSheetsCLIAPI", "GoogleSheetsAPI"], n8n_resource: "sheet", n8n_operation: Some(("read", 300, 470)) },
    App { label: "Jira", family: "jira", n8n: &["jira"], zapier: &["JiraSoftwareCloudCLIAPI", "JiraCLIAPI"], n8n_resource: "issue", n8n_operation: Some(("create", 100, 100)) },
];

pub(crate) fn n8n_app(base: &str) -> Option<&'static App> {
    let name = base.strip_suffix("Trigger").unwrap_or(base);
    APPS.iter().find(|app| app.n8n.contains(&name))
}

pub(crate) fn zapier_app(selected_api: &str) -> Option<&'static App> {
    let name = zapier_api_name(selected_api);
    APPS.iter().find(|app| app.zapier.contains(&name))
}

pub(crate) fn zapier_api_name(selected_api: &str) -> &str {
    selected_api.split('@').next().unwrap_or_default()
}

const READ_VERBS: &[&str] = &[
    "get", "getall", "getmany", "list", "search", "read", "find", "lookup", "download", "fetch", "history", "info", "query", "retrieve", "export",
];

const EXTRA_WRITE_VERBS: &[&str] = &[
    "upsert", "insert", "set", "remove", "patch", "edit", "append", "upload", "share", "invite", "rename", "star", "react", "transfer", "kick", "unarchive",
    "lock", "unlock", "approve", "reject", "submit", "schedule", "cancel", "mark",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    Read,
    Write,
    Unknown,
}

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
        super::secrets::scrub(base).0.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '@' | '/' | '[' | ']')).take(60).collect()
    } else {
        known.to_owned()
    }
}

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
