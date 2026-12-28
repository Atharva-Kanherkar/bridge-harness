import { BookOpen, Building2, ChartColumn, Gauge, Lightbulb, Settings, UserRound, WalletCards, type LucideIcon } from "lucide-react";

/** One screen inside an area, by its address, with the name its tab reads. */
interface AreaScreen {
  slug: string;
  tab: string;
}

/** A place in the sidebar. Its screens are tabs at the top of the page. */
export interface Area {
  label: string;
  icon: LucideIcon;
  screens: readonly AreaScreen[];
}

/**
 * The console's map: eight places instead of one flat row of every screen.
 * A tab's name leans on its area, so "Teams" under Usage is what teams used
 * and "Teams" under Organization is who is in them. Addresses do not change
 * with the map: a screen keeps `/{org_id}/{slug}` wherever it is listed.
 */
export const AREAS: readonly Area[] = [
  { label: "Overview", icon: Gauge, screens: [{ slug: "overview", tab: "Overview" }] },
  {
    label: "Usage",
    icon: ChartColumn,
    screens: [
      { slug: "people", tab: "People" },
      { slug: "teams-usage", tab: "Teams" },
      { slug: "repositories", tab: "Repositories" },
      { slug: "sessions", tab: "Sessions" },
      { slug: "outcomes", tab: "Outcomes" },
    ],
  },
  {
    label: "Spend",
    icon: WalletCards,
    screens: [
      { slug: "budgets", tab: "Budgets" },
      { slug: "seats", tab: "Seats" },
      { slug: "decisions", tab: "Plan decisions" },
    ],
  },
  { label: "Insights", icon: Lightbulb, screens: [{ slug: "insights", tab: "Insights" }] },
  {
    label: "Guidance",
    icon: BookOpen,
    screens: [
      { slug: "playbooks", tab: "Playbooks" },
      { slug: "rules", tab: "Rules" },
      { slug: "skills", tab: "Skills" },
      { slug: "artifacts", tab: "Artifacts" },
    ],
  },
  {
    label: "Organization",
    icon: Building2,
    screens: [
      { slug: "members", tab: "Members" },
      { slug: "teams", tab: "Teams" },
      { slug: "sign-in", tab: "Sign-in and directory" },
    ],
  },
  {
    label: "Settings",
    icon: Settings,
    screens: [
      { slug: "settings", tab: "General" },
      { slug: "policy", tab: "Policy" },
      { slug: "ingest-keys", tab: "Ingest keys" },
      { slug: "audit", tab: "Audit log" },
    ],
  },
  { label: "My usage", icon: UserRound, screens: [{ slug: "me", tab: "My usage" }] },
];

/**
 * The areas this person has something in, each with only the screens they may
 * open. An area left with one screen reads as that screen: a member finds
 * "Sessions", not a "Usage" that holds nothing else.
 */
export function areasFor(slugs: ReadonlySet<string>): Area[] {
  return AREAS.flatMap((area) => {
    const screens = area.screens.filter((screen) => slugs.has(screen.slug));
    const [only] = screens;
    if (!only) return [];
    return [{ ...area, label: screens.length === 1 ? only.tab : area.label, screens }];
  });
}
