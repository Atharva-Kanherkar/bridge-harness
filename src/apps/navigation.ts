// What a personal app's card, row or pane may ask the window to do. The
// window (App) provides it; without a provider (a history view, a test) the
// actions that need it are not offered.

import { createContext, useContext } from "react";
import type { AppKey } from "./registry";

/** Where a saved app's server lives: the agent, its account and its project. */
export type AppConnection = { harness: string; account?: string | null; cwd?: string | null };

export interface AppNavigation {
  /** Open an app's screen: a built-in's, or one of the person's own. */
  openApp: (key: AppKey) => void;
  /**
   * Start a new top-level chat with `request` in its composer, unsent. The
   * chat that was open keeps its own unsent text. With a saved app's
   * `connection` the chat starts in that project, on that agent and account,
   * so a revision reaches the server the app was built on; whatever cannot
   * be restored is named in the request, which then asks before previewing.
   */
  startAppChat: (request: string, connection?: AppConnection) => void;
}

export const AppNavigationContext = createContext<AppNavigation | null>(null);

export function useAppNavigation(): AppNavigation | null {
  return useContext(AppNavigationContext);
}

/** An example the builder offers, so nobody needs an MCP server's name to start. */
export const BUILD_APP_EXAMPLE = "Show pull requests waiting for my review, oldest first.";

/** The composer text that starts a new app. The person finishes the sentence. */
export const BUILD_APP_REQUEST = "Build me a personal app with apps_draft, as a preview I can try and lock. It should: ";

/** The composer text that revises a saved app, by its id. */
export function editAppRequest(app: { id: string; name: string; version?: number }): string {
  const from = app.version === undefined ? "" : `, starting from version ${app.version}`;
  return `Revise the personal app “${app.name}” (app_id: ${app.id})${from}. Keep its current server and tool access unless I ask to change them. `;
}

/** What of a saved app's connection this window can start a chat on. */
export type RestoredConnection = { workspaceId: string | null; harness: string | null; missing: string[] };

/**
 * Match a saved app's connection to what is here: a project open at its
 * folder and an agent that is signed in. `missing` names the rest in the
 * person's words.
 */
export function restoreConnection(
  connection: AppConnection,
  workspaces: readonly { id: string; path?: string | null }[],
  harnesses: readonly { id: string; available?: boolean; name?: string }[],
): RestoredConnection {
  const missing: string[] = [];
  const workspace = connection.cwd ? workspaces.find(item => item.path === connection.cwd) : undefined;
  if (connection.cwd && !workspace) missing.push(`the project at ${connection.cwd}`);
  const harness = harnesses.find(item => item.id === connection.harness && item.available !== false);
  if (!harness) missing.push(`the agent ${connection.harness}`);
  return { workspaceId: workspace?.id ?? null, harness: harness?.id ?? null, missing };
}

/** Appended to an edit request whose saved connection is not all here. */
export function missingConnectionNote(missing: readonly string[]): string {
  if (missing.length === 0) return "";
  return `This chat could not start on ${missing.join(" and ")}, which the saved app uses. Before you call apps_draft, ask me which connection to use. `;
}
