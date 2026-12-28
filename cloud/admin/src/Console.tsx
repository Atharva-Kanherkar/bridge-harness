import { useCallback, useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { Api, Me, Role, TelemetryAccess } from "./api";
import { CreateOrganizationPage, MemberPage, NewOrganizationDialog } from "./CreateOrganization";
import { navigate, usePath } from "./router";
import { ArtifactsScreen } from "./screens/ArtifactsScreen";
import { AuditScreen } from "./screens/AuditScreen";
import { MyUsageScreen } from "./screens/MyUsageScreen";
import { OverviewScreen } from "./screens/OverviewScreen";
import { PeopleScreen } from "./screens/PeopleScreen";
import { PeopleUsageScreen } from "./screens/PeopleUsageScreen";
import { PolicyScreen } from "./screens/PolicyScreen";
import { RulesScreen } from "./screens/RulesScreen";
import { SkillsScreen } from "./screens/SkillsScreen";
import { IngestKeysScreen } from "./screens/IngestKeysScreen";
import { SeatsScreen } from "./screens/SeatsScreen";
import { SessionsScreen } from "./screens/SessionsScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { SignInScreen } from "./screens/SignInScreen";
import { TeamsScreen } from "./screens/TeamsScreen";
import { BudgetsScreen } from "./screens/BudgetsScreen";
import { InsightsScreen } from "./screens/InsightsScreen";
import { PlaybooksScreen } from "./screens/PlaybooksScreen";
import { DecisionsScreen } from "./screens/DecisionsScreen";
import { RepositoriesScreen } from "./screens/RepositoriesScreen";
import { OutcomesScreen } from "./screens/OutcomesScreen";
import { TeamsUsageScreen } from "./screens/TeamsUsageScreen";
import { PlainShell, Shell } from "./Shell";
import { Notice } from "./ui";

/** An organization this person can open here. */
export interface OrgView {
  /** The organization's id. */
  id: string;
  /** Its own owner, which holds its members and rules. */
  ownerId: string;
  name: string;
  /** Their role in the organization itself (a team admin is a `member` here). */
  role: Role;
  /** Whether they admin a team in it. */
  teamAdmin?: boolean;
}

export interface ScreenProps {
  api: Api;
  org: OrgView;
  /** The signed-in person, who cannot remove themselves here. */
  selfId: string;
  /**
   * Read the person's organizations again, after a change to one of them (a
   * rename, leaving). An organization they no longer run closes.
   */
  reload: () => Promise<void>;
}

/**
 * Every screen, and who it is for. `areas.ts` places each in the sidebar and
 * names it. The nav shows only what the person can use
 * (#1428): the agent screens to anyone the organization records or who admins
 * a team in it, the rest to org owners and admins. People (#1430) lists agent
 * usage per person; Members manages who is in the organization. Sessions
 * (#1432) is for everyone: a member sees their own. Team usage and
 * Repositories (#1433) are for those who run the organization's telemetry,
 * like People, and so are Budgets (#1434) and Insights (#1437); Teams manages
 * the teams themselves. Playbooks (#1440) is for everyone: admins publish and
 * decide, members propose. Outcomes (#1441) is for those who run the telemetry,
 * like Repositories.
 * Artifacts (#1467) lists the organization's shared pages and their reports,
 * for org owners and admins. Skills (#1483) lists what members shared, for
 * admins to remove.
 */
export const SCREENS = [
  { slug: "overview", Screen: OverviewScreen, admin: false },
  { slug: "people", Screen: PeopleUsageScreen, admin: false },
  { slug: "sessions", Screen: SessionsScreen, admin: false },
  { slug: "teams-usage", Screen: TeamsUsageScreen, admin: false },
  { slug: "repositories", Screen: RepositoriesScreen, admin: false },
  { slug: "outcomes", Screen: OutcomesScreen, admin: false },
  { slug: "budgets", Screen: BudgetsScreen, admin: false },
  { slug: "insights", Screen: InsightsScreen, admin: false },
  { slug: "playbooks", Screen: PlaybooksScreen, admin: false },
  { slug: "me", Screen: MyUsageScreen, admin: false },
  { slug: "teams", Screen: TeamsScreen, admin: true },
  { slug: "members", Screen: PeopleScreen, admin: true },
  { slug: "seats", Screen: SeatsScreen, admin: true },
  { slug: "ingest-keys", Screen: IngestKeysScreen, admin: true },
  { slug: "decisions", Screen: DecisionsScreen, admin: true },
  { slug: "sign-in", Screen: SignInScreen, admin: true },
  { slug: "artifacts", Screen: ArtifactsScreen, admin: true },
  { slug: "policy", Screen: PolicyScreen, admin: true },
  { slug: "rules", Screen: RulesScreen, admin: true },
  { slug: "skills", Screen: SkillsScreen, admin: true },
  { slug: "audit", Screen: AuditScreen, admin: true },
  { slug: "settings", Screen: SettingsScreen, admin: true },
] as const;

type ScreenEntry = (typeof SCREENS)[number];

const isAdminRole = (role: Role) => role === "org_owner" || role === "org_admin";

/** Whether the person runs the organization's telemetry view: an org owner or admin, or a team admin. */
const runsOverview = (org: OrgView) => isAdminRole(org.role) || org.teamAdmin === true;

/** Screens that name people in teams: org owners, org admins and team admins only. */
const RUNNER_SCREENS = new Set<string>(["people", "teams-usage", "repositories", "outcomes", "budgets", "insights"]);

/**
 * The screens `org` offers this person. Overview (#1429) is for org owners,
 * admins and team admins, and for a member whose organization shares team or
 * org totals (`access`, once read). People (#1430) names others, so it is for
 * org owners, admins and team admins only.
 */
export function screensFor(org: OrgView, access?: TelemetryAccess | null): readonly ScreenEntry[] {
  return SCREENS.filter((screen) => {
    if (screen.slug === "overview") return runsOverview(org) || (access != null && access.totals !== "own");
    if (RUNNER_SCREENS.has(screen.slug)) return runsOverview(org);
    return isAdminRole(org.role) || !screen.admin;
  });
}

/** Where opening `org` lands: Overview for those who run it, My usage for everyone else. */
export const homeOf = (org: OrgView) => (runsOverview(org) ? "overview" : "me");

/**
 * The organizations this person can open: the ones they run, the one that
 * manages them, and any where they admin a team. A guest's organizations are
 * not among them.
 */
export function consoleOrgs(me: Me): OrgView[] {
  return me.owners
    .filter((owner) => owner.kind === "org" && owner.org_id)
    .filter(
      (owner) =>
        isAdminRole(owner.role) ||
        me.person.managed_org_id === owner.org_id ||
        me.owners.some((team) => team.kind === "team" && team.org_id === owner.org_id && team.role === "team_admin"),
    )
    .map((owner) => ({
      id: owner.org_id ?? "",
      ownerId: owner.id,
      name: owner.name,
      role: owner.role,
      teamAdmin: me.owners.some((team) => team.kind === "team" && team.org_id === owner.org_id && team.role === "team_admin"),
    }));
}

/** Organizations this person belongs to without anything to open here. */
export function memberOrgNames(me: Me): string[] {
  const open = new Set(consoleOrgs(me).map((org) => org.id));
  return me.owners.filter((owner) => owner.kind === "org" && !open.has(owner.org_id ?? "")).map((owner) => owner.name);
}

export function Console({
  api,
  email,
  name = "",
  onSignOut,
}: {
  api: Api;
  email: string;
  name?: string;
  onSignOut: () => void;
}) {
  const path = usePath();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let live = true;
    api.me({ email, name }).then(
      (answer) => live && setMe(answer),
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, email, name]);

  /** Read the person again; the redirect below closes an organization they no longer run. */
  const reload = useCallback(async () => {
    const next = await api.me({ email, name });
    // Commit the new list before any path change that follows reads it.
    flushSync(() => setMe(next));
  }, [api, email, name]);

  /** Read the person again so the new organization is in the list, then open it. */
  const openCreated = useCallback(
    async (createdId: string) => {
      try {
        await reload();
      } catch (failure) {
        setError(failure);
        return;
      }
      // A path to an organization the list does not hold yet sends the console
      // back to the first one, so the list is committed first.
      setCreating(false);
      navigate(`/${createdId}/teams`);
    },
    [reload],
  );

  const orgs = useMemo(() => (me ? consoleOrgs(me) : []), [me]);
  const [, orgId = "", slug = ""] = path.split("/");
  const org = orgs.find((item) => item.id === orgId);

  // What a member may read decides whether they get Overview; undefined until read.
  const [access, setAccess] = useState<{ orgId: string; value: TelemetryAccess | null } | undefined>(undefined);
  const needsAccess = org !== undefined && !runsOverview(org);
  useEffect(() => {
    if (!org || !needsAccess) return;
    let live = true;
    api.telemetryAccess(org.id).then(
      (value) => live && setAccess({ orgId: org.id, value }),
      () => live && setAccess({ orgId: org.id, value: null }),
    );
    return () => {
      live = false;
    };
  }, [api, org, needsAccess]);
  const orgAccess = access?.orgId === org?.id ? access?.value : undefined;
  const screen = org ? screensFor(org, orgAccess).find((item) => item.slug === slug) : undefined;

  useEffect(() => {
    const first = orgs[0];
    if (!first || (org && screen)) return;
    // A member's Overview waits for what they may read before sending them away.
    if (org && needsAccess && orgAccess === undefined && slug === "overview") return;
    const target = org ?? first;
    // A screen this person may not use, or none: their organization's home.
    const known = screensFor(target, org ? orgAccess : undefined).some((item) => item.slug === slug);
    navigate(`/${target.id}/${org && known ? slug : homeOf(target)}`, true);
  }, [orgs, org, screen, slug, needsAccess, orgAccess]);

  if (error) {
    return (
      <PlainShell email={email} onSignOut={onSignOut}>
        <main className="mx-auto max-w-page px-6 py-8">
          <Notice error={error} />
        </main>
      </PlainShell>
    );
  }
  if (me && orgs.length === 0) {
    const memberOf = memberOrgNames(me);
    return (
      <PlainShell email={email} onSignOut={onSignOut}>
        <main className="mx-auto flex max-w-md flex-col gap-3 px-6 py-16">
          {memberOf.length > 0 ? (
            <MemberPage email={email} memberOf={memberOf} onNewOrganization={() => setCreating(true)} />
          ) : (
            <CreateOrganizationPage api={api} onCreated={openCreated} />
          )}
        </main>
        {creating ? (
          <NewOrganizationDialog api={api} onClose={() => setCreating(false)} onCreated={openCreated} />
        ) : null}
      </PlainShell>
    );
  }
  if (!me || !org || !screen) {
    return (
      <PlainShell email={email} onSignOut={onSignOut}>
        <main className="mx-auto max-w-page px-6 py-8">
          <SkeletonRegion label="Opening your organization">
            <SkeletonRows rows={4} />
          </SkeletonRegion>
        </main>
      </PlainShell>
    );
  }
  const { Screen } = screen;
  return (
    <Shell
      org={org}
      orgs={orgs}
      slugs={new Set(screensFor(org, orgAccess).map((item) => item.slug))}
      slug={screen.slug}
      email={email}
      onSignOut={onSignOut}
      onNewOrganization={() => setCreating(true)}
    >
      {creating ? (
        <NewOrganizationDialog api={api} onClose={() => setCreating(false)} onCreated={openCreated} />
      ) : null}
      <Screen key={org.id} api={api} org={org} selfId={me.person.id} reload={reload} />
    </Shell>
  );
}
