import type { Look } from "./components/ui/look";
import type { AppView } from "./navigationHistory";

/**
 * Which look the window's controls wear. Chat keeps its own while a chat or
 * the New chat screen is up; every other screen is on the standard
 * (docs/design/design-system.md). To move chat onto the standard, return "app".
 */
export function windowLook({ view, paradigm }: { view: AppView; paradigm: "single" | "grid" }): Look {
  return view === "workspace" && paradigm !== "grid" ? "chat" : "app";
}

/**
 * Views the main canvas renders ahead of Mission Control and the New chat
 * screen in App's view chain. Kept in step with that chain: a view listed here
 * is never classic, whatever the paradigm or selected chat.
 */
export const SCREEN_VIEWS: ReadonlySet<AppView> = new Set<AppView>([
  "work", "projects", "trails", "notes", "memory", "workflows", "marketplace",
  "usage", "reviews", "bench", "pulls", "agent-fleet", "saved-setups",
]);

/**
 * Whether the main canvas wears the pre-soft-graphite look.
 *
 * The New chat screen was left out of that pass on purpose, so the canvas
 * hosting it carries `data-look="classic"` and `index.css` puts every retuned
 * token back inside it. Mission Control puts the same scope on its stage, not
 * on its toolbar and lists.
 */
export function pinsClassicLook({ view, paradigm, hasSession, settingsView, personalAppId }: {
  view: AppView;
  paradigm: "single" | "grid";
  hasSession: boolean;
  settingsView: boolean;
  personalAppId: string | null;
}): boolean {
  if (settingsView || SCREEN_VIEWS.has(view) || view === "mission-control" || paradigm === "grid") return false;
  if (view === "personal-app" && personalAppId) return false;
  // The welcome screen the chain falls through to when no chat is selected.
  return !hasSession;
}
