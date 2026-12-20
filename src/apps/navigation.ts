import { createContext, useContext } from "react";
import type { AppKey } from "./registry";

export type AppConnection = { harness: string; account?: string | null; cwd?: string | null };

export interface AppNavigation {
  openApp: (key: AppKey) => void;
  startAppChat: (request: string, connection?: AppConnection) => void;
}

export const AppNavigationContext = createContext<AppNavigation | null>(null);

export function useAppNavigation(): AppNavigation | null {
  return useContext(AppNavigationContext);
}

export const BUILD_APP_EXAMPLE = "Show pull requests waiting for my review, oldest first.";

export const BUILD_APP_REQUEST = "Build me a personal app with apps_draft, as a preview I can try and lock. It should: ";

export function editAppRequest(app: { id: string; name: string; version?: number }): string {
  const from = app.version === undefined ? "" : `, starting from version ${app.version}`;
  return `Revise the personal app “${app.name}” (app_id: ${app.id})${from}. Keep its current server and tool access unless I ask to change them. `;
}

export type RestoredConnection = { workspaceId: string | null; harness: string | null; missing: string[] };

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

export function missingConnectionNote(missing: readonly string[]): string {
  if (missing.length === 0) return "";
  return `This chat could not start on ${missing.join(" and ")}, which the saved app uses. Before you call apps_draft, ask me which connection to use. `;
}
