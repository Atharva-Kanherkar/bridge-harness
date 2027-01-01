import { useCallback, useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { Api, Me, TelemetryAccess } from "./api";
import { CreateOrganizationPage, NewOrganizationDialog } from "./CreateOrganization";
import { runsOrg, runsUsage, type Standing } from "./roles";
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
export interface OrgView extends Standing {
  /** The organization's id. */
  id: string;
  /** Its own owner, which holds its members and rules. */
  ownerId: string;
  name: string;
  /** Whether the organization manages them, so that it records their agent usage. */
  managed: boolean;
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
 * Whom a screen is for. A member sees everything about the organization that
 * is theirs to know, and changes nothing that is not:
 *
 * - `everyone`: anyone in the organization. What it is made of and what it
 *   asks of them: its teams, members, rules, skills, playbooks and policy.
 * - `recorded`: anyone whose agent usage it records, and whoever runs its
 *   telemetry. A member gets their own, and the totals it shares.
 * - `totals`: as `recorded`, once the organization shares totals. Before that
 *   a member would find nothing here that My usage does not say.
 * - `runners`: its owners and admins, and team admins. It names people.
 * - `admins`: its owners and admins. It holds secrets, money or moderation.
 */
type Audience = "everyone" | "recorded" | "totals" | "runners" | "admins";

/** Every screen, and who it is for. `areas.ts` places each in the sidebar and names it. */
export const SCREENS = [
  { slug: "overview", Screen: OverviewScreen, audience: "totals" },
  { slug: "people", Screen: PeopleUsageScreen, audience: "runners" },
  { slug: "sessions", Screen: SessionsScreen, audience: "recorded" },
  { slug: "teams-usage", Screen: TeamsUsageScreen, audience: "totals" },
  { slug: "repositories", Screen: RepositoriesScreen, audience: "recorded" },
  { slug: "outcomes", Screen: OutcomesScreen, audience: "recorded" },
  { slug: "budgets", Screen: BudgetsScreen, audience: "recorded" },
  { slug: "insights", Screen: InsightsScreen, audience: "recorded" },
  { slug: "playbooks", Screen: PlaybooksScreen, audience: "everyone" },
  { slug: "me", Screen: MyUsageScreen, audience: "recorded" },
  { slug: "teams", Screen: TeamsScreen, audience: "everyone" },
  { slug: "members", Screen: PeopleScreen, audience: "everyone" },
  { slug: "seats", Screen: SeatsScreen, audience: "admins" },
  { slug: "ingest-keys", Screen: IngestKeysScreen, audience: "admins" },
  { slug: "decisions", Screen: DecisionsScreen, audience: "admins" },
  { slug: "sign-in", Screen: SignInScreen, audience: "admins" },
  { slug: "artifacts", Screen: ArtifactsScreen, audience: "admins" },
  { slug: "policy", Screen: PolicyScreen, audience: "everyone" },
  { slug: "rules", Screen: RulesScreen, audience: "everyone" },
  { slug: "skills", Screen: SkillsScreen, audience: "everyone" },
  { slug: "audit", Screen: AuditScreen, audience: "admins" },
  { slug: "settings", Screen: SettingsScreen, audience: "everyone" },
] as const satisfies readonly { slug: string; Screen: unknown; audience: Audience }[];

type ScreenEntry = (typeof SCREENS)[number];

/** The screens `org` offers this person. `access` is what its policy lets a member read, once known. */
export function screensFor(org: OrgView, access?: TelemetryAccess | null): readonly ScreenEntry[] {
  const offered: Record<Audience, boolean> = {
    everyone: true,
    recorded: org.managed || runsUsage(org),
    totals: runsUsage(org) || (access != null && access.totals !== "own"),
    runners: runsUsage(org),
    admins: runsOrg(org),
  };
  return SCREENS.filter((screen) => offered[screen.audience]);
}

/** Where opening `org` lands: Overview for those who run it, My usage for a member it records, Teams for anyone else. */
export const homeOf = (org: OrgView) => (runsUsage(org) ? "overview" : org.managed ? "me" : "teams");

/** The organization an address that names none opens: the first they run, else the one that manages them, else any. */
export const firstOrg = (orgs: readonly OrgView[]): OrgView | undefined => orgs.find(runsUsage) ?? orgs.find((org) => org.managed) ?? orgs[0];

/** Every organization this person belongs to. What each opens depends on their place in it. */
export function consoleOrgs(me: Me): OrgView[] {
  return me.owners
    .filter((owner) => owner.kind === "org" && owner.org_id)
    .map((owner) => ({
      id: owner.org_id ?? "",
      ownerId: owner.id,
      name: owner.name,
      role: owner.role,
      teamAdmin: me.owners.some((team) => team.kind === "team" && team.org_id === owner.org_id && team.role === "team_admin"),
      managed: me.person.managed_org_id === owner.org_id,
    }));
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

  // What a member may read decides whether they get the totals; undefined until read.
  const [access, setAccess] = useState<{ orgId: string; value: TelemetryAccess | null } | undefined>(undefined);
  const needsAccess = org !== undefined && org.managed && !runsUsage(org);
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
    const first = firstOrg(orgs);
    if (!first || (org && screen)) return;
    // A page of totals waits for what a member may read before sending them away.
    if (org && needsAccess && orgAccess === undefined && SCREENS.some((item) => item.slug === slug && item.audience === "totals")) return;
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
    return (
      <PlainShell email={email} onSignOut={onSignOut}>
        <main className="mx-auto flex max-w-md flex-col gap-3 px-6 py-16">
          <CreateOrganizationPage api={api} onCreated={openCreated} />
        </main>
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
