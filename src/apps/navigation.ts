// What a personal app's card, row or pane may ask the window to do. The
// window (App) provides it; without a provider (a history view, a test) the
// actions that need it are not offered.

import { createContext, useContext } from "react";
import type { AppKey } from "./registry";

export interface AppNavigation {
  /** Open an app's screen: a built-in's, or one of the person's own. */
  openApp: (key: AppKey) => void;
  /**
   * Start a new top-level chat with `request` in its composer, unsent. The
   * chat that was open keeps its own unsent text.
   */
  startAppChat: (request: string) => void;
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
