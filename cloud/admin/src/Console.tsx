import { useCallback, useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { Api, Me, Role } from "./api";
import { CreateOrganizationPage, NewOrganizationDialog } from "./CreateOrganization";
import { navigate, usePath } from "./router";
import { AuditScreen } from "./screens/AuditScreen";
import { PeopleScreen } from "./screens/PeopleScreen";
import { PolicyScreen } from "./screens/PolicyScreen";
import { RulesScreen } from "./screens/RulesScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { SignInScreen } from "./screens/SignInScreen";
import { TeamsScreen } from "./screens/TeamsScreen";
import { Notice } from "./ui";

/** An organization this person administers. */
export interface OrgView {
  /** The organization's id. */
  id: string;
  /** Its own owner, which holds its members and rules. */
  ownerId: string;
  name: string;
  role: Role;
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

export const SCREENS = [
  { slug: "teams", label: "Teams", Screen: TeamsScreen },
  { slug: "people", label: "People", Screen: PeopleScreen },
  { slug: "sign-in", label: "Sign-in and directory", Screen: SignInScreen },
  { slug: "policy", label: "Policy", Screen: PolicyScreen },
  { slug: "rules", label: "Rules", Screen: RulesScreen },
  { slug: "audit", label: "Audit log", Screen: AuditScreen },
  { slug: "settings", label: "Settings", Screen: SettingsScreen },
] as const;

/** The organizations whose org owner or org admin this person is. */
export function adminOrgs(me: Me): OrgView[] {
  return me.owners
    .filter((owner) => owner.kind === "org" && owner.org_id && (owner.role === "org_owner" || owner.role === "org_admin"))
    .map((owner) => ({ id: owner.org_id ?? "", ownerId: owner.id, name: owner.name, role: owner.role }));
}

/** Organizations this person belongs to without being able to run them here. */
export function memberOrgNames(me: Me): string[] {
  return me.owners
    .filter((owner) => owner.kind === "org" && owner.role !== "org_owner" && owner.role !== "org_admin")
    .map((owner) => owner.name);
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
          onChange={(id) => navigate(`/${id}/teams`)}
          size="sm"
          className="w-56"
        />
      ) : org ? (
        <span className="text-ui text-muted-foreground">{org.name}</span>
      ) : null}
      {onNewOrganization ? (
        <Button variant="ghost" size="sm" onClick={onNewOrganization}>
          New organization
        </Button>
      ) : null}
      <span className="ml-auto truncate text-meta text-muted-foreground">{email}</span>
      <Button variant="ghost" size="sm" onClick={onSignOut}>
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

  const orgs = useMemo(() => (me ? adminOrgs(me) : []), [me]);
  const [, orgId = "", slug = ""] = path.split("/");
  const org = orgs.find((item) => item.id === orgId);
  const screen = SCREENS.find((item) => item.slug === slug);

  useEffect(() => {
    const first = orgs[0];
    if (!first || (org && screen)) return;
    navigate(`/${(org ?? first).id}/${screen?.slug ?? "teams"}`, true);
  }, [orgs, org, screen]);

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
          {SCREENS.map((item) => {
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
