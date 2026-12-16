import { afterEach, describe, expect, it, vi } from "vitest";
import {
  arrangeProjectLayout,
  createGroupInLayout,
  deleteGroupInLayout,
  normalizeLayout,
  ProjectLayoutRefusal,
  projectWorld,
  sameLayout,
  setCollapsedInLayout,
  updateGroupInLayout,
} from "./projectLayoutRules";
import { mockArrangeProjects, mockProjectLayout, onMockProjectLayoutChanged, resetMockProjectLayout } from "./projectLayoutMock";
import type { ProjectGroup, ProjectItem, ProjectLayout, ProjectPlace } from "./protocol/generated/protocol";

// The client's copy of core's rules (`bridge_core::project_layout`). Core's
// own tests are the authority; these pin the copy the store guesses with and
// the mock answers with.

const world = projectWorld(
  [{ id: "web-app" }, { id: "api" }],
  [
    { id: "web-main", projectId: "web-app" },
    { id: "web-feature", projectId: "web-app" },
    { id: "api-main", projectId: "api" },
    { id: "notes", projectId: null },
    { id: "scratch", projectId: null },
  ],
);

const group = (id: string, parentId: string | null, position: number, extra: Partial<ProjectGroup> = {}): ProjectGroup =>
  ({ id, name: id, parentId, position, collapsed: false, color: null, ...extra });
const place = (kind: ProjectItem["kind"], id: string, groupId: string | null, position: number | null, collapsed = false): ProjectPlace =>
  ({ item: { kind, id }, groupId, position, collapsed });
const project = (id: string): ProjectItem => ({ kind: "project", id });
const workspace = (id: string): ProjectItem => ({ kind: "workspace", id });
const grp = (id: string): ProjectItem => ({ kind: "group", id });

// Top level: Work, Personal, notes. Work holds Apps, then web-app.
const base: ProjectLayout = {
  groups: [group("work", null, 0), group("apps", "work", 0), group("personal", null, 1)],
  places: [place("project", "web-app", "work", 1), place("workspace", "notes", null, 2)],
};

/** What a container holds, first to last, as ids. */
function order(layout: ProjectLayout, groupId: string | null): string[] {
  const rows = [
    ...layout.groups.filter(item => (item.parentId ?? null) === groupId).map(item => ({ id: item.id, position: item.position })),
    ...layout.places.filter(item => (item.groupId ?? null) === groupId && item.position != null && !(item.item.kind === "workspace" && world.workspaceProject(item.item.id)))
      .map(item => ({ id: item.item.id, position: item.position! })),
  ];
  return rows.sort((a, b) => a.position - b.position).map(row => row.id);
}

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectLayoutRefusal);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("arrange", () => {
  it("puts the named items first and keeps the rest in order after them", () => {
    const next = arrangeProjectLayout(base, { container: { kind: "root" }, children: [workspace("notes"), grp("personal")] }, world);
    expect(order(next, null)).toEqual(["notes", "personal", "work"]);
  });

  it("takes a moved item out of its old container and renumbers that one", () => {
    const next = arrangeProjectLayout(base, { container: { kind: "group", id: "personal" }, children: [project("web-app")] }, world);
    expect(order(next, "personal")).toEqual(["web-app"]);
    expect(order(next, "work")).toEqual(["apps"]);
    expect(next.groups.find(item => item.id === "apps")?.position).toBe(0);
  });

  it("moves a group with everything in it", () => {
    const next = arrangeProjectLayout(base, { container: { kind: "group", id: "personal" }, children: [grp("work")] }, world);
    expect(order(next, "personal")).toEqual(["work"]);
    expect(order(next, "work")).toEqual(["apps", "web-app"]);
    expect(order(next, null)).toEqual(["personal", "notes"]);
  });

  it("keeps a duplicate's first place", () => {
    const next = arrangeProjectLayout(base, { container: { kind: "root" }, children: [workspace("notes"), grp("personal"), workspace("notes")] }, world);
    expect(order(next, null)).toEqual(["notes", "personal", "work"]);
  });

  it("orders a project's checkouts without giving them a group", () => {
    const next = arrangeProjectLayout(base, { container: { kind: "project", id: "web-app" }, children: [workspace("web-feature"), workspace("web-main")] }, world);
    expect(next.places.filter(item => item.item.kind === "workspace" && world.workspaceProject(item.item.id) === "web-app")
      .map(item => [item.item.id, item.groupId, item.position])).toEqual([["web-feature", null, 0], ["web-main", null, 1]]);
  });

  it("refuses what core refuses, with core's words, and changes nothing", () => {
    const root = { kind: "root" } as const;
    expect(refusal(() => arrangeProjectLayout(base, { container: { kind: "group", id: "work" }, children: [grp("work")] }, world))).toBe("A group can't go inside itself.");
    expect(refusal(() => arrangeProjectLayout(base, { container: { kind: "group", id: "apps" }, children: [grp("work")] }, world))).toBe("A group can't go inside itself.");
    expect(refusal(() => arrangeProjectLayout(base, { container: { kind: "group", id: "gone" }, children: [] }, world))).toBe("That group no longer exists.");
    expect(refusal(() => arrangeProjectLayout(base, { container: { kind: "project", id: "gone" }, children: [] }, world))).toBe("That project no longer exists.");
    expect(refusal(() => arrangeProjectLayout(base, { container: root, children: [grp("gone")] }, world))).toBe("That group no longer exists.");
    expect(refusal(() => arrangeProjectLayout(base, { container: root, children: [project("gone")] }, world))).toBe("That project no longer exists.");
    expect(refusal(() => arrangeProjectLayout(base, { container: root, children: [workspace("gone")] }, world))).toBe("That workspace no longer exists.");
    expect(refusal(() => arrangeProjectLayout(base, { container: root, children: [workspace("web-feature")] }, world))).toBe("A checkout stays under its own project.");
    expect(refusal(() => arrangeProjectLayout(base, { container: { kind: "project", id: "api" }, children: [workspace("web-feature")] }, world))).toBe("A checkout stays under its own project.");
    expect(refusal(() => arrangeProjectLayout(base, { container: { kind: "project", id: "web-app" }, children: [workspace("notes")] }, world))).toBe("A folder with no project can't go inside a project.");
    expect(refusal(() => arrangeProjectLayout(base, { container: { kind: "project", id: "web-app" }, children: [project("api")] }, world))).toBe("A project holds only its own checkouts.");
    expect(refusal(() => arrangeProjectLayout(base, { container: { kind: "project", id: "web-app" }, children: [grp("personal")] }, world))).toBe("A project holds only its own checkouts.");
    const many = Array.from({ length: 5_001 }, (_, index) => workspace(`w${index}`));
    expect(refusal(() => arrangeProjectLayout(base, { container: root, children: many }, world))).toMatch(/up to 5000 items/);
  });

  it("refuses nesting deeper than sixteen", () => {
    // A chain of sixteen groups, each in the one before.
    const chain: ProjectGroup[] = Array.from({ length: 16 }, (_, index) => group(`g${index}`, index ? `g${index - 1}` : null, 0));
    const deep: ProjectLayout = { groups: [...chain, group("loose", null, 1)], places: [] };
    expect(refusal(() => arrangeProjectLayout(deep, { container: { kind: "group", id: "g15" }, children: [grp("loose")] }, world))).toBe("Groups can nest at most 16 deep.");
    expect(arrangeProjectLayout(deep, { container: { kind: "group", id: "g14" }, children: [grp("loose")] }, world).groups.find(item => item.id === "loose")?.parentId).toBe("g14");
  });
});

describe("groups", () => {
  it("creates a group last by default, or at an index, with a trimmed name", () => {
    const last = createGroupInLayout(base, { name: "  Clients " }, world, "clients");
    expect(order(last, null)).toEqual(["work", "personal", "notes", "clients"]);
    expect(last.groups.find(item => item.id === "clients")?.name).toBe("Clients");
    const first = createGroupInLayout(base, { name: "Clients", parentId: "work", index: 0 }, world, "clients");
    expect(order(first, "work")).toEqual(["clients", "apps", "web-app"]);
  });

  it("refuses a blank or long name and an unknown parent", () => {
    expect(refusal(() => createGroupInLayout(base, { name: "   " }, world, "x"))).toBe("A group needs a name.");
    expect(refusal(() => createGroupInLayout(base, { name: "x".repeat(121) }, world, "x"))).toMatch(/at most 120 characters/);
    expect(refusal(() => createGroupInLayout(base, { name: "x", parentId: "gone" }, world, "x"))).toBe("That group no longer exists.");
  });

  it("renames, sets and clears a colour", () => {
    const named = updateGroupInLayout(base, { id: "apps", name: " Mobile ", color: "blue" });
    expect(named.groups.find(item => item.id === "apps")).toMatchObject({ name: "Mobile", color: "blue" });
    expect(updateGroupInLayout(named, { id: "apps", color: "" }).groups.find(item => item.id === "apps")?.color).toBeNull();
    expect(refusal(() => updateGroupInLayout(base, { id: "gone", name: "x" }))).toBe("That group no longer exists.");
    expect(refusal(() => updateGroupInLayout(base, { id: "apps", color: "not a colour" }))).toBe("That is not a colour Bridge knows.");
  });

  it("deletes a group by putting what it held in its place, in order", () => {
    const next = deleteGroupInLayout(base, "work", world);
    expect(next.groups.map(item => item.id).sort()).toEqual(["apps", "personal"]);
    expect(order(next, null)).toEqual(["apps", "web-app", "personal", "notes"]);
  });

  it("keeps a folded-only place when its group goes", () => {
    const folded: ProjectLayout = { ...base, places: [...base.places, place("project", "api", "apps", null, true)] };
    const next = deleteGroupInLayout(folded, "apps", world);
    expect(next.places.find(item => item.item.id === "api")).toMatchObject({ groupId: "work", position: null, collapsed: true });
  });
});

describe("folding", () => {
  it("folds a group, and a project never arranged without arranging it", () => {
    expect(setCollapsedInLayout(base, grp("apps"), true, world).groups.find(item => item.id === "apps")?.collapsed).toBe(true);
    const next = setCollapsedInLayout(base, project("api"), true, world);
    expect(next.places.find(item => item.item.id === "api")).toMatchObject({ groupId: null, position: null, collapsed: true });
    expect(order(next, null)).toEqual(order(base, null));
  });

  it("refuses what does not exist", () => {
    expect(refusal(() => setCollapsedInLayout(base, grp("gone"), true, world))).toBe("That group no longer exists.");
    expect(refusal(() => setCollapsedInLayout(base, project("gone"), true, world))).toBe("That project no longer exists.");
    expect(refusal(() => setCollapsedInLayout(base, workspace("gone"), true, world))).toBe("That workspace no longer exists.");
  });
});

describe("comparing layouts", () => {
  it("ignores the order the lists come in", () => {
    const shuffled: ProjectLayout = { groups: [...base.groups].reverse(), places: [...base.places].reverse() };
    expect(sameLayout(shuffled, base)).toBe(true);
    expect(normalizeLayout(shuffled)).toEqual(normalizeLayout(base));
    expect(sameLayout(base, setCollapsedInLayout(base, grp("apps"), true, world))).toBe(false);
  });
});

describe("the mock", () => {
  afterEach(() => resetMockProjectLayout());

  it("starts with nested groups and fires the hint only when something changed", () => {
    expect(mockProjectLayout().groups.find(item => item.id === "mock-group-apps")?.parentId).toBe("mock-group-work");
    resetMockProjectLayout(base);
    const hint = vi.fn();
    const off = onMockProjectLayoutChanged(hint);
    mockArrangeProjects({ container: { kind: "root" }, children: [workspace("notes")] }, world);
    mockArrangeProjects({ container: { kind: "root" }, children: [workspace("notes")] }, world);
    off();
    expect(hint).toHaveBeenCalledTimes(1);
    expect(order(mockProjectLayout(), null)).toEqual(["notes", "work", "personal"]);
  });

  it("refuses like core and keeps the layout", () => {
    resetMockProjectLayout(base);
    expect(() => mockArrangeProjects({ container: { kind: "group", id: "apps" }, children: [grp("work")] }, world)).toThrow("A group can't go inside itself.");
    expect(sameLayout(mockProjectLayout(), base)).toBe(true);
  });
});
