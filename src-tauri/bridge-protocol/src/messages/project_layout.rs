use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const MAX_PROJECT_GROUPS: usize = 1_000;
pub const MAX_PROJECT_GROUP_DEPTH: usize = 16;
pub const MAX_PROJECT_GROUP_NAME: usize = 120;
pub const MAX_ARRANGED_PROJECT_ITEMS: usize = 5_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroup {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub position: u32,
    pub collapsed: bool,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProjectItemKind {
    Group,
    Project,
    Workspace,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectItem {
    pub kind: ProjectItemKind,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPlace {
    pub item: ProjectItem,
    pub group_id: Option<String>,
    pub position: Option<u32>,
    pub collapsed: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLayout {
    pub groups: Vec<ProjectGroup>,
    pub places: Vec<ProjectPlace>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ProjectContainer {
    Root,
    Group { id: String },
    Project { id: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateProjectGroupParams {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectGroupResult {
    pub group_id: String,
    pub layout: ProjectLayout,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateProjectGroupParams {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteProjectGroupParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArrangeProjectsParams {
    pub container: ProjectContainer,
    pub children: Vec<ProjectItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetProjectCollapsedParams {
    pub item: ProjectItem,
    pub collapsed: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn containers_are_tagged_by_kind() {
        assert_eq!(serde_json::to_value(ProjectContainer::Root).unwrap(), json!({"kind": "root"}));
        assert_eq!(serde_json::to_value(ProjectContainer::Group { id: "g".into() }).unwrap(), json!({"kind": "group", "id": "g"}));
        let project: ProjectContainer = serde_json::from_value(json!({"kind": "project", "id": "p"})).unwrap();
        assert_eq!(project, ProjectContainer::Project { id: "p".into() });
        assert!(serde_json::from_value::<ProjectContainer>(json!({"kind": "group", "id": "g", "name": "x"})).is_err(), "unknown fields are refused");
        assert!(serde_json::from_value::<ProjectContainer>(json!({"kind": "folder", "id": "x"})).is_err(), "unknown kinds are refused");
    }

    #[test]
    fn params_refuse_unknown_keys_and_default_the_optional_ones() {
        let create: CreateProjectGroupParams = serde_json::from_value(json!({"name": "Work"})).unwrap();
        assert_eq!(create, CreateProjectGroupParams { name: "Work".into(), parent_id: None, index: None, color: None });
        assert!(serde_json::from_value::<CreateProjectGroupParams>(json!({"name": "Work", "parent": "g"})).is_err());
        let arrange: ArrangeProjectsParams = serde_json::from_value(json!({
            "container": {"kind": "group", "id": "g"},
            "children": [{"kind": "project", "id": "p"}, {"kind": "workspace", "id": "w"}, {"kind": "group", "id": "h"}]
        }))
        .unwrap();
        assert_eq!(arrange.children.len(), 3);
        assert_eq!(arrange.children[2].kind, ProjectItemKind::Group);
    }

    #[test]
    fn layout_serializes_in_camel_case() {
        let layout = ProjectLayout {
            groups: vec![ProjectGroup { id: "g".into(), name: "Work".into(), parent_id: None, position: 0, collapsed: true, color: None }],
            places: vec![ProjectPlace { item: ProjectItem { kind: ProjectItemKind::Project, id: "p".into() }, group_id: Some("g".into()), position: Some(0), collapsed: false }],
        };
        assert_eq!(
            serde_json::to_value(&layout).unwrap(),
            json!({
                "groups": [{"id": "g", "name": "Work", "parentId": null, "position": 0, "collapsed": true, "color": null}],
                "places": [{"item": {"kind": "project", "id": "p"}, "groupId": "g", "position": 0, "collapsed": false}]
            })
        );
    }
}
