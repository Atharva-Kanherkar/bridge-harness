// The project layout outside the desktop app (the dev server, component
// tests): groups and places kept in memory for the page's life, changed by the
// rules core applies, with the hint fired only when something changed.
import {
  arrangeProjectLayout,
  createGroupInLayout,
  deleteGroupInLayout,
  sameLayout,
  setCollapsedInLayout,
  updateGroupInLayout,
  type ProjectWorld,
} from "./projectLayoutRules";
import type {
  ArrangeProjectsParams,
  CreateProjectGroupParams,
  CreateProjectGroupResult,
  ProjectLayout,
  SetProjectCollapsedParams,
  UpdateProjectGroupParams,
} from "./protocol/generated/protocol";

/** Work › Apps holds the demo project; Personal waits empty. Ids that name
 *  nothing in the mock state (a first-run mock) are simply not drawn. */
function seed(): ProjectLayout {
  return {
    groups: [
      { id: "mock-group-work", name: "Work", parentId: null, position: 0, collapsed: false, color: null },
      { id: "mock-group-apps", name: "Apps", parentId: "mock-group-work", position: 0, collapsed: false, color: null },
      { id: "mock-group-personal", name: "Personal", parentId: null, position: 1, collapsed: false, color: null },
    ],
    places: [
      { item: { kind: "project", id: "demo-project" }, groupId: "mock-group-apps", position: 0, collapsed: false },
    ],
  };
}

let layout: ProjectLayout = seed();
let nextId = 1;
const listeners = new Set<() => void>();

export function mockProjectLayout(): ProjectLayout {
  return structuredClone(layout);
}

function keep(next: ProjectLayout): ProjectLayout {
  if (!sameLayout(next, layout)) {
    layout = next;
    for (const listener of [...listeners]) listener();
  }
  return mockProjectLayout();
}

export function mockCreateProjectGroup(params: CreateProjectGroupParams, world: ProjectWorld): CreateProjectGroupResult {
  const groupId = `mock-group-${nextId++}`;
  return { groupId, layout: keep(createGroupInLayout(layout, params, world, groupId)) };
}

export function mockUpdateProjectGroup(params: UpdateProjectGroupParams): ProjectLayout {
  return keep(updateGroupInLayout(layout, params));
}

export function mockDeleteProjectGroup(id: string, world: ProjectWorld): ProjectLayout {
  return keep(deleteGroupInLayout(layout, id, world));
}

export function mockArrangeProjects(params: ArrangeProjectsParams, world: ProjectWorld): ProjectLayout {
  return keep(arrangeProjectLayout(layout, params, world));
}

export function mockSetProjectCollapsed(params: SetProjectCollapsedParams, world: ProjectWorld): ProjectLayout {
  return keep(setCollapsedInLayout(layout, params.item, params.collapsed, world));
}

export function onMockProjectLayoutChanged(handler: () => void): () => void {
  listeners.add(handler);
  return () => { listeners.delete(handler); };
}

/** Tests start from the seeded layout, or from `next`. */
export function resetMockProjectLayout(next: ProjectLayout = seed()): void {
  layout = structuredClone(next);
  nextId = 1;
}
