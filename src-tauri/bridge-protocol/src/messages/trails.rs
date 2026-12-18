use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const MAX_TRAIL_TITLE_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TrailMemberKind {
    Issue,
    Note,
    Session,
    PullRequest,
    Outgoing,
}

impl TrailMemberKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Issue => "issue",
            Self::Note => "note",
            Self::Session => "session",
            Self::PullRequest => "pullRequest",
            Self::Outgoing => "outgoing",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "issue" => Some(Self::Issue),
            "note" => Some(Self::Note),
            "session" => Some(Self::Session),
            "pullRequest" => Some(Self::PullRequest),
            "outgoing" => Some(Self::Outgoing),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrailMemberRef {
    pub kind: TrailMemberKind,
    #[serde(rename = "ref")]
    pub reference: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TrailAddedBy {
    Person,
    Auto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailMember {
    pub kind: TrailMemberKind,
    #[serde(rename = "ref")]
    pub reference: String,
    pub added_by: TrailAddedBy,
    pub added_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TrailState {
    NeedsYou,
    InProgress,
    Shipped,
}

pub type TrailStage = u8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailHarnessCount {
    pub harness: String,
    pub chats: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailLastEvent {
    pub title: String,
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailSummary {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub state: TrailState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_you_reason: Option<String>,
    pub stage: TrailStage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_event: Option<TrailLastEvent>,
    pub harnesses: Vec<TrailHarnessCount>,
    pub session_ids: Vec<String>,
    pub member_count: u32,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TrailEventKind {
    Issue,
    Note,
    Chat,
    PullRequest,
    Checks,
    Message,
    Removed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TrailTone {
    Plain,
    Success,
    Warning,
    Danger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailEvent {
    pub id: String,
    pub kind: TrailEventKind,
    pub at: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub tone: TrailTone,
    pub member: TrailMemberRef,
    pub added_by: TrailAddedBy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TrailOpenKind {
    FailingCheck,
    UnsentDraft,
    ChatWaiting,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailOpenItem {
    pub kind: TrailOpenKind,
    pub label: String,
    pub member: TrailMemberRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailDetail {
    pub summary: TrailSummary,
    pub members: Vec<TrailMember>,
    pub events: Vec<TrailEvent>,
    pub open: Vec<TrailOpenItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailMemberAdded {
    pub trail_id: String,
    pub trail_title: String,
    pub member: TrailMemberRef,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailBriefItem {
    pub id: String,
    pub label: String,
    pub tokens: u32,
    pub default_on: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListTrailsParams {
    #[serde(default)]
    pub include_archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListTrailsResult {
    pub trails: Vec<TrailSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadTrailParams {
    pub trail_id: String,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadTrailResult {
    pub trail: TrailDetail,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTrailParams {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateTrailResult {
    pub trail: TrailSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateTrailParams {
    pub trail_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTrailResult {
    pub trail: TrailSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddTrailMemberParams {
    pub trail_id: String,
    pub member: TrailMemberRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddTrailMemberResult {
    pub trail: TrailSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoveTrailMemberParams {
    pub trail_id: String,
    pub member: TrailMemberRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RemoveTrailMemberResult {
    pub trail: TrailSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewTrailBriefParams {
    pub trail_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTrailBriefResult {
    pub items: Vec<TrailBriefItem>,
    pub total_tokens: u32,
    pub budget_tokens: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CarryTrailBriefParams {
    pub trail_id: String,
    pub session_id: String,
    pub items: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CarryTrailBriefResult {
    pub carried: u32,
    pub trail: TrailSummary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailCandidate {
    pub member: TrailMemberRef,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_trail_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_trail_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ListTrailCandidatesParams {
    pub trail_id: String,
    pub kind: TrailMemberKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListTrailCandidatesResult {
    pub candidates: Vec<TrailCandidate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TrailsChanged {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trail_id: Option<String>,
    #[serde(default)]
    pub added: Vec<TrailMemberAdded>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn member_refs_are_camel_case_on_the_wire() {
        let member = TrailMemberRef { kind: TrailMemberKind::PullRequest, reference: "https://github.com/o/r/pull/3".into() };
        assert_eq!(serde_json::to_value(&member).unwrap(), json!({"kind": "pullRequest", "ref": "https://github.com/o/r/pull/3"}));
        assert!(serde_json::from_value::<TrailMemberRef>(json!({"kind": "note", "ref": "p", "extra": 1})).is_err());
        for kind in [TrailMemberKind::Note, TrailMemberKind::Session, TrailMemberKind::PullRequest, TrailMemberKind::Outgoing] {
            assert_eq!(serde_json::to_value(kind).unwrap(), json!(kind.as_str()));
            assert_eq!(TrailMemberKind::parse(kind.as_str()), Some(kind));
        }
    }

    #[test]
    fn events_round_trip_camel_case() {
        let event = TrailEvent {
            id: "session:s".into(),
            kind: TrailEventKind::PullRequest,
            at: "2026-11-14T00:00:00Z".into(),
            title: "#3 Fix".into(),
            detail: None,
            excerpt: None,
            harness: Some("codex".into()),
            url: None,
            session_id: None,
            tone: TrailTone::Danger,
            member: TrailMemberRef { kind: TrailMemberKind::Session, reference: "s".into() },
            added_by: TrailAddedBy::Auto,
        };
        let value = serde_json::to_value(&event).unwrap();
        assert_eq!(value["kind"], "pullRequest");
        assert_eq!(value["addedBy"], "auto");
        assert_eq!(value["member"]["ref"], "s");
        assert_eq!(serde_json::from_value::<TrailEvent>(value).unwrap(), event);
    }

    #[test]
    fn params_refuse_unknown_fields() {
        assert!(serde_json::from_value::<ListTrailsParams>(json!({"includeArchived": true, "x": 1})).is_err());
        assert!(serde_json::from_value::<ReadTrailParams>(json!({"trailId": "t", "x": 1})).is_err());
        assert!(serde_json::from_value::<CreateTrailParams>(json!({"title": "t", "x": 1})).is_err());
        assert!(serde_json::from_value::<UpdateTrailParams>(json!({"trailId": "t", "x": 1})).is_err());
        assert!(serde_json::from_value::<AddTrailMemberParams>(json!({"trailId": "t", "member": {"kind": "note", "ref": "p"}, "x": 1})).is_err());
        assert!(serde_json::from_value::<RemoveTrailMemberParams>(json!({"trailId": "t", "member": {"kind": "note", "ref": "p"}, "x": 1})).is_err());
        assert!(serde_json::from_value::<PreviewTrailBriefParams>(json!({"trailId": "t", "x": 1})).is_err());
        assert!(serde_json::from_value::<CarryTrailBriefParams>(json!({"trailId": "t", "sessionId": "s", "items": [], "x": 1})).is_err());
        let read: ReadTrailParams = serde_json::from_value(json!({"trailId": "t"})).unwrap();
        assert!(!read.refresh);
    }
}
