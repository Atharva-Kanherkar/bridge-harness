import type { Look } from "./components/ui/look";
import type { AppView } from "./navigationHistory";

/**
 * Which look the window's controls wear. Every screen — chat and New chat
 * included — uses the standard `"app"` look (docs/design/design-system.md).
 */
export function windowLook(_input: { view: AppView; paradigm: "single" | "grid" }): Look {
  return "app";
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
 * New chat and Mission Control now use the unified `"app"` look alongside
 * active chats and every other screen, so no main canvas pins `"classic"`.
 */
export function pinsClassicLook(_input: {
  view: AppView;
  paradigm: "single" | "grid";
  hasSession: boolean;
  settingsView: boolean;
  personalAppId: string | null;
}): boolean {
  return false;
}
