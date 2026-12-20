import type { AppKey } from "../apps/registry";
import type { AppView } from "../navigationHistory";
import { itemKey } from "../projectLayoutRules";
import { ancestorsOf, type StructureNode } from "../projectTree";
import type { Session } from "../types";

export type SidebarSelection =
  | { kind: "session"; sessionId: string }
  | { kind: "workspace-draft"; workspaceId: string }
  | { kind: "incognito-draft" }
  | { kind: "app"; app: AppKey }
  | { kind: "settings" }
  | { kind: "none" };

export type TreeSelection =
  | { kind: "session"; sessionId: string }
  | { kind: "workspace-draft"; workspaceId: string }
  | { kind: "none" };

export type RowHighlight = "none" | "selected" | "ancestor";

export const NO_SIDEBAR_SELECTION: SidebarSelection = { kind: "none" };
export const NO_TREE_SELECTION: TreeSelection = { kind: "none" };

export type DeriveSidebarSelectionInput = {
  view: AppView;
  paradigm: "single" | "grid";
  activeApp: AppKey | null;
  sessionId?: string;
  incognitoDraft: boolean;
  draftWorkspaceId: string | null;
};

export function deriveSidebarSelection({
  view,
  paradigm,
  activeApp,
  sessionId,
  incognitoDraft,
  draftWorkspaceId,
}: DeriveSidebarSelectionInput): SidebarSelection {
  if (view === "settings") return { kind: "settings" };
  if (activeApp) return { kind: "app", app: activeApp };
  if (view === "workspace" && paradigm === "single") {
    if (sessionId) return { kind: "session", sessionId };
    if (incognitoDraft) return { kind: "incognito-draft" };
    if (draftWorkspaceId) return { kind: "workspace-draft", workspaceId: draftWorkspaceId };
  }
  return NO_SIDEBAR_SELECTION;
}

export function treeSelectionFrom(selection: SidebarSelection): TreeSelection {
  switch (selection.kind) {
    case "session":
    case "workspace-draft":
      return selection;
    case "incognito-draft":
    case "app":
    case "settings":
    case "none":
      return NO_TREE_SELECTION;
  }
}

export type TreeActiveTarget =
  | { kind: "none" }
  | { kind: "session"; own: string; path: ReadonlySet<string> }
  | { kind: "workspace-draft"; own: string; ancestors: ReadonlySet<string> };

export function resolveTreeActiveTarget(
  selection: TreeSelection,
  tree: readonly StructureNode[],
  chatsByWorkspace: ReadonlyMap<string, readonly Session[]>,
): TreeActiveTarget {
  switch (selection.kind) {
    case "none":
      return { kind: "none" };
    case "session": {
      const holder = [...chatsByWorkspace].find(([, chats]) =>
        chats.some(chat => chat.id === selection.sessionId),
      )?.[0];
      if (!holder) return { kind: "none" };
      const own = itemKey({ kind: "workspace", id: holder });
      const path = new Set([own, ...ancestorsOf(tree, own).map(node => node.key)]);
      return { kind: "session", own, path };
    }
    case "workspace-draft": {
      const own = itemKey({ kind: "workspace", id: selection.workspaceId });
      const ancestors = new Set(ancestorsOf(tree, own).map(node => node.key));
      return { kind: "workspace-draft", own, ancestors };
    }
  }
}

export function resolveTreeRowHighlight(
  target: TreeActiveTarget,
  rowKey: string,
  folded: boolean | null,
): RowHighlight {
  switch (target.kind) {
    case "none":
      return "none";
    case "session":
      return folded === true && target.path.has(rowKey) ? "ancestor" : "none";
    case "workspace-draft":
      if (rowKey === target.own) return "selected";
      return folded === true && target.ancestors.has(rowKey) ? "ancestor" : "none";
  }
}
