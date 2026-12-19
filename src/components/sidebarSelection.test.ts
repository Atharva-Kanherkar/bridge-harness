import { describe, expect, it } from "vitest";
import { buildProjectTree } from "../projectTree";
import type { ProjectLayout } from "../protocol/generated/protocol";
import type { Project, Session, Workspace } from "../types";
import {
  deriveSidebarSelection,
  NO_SIDEBAR_SELECTION,
  NO_TREE_SELECTION,
  resolveTreeActiveTarget,
  resolveTreeRowHighlight,
  treeSelectionFrom,
} from "./sidebarSelection";

const projects: Project[] = [
  { id: "p-web", name: "web-app", path: "/repos/web-app", createdAt: "2026-04-01T00:00:00Z" },
];

const workspaces: Workspace[] = [
  { id: "w-main", title: "web-app", path: "/repos/web-app", projectId: "p-web", branch: "main", status: "ready", dirtyFiles: 0 } as Workspace,
  { id: "w-spike", title: "spike", path: "/repos/web-app-spike", projectId: "p-web", branch: "feat/spike", status: "ready", dirtyFiles: 0 } as Workspace,
  { id: "w-notes", title: "scratch", path: "/tmp/scratch", projectId: null, branch: null, status: "ready", dirtyFiles: 0 } as Workspace,
];

const layout: ProjectLayout = {
  groups: [
    { id: "work", name: "Work", parentId: null, position: 0, collapsed: false, color: null },
  ],
  places: [
    { item: { kind: "project", id: "p-web" }, groupId: "work", position: 0, collapsed: false },
    { item: { kind: "workspace", id: "w-notes" }, groupId: null, position: 1, collapsed: false },
  ],
};

const session = (id: string, workspaceId: string): Session => ({
  id,
  workspaceId,
  harness: "codex",
  label: id,
  title: id,
  model: "gpt-5.4",
  status: "idle",
  startedAt: "2026-04-10T10:00:00Z",
  endedAt: null,
  contextPercent: null,
  usagePercent: null,
  metricSource: "reported",
  restorationMode: "fresh",
  continuationFidelity: "native",
} as Session);

describe("deriveSidebarSelection", () => {
  it("gives settings precedence over a retained session or draft", () => {
    expect(deriveSidebarSelection({
      view: "settings",
      paradigm: "single",
      activeApp: null,
      sessionId: "c-1",
      incognitoDraft: false,
      draftWorkspaceId: "w-main",
    })).toEqual({ kind: "settings" });
  });

  it("gives an active app precedence over a retained session or draft", () => {
    expect(deriveSidebarSelection({
      view: "notes",
      paradigm: "single",
      activeApp: "notes",
      sessionId: "c-1",
      incognitoDraft: false,
      draftWorkspaceId: "w-main",
    })).toEqual({ kind: "app", app: "notes" });

    expect(deriveSidebarSelection({
      view: "workspace",
      paradigm: "grid",
      activeApp: "mission-control",
      sessionId: "c-1",
      incognitoDraft: false,
      draftWorkspaceId: "w-main",
    })).toEqual({ kind: "app", app: "mission-control" });
  });

  it("selects the active session on the workspace single view", () => {
    expect(deriveSidebarSelection({
      view: "workspace",
      paradigm: "single",
      activeApp: null,
      sessionId: "c-1",
      incognitoDraft: false,
      draftWorkspaceId: "w-main",
    })).toEqual({ kind: "session", sessionId: "c-1" });
  });

  it("selects incognito-draft when composing an incognito chat", () => {
    expect(deriveSidebarSelection({
      view: "workspace",
      paradigm: "single",
      activeApp: null,
      sessionId: undefined,
      incognitoDraft: true,
      draftWorkspaceId: "w-main",
    })).toEqual({ kind: "incognito-draft" });
  });

  it("selects workspace-draft when composing a chat in a workspace or on fresh welcome", () => {
    expect(deriveSidebarSelection({
      view: "workspace",
      paradigm: "single",
      activeApp: null,
      sessionId: undefined,
      incognitoDraft: false,
      draftWorkspaceId: "w-spike",
    })).toEqual({ kind: "workspace-draft", workspaceId: "w-spike" });
  });

  it("returns none for direct drafts with no workspace or unmapped views", () => {
    expect(deriveSidebarSelection({
      view: "workspace",
      paradigm: "single",
      activeApp: null,
      sessionId: undefined,
      incognitoDraft: false,
      draftWorkspaceId: null,
    })).toEqual(NO_SIDEBAR_SELECTION);

    expect(deriveSidebarSelection({
      view: "archives",
      paradigm: "single",
      activeApp: null,
      sessionId: "c-1",
      incognitoDraft: false,
      draftWorkspaceId: "w-main",
    })).toEqual(NO_SIDEBAR_SELECTION);
  });
});

describe("treeSelectionFrom", () => {
  it("passes session and workspace-draft through and clears non-tree rail selections", () => {
    expect(treeSelectionFrom({ kind: "session", sessionId: "c-1" })).toEqual({ kind: "session", sessionId: "c-1" });
    expect(treeSelectionFrom({ kind: "workspace-draft", workspaceId: "w-spike" })).toEqual({ kind: "workspace-draft", workspaceId: "w-spike" });
    expect(treeSelectionFrom({ kind: "incognito-draft" })).toEqual(NO_TREE_SELECTION);
    expect(treeSelectionFrom({ kind: "app", app: "notes" })).toEqual(NO_TREE_SELECTION);
    expect(treeSelectionFrom({ kind: "settings" })).toEqual(NO_TREE_SELECTION);
    expect(treeSelectionFrom(NO_SIDEBAR_SELECTION)).toEqual(NO_TREE_SELECTION);
  });
});

describe("resolveTreeActiveTarget and resolveTreeRowHighlight", () => {
  const tree = buildProjectTree({ layout, projects, workspaces });
  const chatsByWorkspace = new Map<string, readonly Session[]>([
    ["w-main", [session("c-login", "w-main")]],
  ]);

  it("highlights only folded rows on the path for an active session", () => {
    const target = resolveTreeActiveTarget({ kind: "session", sessionId: "c-login" }, tree, chatsByWorkspace);
    expect(resolveTreeRowHighlight(target, "workspace:w-main", false)).toBe("none");
    expect(resolveTreeRowHighlight(target, "project:p-web", false)).toBe("none");
    expect(resolveTreeRowHighlight(target, "group:work", false)).toBe("none");

    expect(resolveTreeRowHighlight(target, "workspace:w-main", true)).toBe("ancestor");
    expect(resolveTreeRowHighlight(target, "project:p-web", true)).toBe("ancestor");
    expect(resolveTreeRowHighlight(target, "group:work", true)).toBe("ancestor");
    expect(resolveTreeRowHighlight(target, "workspace:w-spike", true)).toBe("none");
  });

  it("highlights the targeted workspace itself as selected for a workspace draft, regardless of foldability", () => {
    const target = resolveTreeActiveTarget({ kind: "workspace-draft", workspaceId: "w-spike" }, tree, chatsByWorkspace);
    // Empty worktree (folded === null), unfolded (false), and folded (true) all select the row itself.
    expect(resolveTreeRowHighlight(target, "workspace:w-spike", null)).toBe("selected");
    expect(resolveTreeRowHighlight(target, "workspace:w-spike", false)).toBe("selected");
    expect(resolveTreeRowHighlight(target, "workspace:w-spike", true)).toBe("selected");

    // Unfolded ancestors stay unhighlighted; folded ancestors show ancestor containment.
    expect(resolveTreeRowHighlight(target, "project:p-web", false)).toBe("none");
    expect(resolveTreeRowHighlight(target, "group:work", false)).toBe("none");
    expect(resolveTreeRowHighlight(target, "project:p-web", true)).toBe("ancestor");
    expect(resolveTreeRowHighlight(target, "group:work", true)).toBe("ancestor");

    // Sibling checkout stays unhighlighted.
    expect(resolveTreeRowHighlight(target, "workspace:w-main", false)).toBe("none");
    expect(resolveTreeRowHighlight(target, "workspace:w-main", true)).toBe("none");
  });

  it("returns none when the active session is not in any tree workspace (e.g. pinned)", () => {
    const target = resolveTreeActiveTarget({ kind: "session", sessionId: "c-pinned" }, tree, chatsByWorkspace);
    expect(target).toEqual({ kind: "none" });
    expect(resolveTreeRowHighlight(target, "workspace:w-main", true)).toBe("none");
  });
});
