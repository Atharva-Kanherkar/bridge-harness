import { describe, expect, it } from "vitest";
import {
  ancestorsOf,
  buildProjectTree,
  checkoutLabel,
  containerItems,
  flattenTree,
  groupAndDescendants,
  groupOptions,
  isMainCheckout,
  placeNames,
  type GroupNode,
  type ProjectNode,
  type StructureNode,
  type TreeNode,
} from "./projectTree";
import type { ProjectGroup, ProjectLayout, ProjectPlace } from "./protocol/generated/protocol";
import type { Project, Workspace } from "./types";

const project = (id: string, path = `/code/${id}`): Project => ({ id, name: id, path, createdAt: "2026-01-01T00:00:00Z" });
const workspace = (id: string, projectId: string | null, path: string | null = `/code/${id}`, extra: Partial<Workspace> = {}): Workspace => ({
  id, projectId, path, title: id, branch: projectId ? `feat/${id}` : null, status: "ready", dirtyFiles: 0, additions: 0, deletions: 0, createdAt: "2026-01-01T00:00:00Z", ...extra,
} as Workspace);
const group = (id: string, parentId: string | null, position: number, collapsed = false): ProjectGroup => ({ id, name: id, parentId, position, collapsed, color: null });
const place = (kind: "project" | "workspace", id: string, groupId: string | null, position: number | null, collapsed = false): ProjectPlace =>
  ({ item: { kind, id }, groupId, position, collapsed });

const projects = [project("web-app"), project("api")];
const workspaces = [
  // web-app: its main checkout and two worktrees.
  workspace("web-feature", "web-app", "/code/wt/web-feature"),
  workspace("web-main", "web-app", "/code/web-app/"),
  workspace("web-fix", "web-app", "/code/wt/web-fix"),
  workspace("api-main", "api", "/code/api"),
  workspace("notes", null),
  workspace("scratch", null),
];
const EMPTY: ProjectLayout = { groups: [], places: [] };

/** Each node as `key` with its children indented, for a readable shape. */
function shape(nodes: readonly TreeNode[], indent = ""): string[] {
  return nodes.flatMap(node => [
    `${indent}${node.key}`,
    ...shape(node.kind === "group" ? node.children : node.kind === "project" ? node.checkouts : [], `${indent}  `),
  ]);
}

describe("buildProjectTree", () => {
  it("nests groups, then projects and folders, then each project's checkouts", () => {
    const layout: ProjectLayout = {
      groups: [group("work", null, 0), group("apps", "work", 0), group("personal", null, 1)],
      places: [place("project", "web-app", "apps", 0), place("workspace", "notes", "personal", 0)],
    };
    const tree = buildProjectTree({ layout, projects, workspaces });
    expect(shape(tree)).toEqual([
      "group:work",
      "  group:apps",
      "    project:web-app",
      "      workspace:web-main",
      "      workspace:web-feature",
      "      workspace:web-fix",
      "group:personal",
      "  workspace:notes",
      "project:api",
      "  workspace:api-main",
      "workspace:scratch",
    ]);
    const web = flattenTree(tree).find(node => node.key === "project:web-app")!;
    expect(web).toMatchObject({ depth: 3, container: { kind: "group", id: "apps" }, name: "web-app" });
    expect((web as ProjectNode).checkouts[0]).toMatchObject({ depth: 4, main: true, container: { kind: "project", id: "web-app" }, branch: "feat/web-main" });
  });

  it("lists what was never arranged before what was put in order, newest activity first, then by name", () => {
    const layout: ProjectLayout = { groups: [], places: [place("workspace", "scratch", null, 0)] };
    const activity = (id: string) => ({ "api-main": 30, notes: 20, "web-fix": 10 } as Record<string, number>)[id] ?? Number.NEGATIVE_INFINITY;
    const tree = buildProjectTree({ layout, projects, workspaces, activity });
    expect(tree.map(node => node.key)).toEqual(["project:api", "workspace:notes", "project:web-app", "workspace:scratch"]);
    // No activity at all: by name.
    expect(buildProjectTree({ layout: EMPTY, projects, workspaces }).map(node => node.key))
      .toEqual(["project:api", "workspace:notes", "workspace:scratch", "project:web-app"]);
  });

  it("keeps what was never arranged under the groups until a project or folder there is put in order", () => {
    const groups = [group("work", null, 0)];
    const keys = (layout: ProjectLayout) => buildProjectTree({ layout, projects: [project("api"), project("fresh")], workspaces: [workspace("api-main", "api"), workspace("fresh-main", "fresh")] }).map(node => node.key);
    expect(keys({ groups, places: [] })).toEqual(["group:work", "project:api", "project:fresh"]);
    // A drag ordered everything on screen; "fresh" was opened after it.
    expect(keys({ groups, places: [place("project", "api", null, 1)] })).toEqual(["project:fresh", "group:work", "project:api"]);
  });

  it("puts the main checkout first unless it was arranged, then arranged checkouts, then the rest by activity", () => {
    const activity = (id: string) => (id === "web-fix" ? 5 : Number.NEGATIVE_INFINITY);
    const checkouts = (layout: ProjectLayout) =>
      (buildProjectTree({ layout, projects, workspaces, activity }).find(node => node.key === "project:web-app") as ProjectNode).checkouts.map(node => node.item.id);
    expect(checkouts(EMPTY)).toEqual(["web-main", "web-fix", "web-feature"]);
    expect(checkouts({ groups: [], places: [place("workspace", "web-feature", null, 0)] })).toEqual(["web-main", "web-feature", "web-fix"]);
    expect(checkouts({ groups: [], places: [place("workspace", "web-feature", null, 0), place("workspace", "web-main", null, 1)] }))
      .toEqual(["web-feature", "web-main", "web-fix"]);
  });

  it("shows every workspace, hides a project with none, and treats an unknown project's workspace as a folder", () => {
    const tree = buildProjectTree({ layout: EMPTY, projects: [...projects, project("empty")], workspaces: [...workspaces, workspace("orphan", "gone")] });
    const keys = flattenTree(tree).map(node => node.key);
    expect(keys).not.toContain("project:empty");
    expect(flattenTree(tree).find(node => node.key === "workspace:orphan")?.kind).toBe("folder");
    expect(keys.filter(key => key.startsWith("workspace:"))).toHaveLength(workspaces.length + 1);
  });

  it("skips places for what the app does not know and keeps a group whose parent is gone", () => {
    const layout: ProjectLayout = {
      groups: [group("lost", "deleted-parent", 0)],
      places: [place("project", "deleted", null, 0), place("workspace", "deleted", null, 1)],
    };
    const tree = buildProjectTree({ layout, projects, workspaces });
    expect(tree[0].key).toBe("group:lost");
    expect(tree[0].depth).toBe(1);
    expect(flattenTree(tree).some(node => node.item.id === "deleted")).toBe(false);
  });

  it("shows each group in a parent loop once", () => {
    const layout: ProjectLayout = { groups: [group("a", "b", 0), group("b", "a", 0)], places: [] };
    const keys = flattenTree(buildProjectTree({ layout, projects: [], workspaces: [] })).map(node => node.key);
    expect(keys.sort()).toEqual(["group:a", "group:b"]);
  });

  it("keeps a folder where it was while its new project is still unread", () => {
    const layout: ProjectLayout = { groups: [group("work", null, 0)], places: [place("project", "new", "work", 0), place("project", "api", "work", 1)] };
    const linked = workspace("notes", "new", "/code/new");
    const before = buildProjectTree({ layout, projects: [project("api")], workspaces: [linked, workspaces[3]] });
    expect(shape(before)).toEqual(["group:work", "  workspace:notes", "  project:api", "    workspace:api-main"]);
    const after = buildProjectTree({ layout, projects: [project("new"), project("api")], workspaces: [linked, workspaces[3]] });
    expect(shape(after)).toEqual(["group:work", "  project:new", "    workspace:notes", "  project:api", "    workspace:api-main"]);
  });

  it("carries folds from groups and places", () => {
    const layout: ProjectLayout = { groups: [group("work", null, 0, true)], places: [place("project", "api", null, null, true)] };
    const tree = buildProjectTree({ layout, projects, workspaces });
    expect(tree.find(node => node.key === "group:work")?.collapsed).toBe(true);
    expect(tree.find(node => node.key === "project:api")?.collapsed).toBe(true);
  });
});

describe("tree helpers", () => {
  const layout: ProjectLayout = {
    groups: [group("work", null, 0), group("apps", "work", 0), group("personal", null, 1)],
    places: [place("project", "web-app", "apps", 0)],
  };
  const tree: StructureNode[] = buildProjectTree({ layout, projects, workspaces });

  it("finds the main checkout by path, ignoring a trailing slash", () => {
    expect(isMainCheckout({ path: "/code/web-app" }, { path: "/code/web-app/" })).toBe(true);
    expect(isMainCheckout({ path: "/code/web-app" }, { path: "/code/wt/web-app" })).toBe(false);
    expect(isMainCheckout({ path: "/code/web-app" }, { path: null })).toBe(false);
  });

  it("lists a container's items as drawn", () => {
    expect(containerItems(tree, { kind: "root" }).map(item => item.id)).toEqual(["work", "personal", "api", "notes", "scratch"]);
    expect(containerItems(tree, { kind: "group", id: "apps" })).toEqual([{ kind: "project", id: "web-app" }]);
    expect(containerItems(tree, { kind: "project", id: "web-app" }).map(item => item.id)).toEqual(["web-main", "web-feature", "web-fix"]);
  });

  it("walks ancestors, groups and descendants", () => {
    expect(ancestorsOf(tree, "workspace:web-fix").map(node => node.key)).toEqual(["project:web-app", "group:apps", "group:work"]);
    expect(groupOptions(tree).map(node => [node.name, node.depth])).toEqual([["work", 1], ["apps", 2], ["personal", 1]]);
    expect([...groupAndDescendants(tree[0] as GroupNode)].sort()).toEqual(["apps", "work"]);
  });

  it("labels a checkout with its title and keeps the branch for the hover, unless the title adds nothing", () => {
    expect(checkoutLabel({ title: "Login form", branch: "feat/login", path: "/code/wt/login" })).toEqual({ name: "Login form", branch: "feat/login" });
    // A title that repeats the branch, or none at all, gives way to the branch.
    expect(checkoutLabel({ title: "feat/login", branch: "feat/login", path: "/code/wt/login" })).toEqual({ name: "feat/login", branch: null });
    expect(checkoutLabel({ title: "  ", branch: "feat/login", path: "/code/wt/login" })).toEqual({ name: "feat/login", branch: null });
    expect(checkoutLabel({ title: "Spike", branch: null, path: "/code/wt/spike" })).toEqual({ name: "Spike", branch: null });
    // With neither, the folder's name.
    expect(checkoutLabel({ title: "", branch: null, path: "/code/wt/spike/" })).toEqual({ name: "spike", branch: null });
    const named = buildProjectTree({
      layout: EMPTY,
      projects,
      workspaces: [
        workspace("web-main", "web-app", "/code/web-app", { title: "" }),
        workspace("web-feature", "web-app", "/code/wt/web-feature", { title: "feat/web-feature" }),
        workspace("web-fix", "web-app", "/code/wt/web-fix", { title: "Fix the header" }),
      ],
    });
    const web = named.find(node => node.key === "project:web-app") as ProjectNode;
    expect(Object.fromEntries(web.checkouts.map(node => [node.item.id, node.name]))).toEqual({
      "web-main": "feat/web-main",
      "web-feature": "feat/web-feature",
      "web-fix": "Fix the header",
    });
  });

  it("names every workspace with its project and the groups above it, for search", () => {
    const names = placeNames(tree);
    expect(names.get("web-feature")).toBe("web-feature web-app apps work");
    expect(names.get("notes")).toBe("notes");
  });
});
