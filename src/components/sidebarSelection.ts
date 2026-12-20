import type { AppKey } from "../apps/registry";
import type { AppView } from "../navigationHistory";
import { itemKey } from "../projectLayoutRules";
import { ancestorsOf, type StructureNode } from "../projectTree";
import type { Session } from "../types";

/** The single place the main canvas is showing beside the sidebar rail. */
export type SidebarSelection =
  | { kind: "session"; sessionId: string }
  | { kind: "workspace-draft"; workspaceId: string }
  | { kind: "incognito-draft" }
  | { kind: "app"; app: AppKey }
  | { kind: "settings" }
  | { kind: "none" };

/** The subset of rail selection that can target a row in the project tree. */
export type TreeSelection =
  | { kind: "session"; sessionId: string }
  | { kind: "workspace-draft"; workspaceId: string }
  | { kind: "none" };

/**
 * How a structural project-tree row relates to the active target:
 * - `"selected"`: the row itself is the active target (an unstarted workspace draft).
 * - `"ancestor"`: the row is folded and hides the active target inside it.
 * - `"none"`: resting row.
 */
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

/** Derives the single active target for the sidebar rail from app state. */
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

/** Narrows a rail-wide selection to the variants that can target the project tree. */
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

/** Resolves the target workspace key and ancestor path inside the project tree. */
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

/** Computes a structural tree row's highlight state for the resolved target. */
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
