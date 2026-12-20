import { compareItems, itemKey } from "./projectLayoutRules";
import type { ProjectContainer, ProjectGroup, ProjectItem, ProjectLayout, ProjectPlace } from "./protocol/generated/protocol";
import type { Project, Workspace } from "./types";

type NodeBase = {
  key: string;
  item: ProjectItem;
  container: ProjectContainer;
  depth: number;
  name: string;
  collapsed: boolean;
};

export type GroupNode = NodeBase & { kind: "group"; color: string | null; children: StructureNode[] };
export type ProjectNode = NodeBase & { kind: "project"; project: Project; checkouts: CheckoutNode[] };
export type FolderNode = NodeBase & { kind: "folder"; workspace: Workspace };
export type CheckoutNode = NodeBase & { kind: "checkout"; workspace: Workspace; main: boolean; branch: string | null };
export type StructureNode = GroupNode | ProjectNode | FolderNode;
export type TreeNode = StructureNode | CheckoutNode;

const ROOT: ProjectContainer = { kind: "root" };

function trimSlash(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.replace(/\/+$/, "");
  return trimmed || "/";
}

export function isMainCheckout(project: Pick<Project, "path">, workspace: Pick<Workspace, "path">): boolean {
  const own = trimSlash(project.path);
  return own !== null && own === trimSlash(workspace.path);
}

export function checkoutLabel(workspace: Pick<Workspace, "title" | "branch" | "path">): { name: string; branch: string | null } {
  const title = workspace.title.trim();
  const branch = workspace.branch?.trim() || null;
  if (title && title !== branch) return { name: title, branch };
  return { name: branch ?? (trimSlash(workspace.path)?.split("/").pop() || "Untitled"), branch: null };
}

type Entry = { node: StructureNode; position: number | null; activity: number };

function byPlace(newFirst: boolean, a: { position: number | null; activity: number; node: { item: ProjectItem; name: string } }, b: typeof a): number {
  if (a.position !== null && b.position !== null) return a.position - b.position || compareItems(a.node.item, b.node.item);
  if (a.position !== null) return newFirst ? 1 : -1;
  if (b.position !== null) return newFirst ? -1 : 1;
  return b.activity - a.activity || a.node.name.localeCompare(b.node.name) || compareItems(a.node.item, b.node.item);
}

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
  for (const group of layout.groups) {
    if (!built.has(group.id)) roots.push(buildGroup(group, ROOT, 1));
  }
  return roots;
}

export function childrenOf(node: TreeNode): TreeNode[] {
  if (node.kind === "group") return node.children;
  if (node.kind === "project") return node.checkouts;
  return [];
}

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

export function containerItems(nodes: readonly StructureNode[], container: ProjectContainer): ProjectItem[] {
  if (container.kind === "root") return nodes.map(node => node.item);
  const holder = findNode(nodes, itemKey({ kind: container.kind, id: container.id }));
  return holder ? childrenOf(holder).map(node => node.item) : [];
}

export function groupOptions(nodes: readonly StructureNode[]): GroupNode[] {
  return flattenTree(nodes).filter((node): node is GroupNode => node.kind === "group");
}

export function groupAndDescendants(group: GroupNode): Set<string> {
  return new Set(groupOptions([group]).map(node => node.item.id));
}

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
