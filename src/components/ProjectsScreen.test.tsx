// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectLayout } from "../protocol/generated/protocol";
import type { Project, Session, Workspace } from "../types";
import { ProjectsScreen, shortPath, type ProjectsScreenProps } from "./ProjectsScreen";

const workspace = (id: string, overrides: Partial<Workspace> = {}): Workspace => ({
  id,
  title: id,
  path: `/Users/atharva/Documents/${id}`,
  branch: "main",
  dirtyFiles: 0,
  additions: 0,
  deletions: 0,
  status: "ready",
  createdAt: "2026-08-01T00:00:00Z",
  ...overrides,
} as Workspace);

const session = (id: string, overrides: Partial<Session> = {}): Session => ({
  id,
  workspaceId: "harness",
  harness: "codex",
  label: id,
  title: null,
  model: null,
  status: "idle",
  startedAt: "2026-08-19T10:00:00Z",
  endedAt: null,
  contextPercent: null,
  usagePercent: null,
  metricSource: "reported",
  restorationMode: "fresh",
  continuationFidelity: "native",
  ...overrides,
} as Session);

const noop = () => {};

const props = (overrides: Partial<ProjectsScreenProps> = {}): ProjectsScreenProps => ({
  workspaces: [workspace("harness")],
  chats: [],
  activeSessionId: undefined,
  busy: false,
  onOpenSession: noop,
  onNewWorkspace: noop,
  onNewWorkspaceSession: noop,
  onConnectFolder: noop,
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;

function mount(overrides: Partial<ProjectsScreenProps> = {}) {
  act(() => {
    root.render(<ProjectsScreen {...props(overrides)} />);
  });
  return container;
}

const text = () => container.textContent ?? "";
const cards = () => [...container.querySelectorAll("section")];
const buttonByText = (needle: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes(needle));
const click = (element: Element) => {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("ProjectsScreen", () => {
  it("gives every workspace a card with its branch and chat count", () => {
    mount({
      workspaces: [workspace("harness"), workspace("agentclash", { branch: "feat/router" })],
      chats: [session("a"), session("b")],
    });
    expect(cards()).toHaveLength(2);
    expect(text()).toContain("agentclash");
    expect(text()).toContain("feat/router");
    expect(text()).toContain("2 chats");
  });

  it("counts one chat in the singular", () => {
    mount({ chats: [session("a")] });
    expect(text()).toContain("1 chat");
  });

  it("reports the diff when dirty and says clean when not", () => {
    mount({ workspaces: [workspace("harness", { dirtyFiles: 3, additions: 42, deletions: 7 })] });
    expect(text()).toContain("3 changed");
    expect(text()).toContain("+42");
    expect(text()).toContain("−7");
    mount();
    expect(text()).toContain("clean");
  });

  it("lists at most six chats, newest first, and counts the rest", () => {
    // Distinct ascending stamps, so "newest first" is actually exercised.
    mount({
      chats: Array.from({ length: 8 }, (_, index) =>
        session(`c${index}`, { title: `Chat ${index}`, startedAt: `2026-08-19T1${index}:00:00Z` })),
    });
    const titles = [...container.querySelectorAll("section button span.truncate")].map(node => node.textContent);
    expect(titles).toEqual(["Chat 7", "Chat 6", "Chat 5", "Chat 4", "Chat 3", "Chat 2"]);
    expect(text()).toContain("+2 more");
  });

  it("keeps the identifying tail of a long path and the whole path in the tooltip", () => {
    mount({ workspaces: [workspace("harness", { path: "/Users/atharva/Documents/harness" })] });
    const line = [...container.querySelectorAll("p")].find(node => node.textContent?.includes("harness"))!;
    expect(line.textContent).toBe("…/atharva/Documents/harness");
    expect(line.getAttribute("data-tip")).toBe("/Users/atharva/Documents/harness");
    // A leading slash must not end up on the end, which is what clipping with
    // `direction: rtl` did.
    expect(line.textContent!.endsWith("/")).toBe(false);
  });

  it("leaves a short path alone", () => {
    expect(shortPath("/srv/app")).toBe("/srv/app");
    expect(shortPath("/Users/atharva/Documents/harness")).toBe("…/atharva/Documents/harness");
  });

  it("says so when a project has no agents yet", () => {
    mount();
    expect(text()).toContain("No agents here yet");
  });

  it("offers Connect folder only when the workspace has no path", () => {
    mount();
    expect(buttonByText("Connect folder")).toBeUndefined();
    mount({ workspaces: [workspace("harness", { path: null })] });
    expect(buttonByText("Connect folder")).toBeDefined();
  });

  it("shows one empty state, and still the new-project action, with no workspaces", () => {
    mount({ workspaces: [] });
    expect(text()).toContain("No projects yet");
    expect(buttonByText("New project")).toBeDefined();
    expect(cards()).toHaveLength(0);
  });

  it("opens the chat that was pressed", () => {
    const onOpenSession = vi.fn();
    mount({ chats: [session("a", { title: "Token cost report" })], onOpenSession });
    click(buttonByText("Token cost report")!);
    expect(onOpenSession).toHaveBeenCalledWith("a");
  });

  it("asks for a new agent in the project whose card was pressed", () => {
    const onNewWorkspaceSession = vi.fn();
    mount({ workspaces: [workspace("harness"), workspace("agentclash")], onNewWorkspaceSession });
    const card = container.querySelector('[data-project-card="agentclash"]')!;
    click([...card.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("New agent"))!);
    expect(onNewWorkspaceSession).toHaveBeenCalledWith("agentclash");
  });

  it("holds New agent back while a create is in flight", () => {
    mount({ busy: true });
    expect(buttonByText("New agent")!.disabled).toBe(true);
  });

  it("archives the project whose card was pressed", () => {
    const onArchiveProject = vi.fn();
    mount({ workspaces: [workspace("harness"), workspace("agentclash")], onArchiveProject });
    const archive = container.querySelector<HTMLButtonElement>('button[aria-label="Archive project agentclash"]');
    expect(archive?.textContent).toContain("Archive");
    click(archive!);
    expect(onArchiveProject).toHaveBeenCalledWith("agentclash");
  });

  it("offers no Archive when the host cannot archive, and holds it back while busy", () => {
    mount();
    expect(container.querySelector('button[aria-label^="Archive project"]')).toBeNull();
    mount({ onArchiveProject: noop, busy: true });
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Archive project harness"]')!.disabled).toBe(true);
  });

  it("marks the open chat as active", () => {
    mount({ chats: [session("a", { title: "Open one" })], activeSessionId: "a" });
    expect(buttonByText("Open one")!.className).toContain("bg-accent");
  });

  it("keeps every colour on a semantic token", () => {
    mount({
      workspaces: [workspace("harness", { dirtyFiles: 2, additions: 1, deletions: 1 })],
      chats: [session("a", { status: "working" })],
    });
    const html = container.innerHTML;
    expect(html).toContain("bg-card");
    expect(html).toContain("bg-success");
    expect(html).not.toMatch(/bg-\[#|bg-white\/|emerald-|amber-/);
  });
});

describe("ProjectsScreen groups", () => {
  const projects: Project[] = [
    { id: "web-app", name: "web-app", path: "/code/web-app", createdAt: "2026-01-01T00:00:00Z" },
    { id: "api", name: "api", path: "/code/api", createdAt: "2026-01-01T00:00:00Z" },
  ];
  const workspaces = [
    workspace("web-feature", { title: "Login form", projectId: "web-app", path: "/code/wt/login", branch: "feat/login" }),
    workspace("web-main", { title: "Main checkout", projectId: "web-app", path: "/code/web-app", branch: "main" }),
    workspace("api-main", { title: "API checkout", projectId: "api", path: "/code/api", branch: "main" }),
    workspace("notes", { projectId: null, branch: null }),
  ];
  // Work › Apps › web-app; Personal (empty); api and notes in no group.
  const layout: ProjectLayout = {
    groups: [
      { id: "work", name: "Work", parentId: null, position: 0, collapsed: false, color: null },
      { id: "apps", name: "Apps", parentId: "work", position: 0, collapsed: false, color: null },
      { id: "personal", name: "Personal", parentId: null, position: 1, collapsed: false, color: null },
    ],
    places: [{ item: { kind: "project", id: "web-app" }, groupId: "apps", position: 0, collapsed: false }],
  };
  const headings = () => [...container.querySelectorAll("h2, h3, h4")].filter(node => !node.closest("section")).map(node => `${node.tagName} ${node.textContent}`);

  it("gives each top-level group a section, nested groups a sub-heading, and ungrouped items the last one", () => {
    mount({ workspaces, projects, projectLayout: layout });
    expect(headings()).toEqual(["H2 Work", "H3 Apps", "H2 Personal", "H2 Not in a group"]);
    const apps = container.querySelector('[data-project-group="apps"]')!;
    expect(apps.closest('[data-project-group="work"]')).not.toBeNull();
    expect([...apps.querySelectorAll("section")].map(card => card.dataset.projectCard)).toEqual(["web-app"]);
    expect(container.querySelector('[data-project-group="personal"]')!.textContent).toContain("No projects in this group yet.");
    const rest = container.querySelector('[data-project-group=""]')!;
    expect([...rest.querySelectorAll("section")].map(card => card.dataset.projectCard).sort()).toEqual(["api", "notes"]);
  });

  it("gives a project one card, named for it, listing its checkouts with the main checkout first", () => {
    mount({ workspaces, projects, projectLayout: layout, chats: [session("a", { workspaceId: "web-feature", title: "Fix the login" })] });
    const card = container.querySelector<HTMLElement>('[data-project-card="web-app"]')!;
    expect(card.querySelector("h2")!.textContent).toBe("web-app");
    expect([...card.querySelectorAll<HTMLElement>("[data-checkout]")].map(row => row.dataset.checkout)).toEqual(["web-main", "web-feature"]);
    const feature = card.querySelector('[data-checkout="web-feature"]')!;
    expect(feature.textContent).toContain("feat/login");
    expect(feature.textContent).toContain("1 chat");
    expect(card.querySelector('[data-checkout="web-main"]')!.textContent).toContain("main checkout");
    expect(card.textContent).toContain("Fix the login");
  });

  it("starts an agent and archives per checkout", () => {
    const onNewWorkspaceSession = vi.fn();
    const onArchiveProject = vi.fn();
    mount({ workspaces, projects, projectLayout: layout, onNewWorkspaceSession, onArchiveProject });
    click(container.querySelector('button[aria-label="New agent in Login form"]')!);
    expect(onNewWorkspaceSession).toHaveBeenCalledWith("web-feature");
    click(container.querySelector('button[aria-label="Archive project Main checkout"]')!);
    expect(onArchiveProject).toHaveBeenCalledWith("web-main");
  });

  it("draws one grid without headings when there are no groups", () => {
    mount({ workspaces, projects });
    expect(headings()).toEqual([]);
    expect(cards().map(card => card.dataset.projectCard).sort()).toEqual(["api", "notes", "web-app"]);
  });
});

