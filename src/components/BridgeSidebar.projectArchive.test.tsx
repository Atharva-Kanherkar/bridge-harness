// @vitest-environment jsdom
//
// "Archive project" on a project group's menu, and the wiring that makes it
// reachable from App (the same source-level guard the chat archive uses).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session, Workspace } from "../types";
import { BridgeSidebar, type BridgeSidebarProps } from "./BridgeSidebar";
import { CHAT_VIEW_KEY } from "./sidebarChats";

const session = (id: string, overrides: Partial<Session> = {}): Session => ({
  id, workspaceId: null, harness: "codex", label: id, title: id, model: null, status: "idle",
  startedAt: new Date().toISOString(), endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", restorationMode: "fresh", continuationFidelity: "native", ...overrides,
} as Session);

const harness = { id: "ws-1", title: "harness", branch: "main", status: "ready", dirtyFiles: 0 } as Workspace;
const noop = () => {};
const props = (overrides: Partial<BridgeSidebarProps> = {}): BridgeSidebarProps => ({
  chats: [session("in-project", { title: "Fix the build", workspaceId: "ws-1" }), session("direct", { title: "Japan relocation" })],
  workspaces: [harness],
  settingsActive: false,
  accountName: "cestercian",
  onOpenNewChat: noop, onOpenProjects: noop, onOpenApps: noop, onOpenApp: noop, onOpenSettings: noop, onOpenSession: noop,
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function mount(overrides: Partial<BridgeSidebarProps> = {}, groupBy = "project") {
  localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy, sortBy: "recency" }));
  act(() => { root.render(<BridgeSidebar {...props(overrides)} />); });
}
const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label="Project actions for harness"]');
const click = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

it("offers Archive project on a project group and hands back its id", () => {
  const onArchiveProject = vi.fn();
  const onOpenSession = vi.fn();
  mount({ onArchiveProject, onOpenSession });

  expect(trigger()).toBeTruthy();
  click(trigger()!);
  const item = document.querySelector<HTMLButtonElement>('[role="menu"] [role="menuitem"][aria-label="Archive project harness"]');
  expect(item?.textContent).toContain("Archive project");
  click(item!);

  expect(onArchiveProject).toHaveBeenCalledWith("ws-1");
  expect(onOpenSession).not.toHaveBeenCalled();
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it("keeps the group's New chat button beside the menu", () => {
  mount({ onArchiveProject: noop, onNewChatInProject: noop });
  expect(trigger()).toBeTruthy();
  expect(container.querySelector('button[aria-label="New chat in harness"]')).toBeTruthy();
});

it("offers no project menu for chats without a project, or when the host cannot archive", () => {
  mount({ onArchiveProject: noop });
  expect(container.querySelectorAll('button[aria-label^="Project actions for "]')).toHaveLength(1);

  mount();
  expect(trigger()).toBeNull();
});

it("offers no project menu when chats are not grouped by project", () => {
  mount({ onArchiveProject: noop }, "date");
  expect(trigger()).toBeNull();
});

it("is wired from App to the sidebar and the Projects screen", () => {
  const app = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
  for (const tag of ["<BridgeSidebar", "<ProjectsScreen"]) {
    const element = app.slice(app.indexOf(tag));
    expect(element.slice(0, element.indexOf("/>")), tag).toMatch(/onArchiveProject=\{/);
    expect(element.slice(0, element.indexOf("/>")), tag).toMatch(/onArchiveRepository=\{/);
  }
});
