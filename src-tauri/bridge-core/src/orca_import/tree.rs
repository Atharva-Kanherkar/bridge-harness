//! Orca's sidebar as one tree: its groups, a project per live repository on
//! this Mac with that repository's worktrees, and its folder workspaces, each
//! container in the order Orca's sidebar shows (Orca 1.4.271's renderer):
//!
//! - **Top level:** groups and ungrouped repositories, by a group's
//!   `rootProjectOrder` (none sorts first) and a repository's
//!   `projectGroupOrder` (none: its index in `repos` × 1000). Ties keep
//!   groups first, groups by `tabOrder`, name, then id. Folders with no group
//!   come last, newest first.
//! - **In a group:** its folders (newest `sortOrder` first, then name), then
//!   its repositories (by order), then its child groups (`tabOrder`, name,
//!   id).
//! - **In a repository:** its worktrees, newest first. The main checkout is
//!   the project itself.
//!
//! Pure: whether a folder exists is asked of the caller, so the tree is
//! tested and fuzzed without a disk.

use super::store::{self, Profile, Store};
use super::{Candidate, PROVIDER};
use bridge_protocol::messages::{MAX_PROJECT_GROUP_DEPTH, MAX_PROJECT_GROUP_NAME};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

/// How deep Orca's own groups may nest: one level is kept for the group a
/// profile's tree goes in when there are several.
pub const MAX_ORCA_GROUP_DEPTH: usize = MAX_PROJECT_GROUP_DEPTH - 1;

/// What a folder Orca names is on this Mac.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Usable {
    Yes,
    /// No folder there.
    Gone,
    /// A temporary folder or one of Bridge's own: never a project.
    Refused,
}

/// One entry of a container: an index into [`Tree::groups`],
/// [`Tree::projects`] or [`Tree::folders`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Node {
    Group(usize),
    Project(usize),
    Folder(usize),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeGroup {
    /// `group` for one of Orca's groups, `profile` for the group a profile's
    /// tree goes in.
    pub kind: &'static str,
    /// `<profile>/<group id>`, or the profile's id.
    pub orca_id: String,
    pub name: String,
    pub color: Option<String>,
    pub collapsed: bool,
    pub children: Vec<Node>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeProject {
    /// `<profile>/<repo id>`.
    pub orca_id: String,
    pub repo: String,
    pub name: String,
    /// The main checkout.
    pub path: PathBuf,
    /// Its worktrees' folders, in Orca's order.
    pub worktrees: Vec<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeFolder {
    /// `<profile>/<folder id>`.
    pub orca_id: String,
    pub name: String,
    pub path: PathBuf,
}

/// What Orca lists that the tree leaves out, by why.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LeftOut {
    pub gone_repos: u64,
    /// Repositories and folders on another machine.
    pub remote: u64,
    /// Temporary folders and Bridge's own.
    pub refused: u64,
    pub gone_folders: u64,
    pub archived_folders: u64,
    /// Worktrees (by folder) of repositories no profile lists any more.
    pub removed_repo_worktrees: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Tree {
    pub groups: Vec<TreeGroup>,
    pub projects: Vec<TreeProject>,
    pub folders: Vec<TreeFolder>,
    /// The top level, in order.
    pub root: Vec<Node>,
    /// Every worktree of a project in the tree, once each, to adopt.
    pub candidates: Vec<Candidate>,
    /// Candidates whose folder is there and that Orca did not archive.
    pub live_worktrees: u64,
    pub left_out: LeftOut,
}

impl Tree {
    /// Every group's place: its parent group, by index; `None` at the top.
    pub fn parents(&self) -> HashMap<usize, Option<usize>> {
        let mut out: HashMap<usize, Option<usize>> = HashMap::new();
        let mut stack: Vec<(Option<usize>, &[Node])> = vec![(None, &self.root)];
        while let Some((parent, nodes)) = stack.pop() {
            for node in nodes {
                if let Node::Group(index) = node {
                    if out.insert(*index, parent).is_none() {
                        stack.push((Some(*index), &self.groups[*index].children));
                    }
                }
            }
        }
        out
    }
}

/// A group's name as Bridge keeps it: trimmed, at most
/// [`MAX_PROJECT_GROUP_NAME`] characters, "Untitled group" when empty.
pub fn group_name(name: &str) -> String {
    let name: String = name.trim().chars().take(MAX_PROJECT_GROUP_NAME).collect();
    let name = name.trim();
    if name.is_empty() { store::UNTITLED_GROUP.to_owned() } else { name.to_owned() }
}

/// The folder's own name, for a repository or folder Orca names none.
fn folder_name(path: &Path) -> String {
    path.file_name().map_or_else(|| path.to_string_lossy().into_owned(), |name| name.to_string_lossy().into_owned())
}

/// Newest first, then those with no order; `None` never beats a number.
fn newest_first(left: Option<f64>, right: Option<f64>) -> Ordering {
    match (left, right) {
        (Some(left), Some(right)) => right.total_cmp(&left),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

/// Orca's `localeCompare` on names, near enough: case-insensitive, then exact.
fn by_name(left: &str, right: &str) -> Ordering {
    left.to_lowercase().cmp(&right.to_lowercase()).then_with(|| left.cmp(right))
}

/// One worktree a profile lists or a chat ran in, with its repository and
/// Orca's order.
pub(super) struct Listed {
    pub repo: String,
    pub sort: Option<f64>,
    pub candidate: Candidate,
}

/// Every worktree any profile lists or a live chat ran in, once each, named
/// by Orca's display name and archived only when every profile archived it.
/// Main checkouts, SSH repositories' worktrees, and worktrees of
/// repositories no profile lists are left out; the last are counted once
/// every profile was read.
pub(super) fn worktrees(store: &Store) -> (Vec<Listed>, u64) {
    let repos = super::repos(store);
    let mut by_path: BTreeMap<PathBuf, (String, Option<String>, bool, String, Option<f64>)> = BTreeMap::new();
    let mut removed: HashSet<PathBuf> = HashSet::new();
    let mut add = |repo: &str, path: &Path, name: Option<String>, archived: bool, source: String, sort: Option<f64>| {
        let Some(known) = repos.get(repo) else {
            removed.insert(path.to_path_buf());
            return;
        };
        if known.remote || known.path == path {
            return;
        }
        let entry = by_path.entry(path.to_path_buf()).or_insert_with(|| (repo.to_owned(), None, true, source, None));
        if entry.1.is_none() {
            entry.1 = name.filter(|name| !name.trim().is_empty());
        }
        entry.2 &= archived;
        if entry.4.is_none() {
            entry.4 = sort;
        }
    };
    for worktree in store.profiles.iter().flat_map(|profile| &profile.worktrees) {
        add(&worktree.repo, &worktree.path, worktree.name.clone(), worktree.archived, format!("orca:{}", worktree.id), worktree.sort);
    }
    for chat in super::chats(store) {
        if let store::Place::Worktree { repo, path } = &chat.place {
            let archived = super::is_archived(store, chat);
            add(repo, path, None, archived, format!("orca:{repo}::{}", path.to_string_lossy()), None);
        }
    }
    let listed = by_path
        .into_iter()
        .map(|(path, (repo, title, archived, source_ref, sort))| Listed {
            candidate: Candidate {
                tool: PROVIDER,
                name: folder_name(&path),
                title,
                archived,
                source_ref,
                scripts: super::scripts_of(repos.get(repo.as_str())),
                path,
            },
            sort,
            repo,
        })
        .collect();
    (listed, if store.every_profile_read { removed.len() as u64 } else { 0 })
}

/// What a container holds before it is ordered.
#[derive(Default)]
struct Holding {
    /// (newest-first order, name, id, folder index)
    folders: Vec<(Option<f64>, String, String, usize)>,
    /// (order, index in `repos`, project index)
    projects: Vec<(f64, usize, usize)>,
    /// Kept groups, by id.
    groups: Vec<String>,
}

/// Each kept group's parent after Bridge's limits: a group for another
/// machine is skipped over, and one deeper than [`MAX_ORCA_GROUP_DEPTH`]
/// sits beside its parent instead.
fn placed_parents(profile: &Profile) -> HashMap<String, Option<String>> {
    let by_id: HashMap<&str, &store::Group> = profile.groups.iter().map(|group| (group.id.as_str(), group)).collect();
    // The nearest kept ancestor, guarding against a loop in hand-made data.
    let kept_parent = |id: &str| -> Option<String> {
        let mut seen = HashSet::new();
        let mut at = by_id.get(id).and_then(|group| group.parent.clone());
        while let Some(parent) = at {
            if !seen.insert(parent.clone()) {
                return None;
            }
            match by_id.get(parent.as_str()) {
                Some(group) if !group.remote => return Some(parent),
                Some(group) => at = group.parent.clone(),
                None => return None,
            }
        }
        None
    };
    let mut placed: HashMap<String, (Option<String>, usize)> = HashMap::new();
    for group in profile.groups.iter().filter(|group| !group.remote) {
        // The chain up to a placed group or the top, then down again.
        let mut chain = vec![group.id.clone()];
        let mut seen: HashSet<String> = HashSet::from([group.id.clone()]);
        while let Some(parent) = chain.last().and_then(|id| kept_parent(id)) {
            if placed.contains_key(&parent) || !seen.insert(parent.clone()) {
                break;
            }
            chain.push(parent);
        }
        for id in chain.into_iter().rev() {
            if placed.contains_key(&id) {
                continue;
            }
            let place = match kept_parent(&id).and_then(|parent| placed.get(&parent).cloned().map(|place| (parent, place))) {
                None => (None, 1),
                Some((parent, (_, depth))) if depth < MAX_ORCA_GROUP_DEPTH => (Some(parent), depth + 1),
                Some((_, (grandparent, depth))) => (grandparent, depth),
            };
            placed.insert(id, place);
        }
    }
    placed.into_iter().map(|(id, (parent, _))| (id, parent)).collect()
}

/// Build the tree. `usable` says what each repository's and folder's folder
/// is on this Mac.
pub fn build(store: &Store, usable: &dyn Fn(&Path) -> Usable) -> Tree {
    let mut tree = Tree::default();
    let mut taken: HashSet<PathBuf> = HashSet::new();
    let mut project_of_repo: HashMap<String, usize> = HashMap::new();
    let mut roots: Vec<(&Profile, Vec<Node>)> = Vec::new();
    for profile in &store.profiles {
        let root = profile_tree(profile, usable, &mut tree, &mut taken, &mut project_of_repo);
        if !root.is_empty() {
            roots.push((profile, root));
        }
    }
    if roots.len() > 1 {
        for (profile, children) in roots {
            tree.root.push(Node::Group(tree.groups.len()));
            tree.groups.push(TreeGroup {
                kind: "profile",
                orca_id: profile.id.clone(),
                name: group_name(profile.name.as_deref().unwrap_or(&profile.id)),
                color: None,
                collapsed: false,
                children,
            });
        }
    } else if let Some((_, root)) = roots.pop() {
        tree.root = root;
    }
    let (listed, removed) = worktrees(store);
    tree.left_out.removed_repo_worktrees = removed;
    let mut order: HashMap<usize, Vec<(Option<f64>, String, PathBuf)>> = HashMap::new();
    for item in listed {
        let Some(&project) = project_of_repo.get(&item.repo) else { continue };
        match usable(&item.candidate.path) {
            Usable::Refused => {
                tree.left_out.refused += 1;
                continue;
            }
            Usable::Yes if !item.candidate.archived => tree.live_worktrees += 1,
            _ => {}
        }
        let label = item.candidate.title.clone().unwrap_or_else(|| item.candidate.name.clone());
        order.entry(project).or_default().push((item.sort, label, item.candidate.path.clone()));
        tree.candidates.push(item.candidate);
    }
    for (project, mut worktrees) in order {
        worktrees.sort_by(|left, right| newest_first(left.0, right.0).then_with(|| by_name(&left.1, &right.1)).then_with(|| left.2.cmp(&right.2)));
        tree.projects[project].worktrees = worktrees.into_iter().map(|(_, _, path)| path).collect();
    }
    tree
}

/// One profile's top level, adding its groups, projects and folders to
/// `tree`. A folder already taken by an earlier profile is not taken again.
fn profile_tree(
    profile: &Profile,
    usable: &dyn Fn(&Path) -> Usable,
    tree: &mut Tree,
    taken: &mut HashSet<PathBuf>,
    project_of_repo: &mut HashMap<String, usize>,
) -> Vec<Node> {
    let parents = placed_parents(profile);
    // The container an item in group `group` goes in: the group when kept,
    // else its nearest kept ancestor, else the top level.
    let holder = |group: Option<&String>| -> Option<String> {
        let mut seen = HashSet::new();
        let mut at = group.cloned();
        while let Some(id) = at {
            if parents.contains_key(&id) {
                return Some(id);
            }
            if !seen.insert(id.clone()) {
                return None;
            }
            at = profile.groups.iter().find(|group| group.id == id).and_then(|group| group.parent.clone());
        }
        None
    };
    let mut holdings: HashMap<Option<String>, Holding> = HashMap::new();
    for (index, repo) in profile.repos.iter().enumerate() {
        if repo.remote {
            tree.left_out.remote += 1;
            continue;
        }
        match usable(&repo.path) {
            Usable::Yes => {}
            Usable::Gone => {
                tree.left_out.gone_repos += 1;
                continue;
            }
            Usable::Refused => {
                tree.left_out.refused += 1;
                continue;
            }
        }
        if !taken.insert(repo.path.clone()) {
            // Another profile's entry for the same folder: its worktrees join that project.
            if let Some(project) = tree.projects.iter().position(|project| project.path == repo.path) {
                project_of_repo.entry(repo.id.clone()).or_insert(project);
            }
            continue;
        }
        let project = tree.projects.len();
        tree.projects.push(TreeProject {
            orca_id: format!("{}/{}", profile.id, repo.id),
            repo: repo.id.clone(),
            name: repo.name.clone().unwrap_or_else(|| folder_name(&repo.path)),
            path: repo.path.clone(),
            worktrees: Vec::new(),
        });
        project_of_repo.entry(repo.id.clone()).or_insert(project);
        let order = repo.order.unwrap_or(index as f64 * 1000.0);
        holdings.entry(holder(repo.group.as_ref())).or_default().projects.push((order, index, project));
    }
    for folder in profile.folders.values() {
        if folder.remote {
            tree.left_out.remote += 1;
            continue;
        }
        if folder.archived {
            tree.left_out.archived_folders += 1;
            continue;
        }
        match usable(&folder.path) {
            Usable::Yes => {}
            Usable::Gone => {
                tree.left_out.gone_folders += 1;
                continue;
            }
            Usable::Refused => {
                tree.left_out.refused += 1;
                continue;
            }
        }
        if !taken.insert(folder.path.clone()) {
            continue;
        }
        let index = tree.folders.len();
        let name = folder.name.clone().unwrap_or_else(|| folder_name(&folder.path));
        tree.folders.push(TreeFolder { orca_id: format!("{}/{}", profile.id, folder.id), name: name.clone(), path: folder.path.clone() });
        holdings.entry(holder(folder.group.as_ref())).or_default().folders.push((folder.sort, name, folder.id.clone(), index));
    }
    for group in profile.groups.iter().filter(|group| parents.contains_key(&group.id)) {
        holdings.entry(parents[&group.id].clone()).or_default().groups.push(group.id.clone());
    }
    let by_id: HashMap<&str, &store::Group> = profile.groups.iter().map(|group| (group.id.as_str(), group)).collect();
    emit(None, profile, &by_id, &mut holdings, tree)
}

/// The nodes of one container in Orca's order, adding its non-empty groups
/// to `tree`.
fn emit(
    container: Option<String>,
    profile: &Profile,
    by_id: &HashMap<&str, &store::Group>,
    holdings: &mut HashMap<Option<String>, Holding>,
    tree: &mut Tree,
) -> Vec<Node> {
    let Holding { mut folders, mut projects, mut groups } = holdings.remove(&container).unwrap_or_default();
    folders.sort_by(|left, right| newest_first(left.0, right.0).then_with(|| by_name(&left.1, &right.1)).then_with(|| left.2.cmp(&right.2)));
    projects.sort_by(|left, right| left.0.total_cmp(&right.0).then(left.1.cmp(&right.1)));
    groups.sort_by(|left, right| {
        let (left, right) = (by_id[left.as_str()], by_id[right.as_str()]);
        left.tab_order.total_cmp(&right.tab_order).then_with(|| by_name(&left.name, &right.name)).then_with(|| left.id.cmp(&right.id))
    });
    // Child groups first become nodes, so empty ones drop out.
    let mut children: Vec<(String, Node)> = Vec::new();
    for id in groups {
        let nodes = emit(Some(id.clone()), profile, by_id, holdings, tree);
        if nodes.is_empty() {
            continue;
        }
        let group = by_id[id.as_str()];
        let index = tree.groups.len();
        tree.groups.push(TreeGroup {
            kind: "group",
            orca_id: format!("{}/{}", profile.id, group.id),
            name: group_name(&group.name),
            color: group.color.as_deref().and_then(|color| crate::project_layout::clean_color(color).ok().flatten()),
            collapsed: group.collapsed,
            children: nodes,
        });
        children.push((id, Node::Group(index)));
    }
    let folder_nodes = folders.into_iter().map(|(.., index)| Node::Folder(index));
    if container.is_some() {
        return folder_nodes
            .chain(projects.into_iter().map(|(.., index)| Node::Project(index)))
            .chain(children.into_iter().map(|(_, node)| node))
            .collect();
    }
    // The top level: groups and repositories by their root order; groups
    // with none first, then the rest as they were.
    let mut top: Vec<(f64, u8, usize, Node)> = children
        .into_iter()
        .enumerate()
        .map(|(rank, (id, node))| (by_id[id.as_str()].root_order.unwrap_or(f64::NEG_INFINITY), 0, rank, node))
        .chain(projects.into_iter().enumerate().map(|(rank, (order, _, index))| (order, 1, rank, Node::Project(index))))
        .collect();
    top.sort_by(|left, right| left.0.total_cmp(&right.0).then(left.1.cmp(&right.1)).then(left.2.cmp(&right.2)));
    top.into_iter().map(|(.., node)| node).chain(folder_nodes).collect()
}

/// The folders Orca's places sit at, to say which place a chat that ran in
/// some folder belongs to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Places {
    /// Each place's folder, and whether it is a plain folder (not a
    /// repository or worktree).
    places: Vec<(PathBuf, bool)>,
}

impl Places {
    pub fn new(places: impl IntoIterator<Item = (PathBuf, bool)>) -> Self {
        let mut places: Vec<(PathBuf, bool)> = places.into_iter().filter(|(path, _)| path.is_absolute()).collect();
        places.sort();
        places.dedup_by(|left, right| left.0 == right.0);
        Self { places }
    }

    pub fn is_empty(&self) -> bool {
        self.places.is_empty()
    }

    /// The folders, for naming Claude Code's project folders.
    pub fn folders(&self) -> Vec<PathBuf> {
        self.places.iter().map(|(path, _)| path.clone()).collect()
    }

    /// The deepest place holding `cwd`. A plain folder does not hold what
    /// is inside a repository nested in it (`is_repo` says which folders
    /// are): that is another project's.
    pub fn place_of(&self, cwd: &Path, is_repo: &dyn Fn(&Path) -> bool) -> Option<&Path> {
        let (place, plain) = self
            .places
            .iter()
            .filter(|(path, _)| cwd.starts_with(path))
            .max_by_key(|(path, _)| path.components().count())?;
        if *plain && cwd.ancestors().take_while(|folder| folder != place).any(is_repo) {
            return None;
        }
        Some(place)
    }
}
