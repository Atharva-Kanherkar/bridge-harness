//! The project layout: the groups a person sorts projects into, and where
//! each project, plain folder and checkout sits.
//!
//! Core keeps it, like the chat layout, so every window and the web client
//! draw the same tree. A group holds groups, projects and plain folders
//! (workspaces with no project); a project holds its own checkouts (its main
//! checkout and its worktrees). Groups, projects and folders in one container
//! share one order.
//!
//! The tables hold only what a person or an import arranged. A project or
//! workspace with no row sits at the top level (a checkout: under its
//! project); the app decides where among the arranged ones. Place rows
//! reference their project or workspace `ON DELETE CASCADE`, so deleting one
//! takes its place with it. An archived one keeps its place: the app cannot
//! see it to name it in a move, so a move leaves it after the item it
//! followed, and unarchiving puts it back beside its old neighbour.
//! Reads join, in case a delete ran with foreign keys off.
//!
//! Every rule lives here, not in a client: a group never ends up inside
//! itself, groups nest at most [`MAX_PROJECT_GROUP_DEPTH`] deep, a checkout
//! never leaves its project, and deleting a group deletes nothing in it.

use std::collections::{HashMap, HashSet};

use bridge_protocol::messages::{
    ProjectContainer, ProjectGroup, ProjectItem, ProjectItemKind, ProjectLayout, ProjectPlace, MAX_ARRANGED_PROJECT_ITEMS,
    MAX_PROJECT_GROUPS, MAX_PROJECT_GROUP_DEPTH, MAX_PROJECT_GROUP_NAME,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::BridgeError;

/// The longest colour token kept.
const MAX_COLOR: usize = 32;

pub(crate) fn install_store(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_groups(
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            parent_id TEXT REFERENCES project_groups(id) ON DELETE SET NULL,
            position INTEGER NOT NULL,
            collapsed INTEGER NOT NULL DEFAULT 0,
            color TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS project_groups_by_parent ON project_groups(parent_id, position);
        CREATE TABLE IF NOT EXISTS project_places(
            project_id TEXT UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
            workspace_id TEXT UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
            group_id TEXT REFERENCES project_groups(id) ON DELETE SET NULL,
            position INTEGER,
            collapsed INTEGER NOT NULL DEFAULT 0,
            CHECK ((project_id IS NULL) <> (workspace_id IS NULL))
        );
        CREATE INDEX IF NOT EXISTS project_places_by_group ON project_places(group_id, position);",
    )?;
    Ok(())
}

/// What holds an item.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Holder {
    Root,
    Group(String),
    Project(String),
}

impl Holder {
    fn of(container: &ProjectContainer) -> Self {
        match container {
            ProjectContainer::Root => Self::Root,
            ProjectContainer::Group { id } => Self::Group(id.clone()),
            ProjectContainer::Project { id } => Self::Project(id.clone()),
        }
    }

    /// The `group_id` a place in this holder records.
    fn group_id(&self) -> Option<&str> {
        match self {
            Self::Group(id) => Some(id),
            Self::Root | Self::Project(_) => None,
        }
    }
}

fn item(kind: ProjectItemKind, id: impl Into<String>) -> ProjectItem {
    ProjectItem { kind, id: id.into() }
}

fn invalid(message: &str) -> BridgeError {
    BridgeError::Invalid(message.to_owned())
}

/// Every group's parent, by id.
fn parents(db: &Connection) -> Result<HashMap<String, Option<String>>, BridgeError> {
    let mut statement = db.prepare("SELECT id, parent_id FROM project_groups")?;
    let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// How deep a group sits: 1 at the top level. A parent chain that loops (a
/// database written by hand) counts as deep as it got before looping.
fn depth(parents: &HashMap<String, Option<String>>, group: &str) -> usize {
    let mut seen = HashSet::new();
    let mut at = Some(group.to_owned());
    let mut depth = 0;
    while let Some(id) = at {
        if !seen.insert(id.clone()) {
            break;
        }
        depth += 1;
        at = parents.get(&id).cloned().flatten();
    }
    depth
}

/// How many levels a group and the groups under it take: 1 for a group with
/// no groups inside.
fn height(parents: &HashMap<String, Option<String>>, group: &str) -> usize {
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for (id, parent) in parents {
        if let Some(parent) = parent {
            children.entry(parent.as_str()).or_default().push(id.as_str());
        }
    }
    let mut tallest = 0;
    let mut seen = HashSet::new();
    let mut stack = vec![(group, 1usize)];
    while let Some((id, level)) = stack.pop() {
        if !seen.insert(id) {
            continue;
        }
        tallest = tallest.max(level);
        for child in children.get(id).into_iter().flatten() {
            stack.push((child, level + 1));
        }
    }
    tallest
}

/// Whether `group` is `ancestor` or sits somewhere inside it.
fn is_within(parents: &HashMap<String, Option<String>>, group: &str, ancestor: &str) -> bool {
    let mut seen = HashSet::new();
    let mut at = Some(group.to_owned());
    while let Some(id) = at {
        if id == ancestor {
            return true;
        }
        if !seen.insert(id.clone()) {
            return false;
        }
        at = parents.get(&id).cloned().flatten();
    }
    false
}

fn project_exists(db: &Connection, id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM projects WHERE id=?1)", [id], |row| row.get(0))?)
}

/// A workspace's project: `None` when there is no such workspace,
/// `Some(None)` for a plain folder.
fn workspace_project(db: &Connection, id: &str) -> Result<Option<Option<String>>, BridgeError> {
    Ok(db
        .query_row("SELECT project_id FROM workspaces WHERE id=?1", [id], |row| row.get::<_, Option<String>>(0))
        .optional()?)
}

/// A plain folder became its project's checkout. The project takes the
/// folder's place in the tree, so nothing moves on screen; a project that
/// already has a place keeps its own. Returns whether a place moved.
pub(crate) fn hand_place_to_project(db: &Connection, workspace_id: &str, project_id: &str) -> Result<bool, BridgeError> {
    db.execute(
        "INSERT INTO project_places(project_id, group_id, position, collapsed)
         SELECT ?1, group_id, position, collapsed FROM project_places WHERE workspace_id=?2
         ON CONFLICT(project_id) DO NOTHING",
        params![project_id, workspace_id],
    )?;
    // Its position counted among the top-level items or its group's, which
    // means nothing among the project's checkouts.
    Ok(db.execute("DELETE FROM project_places WHERE workspace_id=?1", [workspace_id])? > 0)
}

/// The arranged children of a holder, first to last.
fn children(db: &Connection, holder: &Holder) -> Result<Vec<ProjectItem>, BridgeError> {
    let mut rows: Vec<(i64, ProjectItem)> = Vec::new();
    let mut groups = db.prepare("SELECT id, position FROM project_groups WHERE parent_id IS ?1")?;
    if !matches!(holder, Holder::Project(_)) {
        for row in groups.query_map([holder.group_id()], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))? {
            let (id, position) = row?;
            rows.push((position, item(ProjectItemKind::Group, id)));
        }
    }
    let places = match holder {
        Holder::Project(_) => {
            "SELECT NULL, place.workspace_id, place.position FROM project_places place
             JOIN workspaces ON workspaces.id = place.workspace_id
             WHERE workspaces.project_id = ?1 AND place.position IS NOT NULL"
        }
        Holder::Root | Holder::Group(_) => {
            "SELECT place.project_id, place.workspace_id, place.position FROM project_places place
             LEFT JOIN projects ON projects.id = place.project_id
             LEFT JOIN workspaces ON workspaces.id = place.workspace_id
             WHERE place.group_id IS ?1 AND place.position IS NOT NULL
               AND (projects.id IS NOT NULL OR (workspaces.id IS NOT NULL AND workspaces.project_id IS NULL))"
        }
    };
    let key = match holder {
        Holder::Project(id) => Some(id.as_str()),
        other => other.group_id(),
    };
    let mut statement = db.prepare(places)?;
    for row in statement.query_map([key], |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, i64>(2)?)))? {
        match row? {
            (Some(project), _, position) => rows.push((position, item(ProjectItemKind::Project, project))),
            (None, Some(workspace), position) => rows.push((position, item(ProjectItemKind::Workspace, workspace))),
            (None, None, _) => {}
        }
    }
    rows.sort_by(|(a, left), (b, right)| a.cmp(b).then_with(|| left.cmp(right)));
    Ok(rows.into_iter().map(|(_, item)| item).collect())
}

/// Whether the app leaves an item out of the tree: an archived folder or
/// checkout, or a project with no live checkout.
fn off_screen(db: &Connection, child: &ProjectItem) -> Result<bool, BridgeError> {
    let query = match child.kind {
        ProjectItemKind::Group => return Ok(false),
        ProjectItemKind::Project => "SELECT NOT EXISTS(SELECT 1 FROM workspaces WHERE project_id=?1 AND archived_at IS NULL)",
        ProjectItemKind::Workspace => "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1 AND archived_at IS NOT NULL)",
    };
    Ok(db.query_row(query, [&child.id], |row| row.get(0))?)
}

/// A holder's order once `named` goes first: then what is there and was not
/// named, in its old order. An item off screen instead stays right after the
/// one it followed, or first when it led.
fn order_after(db: &Connection, holder: &Holder, named: &[ProjectItem]) -> Result<Vec<ProjectItem>, BridgeError> {
    let current = children(db, holder)?;
    let seen: HashSet<&ProjectItem> = named.iter().collect();
    let mut order = named.to_vec();
    let mut stays = Vec::new();
    for (index, child) in current.iter().enumerate() {
        if seen.contains(child) {
            continue;
        }
        if off_screen(db, child)? {
            stays.push((child, index.checked_sub(1).and_then(|before| current.get(before))));
        } else {
            order.push(child.clone());
        }
    }
    // First to last, so one that followed another off-screen item finds it.
    for (child, before) in stays {
        let at = before.and_then(|before| order.iter().position(|item| item == before)).map_or(0, |at| at + 1);
        order.insert(at, child.clone());
    }
    Ok(order)
}

/// Where an item sits now.
fn holder_of(db: &Connection, parents: &HashMap<String, Option<String>>, child: &ProjectItem) -> Result<Holder, BridgeError> {
    let in_group = |group: Option<String>| group.map_or(Holder::Root, Holder::Group);
    Ok(match child.kind {
        ProjectItemKind::Group => in_group(parents.get(&child.id).cloned().flatten()),
        ProjectItemKind::Project => in_group(
            db.query_row("SELECT group_id FROM project_places WHERE project_id=?1", [&child.id], |row| row.get(0))
                .optional()?
                .flatten(),
        ),
        ProjectItemKind::Workspace => match workspace_project(db, &child.id)?.flatten() {
            Some(project) => Holder::Project(project),
            None => in_group(
                db.query_row("SELECT group_id FROM project_places WHERE workspace_id=?1", [&child.id], |row| row.get(0))
                    .optional()?
                    .flatten(),
            ),
        },
    })
}

/// Put `items` in `holder` at positions 0, 1, 2, ...
fn write_order(db: &Connection, holder: &Holder, items: &[ProjectItem], now: &str) -> Result<(), BridgeError> {
    let group = holder.group_id();
    for (position, child) in items.iter().enumerate() {
        let position = position as i64;
        match child.kind {
            ProjectItemKind::Group => {
                db.execute(
                    "UPDATE project_groups SET parent_id=?1, position=?2,
                        updated_at = CASE WHEN parent_id IS ?1 THEN updated_at ELSE ?4 END
                     WHERE id=?3",
                    params![group, position, child.id, now],
                )?;
            }
            ProjectItemKind::Project => {
                db.execute(
                    "INSERT INTO project_places(project_id, group_id, position) VALUES(?1, ?2, ?3)
                     ON CONFLICT(project_id) DO UPDATE SET group_id=excluded.group_id, position=excluded.position",
                    params![child.id, group, position],
                )?;
            }
            ProjectItemKind::Workspace => {
                db.execute(
                    "INSERT INTO project_places(workspace_id, group_id, position) VALUES(?1, ?2, ?3)
                     ON CONFLICT(workspace_id) DO UPDATE SET group_id=excluded.group_id, position=excluded.position",
                    params![child.id, group, position],
                )?;
            }
        }
    }
    Ok(())
}

fn renumber(db: &Connection, holder: &Holder, now: &str) -> Result<(), BridgeError> {
    let items = children(db, holder)?;
    write_order(db, holder, &items, now)
}

/// A group's name, trimmed, or why it cannot be one.
fn clean_name(name: &str) -> Result<String, BridgeError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(invalid("A group needs a name."));
    }
    if name.chars().count() > MAX_PROJECT_GROUP_NAME {
        return Err(BridgeError::Invalid(format!("A group's name can be at most {MAX_PROJECT_GROUP_NAME} characters.")));
    }
    Ok(name.to_owned())
}

/// A colour token, trimmed; empty clears it.
pub(crate) fn clean_color(color: &str) -> Result<Option<String>, BridgeError> {
    let color = color.trim();
    if color.is_empty() {
        return Ok(None);
    }
    if color.len() > MAX_COLOR || !color.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '#') {
        return Err(invalid("That is not a colour Bridge knows."));
    }
    Ok(Some(color.to_owned()))
}

/// Every group and every arranged or folded project and workspace.
pub fn layout(db: &Connection) -> Result<ProjectLayout, BridgeError> {
    let mut statement = db.prepare(
        "SELECT id, name, parent_id, position, collapsed, color FROM project_groups
         ORDER BY parent_id IS NOT NULL, parent_id, position, id",
    )?;
    let groups = statement
        .query_map([], |row| {
            Ok(ProjectGroup {
                id: row.get(0)?,
                name: row.get(1)?,
                parent_id: row.get(2)?,
                position: row.get::<_, i64>(3)?.clamp(0, i64::from(u32::MAX)) as u32,
                collapsed: row.get::<_, i64>(4)? != 0,
                color: row.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut statement = db.prepare(
        "SELECT place.project_id, place.workspace_id, place.group_id, place.position, place.collapsed, workspaces.project_id
         FROM project_places place
         LEFT JOIN projects ON projects.id = place.project_id
         LEFT JOIN workspaces ON workspaces.id = place.workspace_id
         WHERE projects.id IS NOT NULL OR workspaces.id IS NOT NULL
         ORDER BY place.group_id IS NOT NULL, place.group_id, place.position IS NULL, place.position,
                  place.project_id, place.workspace_id",
    )?;
    let places = statement
        .query_map([], |row| {
            let project: Option<String> = row.get(0)?;
            let workspace: Option<String> = row.get(1)?;
            let owner: Option<String> = row.get(5)?;
            let (item, group_id) = match (project, workspace) {
                (Some(project), _) => (item(ProjectItemKind::Project, project), row.get(2)?),
                // A checkout of a project sits under its project.
                (None, Some(workspace)) if owner.is_some() => (item(ProjectItemKind::Workspace, workspace), None),
                (None, workspace) => (item(ProjectItemKind::Workspace, workspace.unwrap_or_default()), row.get(2)?),
            };
            Ok(ProjectPlace {
                item,
                group_id,
                position: row.get::<_, Option<i64>>(3)?.map(|position| position.clamp(0, i64::from(u32::MAX)) as u32),
                collapsed: row.get::<_, i64>(4)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ProjectLayout { groups, places })
}

/// [`arrange`] inside the caller's transaction.
pub(crate) fn arrange_in(db: &Connection, container: &ProjectContainer, children_named: &[ProjectItem], now: &str) -> Result<(), BridgeError> {
    if children_named.len() > MAX_ARRANGED_PROJECT_ITEMS {
        return Err(BridgeError::Invalid(format!("Bridge can arrange up to {MAX_ARRANGED_PROJECT_ITEMS} items at once.")));
    }
    let parents = parents(db)?;
    let holder = Holder::of(container);
    match &holder {
        Holder::Root => {}
        Holder::Group(id) if parents.contains_key(id) => {}
        Holder::Group(_) => return Err(invalid("That group no longer exists.")),
        Holder::Project(id) if project_exists(db, id)? => {}
        Holder::Project(_) => return Err(invalid("That project no longer exists.")),
    }
    let holder_depth = match &holder {
        Holder::Group(id) => depth(&parents, id),
        Holder::Root | Holder::Project(_) => 0,
    };
    let mut named = Vec::new();
    let mut seen = HashSet::new();
    for child in children_named {
        if !seen.insert(child.clone()) {
            continue;
        }
        match child.kind {
            ProjectItemKind::Group => {
                if !parents.contains_key(&child.id) {
                    return Err(invalid("That group no longer exists."));
                }
                match &holder {
                    Holder::Project(_) => return Err(invalid("A project holds only its own checkouts.")),
                    Holder::Group(target) if is_within(&parents, target, &child.id) => {
                        return Err(invalid("A group can't go inside itself."));
                    }
                    _ => {}
                }
                if holder_depth + height(&parents, &child.id) > MAX_PROJECT_GROUP_DEPTH {
                    return Err(BridgeError::Invalid(format!("Groups can nest at most {MAX_PROJECT_GROUP_DEPTH} deep.")));
                }
            }
            ProjectItemKind::Project => {
                if !project_exists(db, &child.id)? {
                    return Err(invalid("That project no longer exists."));
                }
                if matches!(holder, Holder::Project(_)) {
                    return Err(invalid("A project holds only its own checkouts."));
                }
            }
            ProjectItemKind::Workspace => match (workspace_project(db, &child.id)?, &holder) {
                (None, _) => return Err(invalid("That workspace no longer exists.")),
                (Some(Some(owner)), Holder::Project(target)) if owner == *target => {}
                (Some(Some(_)), _) => return Err(invalid("A checkout stays under its own project.")),
                (Some(None), Holder::Project(_)) => return Err(invalid("A folder with no project can't go inside a project.")),
                (Some(None), _) => {}
            },
        }
        named.push(child.clone());
    }
    let mut sources = HashSet::new();
    for child in &named {
        let from = holder_of(db, &parents, child)?;
        if from != holder {
            sources.insert(from);
        }
    }
    let order = order_after(db, &holder, &named)?;
    write_order(db, &holder, &order, now)?;
    for source in sources {
        renumber(db, &source, now)?;
    }
    Ok(())
}

/// [`create_group`] inside the caller's transaction. Returns the new id.
pub(crate) fn create_group_in(db: &Connection, name: &str, parent_id: Option<&str>, index: Option<u32>, color: Option<&str>, now: &str) -> Result<String, BridgeError> {
    let name = clean_name(name)?;
    let color = color.map(clean_color).transpose()?.flatten();
    let parents = parents(db)?;
    if parents.len() >= MAX_PROJECT_GROUPS {
        return Err(BridgeError::Invalid(format!("You can have up to {MAX_PROJECT_GROUPS} groups.")));
    }
    let holder = match parent_id {
        Some(parent) if parents.contains_key(parent) => Holder::Group(parent.to_owned()),
        Some(_) => return Err(invalid("That group no longer exists.")),
        None => Holder::Root,
    };
    if let Holder::Group(parent) = &holder {
        if depth(&parents, parent) + 1 > MAX_PROJECT_GROUP_DEPTH {
            return Err(BridgeError::Invalid(format!("Groups can nest at most {MAX_PROJECT_GROUP_DEPTH} deep.")));
        }
    }
    let mut order = children(db, &holder)?;
    let id = uuid::Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO project_groups(id, name, parent_id, position, collapsed, color, created_at, updated_at)
         VALUES(?1, ?2, ?3, ?4, 0, ?5, ?6, ?6)",
        params![id, name, holder.group_id(), order.len() as i64, color, now],
    )?;
    let at = index.map_or(order.len(), |index| (index as usize).min(order.len()));
    order.insert(at, item(ProjectItemKind::Group, id.clone()));
    write_order(db, &holder, &order, now)?;
    Ok(id)
}

/// [`update_group`] inside the caller's transaction.
pub(crate) fn update_group_in(db: &Connection, id: &str, name: Option<&str>, color: Option<&str>, now: &str) -> Result<(), BridgeError> {
    if !parents(db)?.contains_key(id) {
        return Err(invalid("That group no longer exists."));
    }
    if let Some(name) = name {
        let name = clean_name(name)?;
        db.execute("UPDATE project_groups SET name=?1, updated_at=?3 WHERE id=?2 AND name <> ?1", params![name, id, now])?;
    }
    if let Some(color) = color {
        let color = clean_color(color)?;
        db.execute("UPDATE project_groups SET color=?1, updated_at=?3 WHERE id=?2 AND color IS NOT ?1", params![color, id, now])?;
    }
    Ok(())
}

/// [`delete_group`] inside the caller's transaction.
pub(crate) fn delete_group_in(db: &Connection, id: &str, now: &str) -> Result<(), BridgeError> {
    let parents = parents(db)?;
    let Some(parent) = parents.get(id).cloned() else {
        return Err(invalid("That group no longer exists."));
    };
    let holder = parent.clone().map_or(Holder::Root, Holder::Group);
    let inside = children(db, &Holder::Group(id.to_owned()))?;
    let me = item(ProjectItemKind::Group, id);
    let mut siblings = children(db, &holder)?;
    // The contents go in just before the group. The group's own entry is
    // deleted below, and the renumber closes its gap.
    let at = siblings.iter().position(|sibling| sibling == &me).unwrap_or(siblings.len());
    siblings.splice(at..at, inside);
    // Folded-only places and any group the order missed follow the rest.
    db.execute("UPDATE project_places SET group_id=?1 WHERE group_id=?2", params![parent, id])?;
    db.execute("UPDATE project_groups SET parent_id=?1, updated_at=?3 WHERE parent_id=?2", params![parent, id, now])?;
    write_order(db, &holder, &siblings, now)?;
    db.execute("DELETE FROM project_groups WHERE id=?1", [id])?;
    renumber(db, &holder, now)
}

/// [`set_collapsed`] inside the caller's transaction.
pub(crate) fn set_collapsed_in(db: &Connection, target: &ProjectItem, collapsed: bool) -> Result<(), BridgeError> {
    let folded = i64::from(collapsed);
    match target.kind {
        ProjectItemKind::Group => {
            if db.execute("UPDATE project_groups SET collapsed=?1 WHERE id=?2", params![folded, target.id])? == 0 {
                return Err(invalid("That group no longer exists."));
            }
        }
        ProjectItemKind::Project => {
            if !project_exists(db, &target.id)? {
                return Err(invalid("That project no longer exists."));
            }
            db.execute(
                "INSERT INTO project_places(project_id, collapsed) VALUES(?1, ?2)
                 ON CONFLICT(project_id) DO UPDATE SET collapsed=excluded.collapsed",
                params![target.id, folded],
            )?;
        }
        ProjectItemKind::Workspace => {
            if workspace_project(db, &target.id)?.is_none() {
                return Err(invalid("That workspace no longer exists."));
            }
            db.execute(
                "INSERT INTO project_places(workspace_id, collapsed) VALUES(?1, ?2)
                 ON CONFLICT(workspace_id) DO UPDATE SET collapsed=excluded.collapsed",
                params![target.id, folded],
            )?;
        }
    }
    Ok(())
}

/// Run `change` in a transaction and report the layout after it and whether
/// it moved. Nothing is written when it did not.
fn changing<T>(db: &Connection, change: impl FnOnce(&Connection) -> Result<T, BridgeError>) -> Result<(T, ProjectLayout, bool), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let before = layout(&transaction)?;
    let out = change(&transaction)?;
    let after = layout(&transaction)?;
    let changed = after != before;
    if changed {
        transaction.commit()?;
    }
    Ok((out, after, changed))
}

/// Put `children` into `container`, first to last, ahead of what is already
/// there and not named. See `ArrangeProjectsParams`.
pub fn arrange(db: &Connection, container: &ProjectContainer, children: &[ProjectItem], now: &str) -> Result<(ProjectLayout, bool), BridgeError> {
    changing(db, |db| arrange_in(db, container, children, now)).map(|((), layout, changed)| (layout, changed))
}

/// Make a group in `parent_id` (or at the top level), at `index` among its
/// siblings (or last).
pub fn create_group(db: &Connection, name: &str, parent_id: Option<&str>, index: Option<u32>, color: Option<&str>, now: &str) -> Result<(String, ProjectLayout), BridgeError> {
    changing(db, |db| create_group_in(db, name, parent_id, index, color, now)).map(|(id, layout, _)| (id, layout))
}

/// Rename a group or change its colour.
pub fn update_group(db: &Connection, id: &str, name: Option<&str>, color: Option<&str>, now: &str) -> Result<(ProjectLayout, bool), BridgeError> {
    changing(db, |db| update_group_in(db, id, name, color, now)).map(|((), layout, changed)| (layout, changed))
}

/// Delete a group. Its groups, projects and folders take its place.
pub fn delete_group(db: &Connection, id: &str, now: &str) -> Result<(ProjectLayout, bool), BridgeError> {
    changing(db, |db| delete_group_in(db, id, now)).map(|((), layout, changed)| (layout, changed))
}

/// Fold or unfold a group, project or folder.
pub fn set_collapsed(db: &Connection, target: &ProjectItem, collapsed: bool) -> Result<(ProjectLayout, bool), BridgeError> {
    changing(db, |db| set_collapsed_in(db, target, collapsed)).map(|((), layout, changed)| (layout, changed))
}

#[cfg(test)]
#[path = "project_layout/tests.rs"]
mod tests;
