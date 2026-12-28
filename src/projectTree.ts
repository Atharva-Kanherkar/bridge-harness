// The project tree the rail and the Projects screen draw: groups, then
// projects and plain folders, then each project's checkouts. Pure: it reads
// the layout core keeps (`projectLayout.ts`) and the app's projects and
// workspaces, and decides nothing core has not.
//
// In a container, what was arranged sits by position (groups, projects and
// folders share one order); what never was sits by most recent chat activity,
// newest first. It follows the groups, but comes before projects and folders
// the person put in order: one drag gives everything on screen a position, so
// what has none was opened since. In a project, the main
// checkout leads unless it was arranged, then the arranged checkouts, then
// the rest by activity.
import { compareItems, itemKey } from "./projectLayoutRules";
import type { ProjectContainer, ProjectGroup, ProjectItem, ProjectLayout, ProjectPlace } from "./protocol/generated/protocol";
import type { Project, Workspace } from "./types";

type NodeBase = {
  /** `group:<id>`, `project:<id>` or `workspace:<id>`. */
  key: string;
  item: ProjectItem;
  /** What holds it, as `workspaces/arrange_projects` names it. */
  container: ProjectContainer;
  /** 1 at the top level. */
  depth: number;
  name: string;
  collapsed: boolean;
};

export type GroupNode = NodeBase & { kind: "group"; color: string | null; children: StructureNode[] };
export type ProjectNode = NodeBase & { kind: "project"; project: Project; checkouts: CheckoutNode[] };
/** A workspace with no project, or whose project the app does not know. */
export type FolderNode = NodeBase & { kind: "folder"; workspace: Workspace };
/** A project's main checkout or one of its worktrees. */
export type CheckoutNode = NodeBase & { kind: "checkout"; workspace: Workspace; main: boolean; branch: string | null };
export type StructureNode = GroupNode | ProjectNode | FolderNode;
export type TreeNode = StructureNode | CheckoutNode;

const ROOT: ProjectContainer = { kind: "root" };

function trimSlash(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.replace(/\/+$/, "");
  return trimmed || "/";
}

/** The checkout at the project's own folder. */
export function isMainCheckout(project: Pick<Project, "path">, workspace: Pick<Workspace, "path">): boolean {
  const own = trimSlash(project.path);
  return own !== null && own === trimSlash(workspace.path);
}

/**
 * What a checkout's row says. Its title, with the branch kept for the hover;
 * a title that is empty or only repeats the branch gives way to the branch,
 * and then the hover has nothing to add. With neither, the folder's name.
 */
export function checkoutLabel(workspace: Pick<Workspace, "title" | "branch" | "path">): { name: string; branch: string | null } {
  const title = workspace.title.trim();
  const branch = workspace.branch?.trim() || null;
  if (title && title !== branch) return { name: title, branch };
  return { name: branch ?? (trimSlash(workspace.path)?.split("/").pop() || "Untitled"), branch: null };
}

type Entry = { node: StructureNode; position: number | null; activity: number };

/** Arranged first by position, then the rest newest first. With `newFirst`,
 *  the rest lead. */
function byPlace(newFirst: boolean, a: { position: number | null; activity: number; node: { item: ProjectItem; name: string } }, b: typeof a): number {
  if (a.position !== null && b.position !== null) return a.position - b.position || compareItems(a.node.item, b.node.item);
  if (a.position !== null) return newFirst ? 1 : -1;
  if (b.position !== null) return newFirst ? -1 : 1;
  return b.activity - a.activity || a.node.name.localeCompare(b.node.name) || compareItems(a.node.item, b.node.item);
}

/**
 * Build the tree.
 *
 * `activity` gives a workspace's most recent chat activity (epoch ms), or
 * `-Infinity` when it has none; it orders what was never arranged. Every
 * workspace the app knows is in the tree, chats or not. A project with no
 * workspace left is not. Places and parents that name nothing known are
 * skipped, so a stale layout never hides anything.
 */
export function buildProjectTree({
  layout,
  projects,
  workspaces,
  activity = () => Number.NEGATIVE_INFINITY,
}: {
  layout: ProjectLayout;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  activity?: (workspaceId: string) => number;
}): StructureNode[] {
  const places = new Map<string, ProjectPlace>(layout.places.map(place => [itemKey(place.item), place]));
  const groups = new Map<string, ProjectGroup>(layout.groups.map(group => [group.id, group]));
  const projectsById = new Map(projects.map(project => [project.id, project]));
  const checkoutsOf = new Map<string, Workspace[]>();
  const folders: Workspace[] = [];
  for (const workspace of workspaces) {
    const owner = workspace.projectId ? projectsById.get(workspace.projectId) : undefined;
    if (owner) checkoutsOf.set(owner.id, [...(checkoutsOf.get(owner.id) ?? []), workspace]);
    else folders.push(workspace);
  }
  const activityOf = (workspaceId: string) => activity(workspaceId);

  /** The container key an arranged project or folder sits in. */
  const containerKey = (groupId: string | null | undefined) => (groupId && groups.has(groupId) ? groupId : null);
  const members = new Map<string | null, { kind: "project" | "folder"; id: string; position: number | null; activity: number }[]>();
  const addMember = (groupId: string | null, member: { kind: "project" | "folder"; id: string; position: number | null; activity: number }) =>
    members.set(groupId, [...(members.get(groupId) ?? []), member]);
  for (const project of projects) {
    const own = checkoutsOf.get(project.id);
    if (!own?.length) continue;
    const place = places.get(itemKey({ kind: "project", id: project.id }));
    addMember(containerKey(place?.groupId), { kind: "project", id: project.id, position: place?.position ?? null, activity: Math.max(...own.map(workspace => activityOf(workspace.id))) });
  }
  for (const folder of folders) {
    // A folder that just became a repository hands its place to its project.
    // Until the project itself is read, it holds that place.
    const place = places.get(itemKey({ kind: "workspace", id: folder.id }))
      ?? (folder.projectId ? places.get(itemKey({ kind: "project", id: folder.projectId })) : undefined);
    addMember(containerKey(place?.groupId), { kind: "folder", id: folder.id, position: place?.position ?? null, activity: activityOf(folder.id) });
  }
  const subgroups = new Map<string | null, ProjectGroup[]>();
  for (const group of layout.groups) {
    const parent = containerKey(group.parentId);
    subgroups.set(parent, [...(subgroups.get(parent) ?? []), group]);
  }

  const built = new Set<string>();
  const buildProject = (project: Project, container: ProjectContainer, depth: number): ProjectNode => {
    const item: ProjectItem = { kind: "project", id: project.id };
    const own = checkoutsOf.get(project.id) ?? [];
    const holder: ProjectContainer = { kind: "project", id: project.id };
    const checkouts = own.map(workspace => {
      const place = places.get(itemKey({ kind: "workspace", id: workspace.id }));
      const main = isMainCheckout(project, workspace);
      const node: CheckoutNode = {
        kind: "checkout",
        key: itemKey({ kind: "workspace", id: workspace.id }),
        item: { kind: "workspace", id: workspace.id },
        container: holder,
        depth: depth + 1,
        name: checkoutLabel(workspace).name,
        collapsed: place?.collapsed ?? false,
        workspace,
        main,
        branch: workspace.branch ?? null,
      };
      return { node, position: place?.position ?? null, activity: activityOf(workspace.id), main };
    });
    checkouts.sort((a, b) => {
      // The main checkout leads until someone puts it elsewhere.
      const aLeads = a.main && a.position === null, bLeads = b.main && b.position === null;
      if (aLeads !== bLeads) return aLeads ? -1 : 1;
      return byPlace(false, a, b);
    });
    return {
      kind: "project",
      key: itemKey(item),
      item,
      container,
      depth,
      name: project.name,
      collapsed: places.get(itemKey(item))?.collapsed ?? false,
      project,
      checkouts: checkouts.map(entry => entry.node),
    };
  };
  const buildFolder = (workspace: Workspace, container: ProjectContainer, depth: number): FolderNode => {
    const item: ProjectItem = { kind: "workspace", id: workspace.id };
    return { kind: "folder", key: itemKey(item), item, container, depth, name: workspace.title, collapsed: places.get(itemKey(item))?.collapsed ?? false, workspace };
  };
  const foldersById = new Map(folders.map(folder => [folder.id, folder]));
  const buildContainer = (groupId: string | null, depth: number): StructureNode[] => {
    const container: ProjectContainer = groupId ? { kind: "group", id: groupId } : ROOT;
    const entries: Entry[] = [];
    for (const group of subgroups.get(groupId) ?? []) {
      if (built.has(group.id)) continue;
      const node = buildGroup(group, container, depth);
      entries.push({ node, position: group.position, activity: Number.NEGATIVE_INFINITY });
    }
    for (const member of members.get(groupId) ?? []) {
      const node = member.kind === "project"
        ? buildProject(projectsById.get(member.id)!, container, depth)
        : buildFolder(foldersById.get(member.id)!, container, depth);
      entries.push({ node, position: member.position, activity: member.activity });
    }
    const ordered = entries.some(entry => entry.node.kind !== "group" && entry.position !== null);
    entries.sort((a, b) => byPlace(ordered, a, b));
    return entries.map(entry => entry.node);
  };
  function buildGroup(group: ProjectGroup, container: ProjectContainer, depth: number): GroupNode {
    built.add(group.id);
    const item: ProjectItem = { kind: "group", id: group.id };
    return {
      kind: "group",
      key: itemKey(item),
      item,
      container,
      depth,
      name: group.name,
      collapsed: group.collapsed,
      color: group.color ?? null,
      children: buildContainer(group.id, depth + 1),
    };
  }
  const roots = buildContainer(null, 1);
  // A parent loop (a database edited by hand) reaches no group from the top:
  // each still shows once, at the top level, after everything else.
  for (const group of layout.groups) {
    if (!built.has(group.id)) roots.push(buildGroup(group, ROOT, 1));
  }
  return roots;
}

/** The nodes under a node, checkouts included. */
export function childrenOf(node: TreeNode): TreeNode[] {
  if (node.kind === "group") return node.children;
  if (node.kind === "project") return node.checkouts;
  return [];
}

/** Every node, depth first, in the order the tree draws them. */
export function flattenTree(nodes: readonly TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (list: readonly TreeNode[]) => {
    for (const node of list) {
      out.push(node);
      walk(childrenOf(node));
    }
  };
  walk(nodes);
  return out;
}

export function findNode(nodes: readonly TreeNode[], key: string): TreeNode | undefined {
  return flattenTree(nodes).find(node => node.key === key);
}

/** The node keys above a node, nearest first. */
export function ancestorsOf(nodes: readonly TreeNode[], key: string): TreeNode[] {
  const path: TreeNode[] = [];
  const walk = (list: readonly TreeNode[]): boolean => {
    for (const node of list) {
      if (node.key === key) return true;
      path.push(node);
      if (walk(childrenOf(node))) return true;
      path.pop();
    }
    return false;
  };
  return walk(nodes) ? path.reverse() : [];
}

export function sameContainer(a: ProjectContainer, b: ProjectContainer): boolean {
  return a.kind === b.kind && (a.kind === "root" || (b.kind !== "root" && a.id === b.id));
}

/** What a container lists on screen, first to last. */
export function containerItems(nodes: readonly StructureNode[], container: ProjectContainer): ProjectItem[] {
  if (container.kind === "root") return nodes.map(node => node.item);
  const holder = findNode(nodes, itemKey({ kind: container.kind, id: container.id }));
  return holder ? childrenOf(holder).map(node => node.item) : [];
}

/** Every group, in tree order, with its depth: the Move to group… list. */
export function groupOptions(nodes: readonly StructureNode[]): GroupNode[] {
  return flattenTree(nodes).filter((node): node is GroupNode => node.kind === "group");
}

/** A group's own id and every group's inside it. */
export function groupAndDescendants(group: GroupNode): Set<string> {
  return new Set(groupOptions([group]).map(node => node.item.id));
}

/**
 * The names a workspace sits under, for search: its own title, its project's
 * name and every group above it. A search for a group or project name then
 * finds every chat inside.
 */
export function placeNames(nodes: readonly StructureNode[]): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (list: readonly TreeNode[], above: readonly string[]) => {
    for (const node of list) {
      if (node.kind === "folder" || node.kind === "checkout") out.set(node.workspace.id, [node.name, ...above].join(" "));
      walk(childrenOf(node), [node.name, ...above]);
    }
  };
  walk(nodes, []);
  return out;
}

/** The leaf directory identifies a repo; its ancestors rarely do. Shortening in
 * JS rather than clipping with `direction: rtl`, which reorders a leading slash
 * onto the end and renders `/Users/x/harness` as `Users/x/harness/`. */
export function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : path;
}
