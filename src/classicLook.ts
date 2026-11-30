import type { AppView } from "./navigationHistory";

/**
 * Views the main canvas renders ahead of Mission Control and the New chat
 * screen in App's view chain. Kept in step with that chain: a view listed here
 * is never classic, whatever the paradigm or selected chat.
 */
export const SCREEN_VIEWS: ReadonlySet<AppView> = new Set<AppView>([
  "work", "projects", "trails", "notes", "memory", "workflows", "marketplace",
  "usage", "reviews", "pulls", "agent-fleet",
]);

/**
 * Whether the main canvas wears the pre-soft-graphite look (issue #1252).
 *
 * Mission Control and the New chat screen were left out of that pass on
 * purpose, so the canvas hosting them carries `data-look="classic"` and
 * `index.css` puts every retuned token back inside it.
 */
export function pinsClassicLook({ view, paradigm, hasSession, settingsView, personalAppId }: {
  view: AppView;
  paradigm: "single" | "grid";
  hasSession: boolean;
  settingsView: boolean;
  personalAppId: string | null;
}): boolean {
  if (settingsView || SCREEN_VIEWS.has(view)) return false;
  if (view === "personal-app" && personalAppId) return false;
  // Mission Control, by its own view or the grid paradigm, then the welcome
  // screen the chain falls through to when no chat is selected.
  return view === "mission-control" || paradigm === "grid" || !hasSession;
}
