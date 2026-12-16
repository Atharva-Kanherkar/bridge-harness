//! Orca's tree written into Bridge's project layout, and what each of Orca's
//! groups, repositories and folders became (`import_orca_layout`), so the
//! next import updates them instead of making them again, and never makes
//! again one the person deleted in Bridge.
//!
//! The order of a run: [`deleted`] says what the person removed since an
//! earlier import, [`openings`] the folders to open as projects and folders,
//! then (after the worktrees are adopted) [`write`] records what each became,
//! makes or updates the groups, and arranges every container in Orca's order.

use super::tree::{Node, Tree};
use crate::import_worktrees::{real_path, Opened, Opening};
use crate::project_layout;
use crate::BridgeError;
use bridge_protocol::messages::{ProjectContainer, ProjectItem, ProjectItemKind};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// What each of Orca's groups (`group`), profiles shown as a group
/// (`profile`), repositories (`repo`, the main checkout's workspace) and
/// folders (`folder`, its workspace) became in Bridge. A repository or folder
/// the person had already put in a group of their own has a second row
/// (`repo_kept`, `folder_kept`): its place and name are theirs.
pub const TABLE: &str = "import_orca_layout";

fn install(db: &Connection) -> Result<(), BridgeError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS import_orca_layout (
            kind TEXT NOT NULL,
            orca_id TEXT NOT NULL,
            bridge_id TEXT NOT NULL,
            PRIMARY KEY (kind, orca_id)
        );",
    )?;
    Ok(())
}

/// What an earlier import made of `orca_id`.
pub fn recorded(db: &Connection, kind: &str, orca_id: &str) -> Result<Option<String>, BridgeError> {
    let exists: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [TABLE], |row| row.get(0))?;
    if !exists {
        return Ok(None);
    }
    Ok(db
        .query_row("SELECT bridge_id FROM import_orca_layout WHERE kind=?1 AND orca_id=?2", params![kind, orca_id], |row| row.get(0))
        .optional()?)
}

fn record(db: &Connection, kind: &str, orca_id: &str, bridge_id: &str) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO import_orca_layout(kind, orca_id, bridge_id) VALUES(?1, ?2, ?3)
         ON CONFLICT(kind, orca_id) DO UPDATE SET bridge_id=excluded.bridge_id",
        params![kind, orca_id, bridge_id],
    )?;
    Ok(())
}

/// The tree's groups, projects and folders an earlier import made and the
/// person has since deleted in Bridge: a group that is gone, a repository
/// whose project is gone or has no checkout left in use, a folder whose
/// workspace is gone or archived.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Deleted {
    pub groups: HashSet<usize>,
    pub projects: HashSet<usize>,
    pub folders: HashSet<usize>,
}

impl Deleted {
    pub fn count(&self) -> usize {
        self.groups.len() + self.projects.len() + self.folders.len()
    }
}

/// Whether the project of main checkout `workspace`, or the one at `path` when
/// that checkout is gone, still has a checkout in use. Archiving the main
/// checkout alone puts one row away, not the repository.
fn project_in_use(db: &Connection, workspace: &str, path: &Path) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workspaces WHERE archived_at IS NULL AND project_id IN (
            SELECT project_id FROM workspaces WHERE id=?1 UNION SELECT id FROM projects WHERE path=?2))",
        params![workspace, real_path(path).to_string_lossy()],
        |row| row.get(0),
    )?)
}

pub fn deleted(db: &Connection, tree: &Tree) -> Result<Deleted, BridgeError> {
    let live_workspace = |id: &str| -> Result<bool, BridgeError> {
        Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1 AND archived_at IS NULL)", [id], |row| row.get(0))?)
    };
    let mut out = Deleted::default();
    for (index, group) in tree.groups.iter().enumerate() {
        if let Some(id) = recorded(db, group.kind, &group.orca_id)? {
            if !db.query_row("SELECT EXISTS(SELECT 1 FROM project_groups WHERE id=?1)", [&id], |row| row.get::<_, bool>(0))? {
                out.groups.insert(index);
            }
        }
    }
    for (index, project) in tree.projects.iter().enumerate() {
        if let Some(id) = recorded(db, "repo", &project.orca_id)? {
            if !live_workspace(&id)? && !project_in_use(db, &id, &project.path)? {
                out.projects.insert(index);
            }
        }
    }
    for (index, folder) in tree.folders.iter().enumerate() {
        if let Some(id) = recorded(db, "folder", &folder.orca_id)? {
            if !live_workspace(&id)? {
                out.folders.insert(index);
            }
        }
    }
    Ok(out)
}

/// The folders to open: each repository's main checkout (titled after its
/// folder, as opening a folder does) and each folder (titled with Orca's
/// name), but none the person deleted. With the node each is for.
pub fn openings(tree: &Tree, deleted: &Deleted) -> Vec<(Node, Opening)> {
    let folder_title = |path: &Path| path.file_name().map_or_else(|| path.to_string_lossy().into_owned(), |name| name.to_string_lossy().into_owned());
    let projects = tree
        .projects
        .iter()
        .enumerate()
        .filter(|(index, _)| !deleted.projects.contains(index))
        .map(|(index, project)| (Node::Project(index), Opening { path: project.path.clone(), title: folder_title(&project.path) }));
    let folders = tree
        .folders
        .iter()
        .enumerate()
        .filter(|(index, _)| !deleted.folders.contains(index))
        .map(|(index, folder)| (Node::Folder(index), Opening { path: folder.path.clone(), title: folder.name.clone() }));
    projects.chain(folders).collect()
}

/// What [`write`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Written {
    /// The layout or a name changed.
    pub changed: bool,
    pub groups_made: usize,
    /// Projects and folders left where the person had put them.
    pub kept: usize,
    /// Steps Bridge could not take, each with why.
    pub failed: Vec<String>,
}

/// Whether the person put `item` in a group themselves: it is in one this
/// import did not make.
fn in_own_group(db: &Connection, item: &ProjectItem) -> Result<bool, BridgeError> {
    let column = if item.kind == ProjectItemKind::Project { "project_id" } else { "workspace_id" };
    Ok(db.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM project_places WHERE {column}=?1 AND group_id IS NOT NULL
                AND group_id NOT IN (SELECT bridge_id FROM import_orca_layout WHERE kind IN ('group', 'profile')))"
        ),
        [&item.id],
        |row| row.get(0),
    )?)
}

/// Whether anything that came over sits somewhere in `nodes`.
fn holds_any(nodes: &[Node], tree: &Tree, items: &HashMap<Node, ProjectItem>) -> bool {
    nodes.iter().any(|node| match node {
        Node::Group(index) => holds_any(&tree.groups[*index].children, tree, items),
        other => items.contains_key(other),
    })
}

/// Record what each repository and folder became and rename it after Orca,
/// but for one the person had in a group of their own. What is left is
/// Orca's to arrange.
fn settle(db: &Connection, tree: &Tree, opened: &HashMap<Node, Opened>, out: &mut Written) -> Result<HashMap<Node, ProjectItem>, BridgeError> {
    let mut items: HashMap<Node, ProjectItem> = HashMap::new();
    for (node, result) in opened {
        let (kind, orca_id, name) = match *node {
            Node::Project(index) => ("repo", &tree.projects[index].orca_id, &tree.projects[index].name),
            Node::Folder(index) => ("folder", &tree.folders[index].orca_id, &tree.folders[index].name),
            Node::Group(_) => continue,
        };
        match result {
            Opened::Archived { workspace, project: None } => record(db, kind, orca_id, workspace)?,
            Opened::Missing => {}
            Opened::Made { workspace, project } | Opened::Existing { workspace, project } | Opened::Archived { workspace, project } => {
                let item = match project {
                    Some(project) => ProjectItem { kind: ProjectItemKind::Project, id: project.clone() },
                    None => ProjectItem { kind: ProjectItemKind::Workspace, id: workspace.clone() },
                };
                let kept_kind = if kind == "repo" { "repo_kept" } else { "folder_kept" };
                let first = recorded(db, kind, orca_id)?.is_none();
                record(db, kind, orca_id, workspace)?;
                if first && in_own_group(db, &item)? {
                    record(db, kept_kind, orca_id, &item.id)?;
                }
                if recorded(db, kept_kind, orca_id)?.is_some_and(|kept| kept == item.id) {
                    out.kept += 1;
                    continue;
                }
                let renamed = match (project, kind) {
                    (Some(project), "repo") => {
                        db.execute("UPDATE projects SET name=?1 WHERE id=?2 AND name<>?1", params![name, project])?
                    }
                    (_, "folder") => db.execute(
                        "UPDATE workspaces SET title=?1 WHERE id=?2 AND title<>?1 AND project_id IS NULL",
                        params![name, workspace],
                    )?,
                    _ => 0,
                };
                out.changed |= renamed > 0;
                items.insert(*node, item);
            }
        }
    }
    Ok(items)
}

/// A project's checkouts in Orca's order: the main one, then its worktrees.
fn checkouts_of(db: &Connection, project_id: &str, project: &super::tree::TreeProject, opened: Option<&Opened>) -> Result<Vec<ProjectItem>, BridgeError> {
    // The main checkout first, unless the person archived it.
    let main = opened.and_then(Opened::place).map(|(workspace, _)| workspace.to_owned());
    let mut checkouts: Vec<ProjectItem> = main.map(|id| ProjectItem { kind: ProjectItemKind::Workspace, id }).into_iter().collect();
    for path in &project.worktrees {
        let path = real_path(path).to_string_lossy().into_owned();
        let workspace: Option<String> = db
            .query_row("SELECT id FROM workspaces WHERE project_id=?1 AND path=?2 AND archived_at IS NULL ORDER BY created_at, id LIMIT 1", params![project_id, path], |row| row.get(0))
            .optional()?;
        checkouts.extend(workspace.map(|id| ProjectItem { kind: ProjectItemKind::Workspace, id }));
    }
    Ok(checkouts)
}

/// Record what each project and folder became, make or update Orca's groups,
/// rename projects and folders after Orca, and arrange every container in
/// Orca's order: named items first, what Bridge had there besides after.
/// What the person had in a group of their own before Orca's first import
/// keeps its place, name and order, then and later.
/// `opened` is what opening each node came to.
pub fn write(db: &Connection, tree: &Tree, deleted: &Deleted, opened: &HashMap<Node, Opened>, now: &str) -> Result<Written, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    install(&transaction)?;
    let before = project_layout::layout(&transaction)?;
    let mut out = Written::default();
    let items = settle(&transaction, tree, opened, &mut out)?;
    // Groups, top down: a group's own id once made or found, and the order
    // they were reached in, parents first.
    let mut groups: HashMap<usize, String> = HashMap::new();
    let mut top_down: Vec<usize> = Vec::new();
    let mut stack: Vec<(Option<String>, &[Node])> = vec![(None, &tree.root)];
    while let Some((parent, nodes)) = stack.pop() {
        for node in nodes {
            let Node::Group(index) = node else { continue };
            let group = &tree.groups[*index];
            let empty = recorded(&transaction, group.kind, &group.orca_id)?.is_none() && !holds_any(&group.children, tree, &items);
            let held = if deleted.groups.contains(index) || empty {
                None
            } else {
                match ensure_group(&transaction, group, parent.as_deref(), now) {
                    Ok((id, made)) => {
                        out.groups_made += usize::from(made);
                        Some(id)
                    }
                    Err(error) => {
                        out.failed.push(format!("group {}: {error}", group.name));
                        None
                    }
                }
            };
            if let Some(id) = &held {
                groups.insert(*index, id.clone());
                top_down.push(*index);
            }
            // A group Bridge does not have: its contents take its place.
            stack.push((held.or_else(|| parent.clone()), &group.children));
        }
    }
    // Every container in Orca's order, from the top down: by the time a group
    // takes its items it is where it belongs, so it is never asked to take in
    // a group it still sits inside.
    let mut containers: Vec<(ProjectContainer, Vec<ProjectItem>)> = vec![(ProjectContainer::Root, flatten(&tree.root, tree, &groups, &items))];
    for index in top_down {
        containers.push((ProjectContainer::Group { id: groups[&index].clone() }, flatten(&tree.groups[index].children, tree, &groups, &items)));
    }
    for (index, project) in tree.projects.iter().enumerate() {
        let Some(ProjectItem { kind: ProjectItemKind::Project, id }) = items.get(&Node::Project(index)) else { continue };
        let checkouts = checkouts_of(&transaction, id, project, opened.get(&Node::Project(index)))?;
        containers.push((ProjectContainer::Project { id: id.clone() }, checkouts));
    }
    for (container, children) in containers {
        if children.is_empty() {
            continue;
        }
        if let Err(error) = project_layout::arrange_in(&transaction, &container, &children, now) {
            out.failed.push(format!("order: {error}"));
        }
    }
    out.changed |= project_layout::layout(&transaction)? != before;
    transaction.commit()?;
    Ok(out)
}

/// The group Bridge has for `group` (renamed and recoloured after Orca), or
/// a new one in `parent`, folded as Orca folds it. Whether it was made now.
fn ensure_group(db: &Connection, group: &super::tree::TreeGroup, parent: Option<&str>, now: &str) -> Result<(String, bool), BridgeError> {
    let color = group.color.as_deref().unwrap_or("");
    if let Some(id) = recorded(db, group.kind, &group.orca_id)? {
        project_layout::update_group_in(db, &id, Some(&group.name), Some(color), now)?;
        return Ok((id, false));
    }
    let id = project_layout::create_group_in(db, &group.name, parent, None, group.color.as_deref(), now)?;
    if group.collapsed {
        project_layout::set_collapsed_in(db, &ProjectItem { kind: ProjectItemKind::Group, id: id.clone() }, true)?;
    }
    record(db, group.kind, &group.orca_id, &id)?;
    Ok((id, true))
}

/// A container's items in order, a group Bridge does not have replaced by
/// its own items.
fn flatten(nodes: &[Node], tree: &Tree, groups: &HashMap<usize, String>, items: &HashMap<Node, ProjectItem>) -> Vec<ProjectItem> {
    let mut out = Vec::new();
    for node in nodes {
        match node {
            Node::Group(index) => match groups.get(index) {
                Some(id) => out.push(ProjectItem { kind: ProjectItemKind::Group, id: id.clone() }),
                None => out.extend(flatten(&tree.groups[*index].children, tree, groups, items)),
            },
            other => out.extend(items.get(other).cloned()),
        }
    }
    out
}
