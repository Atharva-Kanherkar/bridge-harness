import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { PersonRow, Team } from "../api";
import type { ScreenProps } from "../Console";
import { runsOrg } from "../roles";
import { usePath } from "../router";
import { AppLink, Heading, Notice } from "../ui";
import { DeleteTeamDialog, membersOf, TeamForm } from "./TeamParts";
import { TeamScreen } from "./TeamScreen";

type Editing = { kind: "create" } | { kind: "rename"; team: Team } | { kind: "delete"; team: Team } | null;

/** Top-level teams in creation order, each followed by its child teams. */
export function teamTree(teams: Team[], orgOwnerId: string): { team: Team; depth: 0 | 1 }[] {
  const tops = teams.filter((team) => team.parent_owner_id === orgOwnerId);
  return tops.flatMap((top) => [
    { team: top, depth: 0 as const },
    ...teams.filter((team) => team.parent_owner_id === top.id).map((team) => ({ team, depth: 1 as const })),
  ]);
}

export function TeamsScreen(props: ScreenProps) {
  const teamId = usePath().split("/")[3];
  return teamId ? <TeamScreen key={teamId} {...props} teamId={teamId} /> : <TeamList {...props} />;
}

function TeamList({ api, org }: ScreenProps) {
  const admin = runsOrg(org);
  const [teams, setTeams] = useState<Team[] | null>(null);
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState<Editing>(null);

  const load = useCallback(async () => {
    try {
      const [nextTeams, nextPeople] = await Promise.all([api.teams(org.id), api.people(org.id)]);
      setTeams(nextTeams);
      setPeople(nextPeople);
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, [api, org.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const tree = useMemo(() => teamTree(teams ?? [], org.ownerId), [teams, org.ownerId]);
  // The API refuses a child team under a team the directory owns.
  const tops = tree.filter((row) => row.depth === 0 && !row.team.directory_managed).map((row) => row.team);
  const memberCount = (teamId: string) => membersOf(people, teamId).length;
  const close = () => setEditing(null);

  return (
    <section aria-labelledby="teams-title">
      <Heading
        id="teams-title"
        title="Teams"
        description="Teams group people and the rules they share. A team can hold teams one level deep."
        action={admin ? <Button onClick={() => setEditing({ kind: "create" })}>New team</Button> : undefined}
      />
      <Notice error={error} />
      {teams === null && !error ? (
        <SkeletonRegion label="Teams">
          <SkeletonRows rows={4} />
        </SkeletonRegion>
      ) : teams && tree.length === 0 ? (
        <p className="text-ui text-muted-foreground">No teams yet. {admin ? "Create one to share rules with a group." : "An org owner or admin can create one."}</p>
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border" aria-label="Teams">
          {tree.map(({ team, depth }) => (
            <li key={team.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className={depth === 1 ? "min-w-0 flex-1 pl-6" : "min-w-0 flex-1"}>
                <div className="flex flex-wrap items-center gap-2">
                  <AppLink href={`/${org.id}/teams/${team.id}`} className="text-ui font-medium">
                    {team.name}
                  </AppLink>
                  {team.directory_managed ? <Badge variant="outline">From your directory</Badge> : null}
                </div>
                <p className="text-meta text-muted-foreground">
                  {memberCount(team.id) === 1 ? "1 member" : `${memberCount(team.id)} members`}
                  {admin && team.directory_managed ? ". Your identity provider manages this team; change it there." : ""}
                </p>
              </div>
              {!admin || team.directory_managed ? null : (
                <div className="flex gap-1">
                  <Button variant="ghost" onClick={() => setEditing({ kind: "rename", team })}>
                    Rename
                  </Button>
                  <Button variant="destructive-ghost" onClick={() => setEditing({ kind: "delete", team })}>
                    Delete
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {editing?.kind === "create" || editing?.kind === "rename" ? (
        <TeamForm
          editing={editing}
          tops={tops}
          onClose={close}
          onSave={async (name, parent) => {
            if (editing.kind === "create") await api.createTeam(org.id, name, parent ?? org.ownerId);
            else await api.renameTeam(org.id, editing.team.id, name);
            close();
            await load();
          }}
        />
      ) : null}
      <DeleteTeamDialog
        api={api}
        orgId={org.id}
        team={editing?.kind === "delete" ? editing.team : null}
        teams={teams ?? []}
        people={people}
        onClose={close}
        onDeleted={async () => {
          close();
          await load();
        }}
      />
    </section>
  );
}
