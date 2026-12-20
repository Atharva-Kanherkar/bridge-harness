// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { ArrangeProjectsParams, ProjectLayout } from "../protocol/generated/protocol";
import type { Project, Session, Workspace } from "../types";
import { BridgeSidebar, type BridgeSidebarProps, type SidebarSelection } from "./BridgeSidebar";
import { CHAT_VIEW_KEY } from "./sidebarChats";
import { PROJECT_TREE_DRAG } from "./SidebarProjectTree";

// The Project grouping as a tree: what it draws, and what it asks the host to
// keep when someone folds, drags, presses a key or picks from a row's menu.
// Core's rules are tested in `project_layout.rs` and `projectLayoutRules.ts`.

const HOUR = 3_600_000;
const chat = (id: string, title: string, workspaceId: string | null, hoursAgo = 1): Session => ({
  id, workspaceId, harness: "codex", label: id, title, model: null, status: "idle",
  startedAt: new Date(Date.now() - hoursAgo * HOUR).toISOString(), endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", restorationMode: "fresh", continuationFidelity: "native",
} as Session);
const workspace = (id: string, title: string, projectId: string | null, path: string, branch: string | null): Workspace =>
  ({ id, title, projectId, path, branch, status: "ready", dirtyFiles: 0, additions: 0, deletions: 0, createdAt: "2026-01-01T00:00:00Z" } as Workspace);

const projects: Project[] = [
  { id: "web-app", name: "web-app", path: "/code/web-app", createdAt: "2026-01-01T00:00:00Z" },
  { id: "api", name: "api", path: "/code/api", createdAt: "2026-01-01T00:00:00Z" },
];
const workspaces = [
  workspace("web-main", "Main checkout", "web-app", "/code/web-app", "main"),
  workspace("web-feature", "Login form", "web-app", "/code/wt/login", "feat/login"),
  workspace("spike", "Spike", "web-app", "/code/wt/spike", "spike"),
  workspace("api-main", "API checkout", "api", "/code/api", "main"),
  workspace("notes", "notes", null, "/code/notes", null),
];
// Work › Apps › web-app; Personal › notes; api never arranged.
const LAYOUT: ProjectLayout = {
  groups: [
    { id: "work", name: "Work", parentId: null, position: 0, collapsed: false, color: null },
    { id: "apps", name: "Apps", parentId: "work", position: 0, collapsed: false, color: null },
    { id: "personal", name: "Personal", parentId: null, position: 1, collapsed: false, color: null },
  ],
  places: [
    { item: { kind: "project", id: "web-app" }, groupId: "apps", position: 0, collapsed: false },
    { item: { kind: "workspace", id: "notes" }, groupId: "personal", position: 0, collapsed: false },
  ],
};
const chats = [
  chat("c-login", "Fix the login", "web-feature", 1),
  chat("c-api", "Rate limits", "api-main", 2),
  chat("c-notes", "Reading list", "notes", 3),
  chat("c-loose", "Trip plan", null, 4),
];

const noop = () => {};
let container: HTMLDivElement;
let root: Root;
let arrange: ReturnType<typeof vi.fn<(params: ArrangeProjectsParams) => void>>;

function props(overrides: Partial<BridgeSidebarProps> = {}): BridgeSidebarProps {
  return {
    chats,
    workspaces,
    projects,
    projectLayout: LAYOUT,
    accountName: "ada",
    onOpenNewChat: noop,
    onOpenProjects: noop,
    onOpenApps: noop,
    onOpenApp: noop,
    onOpenSettings: noop,
    onOpenSession: noop,
    onArrangeProjects: arrange,
    ...overrides,
  };
}
function mount(overrides: Partial<BridgeSidebarProps> = {}) {
  act(() => { root.render(<BridgeSidebar {...props(overrides)} />); });
}

const tree = () => container.querySelector<HTMLElement>('[role="tree"]')!;
const item = (key: string) => container.querySelector<HTMLButtonElement>(`[role="treeitem"][data-tree-key="${key}"]`)!;
const rowOf = (key: string) => container.querySelector<HTMLElement>(`[data-tree-row="${key}"]`)!;
const levelsOf = () => [...tree().querySelectorAll<HTMLElement>('[role="treeitem"]')].map(node => `${node.getAttribute("aria-level")} ${node.dataset.treeKey}`);
const click = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const press = (element: Element, key: string, init: KeyboardEventInit = {}) =>
  act(() => { element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });

function menuItem(trigger: string, label: string): HTMLElement {
  click(container.querySelector(`button[aria-label="${trigger}"]`)!);
  const found = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find(entry => entry.textContent?.includes(label));
  if (!found) throw new Error(`no ${label} in ${trigger}`);
  return found;
}
function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const dialogButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent?.trim() === label)!;
const nameField = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Group name"]')!;

const transfer = () => ({ setData: vi.fn(), effectAllowed: "none", dropEffect: "none", types: [PROJECT_TREE_DRAG] });
let dataTransfer = transfer();
/** jsdom lays nothing out, so every row is zero high: `clientY` -1 lands
 *  before a row, 1 after it, and 0 in a group row's middle. */
function fire(type: string, target: Element, clientY = 0) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  Object.defineProperty(event, "clientY", { value: clientY });
  act(() => { target.dispatchEvent(event); });
}
async function startDrag(key: string) {
  fire("dragstart", item(key));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}
const dropMark = (key: string) => {
  const row = rowOf(key);
  return row.hasAttribute("data-tree-drop-into") ? "into" : row.querySelector<HTMLElement>("[data-tree-drop]")?.dataset.treeDrop ?? null;
};

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>([[CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "project", sortBy: "recency" })]]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    },
  });
  arrange = vi.fn<(params: ArrangeProjectsParams) => void>();
  dataTransfer = transfer();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("the project tree", () => {
  it("draws groups, projects, checkouts and chats as a tree, with No project last", () => {
    mount();
    expect(tree().getAttribute("aria-label")).toBe("Projects");
    expect(levelsOf()).toEqual([
      "1 group:work",
      "2 group:apps",
      "3 project:web-app",
      "4 workspace:web-main",
      "4 workspace:web-feature",
      "5 chat:c-login",
      "4 workspace:spike",
      "1 group:personal",
      "2 workspace:notes",
      "3 chat:c-notes",
      "1 project:api",
      "2 workspace:api-main",
      "3 chat:c-api",
      "1 __no_project__",
      "2 chat:c-loose",
    ]);
    expect(tree().querySelectorAll('[role="group"]').length).toBeGreaterThan(0);
  });

  it("labels a project with its name and a checkout with its title, its branch in the hover", () => {
    mount({ onNewChatInProject: noop });
    expect(item("project:web-app").textContent).toBe("web-app");
    expect(item("workspace:web-feature").textContent).toBe("Login form");
    expect(item("workspace:web-feature").dataset.tip).toBe("Hide Login form\nfeat/login");
    expect(item("workspace:web-feature").getAttribute("aria-description")).toBe("Branch feat/login");
    // The count and the row's buttons sit apart, drawn on hover and focus only.
    const extras = rowOf("workspace:web-feature").querySelector("[data-tree-row-extras]")!;
    expect(extras.textContent).toBe("1");
    expect(extras.querySelector('button[aria-label="New chat in Login form"]')).not.toBeNull();
  });

  it("names a checkout by its branch when its title is empty or only repeats the branch", () => {
    mount({
      onNewChatInProject: noop,
      workspaces: workspaces.map(entry =>
        entry.id === "web-feature" ? { ...entry, title: "" } : entry.id === "spike" ? { ...entry, title: "spike" } : entry),
    });
    expect(item("workspace:web-feature").textContent).toBe("feat/login");
    expect(item("workspace:web-feature").dataset.tip).toBe("Hide feat/login");
    expect(item("workspace:web-feature").hasAttribute("aria-description")).toBe(false);
    expect(item("workspace:spike").textContent).toBe("spike");
    expect(item("workspace:spike").dataset.tip).toBe("spike");
    expect(container.querySelector('button[aria-label="New chat in feat/login"]')).not.toBeNull();
  });

  it("shows a workspace with no chats, with nothing to fold and its New chat", () => {
    const onNewChatInProject = vi.fn();
    mount({ onNewChatInProject });
    expect(item("workspace:spike").hasAttribute("aria-expanded")).toBe(false);
    click(container.querySelector('button[aria-label="New chat in Spike"]')!);
    expect(onNewChatInProject).toHaveBeenCalledWith("spike");
    // A project's New chat starts in its main checkout.
    click(container.querySelector('button[aria-label="New chat in web-app"]')!);
    expect(onNewChatInProject).toHaveBeenLastCalledWith("web-main");
  });

  it("asks the host to keep a fold, and draws the fold the layout holds", () => {
    const onSetProjectCollapsed = vi.fn();
    mount({ onSetProjectCollapsed });
    click(item("group:work"));
    expect(onSetProjectCollapsed).toHaveBeenCalledWith({ kind: "group", id: "work" }, true);
    mount({ onSetProjectCollapsed, projectLayout: { ...LAYOUT, groups: LAYOUT.groups.map(group => group.id === "work" ? { ...group, collapsed: true } : group) } });
    expect(item("group:work").getAttribute("aria-expanded")).toBe("false");
    expect(item("group:apps")).toBeNull();
    // A folded row holding the open chat is filled so the chat can be found.
    mount({ onSetProjectCollapsed, selection: { kind: "session", sessionId: "c-login" }, projectLayout: { ...LAYOUT, groups: LAYOUT.groups.map(group => group.id === "work" ? { ...group, collapsed: true } : group) } });
    expect(rowOf("group:work").className).toContain("bg-accent font-medium");
    expect(rowOf("group:work").dataset.active).toBe("ancestor");
    expect(item("group:work").getAttribute("aria-current")).toBeNull();
    // Unfolded, the chat row is the one highlight: no pill behind its folders.
    mount({ selection: { kind: "session", sessionId: "c-login" } });
    expect(rowOf("group:work").className).not.toContain("bg-accent font-medium");
    expect(rowOf("project:web-app").className).not.toContain("bg-accent font-medium");
    expect(item("chat:c-login").getAttribute("aria-current")).toBe("page");
  });

  it("folds on its own when the host cannot keep folds", () => {
    mount();
    click(item("group:work"));
    expect(item("group:work").getAttribute("aria-expanded")).toBe("false");
    expect(item("project:web-app")).toBeNull();
  });
});

describe("row menus", () => {
  it("makes a subgroup, renames and deletes a group", async () => {
    const onCreateProjectGroup = vi.fn(async () => "new-group");
    const onRenameProjectGroup = vi.fn();
    const onDeleteProjectGroup = vi.fn();
    mount({ onCreateProjectGroup, onRenameProjectGroup, onDeleteProjectGroup });

    click(menuItem("Group actions for Work", "New subgroup…"));
    type(nameField(), "  Clients ");
    await act(async () => { dialogButton("Save").dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onCreateProjectGroup).toHaveBeenCalledWith({ name: "Clients", parentId: "work" });

    click(menuItem("Group actions for Apps", "Rename group…"));
    expect(nameField().value).toBe("Apps");
    type(nameField(), "Mobile");
    press(nameField(), "Enter");
    expect(onRenameProjectGroup).toHaveBeenCalledWith("apps", "Mobile");

    click(menuItem("Group actions for Apps", "Delete group"));
    expect(onDeleteProjectGroup).toHaveBeenCalledWith("apps");
  });

  it("cannot save a blank name", () => {
    mount({ onCreateProjectGroup: vi.fn(async () => null) });
    click(container.querySelector('button[aria-label="New group"]')!);
    expect(dialogButton("Save").disabled).toBe(true);
    type(nameField(), "   ");
    expect(dialogButton("Save").disabled).toBe(true);
  });

  it("makes a top-level group from the Projects header", async () => {
    const onCreateProjectGroup = vi.fn(async () => "new-group");
    mount({ onCreateProjectGroup });
    click(container.querySelector('button[aria-label="New group"]')!);
    type(nameField(), "Clients");
    await act(async () => { dialogButton("Save").dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onCreateProjectGroup).toHaveBeenCalledWith({ name: "Clients" });
  });

  it("moves a project to a group or the top level, never offering where it is as a move", () => {
    mount();
    click(menuItem("Project actions for web-app", "Move to group…"));
    const options = [...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]')];
    expect(options.map(option => option.textContent)).toEqual(["Top level", "Work", "Apps" + "Current", "Personal"]);
    click(options.find(option => option.textContent === "Apps" + "Current")!);
    expect(arrange).not.toHaveBeenCalled();
    click(options.find(option => option.textContent === "Personal")!);
    expect(arrange).toHaveBeenCalledWith({ container: { kind: "group", id: "personal" }, children: [{ kind: "project", id: "web-app" }] });

    click(menuItem("Project actions for api", "Move to group…"));
    click([...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]')].find(option => option.textContent === "Work")!);
    expect(arrange).toHaveBeenLastCalledWith({ container: { kind: "group", id: "work" }, children: [{ kind: "project", id: "api" }] });
  });

  it("puts a project moved to the top level first, above the rest as drawn", () => {
    mount();
    click(menuItem("Project actions for web-app", "Move to group…"));
    click([...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]')].find(option => option.textContent === "Top level")!);
    expect(arrange).toHaveBeenCalledWith({
      container: { kind: "root" },
      children: [{ kind: "project", id: "web-app" }, { kind: "group", id: "work" }, { kind: "group", id: "personal" }, { kind: "project", id: "api" }],
    });
  });

  it("never offers a group itself or a group inside it as a place to move it", () => {
    mount();
    click(menuItem("Group actions for Work", "Move to group…"));
    const options = [...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"]')].map(option => option.textContent);
    expect(options).toEqual(["Top level" + "Current", "Personal"]);
  });

  it("makes a new group from the picker and moves the item into it", async () => {
    const onCreateProjectGroup = vi.fn(async () => "new-group");
    mount({ onCreateProjectGroup });
    click(menuItem("Project actions for notes", "Move to group…"));
    click(dialogButton("New group…"));
    type(nameField(), "Reading");
    await act(async () => { dialogButton("Save").dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onCreateProjectGroup).toHaveBeenCalledWith({ name: "Reading" });
    expect(arrange).toHaveBeenCalledWith({ container: { kind: "group", id: "new-group" }, children: [{ kind: "workspace", id: "notes" }] });
  });

  it("archives a folder as a project and a checkout as a workspace", () => {
    const onArchiveProject = vi.fn();
    mount({ onArchiveProject });
    click(menuItem("Project actions for notes", "Archive project"));
    expect(onArchiveProject).toHaveBeenCalledWith("notes");
    click(menuItem("Workspace actions for Login form", "Archive workspace"));
    expect(onArchiveProject).toHaveBeenLastCalledWith("web-feature");
  });

  it("archives a repository from its own row", () => {
    const onArchiveRepository = vi.fn();
    mount({ onArchiveRepository });
    click(menuItem("Project actions for web-app", "Archive project"));
    expect(onArchiveRepository).toHaveBeenCalledWith("web-app");
  });
});

describe("keys", () => {
  it("moves through rows, enters and leaves them, and folds", () => {
    mount();
    act(() => item("group:work").focus());
    press(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(item("group:apps"));
    press(document.activeElement!, "ArrowRight");
    expect(document.activeElement).toBe(item("project:web-app"));
    press(document.activeElement!, "ArrowLeft");
    expect(item("project:web-app").getAttribute("aria-expanded")).toBe("false");
    press(document.activeElement!, "ArrowLeft");
    expect(document.activeElement).toBe(item("group:apps"));
    act(() => item("project:web-app").focus());
    press(document.activeElement!, "ArrowRight");
    expect(item("project:web-app").getAttribute("aria-expanded")).toBe("true");
    press(document.activeElement!, "End");
    expect(document.activeElement).toBe(item("chat:c-loose"));
    press(document.activeElement!, "ArrowLeft");
    expect(document.activeElement).toBe(item("__no_project__"));
    press(document.activeElement!, "Home");
    expect(document.activeElement).toBe(item("group:work"));
    // Enter opens a chat: its row is a native button.
    expect(item("chat:c-login").tagName).toBe("BUTTON");
  });

  it("moves a row one place with Option+Arrow, and not past the edge", () => {
    mount();
    press(item("group:work"), "ArrowDown", { altKey: true });
    expect(arrange).toHaveBeenCalledWith({
      container: { kind: "root" },
      children: [{ kind: "group", id: "personal" }, { kind: "group", id: "work" }, { kind: "project", id: "api" }],
    });
    arrange.mockClear();
    press(item("group:work"), "ArrowUp", { altKey: true });
    expect(arrange).not.toHaveBeenCalled();
    press(item("workspace:spike"), "ArrowUp", { altKey: true });
    expect(arrange).toHaveBeenCalledWith({
      container: { kind: "project", id: "web-app" },
      children: [{ kind: "workspace", id: "web-main" }, { kind: "workspace", id: "spike" }, { kind: "workspace", id: "web-feature" }],
    });
  });
});

describe("focus after a keyboard move", () => {
  // The host answers a move with the layout it makes, as the store does.
  const moved: ProjectLayout = { ...LAYOUT, groups: LAYOUT.groups.map(group => (group.parentId ? group : { ...group, position: group.id === "work" ? 1 : 0 })) };

  it("stays on the moved row, then lets the person type elsewhere", () => {
    mount();
    act(() => item("group:work").focus());
    press(item("group:work"), "ArrowDown", { altKey: true });
    mount({ projectLayout: moved });
    expect(document.activeElement).toBe(item("group:work"));

    const field = document.createElement("input");
    container.append(field);
    act(() => field.focus());
    mount({ projectLayout: moved, chats: [...chats, chat("c-new", "Just arrived", "notes", 0)] });
    expect(document.activeElement).toBe(field);
  });

  it("never pulls focus back from a field taken before the move lands", () => {
    mount();
    act(() => item("group:work").focus());
    press(item("group:work"), "ArrowDown", { altKey: true });
    const field = document.createElement("input");
    container.append(field);
    act(() => field.focus());
    mount({ projectLayout: moved });
    expect(document.activeElement).toBe(field);
  });
});

describe("dragging", () => {
  it("drops a project before a group, sending the container's order on screen", async () => {
    mount();
    await startDrag("project:api");
    fire("dragover", rowOf("group:work"), -1);
    expect(dropMark("group:work")).toBe("before");
    fire("drop", rowOf("group:work"), -1);
    expect(arrange).toHaveBeenCalledWith({
      container: { kind: "root" },
      children: [{ kind: "project", id: "api" }, { kind: "group", id: "work" }, { kind: "group", id: "personal" }],
    });
  });

  it("drops a project into a group's middle", async () => {
    mount();
    await startDrag("project:api");
    fire("dragover", rowOf("group:personal"), 0);
    expect(dropMark("group:personal")).toBe("into");
    fire("drop", rowOf("group:personal"), 0);
    expect(arrange).toHaveBeenCalledWith({ container: { kind: "group", id: "personal" }, children: [{ kind: "project", id: "api" }] });
  });

  it("opens a folded group something was dropped into", async () => {
    const onSetProjectCollapsed = vi.fn();
    mount({ onSetProjectCollapsed, projectLayout: { ...LAYOUT, groups: LAYOUT.groups.map(group => group.id === "personal" ? { ...group, collapsed: true } : group) } });
    await startDrag("project:api");
    fire("dragover", rowOf("group:personal"), 0);
    fire("drop", rowOf("group:personal"), 0);
    expect(arrange).toHaveBeenCalledWith({ container: { kind: "group", id: "personal" }, children: [{ kind: "project", id: "api" }] });
    expect(onSetProjectCollapsed).toHaveBeenCalledWith({ kind: "group", id: "personal" }, false);
  });

  it("marks nowhere a group would end up inside itself, or where nothing moves", async () => {
    mount();
    await startDrag("group:work");
    fire("dragover", rowOf("group:apps"), 0);
    expect(dropMark("group:apps")).toBeNull();
    fire("dragover", rowOf("project:web-app"), -1);
    expect(dropMark("project:web-app")).toBeNull();
    fire("dragover", rowOf("group:personal"), -1);
    expect(dropMark("group:personal")).toBeNull();
    fire("drop", rowOf("group:apps"), 0);
    expect(arrange).not.toHaveBeenCalled();
  });

  it("reorders a checkout only among its own project's", async () => {
    mount();
    await startDrag("workspace:web-feature");
    fire("dragover", rowOf("workspace:api-main"), -1);
    expect(dropMark("workspace:api-main")).toBeNull();
    fire("dragover", rowOf("group:personal"), 0);
    expect(dropMark("group:personal")).toBeNull();
    fire("dragover", rowOf("workspace:web-main"), -1);
    expect(dropMark("workspace:web-main")).toBe("before");
    fire("drop", rowOf("workspace:web-main"), -1);
    expect(arrange).toHaveBeenCalledWith({
      container: { kind: "project", id: "web-app" },
      children: [{ kind: "workspace", id: "web-feature" }, { kind: "workspace", id: "web-main" }, { kind: "workspace", id: "spike" }],
    });
  });

  it("cannot drag while the host cannot arrange", () => {
    mount({ onArrangeProjects: undefined });
    expect(item("project:api").getAttribute("draggable")).toBeNull();
  });
});

describe("searching the tree", () => {
  const folded: ProjectLayout = { ...LAYOUT, groups: LAYOUT.groups.map(group => ({ ...group, collapsed: true })) };
  function search(query: string) {
    const open = container.querySelector('button[aria-label="Search"]');
    if (open) click(open);
    type(container.querySelector<HTMLInputElement>('input[aria-label="Filter chats and projects"]')!, query);
  }

  beforeEach(() => {
    vi.spyOn(bridgeApi, "searchChats").mockImplementation(() => new Promise(() => {}));
  });

  it("opens folded groups to a nested match and hides what leads nowhere", () => {
    mount({ projectLayout: folded, onSetProjectCollapsed: vi.fn() });
    expect(item("project:web-app")).toBeNull();
    search("login");
    expect(item("chat:c-login")).not.toBeNull();
    expect(item("group:work").getAttribute("aria-expanded")).toBe("true");
    expect(item("group:personal")).toBeNull();
    expect(item("project:api")).toBeNull();
    // Nothing moves while a search is on.
    expect(item("group:work").getAttribute("draggable")).toBeNull();
  });

  it("finds the chats in a group or project by its name", () => {
    mount({ projectLayout: folded, onSetProjectCollapsed: vi.fn() });
    search("apps");
    expect(item("chat:c-login")).not.toBeNull();
    expect(item("workspace:spike")).not.toBeNull();
    expect(item("chat:c-api")).toBeNull();
    search("web-app");
    expect(item("chat:c-login")).not.toBeNull();
  });
});

describe("workspace draft and single-highlight selection", () => {
  it("highlights an empty worktree row (folded === null) as selected for a workspace draft", () => {
    mount({ selection: { kind: "workspace-draft", workspaceId: "spike" } });
    expect(rowOf("workspace:spike").className).toContain("bg-selection");
    expect(rowOf("workspace:spike").dataset.active).toBe("selected");
    expect(item("workspace:spike").getAttribute("aria-current")).toBe("page");
    expect(item("workspace:spike").textContent).toBe("Spike");
    // Unfolded ancestors stay resting: only the targeted worktree is highlighted.
    expect(rowOf("project:web-app").dataset.active).toBeUndefined();
    expect(rowOf("group:apps").dataset.active).toBeUndefined();
    expect(rowOf("group:work").dataset.active).toBeUndefined();
  });

  it("highlights an unfolded worktree with existing chats as selected without highlighting its chats", () => {
    mount({ selection: { kind: "workspace-draft", workspaceId: "web-feature" } });
    expect(rowOf("workspace:web-feature").className).toContain("bg-selection");
    expect(rowOf("workspace:web-feature").dataset.active).toBe("selected");
    expect(item("workspace:web-feature").getAttribute("aria-current")).toBe("page");
    expect(item("chat:c-login").getAttribute("aria-current")).toBeNull();
  });

  it("highlights a folded worktree row as selected for its own workspace draft", () => {
    mount({ selection: { kind: "workspace-draft", workspaceId: "web-feature" } });
    click(item("workspace:web-feature"));
    expect(item("workspace:web-feature").getAttribute("aria-expanded")).toBe("false");
    expect(rowOf("workspace:web-feature").className).toContain("bg-selection");
    expect(rowOf("workspace:web-feature").dataset.active).toBe("selected");
    expect(item("workspace:web-feature").getAttribute("aria-current")).toBe("page");
  });

  it("marks a collapsed repository as ancestor for a draft on its main checkout, then hands selection down on expand", () => {
    const collapsedWebApp: ProjectLayout = {
      ...LAYOUT,
      places: LAYOUT.places.map(place =>
        place.item.kind === "project" && place.item.id === "web-app" ? { ...place, collapsed: true } : place,
      ),
    };
    const onSetProjectCollapsed = vi.fn();
    mount({
      onSetProjectCollapsed,
      projectLayout: collapsedWebApp,
      selection: { kind: "workspace-draft", workspaceId: "web-main" },
    });
    expect(rowOf("project:web-app").className).toContain("bg-accent font-medium");
    expect(rowOf("project:web-app").dataset.active).toBe("ancestor");
    expect(item("project:web-app").getAttribute("aria-current")).toBeNull();
    expect(item("workspace:web-main")).toBeNull();

    // Expanding moves the single highlight down onto the main checkout row.
    mount({
      onSetProjectCollapsed,
      projectLayout: LAYOUT,
      selection: { kind: "workspace-draft", workspaceId: "web-main" },
    });
    expect(rowOf("project:web-app").dataset.active).toBeUndefined();
    expect(rowOf("workspace:web-main").className).toContain("bg-selection");
    expect(rowOf("workspace:web-main").dataset.active).toBe("selected");
    expect(item("workspace:web-main").getAttribute("aria-current")).toBe("page");
  });

  it("clears all tree highlights for incognito drafts and settings", () => {
    mount({ onOpenIncognitoChat: noop, selection: { kind: "incognito-draft" } });
    expect(container.querySelector('button[aria-label="New incognito chat"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-tree-row][data-active]")).toBeNull();
    expect(container.querySelector('[role="tree"] [aria-current="page"]')).toBeNull();

    mount({ selection: { kind: "settings" } });
    expect(container.querySelector('button[aria-label="Open settings for ada"]')?.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector("[data-tree-row][data-active]")).toBeNull();
    expect(container.querySelector('[role="tree"] [aria-current="page"]')).toBeNull();
  });

  it("moves the single highlight across open chat -> click '+' worktree draft -> submitted new chat", () => {
    let submitDraft!: () => void;
    function Harness() {
      const [liveChats, setLiveChats] = useState(chats);
      const [selection, setSelection] = useState<SidebarSelection>({ kind: "session", sessionId: "c-login" });
      submitDraft = () => {
        if (selection.kind !== "workspace-draft") return;
        const created = chat("c-new", "Fresh spike", selection.workspaceId, 0);
        setLiveChats(current => [created, ...current]);
        setSelection({ kind: "session", sessionId: created.id });
      };
      return (
        <BridgeSidebar
          {...props({
            chats: liveChats,
            selection,
            onNewChatInProject: workspaceId => setSelection({ kind: "workspace-draft", workspaceId }),
            onOpenSession: sessionId => setSelection({ kind: "session", sessionId }),
          })}
        />
      );
    }

    act(() => { root.render(<Harness />); });
    expect(item("chat:c-login").getAttribute("aria-current")).toBe("page");
    expect(rowOf("workspace:spike").dataset.active).toBeUndefined();

    // Clicking '+' on an empty worktree transfers focus from the old chat to the worktree row.
    click(container.querySelector('button[aria-label="New chat in Spike"]')!);
    expect(item("chat:c-login").getAttribute("aria-current")).toBeNull();
    expect(item("workspace:spike").getAttribute("aria-current")).toBe("page");
    expect(rowOf("workspace:spike").className).toContain("bg-selection");
    expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);

    // Submitting the first message hands focus from the worktree row to the new chat row.
    act(() => { submitDraft(); });
    expect(item("workspace:spike").getAttribute("aria-current")).toBeNull();
    expect(rowOf("workspace:spike").dataset.active).toBeUndefined();
    expect(item("chat:c-new").getAttribute("aria-current")).toBe("page");
    expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  });
});
