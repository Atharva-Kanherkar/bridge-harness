import type { Look } from "./components/ui/look";
import type { AppView } from "./navigationHistory";

export function windowLook(_input: { view: AppView; paradigm: "single" | "grid" }): Look {
  return "app";
}

export const SCREEN_VIEWS: ReadonlySet<AppView> = new Set<AppView>([
  "work", "projects", "trails", "notes", "memory", "workflows", "marketplace",
  "usage", "reviews", "pulls", "agent-fleet", "saved-setups",
]);

export function pinsClassicLook(_input: {
  view: AppView;
  paradigm: "single" | "grid";
  hasSession: boolean;
  settingsView: boolean;
  personalAppId: string | null;
}): boolean {
  return false;
}
