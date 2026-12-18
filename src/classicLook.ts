import type { Look } from "./components/ui/look";
import type { AppView } from "./navigationHistory";

export function windowLook({ view, paradigm }: { view: AppView; paradigm: "single" | "grid" }): Look {
  return view === "workspace" && paradigm !== "grid" ? "chat" : "app";
}

export const SCREEN_VIEWS: ReadonlySet<AppView> = new Set<AppView>([
  "work", "projects", "trails", "notes", "memory", "workflows", "marketplace",
  "usage", "reviews", "pulls", "agent-fleet", "saved-setups",
]);

export function pinsClassicLook({ view, paradigm, hasSession, settingsView, personalAppId }: {
  view: AppView;
  paradigm: "single" | "grid";
  hasSession: boolean;
  settingsView: boolean;
  personalAppId: string | null;
}): boolean {
  if (settingsView || SCREEN_VIEWS.has(view) || view === "mission-control" || paradigm === "grid") return false;
  if (view === "personal-app" && personalAppId) return false;
  return !hasSession;
}
