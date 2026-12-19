// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { bridgeApi } from "./api";
import { CHAT_VIEW_KEY } from "./components/sidebarChats";
import type { BridgeState, Session, Workspace } from "./types";

let container: HTMLDivElement;
let root: Root;
let currentState: BridgeState;
const chat = (id: string, overrides: Partial<Session> = {}): Session => ({
  id, harness: "claude", kind: "chat", label: id, title: id,
  status: "idle", metricSource: "provider", restorationMode: "fresh",
  continuationFidelity: "native", ...overrides,
});
const project = (id: string, title: string): Workspace => ({
  id, title, path: `/Users/me/${title}`, branch: "main", status: "ready", dirtyFiles: 0, additions: 0, deletions: 0, createdAt: "2026-11-01T00:00:00Z",
} as Workspace);

async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}

beforeEach(async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const store = new Map<string, string>([[CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "project", sortBy: "recency" })]]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key), clear: () => store.clear(),
    },
  });
  currentState = {
    projects: [],
    workspaces: [project("ws-1", "harness"), project("ws-2", "landing")],
    sessions: [
      chat("Fix the build", { workspaceId: "ws-1" }),
      chat("Ship the docs", { workspaceId: "ws-1" }),
      chat("Hero copy", { workspaceId: "ws-2" }),
    ],
    events: [],
  };
  vi.spyOn(bridgeApi, "state").mockImplementation(async () => currentState);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
  const recommended = [...container.querySelectorAll("button")].find(button => button.textContent === "Use recommended defaults");
  if (recommended) { await act(async () => recommended.click()); await settle(); }
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const row = (name: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => (button.dataset.tip ?? "").startsWith(name));
async function archiveFromSidebar(name = "harness") {
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="Project actions for ${name}"]`);
  expect(trigger).toBeTruthy();
  await act(async () => trigger!.click());
  const item = document.querySelector<HTMLButtonElement>(`[role="menuitem"][aria-label="Archive project ${name}"]`);
  expect(item).toBeTruthy();
  await act(async () => item!.click());
  await settle();
}

it("archives a project with its chats from the sidebar and closes its open chat", async () => {
  await act(async () => row("Fix the build")!.click());
  await settle();
  expect(row("Fix the build")!.getAttribute("aria-current")).toBe("page");
  const request = vi.spyOn(bridgeApi, "archiveProject").mockImplementation(async () => {
    currentState = { ...currentState, workspaces: [project("ws-2", "landing")], sessions: [chat("Hero copy", { workspaceId: "ws-2" })] };
    return { archivedChats: 2, bytesFreed: 0, worktreesKept: 1 };
  });

  await archiveFromSidebar();

  expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/^Archive harness and its 2 chats\?/));
  expect(request).toHaveBeenCalledWith("ws-1");
  expect(row("Fix the build")).toBeUndefined();
  expect(row("Ship the docs")).toBeUndefined();
  expect(row("Hero copy")).toBeTruthy();
  expect(container.querySelector('button[aria-label="Project actions for harness"]')).toBeNull();
  expect(container.querySelector('[data-chat-row] button[aria-current="page"]')).toBeNull();
  expect(container.querySelector('[data-tree-key="workspace:ws-2"]')?.getAttribute("aria-current")).toBe("page");
  expect(container.textContent).toContain("Project archived");
  expect(container.textContent).toContain("harness was archived with 2 chats.");
  expect(container.textContent).toContain("One worktree was kept because it has unsaved work.");
});

it("does nothing when the confirmation is cancelled", async () => {
  vi.mocked(window.confirm).mockReturnValue(false);
  const request = vi.spyOn(bridgeApi, "archiveProject");
  await archiveFromSidebar();
  expect(request).not.toHaveBeenCalled();
  expect(row("Fix the build")).toBeTruthy();
});

it("reports a failed archive and shows what the backend still lists", async () => {
  vi.spyOn(bridgeApi, "archiveProject").mockImplementation(async () => {
    // One chat went before the failure; the project stays in view.
    currentState = { ...currentState, sessions: currentState.sessions.filter(item => item.id !== "Fix the build") };
    throw new Error("Another operation (start chat) is already in progress for this session");
  });
  await archiveFromSidebar();
  expect(container.textContent).toContain("already in progress");
  expect(container.textContent).not.toContain("Project archived");
  expect(row("Fix the build")).toBeUndefined();
  expect(row("Ship the docs")).toBeTruthy();
  expect(container.querySelector('button[aria-label="Project actions for harness"]')).toBeTruthy();
});

async function showRepository() {
  currentState = {
    ...currentState,
    projects: [{ id: "repo", name: "web-app", path: "/Users/me/web-app", createdAt: "2026-11-01T00:00:00Z" }],
    workspaces: [
      { ...project("main", "web-app"), projectId: "repo" },
      { ...project("login", "Login form"), projectId: "repo" },
      project("ws-2", "landing"),
    ],
    sessions: [chat("Fix the build", { workspaceId: "main" }), chat("Style the form", { workspaceId: "login" }), chat("Hero copy", { workspaceId: "ws-2" })],
  };
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(<App />));
  await settle();
}
const put = (id: string) => {
  currentState = { ...currentState, workspaces: currentState.workspaces.filter(item => item.id !== id), sessions: currentState.sessions.filter(item => item.workspaceId !== id) };
};

it("archives a repository's checkouts after one question, the main one last", async () => {
  await showRepository();
  const request = vi.spyOn(bridgeApi, "archiveProject").mockImplementation(async id => { put(id); return { archivedChats: 1, bytesFreed: 0, worktreesKept: 0 }; });
  await archiveFromSidebar("web-app");
  expect(window.confirm).toHaveBeenCalledTimes(1);
  expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/^Archive web-app, its 2 workspaces and their 2 chats\?/));
  expect(request.mock.calls).toEqual([["login"], ["main"]]);
  expect(container.textContent).toContain("web-app was archived with 2 workspaces and 2 chats.");
  expect(row("Hero copy")).toBeTruthy();
  expect(row("Fix the build")).toBeUndefined();
});

it("stops at a checkout core refuses, names it, and keeps the rest", async () => {
  await showRepository();
  const request = vi.spyOn(bridgeApi, "archiveProject").mockRejectedValue(new Error("Close this project's terminals before archiving it"));
  await archiveFromSidebar("web-app");
  expect(request.mock.calls).toEqual([["login"]]);
  expect(container.textContent).toContain("Login form was not archived. Close this project's terminals before archiving it");
  expect(container.textContent).not.toContain("Project archived");
  expect(row("Fix the build")).toBeTruthy();
});
