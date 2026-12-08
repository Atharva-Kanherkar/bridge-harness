import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { PersonRow, Team } from "../api";
import type { ScreenProps } from "../Console";
import { ConfirmDialog, Heading, Notice } from "../ui";

type Editing = { kind: "create" } | { kind: "rename"; team: Team } | { kind: "delete"; team: Team } | null;

const NO_PARENT = "";

/** Top-level teams in creation order, each followed by its child teams. */
export function teamTree(teams: Team[], orgOwnerId: string): { team: Team; depth: 0 | 1 }[] {
  const tops = teams.filter((team) => team.parent_owner_id === orgOwnerId);
  return tops.flatMap((top) => [
    { team: top, depth: 0 as const },
    ...teams.filter((team) => team.parent_owner_id === top.id).map((team) => ({ team, depth: 1 as const })),
  ]);
}

function TeamForm({
  editing,
  tops,
  onClose,
  onSave,
}: {
  editing: { kind: "create" } | { kind: "rename"; team: Team };
  tops: Team[];
  onClose: () => void;
  onSave: (name: string, parent: string | null) => Promise<void>;
}) {
  const [name, setName] = useState(editing.kind === "rename" ? editing.team.name : "");
  const [parent, setParent] = useState(NO_PARENT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(name.trim(), parent || null);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        {/* A flex column, as the popup is, so the panel's scroll area sizes to its content. */}
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{editing.kind === "create" ? "New team" : "Rename team"}</DialogTitle>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="team-name">Name</Label>
              <Input id="team-name" value={name} maxLength={200} onChange={(event) => setName(event.target.value)} autoFocus />
            </div>
            {editing.kind === "create" ? (
              <div className="flex flex-col gap-2">
                <Label>Inside</Label>
                <SelectField
                  label="Parent team"
                  value={parent}
                  onChange={setParent}
                  options={[
                    { value: NO_PARENT, label: "The organization" },
                    ...tops.map((team) => ({ value: team.id, label: team.name })),
                  ]}
                />
              </div>
            ) : null}
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !name.trim()} className={pendingClass(busy) || undefined}>
              {editing.kind === "create" ? "Create team" : "Rename"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function TeamsScreen({ api, org }: ScreenProps) {
  const [teams, setTeams] = useState<Team[] | null>(null);
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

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
  const membersOf = (teamId: string) => people.filter((person) => person.teams.some((team) => team.owner_id === teamId)).length;

  const close = () => {
    setEditing(null);
    setActionError(null);
    setBusy(false);
  };

  const deleting = editing?.kind === "delete" ? editing.team : null;
  const children = deleting ? (teams ?? []).filter((team) => team.parent_owner_id === deleting.id) : [];
  // The cascade ends the memberships of the team and of each child team.
  const memberCount = deleting ? [deleting.id, ...children.map((team) => team.id)].reduce((sum, id) => sum + membersOf(id), 0) : 0;
  const cascade = children.length > 0 || memberCount > 0;

  return (
    <section aria-labelledby="teams-title">
      <Heading
        id="teams-title"
        title="Teams"
        description="Teams group people and the rules they share. A team can hold teams one level deep."
        action={<Button onClick={() => setEditing({ kind: "create" })}>New team</Button>}
      />
      <Notice error={error} />
      {teams === null && !error ? (
        <SkeletonRegion label="Teams">
          <SkeletonRows rows={4} />
        </SkeletonRegion>
      ) : teams && tree.length === 0 ? (
        <p className="text-ui text-muted-foreground">No teams yet. Create one to share rules with a group.</p>
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border" aria-label="Teams">
          {tree.map(({ team, depth }) => (
            <li key={team.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className={depth === 1 ? "min-w-0 flex-1 pl-6" : "min-w-0 flex-1"}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ui font-medium">{team.name}</span>
                  {team.directory_managed ? <Badge variant="outline">From your directory</Badge> : null}
                </div>
                <p className="text-meta text-muted-foreground">
                  {membersOf(team.id) === 1 ? "1 member" : `${membersOf(team.id)} members`}
                  {team.directory_managed ? ". Your identity provider manages this team; change it there." : ""}
                </p>
              </div>
              {team.directory_managed ? null : (
                <div className="flex gap-1">
                  <Button variant="quiet" size="sm" onClick={() => setEditing({ kind: "rename", team })}>
                    Rename
                  </Button>
                  <Button variant="destructive-quiet" size="sm" onClick={() => setEditing({ kind: "delete", team })}>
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
      <ConfirmDialog
        open={deleting !== null}
        title={deleting ? `Delete ${deleting.name}?` : "Delete team?"}
        description={
          cascade
            ? `This also removes ${children.length === 1 ? "1 child team" : `${children.length} child teams`} and ${
                memberCount === 1 ? "1 membership" : `${memberCount} memberships`
              }, and deletes the rules shared with them. It cannot be undone.`
            : "The team is empty. It cannot be undone."
        }
        confirmLabel="Delete team"
        destructive
        busy={busy}
        error={actionError}
        onClose={close}
        onConfirm={async () => {
          if (!deleting || busy) return;
          setBusy(true);
          setActionError(null);
          try {
            await api.deleteTeam(org.id, deleting.id, cascade);
            close();
            await load();
          } catch (failure) {
            setActionError(failure);
            setBusy(false);
          }
        }}
      />
    </section>
  );
}
