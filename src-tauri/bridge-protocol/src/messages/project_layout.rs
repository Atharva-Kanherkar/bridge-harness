//! The project layout: the groups a person sorts projects into, nested as
//! deep as they like, and where each project, plain folder and worktree sits.
//! Core keeps it, like the chat layout, so every window and the web client
//! draw the same tree.
//!
//! Three kinds of thing take a place:
//!
//! - a **group**, which holds groups, projects and plain folders;
//! - a **project** (a repository), which sits in a group or at the top level
//!   and holds its own workspaces;
//! - a **workspace**: a plain folder with no project sits in a group or at the
//!   top level; a checkout of a project (its main checkout or a worktree)
//!   always sits under that project.
//!
//! Only what a person or an import arranged has a place. Anything else sits
//! at the top level (or under its project), after the arranged ones.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// At most this many groups.
pub const MAX_PROJECT_GROUPS: usize = 1_000;
/// Groups nest at most this deep: a top-level group is depth 1.
pub const MAX_PROJECT_GROUP_DEPTH: usize = 16;
/// A group's name is at most this many characters.
pub const MAX_PROJECT_GROUP_NAME: usize = 120;
/// At most this many children in one `workspaces/arrange_projects`.
pub const MAX_ARRANGED_PROJECT_ITEMS: usize = 5_000;

/// A group of projects.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroup {
    pub id: String,
    pub name: String,
    /// The group it sits in. None at the top level.
    pub parent_id: Option<String>,
    /// Its place among everything in the same container, from 0. Groups,
    /// projects and folders share one order.
    pub position: u32,
    pub collapsed: bool,
    /// A colour token the client knows (`red`, `blue`, ...). Core keeps it as
    /// given.
    pub color: Option<String>,
}

/// What kind of thing an item is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProjectItemKind {
    Group,
    Project,
    Workspace,
}

/// A group, project or workspace, by id.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectItem {
    pub kind: ProjectItemKind,
    pub id: String,
}

/// Where an arranged project or workspace sits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPlace {
    /// A project or a workspace, never a group.
    pub item: ProjectItem,
    /// The group it sits in. None at the top level, and always none for a
    /// workspace of a project, which sits under its project.
    pub group_id: Option<String>,
    /// Its place in its container, from 0. None when only its folding was
    /// set: it sits where unarranged items sit, after the arranged ones.
    pub position: Option<u32>,
    pub collapsed: bool,
}

/// Every group and every arranged project and workspace.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLayout {
    pub groups: Vec<ProjectGroup>,
    pub places: Vec<ProjectPlace>,
}

/// Something that holds items: the top level, a group, or a project (which
/// holds only its own workspaces).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ProjectContainer {
    Root,
    Group { id: String },
    Project { id: String },
}

/// Make a group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateProjectGroupParams {
    pub name: String,
    /// The group to put it in. None puts it at the top level.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    /// Its place among the container's children. None puts it last.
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

/// Rename a group or change its colour. An absent field is left alone; an
/// empty `color` clears it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateProjectGroupParams {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

/// Delete a group. Nothing in it is deleted: its groups, projects and folders
/// move to the group's own container, at the group's place, in their order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteProjectGroupParams {
    pub id: String,
}

/// Put `children` into `container`, first to last, ahead of everything
/// already there that is not named, which keeps its order after them. Moving
/// a child here takes it out of wherever it was. Refused when a group would
/// end up inside itself, when a workspace of a project would leave that
/// project, or when an id names nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArrangeProjectsParams {
    pub container: ProjectContainer,
    pub children: Vec<ProjectItem>,
}

/// Fold or unfold a group, project or folder.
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
