// How each project-layout call changes the layout: the rules core applies
// (see `bridge_core::project_layout`), with the same refusals and messages.
// The store uses them to show a drop or a fold at once, and the mock to
// answer as core would. Core stays the authority: the store always keeps
// core's answer over its own guess.
import type {
  ArrangeProjectsParams,
  CreateProjectGroupParams,
  ProjectContainer,
  ProjectGroup,
  ProjectItem,
  ProjectItemKind,
  ProjectLayout,
  ProjectPlace,
  UpdateProjectGroupParams,
} from "./protocol/generated/protocol";
import type { Project, Workspace } from "./types";

/** Groups nest at most this deep: a top-level group is depth 1. */
export const MAX_PROJECT_GROUP_DEPTH = 16;
/** A group's name is at most this many characters. */
export const MAX_PROJECT_GROUP_NAME = 120;
const MAX_PROJECT_GROUPS = 1_000;
const MAX_ARRANGED_PROJECT_ITEMS = 5_000;
const MAX_COLOR = 32;

/** What the rules need to know about the projects and workspaces themselves. */
export type ProjectWorld = {
  projectExists: (id: string) => boolean;
  /** A workspace's project: `undefined` when there is no such workspace,
   *  `null` for a plain folder. */
  workspaceProject: (id: string) => string | null | undefined;
};

/** The world the app's own state describes. */
export function projectWorld(projects: readonly Pick<Project, "id">[], workspaces: readonly Pick<Workspace, "id" | "projectId">[]): ProjectWorld {
  const known = new Set(projects.map(project => project.id));
  const owners = new Map(workspaces.map(workspace => [workspace.id, workspace.projectId ?? null]));
  return { projectExists: id => known.has(id), workspaceProject: id => owners.get(id) };
}

/** Core said no. The message is core's own. */
export class ProjectLayoutRefusal extends Error {}

const refuse = (message: string): never => { throw new ProjectLayoutRefusal(message); };

export const EMPTY_PROJECT_LAYOUT: ProjectLayout = { groups: [], places: [] };

const KIND_ORDER: Record<ProjectItemKind, number> = { group: 0, project: 1, workspace: 2 };

/** The order core breaks a tie in: kind, then id. */
export function compareItems(a: ProjectItem, b: ProjectItem): number {
  return KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function itemKey(item: ProjectItem): string {
  return `${item.kind}:${item.id}`;
}

export function sameItem(a: ProjectItem, b: ProjectItem): boolean {
  return a.kind === b.kind && a.id === b.id;
}

const byString = (a: string | null | undefined, b: string | null | undefined): number => {
  if ((a ?? null) === (b ?? null)) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : 1;
};

/** The layout in the order core reports it, so two layouts compare by value. */
export function normalizeLayout(layout: ProjectLayout): ProjectLayout {
  const groups = layout.groups
    .map(group => ({ id: group.id, name: group.name, parentId: group.parentId ?? null, position: group.position, collapsed: group.collapsed, color: group.color ?? null }))
    .sort((a, b) => byString(a.parentId, b.parentId) || a.position - b.position || byString(a.id, b.id));
  const projectId = (place: ProjectPlace) => (place.item.kind === "project" ? place.item.id : null);
  const workspaceId = (place: ProjectPlace) => (place.item.kind === "workspace" ? place.item.id : null);
  const places = layout.places
    .map(place => ({ item: { kind: place.item.kind, id: place.item.id }, groupId: place.groupId ?? null, position: place.position ?? null, collapsed: place.collapsed }))
    .sort((a, b) =>
      byString(a.groupId, b.groupId)
      || Number(a.position === null) - Number(b.position === null)
      || (a.position ?? 0) - (b.position ?? 0)
      || byString(projectId(a), projectId(b))
      || byString(workspaceId(a), workspaceId(b)));
  return { groups, places };
}

export function sameLayout(a: ProjectLayout, b: ProjectLayout): boolean {
  return JSON.stringify(normalizeLayout(a)) === JSON.stringify(normalizeLayout(b));
}

/** A working copy of a layout that the rules edit in place. */
class Draft {
  groups: ProjectGroup[];
  places: ProjectPlace[];

  constructor(layout: ProjectLayout, private readonly world: ProjectWorld) {
    const clean = normalizeLayout(layout);
    this.groups = clean.groups;
    this.places = clean.places;
  }

  layout(): ProjectLayout {
    return normalizeLayout({ groups: this.groups, places: this.places });
  }

  parents(): Map<string, string | null> {
    return new Map(this.groups.map(group => [group.id, group.parentId ?? null]));
  }

  group(id: string): ProjectGroup | undefined {
    return this.groups.find(group => group.id === id);
  }

  place(item: ProjectItem): ProjectPlace | undefined {
    return this.places.find(place => sameItem(place.item, item));
  }

  /** The arranged children of a container, first to last. */
  children(holder: ProjectContainer): ProjectItem[] {
    const rows: { position: number; item: ProjectItem }[] = [];
    const groupId = holder.kind === "group" ? holder.id : null;
    if (holder.kind !== "project") {
      for (const group of this.groups) {
        if ((group.parentId ?? null) === groupId) rows.push({ position: group.position, item: { kind: "group", id: group.id } });
      }
    }
    for (const place of this.places) {
      if (place.position == null) continue;
      const { item } = place;
      if (holder.kind === "project") {
        if (item.kind === "workspace" && this.world.workspaceProject(item.id) === holder.id) rows.push({ position: place.position, item });
        continue;
      }
      if ((place.groupId ?? null) !== groupId) continue;
      const listed = item.kind === "project" ? this.world.projectExists(item.id) : item.kind === "workspace" && this.world.workspaceProject(item.id) === null;
      if (listed) rows.push({ position: place.position, item });
    }
    rows.sort((a, b) => a.position - b.position || compareItems(a.item, b.item));
    return rows.map(row => row.item);
  }

  /** Where an item sits now. */
  holderOf(item: ProjectItem): ProjectContainer {
    const inGroup = (groupId: string | null | undefined): ProjectContainer => (groupId ? { kind: "group", id: groupId } : { kind: "root" });
    if (item.kind === "group") return inGroup(this.group(item.id)?.parentId);
    if (item.kind === "workspace") {
      const owner = this.world.workspaceProject(item.id);
      if (owner) return { kind: "project", id: owner };
    }
    return inGroup(this.place(item)?.groupId);
  }

  writeOrder(holder: ProjectContainer, items: readonly ProjectItem[]): void {
    const groupId = holder.kind === "group" ? holder.id : null;
    items.forEach((item, position) => {
      if (item.kind === "group") {
        const group = this.group(item.id);
        if (group) { group.parentId = groupId; group.position = position; }
        return;
      }
      const place = this.place(item);
      if (place) { place.groupId = groupId; place.position = position; }
      else this.places.push({ item: { ...item }, groupId, position, collapsed: false });
    });
  }

  renumber(holder: ProjectContainer): void {
    this.writeOrder(holder, this.children(holder));
  }
}

const sameHolder = (a: ProjectContainer, b: ProjectContainer): boolean =>
  a.kind === b.kind && (a.kind === "root" || (b.kind !== "root" && a.id === b.id));

/** How deep a group sits: 1 at the top level. A loop counts as deep as it got. */
function depthOf(parents: Map<string, string | null>, group: string): number {
  const seen = new Set<string>();
  let at: string | null | undefined = group;
  let depth = 0;
  while (at) {
    if (seen.has(at)) break;
    seen.add(at);
    depth += 1;
    at = parents.get(at);
  }
  return depth;
}

/** How many levels a group and the groups under it take: 1 with none inside. */
function heightOf(parents: Map<string, string | null>, group: string): number {
  const children = new Map<string, string[]>();
  for (const [id, parent] of parents) if (parent) children.set(parent, [...(children.get(parent) ?? []), id]);
  let tallest = 0;
  const seen = new Set<string>();
  const stack: [string, number][] = [[group, 1]];
  while (stack.length) {
    const [id, level] = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    tallest = Math.max(tallest, level);
    for (const child of children.get(id) ?? []) stack.push([child, level + 1]);
  }
  return tallest;
}

/** Whether `group` is `ancestor` or sits somewhere inside it. */
export function isWithin(parents: ReadonlyMap<string, string | null>, group: string, ancestor: string): boolean {
  const seen = new Set<string>();
  let at: string | null | undefined = group;
  while (at) {
    if (at === ancestor) return true;
    if (seen.has(at)) return false;
    seen.add(at);
    at = parents.get(at);
  }
  return false;
}

/** `workspaces/arrange_projects`: put `children` first in `container`. */
export function arrangeProjectLayout(layout: ProjectLayout, params: ArrangeProjectsParams, world: ProjectWorld): ProjectLayout {
  if (params.children.length > MAX_ARRANGED_PROJECT_ITEMS) refuse(`Bridge can arrange up to ${MAX_ARRANGED_PROJECT_ITEMS} items at once.`);
  const draft = new Draft(layout, world);
  const parents = draft.parents();
  const holder = params.container;
  if (holder.kind === "group" && !parents.has(holder.id)) refuse("That group no longer exists.");
  if (holder.kind === "project" && !world.projectExists(holder.id)) refuse("That project no longer exists.");
  const holderDepth = holder.kind === "group" ? depthOf(parents, holder.id) : 0;
  const named: ProjectItem[] = [];
  const seen = new Set<string>();
  for (const child of params.children) {
    if (seen.has(itemKey(child))) continue;
    seen.add(itemKey(child));
    if (child.kind === "group") {
      if (!parents.has(child.id)) refuse("That group no longer exists.");
      if (holder.kind === "project") refuse("A project holds only its own checkouts.");
      if (holder.kind === "group" && isWithin(parents, holder.id, child.id)) refuse("A group can't go inside itself.");
      if (holderDepth + heightOf(parents, child.id) > MAX_PROJECT_GROUP_DEPTH) refuse(`Groups can nest at most ${MAX_PROJECT_GROUP_DEPTH} deep.`);
    } else if (child.kind === "project") {
      if (!world.projectExists(child.id)) refuse("That project no longer exists.");
      if (holder.kind === "project") refuse("A project holds only its own checkouts.");
    } else {
      const owner = world.workspaceProject(child.id);
      if (owner === undefined) refuse("That workspace no longer exists.");
      if (owner && !(holder.kind === "project" && holder.id === owner)) refuse("A checkout stays under its own project.");
      if (owner === null && holder.kind === "project") refuse("A folder with no project can't go inside a project.");
    }
    named.push({ kind: child.kind, id: child.id });
  }
  const sources: ProjectContainer[] = [];
  for (const child of named) {
    const from = draft.holderOf(child);
    if (!sameHolder(from, holder) && !sources.some(source => sameHolder(source, from))) sources.push(from);
  }
  const order = [...named, ...draft.children(holder).filter(child => !seen.has(itemKey(child)))];
  draft.writeOrder(holder, order);
  for (const source of sources) draft.renumber(source);
  return draft.layout();
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) refuse("A group needs a name.");
  if ([...trimmed].length > MAX_PROJECT_GROUP_NAME) refuse(`A group's name can be at most ${MAX_PROJECT_GROUP_NAME} characters.`);
  return trimmed;
}

function cleanColor(color: string): string | null {
  const trimmed = color.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_COLOR || !/^[A-Za-z0-9#-]+$/.test(trimmed)) refuse("That is not a colour Bridge knows.");
  return trimmed;
}

/** `workspaces/create_project_group`, with the id the new group takes. */
export function createGroupInLayout(layout: ProjectLayout, params: CreateProjectGroupParams, world: ProjectWorld, id: string): ProjectLayout {
  const name = cleanName(params.name);
  const color = params.color == null ? null : cleanColor(params.color);
  const draft = new Draft(layout, world);
  const parents = draft.parents();
  if (parents.size >= MAX_PROJECT_GROUPS) refuse(`You can have up to ${MAX_PROJECT_GROUPS} groups.`);
  const parentId = params.parentId ?? null;
  if (parentId !== null && !parents.has(parentId)) refuse("That group no longer exists.");
  if (parentId !== null && depthOf(parents, parentId) + 1 > MAX_PROJECT_GROUP_DEPTH) refuse(`Groups can nest at most ${MAX_PROJECT_GROUP_DEPTH} deep.`);
  const holder: ProjectContainer = parentId ? { kind: "group", id: parentId } : { kind: "root" };
  const order = draft.children(holder);
  draft.groups.push({ id, name, parentId, position: order.length, collapsed: false, color });
  const at = params.index == null ? order.length : Math.min(params.index, order.length);
  order.splice(at, 0, { kind: "group", id });
  draft.writeOrder(holder, order);
  return draft.layout();
}

/** `workspaces/update_project_group`: rename, or change or clear the colour. */
export function updateGroupInLayout(layout: ProjectLayout, params: UpdateProjectGroupParams): ProjectLayout {
  const draft = new Draft(layout, { projectExists: () => false, workspaceProject: () => undefined });
  const group = draft.group(params.id) ?? refuse("That group no longer exists.");
  if (params.name != null) group.name = cleanName(params.name);
  if (params.color != null) group.color = cleanColor(params.color);
  return draft.layout();
}

/** `workspaces/delete_project_group`: its groups, projects and folders take its place. */
export function deleteGroupInLayout(layout: ProjectLayout, id: string, world: ProjectWorld): ProjectLayout {
  const draft = new Draft(layout, world);
  const group = draft.group(id) ?? refuse("That group no longer exists.");
  const parentId = group.parentId ?? null;
  const holder: ProjectContainer = parentId ? { kind: "group", id: parentId } : { kind: "root" };
  const inside = draft.children({ kind: "group", id });
  const siblings = draft.children(holder);
  let at = siblings.findIndex(sibling => sibling.kind === "group" && sibling.id === id);
  if (at < 0) at = siblings.length;
  else siblings.splice(at, 1);
  siblings.splice(at, 0, ...inside);
  for (const place of draft.places) if (place.groupId === id) place.groupId = parentId;
  for (const child of draft.groups) if (child.parentId === id) child.parentId = parentId;
  draft.writeOrder(holder, siblings);
  draft.groups = draft.groups.filter(candidate => candidate.id !== id);
  draft.renumber(holder);
  return draft.layout();
}

/** `workspaces/set_project_collapsed`. Folding never arranges. */
export function setCollapsedInLayout(layout: ProjectLayout, item: ProjectItem, collapsed: boolean, world: ProjectWorld): ProjectLayout {
  const draft = new Draft(layout, world);
  if (item.kind === "group") {
    const group = draft.group(item.id) ?? refuse("That group no longer exists.");
    group.collapsed = collapsed;
    return draft.layout();
  }
  if (item.kind === "project" && !world.projectExists(item.id)) refuse("That project no longer exists.");
  if (item.kind === "workspace" && world.workspaceProject(item.id) === undefined) refuse("That workspace no longer exists.");
  const place = draft.place(item);
  if (place) place.collapsed = collapsed;
  else draft.places.push({ item: { kind: item.kind, id: item.id }, groupId: null, position: null, collapsed });
  return draft.layout();
}
