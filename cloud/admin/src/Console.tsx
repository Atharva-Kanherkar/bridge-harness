import { useCallback, useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Api, Me, Role, TelemetryAccess } from "./api";
import { CreateOrganizationPage, NewOrganizationDialog } from "./CreateOrganization";
import { navigate, usePath } from "./router";
import { AuditScreen } from "./screens/AuditScreen";
import { MyUsageScreen } from "./screens/MyUsageScreen";
import { OverviewScreen } from "./screens/OverviewScreen";
import { PeopleScreen } from "./screens/PeopleScreen";
import { PeopleUsageScreen } from "./screens/PeopleUsageScreen";
import { PolicyScreen } from "./screens/PolicyScreen";
import { RulesScreen } from "./screens/RulesScreen";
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
import { Notice } from "./ui";

export interface OrgView {
  id: string;
  ownerId: string;
  name: string;
  role: Role;
  teamAdmin?: boolean;
}

export interface ScreenProps {
  api: Api;
  org: OrgView;
  selfId: string;
  reload: () => Promise<void>;
}

export const SCREENS = [
  { slug: "overview", label: "Overview", Screen: OverviewScreen, admin: false },
  { slug: "people", label: "People", Screen: PeopleUsageScreen, admin: false },
  { slug: "sessions", label: "Sessions", Screen: SessionsScreen, admin: false },
  { slug: "teams-usage", label: "Team usage", Screen: TeamsUsageScreen, admin: false },
  { slug: "repositories", label: "Repositories", Screen: RepositoriesScreen, admin: false },
  { slug: "outcomes", label: "Outcomes", Screen: OutcomesScreen, admin: false },
  { slug: "budgets", label: "Budgets", Screen: BudgetsScreen, admin: false },
  { slug: "insights", label: "Insights", Screen: InsightsScreen, admin: false },
  { slug: "playbooks", label: "Playbooks", Screen: PlaybooksScreen, admin: false },
  { slug: "me", label: "My usage", Screen: MyUsageScreen, admin: false },
  { slug: "teams", label: "Teams", Screen: TeamsScreen, admin: true },
  { slug: "members", label: "Members", Screen: PeopleScreen, admin: true },
  { slug: "seats", label: "Seats", Screen: SeatsScreen, admin: true },
  { slug: "ingest-keys", label: "Ingest keys", Screen: IngestKeysScreen, admin: true },
  { slug: "decisions", label: "Plan decisions", Screen: DecisionsScreen, admin: true },
  { slug: "sign-in", label: "Sign-in and directory", Screen: SignInScreen, admin: true },
  { slug: "policy", label: "Policy", Screen: PolicyScreen, admin: true },
  { slug: "rules", label: "Rules", Screen: RulesScreen, admin: true },
  { slug: "audit", label: "Audit log", Screen: AuditScreen, admin: true },
  { slug: "settings", label: "Settings", Screen: SettingsScreen, admin: true },
] as const;

type ScreenEntry = (typeof SCREENS)[number];

const isAdminRole = (role: Role) => role === "org_owner" || role === "org_admin";

const runsOverview = (org: OrgView) => isAdminRole(org.role) || org.teamAdmin === true;

const RUNNER_SCREENS = new Set<string>(["people", "teams-usage", "repositories", "outcomes", "budgets", "insights"]);

export function screensFor(org: OrgView, access?: TelemetryAccess | null): readonly ScreenEntry[] {
  return SCREENS.filter((screen) => {
    if (screen.slug === "overview") return runsOverview(org) || (access != null && access.totals !== "own");
    if (RUNNER_SCREENS.has(screen.slug)) return runsOverview(org);
    return isAdminRole(org.role) || !screen.admin;
  });
}

export const homeOf = (org: OrgView) => (runsOverview(org) ? "overview" : "me");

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

export function memberOrgNames(me: Me): string[] {
  const open = new Set(consoleOrgs(me).map((org) => org.id));
  return me.owners.filter((owner) => owner.kind === "org" && !open.has(owner.org_id ?? "")).map((owner) => owner.name);
}

function Header({
  email,
  orgs,
  org,
  onSignOut,
  onNewOrganization,
}: {
  email: string;
  orgs: OrgView[];
  org?: OrgView;
  onSignOut: () => void;
  onNewOrganization?: () => void;
}) {
  return (
    <header className="flex flex-wrap items-center gap-3 border-b border-border px-6 py-3">
      <span className="text-ui font-semibold">Bridge admin</span>
      {org && orgs.length > 1 ? (
        <SelectField
          label="Organization"
          value={org.id}
          options={orgs.map((item) => ({ value: item.id, label: item.name }))}
          onChange={(id) => navigate(`/${id}`)}
          size="sm"
          className="w-56"
        />
      ) : org ? (
        <span className="text-ui text-muted-foreground">{org.name}</span>
      ) : null}
      {onNewOrganization ? (
        <Button variant="ghost" onClick={onNewOrganization}>
          New organization
        </Button>
      ) : null}
      <span className="ml-auto truncate text-meta text-muted-foreground">{email}</span>
      <Button variant="ghost" onClick={onSignOut}>
        Sign out
      </Button>
    </header>
  );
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

  const reload = useCallback(async () => {
    const next = await api.me({ email, name });
    flushSync(() => setMe(next));
  }, [api, email, name]);

  const openCreated = useCallback(
    async (createdId: string) => {
      try {
        await reload();
      } catch (failure) {
        setError(failure);
        return;
      }
      setCreating(false);
      navigate(`/${createdId}/teams`);
    },
    [reload],
  );

  const orgs = useMemo(() => (me ? consoleOrgs(me) : []), [me]);
  const [, orgId = "", slug = ""] = path.split("/");
  const org = orgs.find((item) => item.id === orgId);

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
    if (org && needsAccess && orgAccess === undefined && slug === "overview") return;
    const target = org ?? first;
    const known = screensFor(target, org ? orgAccess : undefined).some((item) => item.slug === slug);
    navigate(`/${target.id}/${org && known ? slug : homeOf(target)}`, true);
  }, [orgs, org, screen, slug, needsAccess, orgAccess]);

  if (error) {
    return (
      <div className="min-h-dvh">
        <Header email={email} orgs={[]} onSignOut={onSignOut} />
        <main className="mx-auto max-w-page px-6 py-8">
          <Notice error={error} />
        </main>
      </div>
    );
  }
  if (me && orgs.length === 0) {
    return (
      <div className="min-h-dvh">
        <Header email={email} orgs={[]} onSignOut={onSignOut} />
        <main className="mx-auto flex max-w-md flex-col gap-3 px-6 py-16">
          <CreateOrganizationPage api={api} memberOf={memberOrgNames(me)} onCreated={openCreated} />
        </main>
      </div>
    );
  }
  if (!me || !org || !screen) {
    return (
      <div className="min-h-dvh">
        <Header email={email} orgs={[]} onSignOut={onSignOut} />
        <main className="mx-auto max-w-page px-6 py-8">
          <SkeletonRegion label="Opening your organization">
            <SkeletonRows rows={4} />
          </SkeletonRegion>
        </main>
      </div>
    );
  }
  const { Screen } = screen;
  return (
    <div className="min-h-dvh">
      <Header email={email} orgs={orgs} org={org} onSignOut={onSignOut} onNewOrganization={() => setCreating(true)} />
      {creating ? (
        <NewOrganizationDialog api={api} onClose={() => setCreating(false)} onCreated={openCreated} />
      ) : null}
      <nav aria-label="Console" className="border-b border-border px-6">
        <ul className="flex flex-wrap gap-1 py-2">
          {screensFor(org, orgAccess).map((item) => {
            const href = `/${org.id}/${item.slug}`;
            const current = item.slug === screen.slug;
            return (
              <li key={item.slug}>
                <a
                  href={href}
                  aria-current={current ? "page" : undefined}
                  className={cn(
                    "inline-flex h-8 items-center rounded-control px-3 text-ui text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    current && "bg-accent text-foreground",
                  )}
                  onClick={(event) => {
                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                    event.preventDefault();
                    navigate(href);
                  }}
                >
                  {item.label}
                </a>
              </li>
            );
          })}
        </ul>
      </nav>
      <main className="mx-auto max-w-page px-6 py-6">
        <Screen key={org.id} api={api} org={org} selfId={me.person.id} reload={reload} />
      </main>
    </div>
  );
}
