import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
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
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { Api, PersonRow, Role, Team, TelemetryLevel } from "../api";
import type { ScreenProps } from "../Console";
import { runsOrg } from "../roles";
import { navigate } from "../router";
import { levelName, TELEMETRY_LEVELS } from "../telemetry";
import { AppLink, ConfirmDialog, Notice, ROLE_LABELS, wordsFor } from "../ui";
import { DeleteTeamDialog, membersOf, TeamForm } from "./TeamParts";

type TeamRole = "team_admin" | "member";

const TEAM_ROLES: { value: TeamRole; label: string }[] = [
  { value: "member", label: "Member" },
  { value: "team_admin", label: "Team admin" },
];

export const DIRECTORY_TEAM_NOTE = "Your identity provider manages this team and who is in it. Change it there.";

const nameOf = (person: PersonRow) => person.name || person.email || person.person_id;

/** Names joined for a sentence: "Ada", "Ada and Dee", "Ada, Bo and Dee". */
function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * Pick people from the organization to put in the team, all with one role.
 * One request per person, in order; a refusal stops there and keeps the rest
 * picked, so trying again sends only who is left.
 */
function AddPeopleDialog({
  api,
  orgId,
  team,
  candidates,
  onClose,
}: {
  api: Api;
  orgId: string;
  team: Team;
  candidates: PersonRow[];
  onClose: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [role, setRole] = useState<TeamRole>("member");
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<string[]>([]);
  const [failure, setFailure] = useState<{ name: string; error: unknown } | null>(null);
  const addedIds = new Set(added);
  const left = candidates.filter((person) => !addedIds.has(person.person_id));
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? left.filter((person) => `${person.name ?? ""} ${person.email ?? ""}`.toLowerCase().includes(needle))
    : left;

  const toggle = (personId: string, on: boolean) =>
    setPicked((current) => (on ? [...current, personId] : current.filter((id) => id !== personId)));

  const submit = async () => {
    if (busy || picked.length === 0) return;
    setBusy(true);
    setFailure(null);
    const remaining = [...picked];
    while (remaining.length > 0) {
      const personId = remaining[0] ?? "";
      const person = candidates.find((item) => item.person_id === personId);
      try {
        await api.addTeamMember(orgId, team.id, personId, role);
      } catch (error) {
        setFailure({ name: person ? nameOf(person) : personId, error });
        setPicked(remaining);
        setBusy(false);
        return;
      }
      remaining.shift();
      setAdded((current) => [...current, personId]);
    }
    onClose();
  };

  const addedNames = candidates.filter((person) => addedIds.has(person.person_id)).map(nameOf);
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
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
            <DialogTitle>Add people to {team.name}</DialogTitle>
            <DialogDescription>People already in the organization. To add someone new, invite them from People.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {candidates.length === 0 ? (
              <p className="text-ui text-muted-foreground">Everyone in the organization is already in this team.</p>
            ) : (
              <>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="add-people-filter">Find people</Label>
                  <Input
                    id="add-people-filter"
                    type="search"
                    autoComplete="off"
                    placeholder="Name or email"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    autoFocus
                  />
                </div>
                <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto" aria-label="People to add">
                  {shown.map((person) => {
                    const id = `add-${person.person_id}`;
                    return (
                      <li key={person.person_id} className="flex items-center gap-3 rounded-control px-2 py-1.5 hover:bg-accent">
                        <Checkbox
                          id={id}
                          checked={picked.includes(person.person_id)}
                          disabled={busy}
                          onCheckedChange={(on) => toggle(person.person_id, on === true)}
                        />
                        <label htmlFor={id} className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-ui">{nameOf(person)}</span>
                          {person.email && person.email !== nameOf(person) ? (
                            <span className="truncate text-meta text-muted-foreground">{person.email}</span>
                          ) : null}
                        </label>
                      </li>
                    );
                  })}
                  {shown.length === 0 ? <li className="px-2 text-ui text-muted-foreground">Nobody matches.</li> : null}
                </ul>
                <div className="flex flex-col gap-2">
                  <Label>Role in the team</Label>
                  <SelectField
                    label="Role in the team"
                    value={role}
                    onChange={(next) => setRole(next as TeamRole)}
                    options={TEAM_ROLES}
                  />
                </div>
              </>
            )}
            {addedNames.length > 0 ? <Notice tone="success" error={`Added ${listNames(addedNames)}.`} /> : null}
            {failure ? <Notice error={`${failure.name} was not added. ${wordsFor(failure.error)}`} /> : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {added.length > 0 ? "Done" : "Cancel"}
            </Button>
            {candidates.length > 0 ? (
              <Button type="submit" disabled={busy || picked.length === 0} className={pendingClass(busy) || undefined}>
                {picked.length === 1 ? "Add 1 person" : `Add ${picked.length} people`}
              </Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

type Dialogs = { kind: "rename" } | { kind: "delete" } | { kind: "add" } | { kind: "remove"; person: PersonRow } | null;

/** One team: where it sits, its sharing rule, and who is in it. */
export function TeamScreen({ api, org, teamId }: ScreenProps & { teamId: string }) {
  const [teams, setTeams] = useState<Team[] | null>(null);
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ key: string; error: unknown } | null>(null);
  const [approval, setApproval] = useState<boolean | null>(null);
  // The organization's own telemetry level, which a team may only lower.
  const [orgLevel, setOrgLevel] = useState<TelemetryLevel | null>(null);

  const load = useCallback(async () => {
    try {
      const [nextTeams, nextPeople] = await Promise.all([api.teams(org.id), api.people(org.id)]);
      setTeams(nextTeams);
      setPeople(nextPeople);
      setApproval(null);
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, [api, org.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const admin = runsOrg(org);
  useEffect(() => {
    if (!admin) return;
    let live = true;
    // Without it the ceiling control stays hidden; the rest of the page still works.
    api.policy(org.id).then(
      (policy) => live && setOrgLevel(policy.telemetry_level),
      () => live && setOrgLevel(null),
    );
    return () => {
      live = false;
    };
  }, [api, org.id, admin]);

  const team = teams?.find((item) => item.id === teamId) ?? null;
  const parent = team ? teams?.find((item) => item.id === team.parent_owner_id) : undefined;
  const inside = team ? (teams ?? []).filter((item) => item.parent_owner_id === team.id) : [];
  const members = useMemo(() => membersOf(people, teamId), [people, teamId]);
  const candidates = useMemo(
    () => [...people.filter((person) => !members.includes(person))].sort((a, b) => nameOf(a).localeCompare(nameOf(b))),
    [people, members],
  );
  const listHref = `/${org.id}/teams`;
  const back = (
    <AppLink href={listHref} className="text-ui text-muted-foreground">
      ← Teams
    </AppLink>
  );

  if (teams === null) {
    return (
      <section aria-label="Team">
        <div className="mb-4">{back}</div>
        <Notice error={error} />
        {error ? null : (
          <SkeletonRegion label="Team">
            <SkeletonRows rows={4} />
          </SkeletonRegion>
        )}
      </section>
    );
  }
  if (!team) {
    return (
      <section aria-labelledby="team-gone">
        <div className="mb-4">{back}</div>
        <p id="team-gone" className="text-ui text-muted-foreground">
          This team is not here any more. It may have been deleted.
        </p>
      </section>
    );
  }

  // The directory owns who is in a team it made; a member only reads.
  const editable = admin && !team.directory_managed;
  const shareApproval = approval ?? team.share_requires_approval;
  const close = () => {
    setDialog(null);
    setRowError(null);
  };

  const setShareApproval = async (next: boolean) => {
    if (busy) return;
    setBusy("approval");
    setRowError(null);
    setApproval(next);
    try {
      const saved = await api.setShareApproval(org.id, team.id, next);
      setTeams((current) => current?.map((item) => (item.id === saved.id ? { ...item, ...saved } : item)) ?? null);
      setApproval(null);
    } catch (failure) {
      setApproval(null);
      setRowError({ key: "approval", error: failure });
    } finally {
      setBusy(null);
    }
  };

  const setCeiling = async (value: string) => {
    if (busy) return;
    const level = value === "follow" ? null : (Number(value) as TelemetryLevel);
    if (level === team.telemetry_level) return;
    setBusy("telemetry");
    setRowError(null);
    try {
      const saved = await api.setTeamTelemetryLevel(org.id, team.id, level);
      setTeams((current) => current?.map((item) => (item.id === saved.id ? { ...item, ...saved } : item)) ?? null);
    } catch (failure) {
      setRowError({ key: "telemetry", error: failure });
    } finally {
      setBusy(null);
    }
  };

  const changeRole = async (person: PersonRow, role: Role) => {
    const current = person.teams.find((item) => item.owner_id === team.id);
    if (!current || current.role === role || busy) return;
    setBusy(person.person_id);
    setRowError(null);
    try {
      await api.changeRole(team.id, person.person_id, role);
      setPeople((rows) =>
        rows.map((row) =>
          row.person_id === person.person_id
            ? { ...row, teams: row.teams.map((item) => (item.owner_id === team.id ? { ...item, role } : item)) }
            : row,
        ),
      );
    } catch (failure) {
      setRowError({ key: person.person_id, error: failure });
    } finally {
      setBusy(null);
    }
  };

  const removing = dialog?.kind === "remove" ? dialog.person : null;

  return (
    <section aria-labelledby="team-title">
      <div className="mb-4">{back}</div>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl flex-1 basis-64">
          <div className="flex flex-wrap items-center gap-2">
            <h1 id="team-title" className="text-title font-semibold">
              {team.name}
            </h1>
            {team.directory_managed ? <Badge variant="outline">From your directory</Badge> : null}
          </div>
          <p className="mt-1 text-ui text-muted-foreground">
            {parent ? `Inside ${parent.name}` : `In ${org.name}`}. {members.length === 1 ? "1 member" : `${members.length} members`}.
          </p>
          {admin && team.directory_managed ? <p className="mt-1 text-ui text-muted-foreground">{DIRECTORY_TEAM_NOTE}</p> : null}
        </div>
        {editable ? (
          <div className="flex shrink-0 gap-2">
            <Button variant="outline" onClick={() => setDialog({ kind: "rename" })}>
              Rename
            </Button>
            <Button variant="destructive-ghost" onClick={() => setDialog({ kind: "delete" })}>
              Delete
            </Button>
          </div>
        ) : null}
      </div>
      <Notice error={error} />

      <div className="mb-6 rounded-card border border-border px-4 py-3">
        <div className={cn("flex items-start gap-3", pendingClass(busy === "approval"))}>
          <div className="min-w-0 flex-1">
            <p id="approval-label" className="text-ui font-medium">
              Ask a team admin before sharing
            </p>
            <p className="text-meta text-muted-foreground">
              A rule someone shares with this team waits until one of its team admins approves it.
            </p>
          </div>
          {admin ? (
            <Switch
              checked={shareApproval}
              disabled={!editable || busy !== null}
              aria-labelledby="approval-label"
              onCheckedChange={(next) => void setShareApproval(next)}
            />
          ) : (
            <span className="text-ui text-muted-foreground">{shareApproval ? "On" : "Off"}</span>
          )}
        </div>
        {rowError?.key === "approval" ? (
          <div className="mt-2">
            <Notice error={rowError.error} />
          </div>
        ) : null}
      </div>

      {admin && orgLevel !== null ? (
        <div className="mb-6 rounded-card border border-border px-4 py-3">
          <div className={cn("flex flex-wrap items-start gap-3", pendingClass(busy === "telemetry"))}>
            <div className="min-w-0 flex-1 basis-64">
              <p className="text-ui font-medium">Most this team records</p>
              <p className="text-meta text-muted-foreground">
                Agent telemetry for its members, and for the teams inside it, never goes above this. The organization
                records {levelName(orgLevel)}.
              </p>
            </div>
            <SelectField
              label="Most this team records"
              className="w-56"
              value={team.telemetry_level === null ? "follow" : String(team.telemetry_level)}
              disabled={busy !== null}
              onChange={(value) => void setCeiling(value)}
              options={[
                { value: "follow", label: "Follow the organization" },
                ...TELEMETRY_LEVELS.filter(
                  (item) => item.level <= orgLevel || item.level === team.telemetry_level,
                ).map((item) => ({ value: String(item.level), label: item.name, disabled: item.level > orgLevel })),
              ]}
            />
          </div>
          {rowError?.key === "telemetry" ? (
            <div className="mt-2">
              <Notice error={rowError.error} />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-ui font-semibold">Members</h2>
        {editable ? (
          <Button onClick={() => setDialog({ kind: "add" })}>
            Add people
          </Button>
        ) : null}
      </div>
      {members.length === 0 ? (
        <p className="text-ui text-muted-foreground">Nobody is in this team yet.</p>
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border" aria-label="Members">
          {members.map((person) => {
            const label = nameOf(person);
            const membership = person.teams.find((item) => item.owner_id === team.id);
            const locked = !editable || membership?.directory_managed === true;
            return (
              <li key={person.person_id} className="flex flex-wrap items-start gap-3 px-4 py-3">
                <div className="min-w-0 flex-1 basis-64">
                  <span className="text-ui font-medium">{label}</span>
                  {person.email && person.email !== label ? <p className="text-meta text-muted-foreground">{person.email}</p> : null}
                  {rowError?.key === person.person_id ? <Notice error={rowError.error} /> : null}
                </div>
                <div className={cn("flex items-center gap-2", pendingClass(busy === person.person_id))}>
                  {locked ? (
                    <span className="text-ui text-muted-foreground">{ROLE_LABELS[membership?.role ?? "member"]}</span>
                  ) : (
                    <>
                      <SelectField
                        label={`Team role for ${label}`}
                        value={membership?.role ?? "member"}
                        onChange={(next) => void changeRole(person, next as Role)}
                        options={TEAM_ROLES}
                      />
                      <Button variant="destructive-ghost" onClick={() => setDialog({ kind: "remove", person })}>
                        Remove
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {inside.length > 0 ? (
        <>
          <h2 className="mt-6 mb-3 text-ui font-semibold">Teams inside</h2>
          <ul className="divide-y divide-border rounded-card border border-border" aria-label="Teams inside">
            {inside.map((child) => (
              <li key={child.id} className="px-4 py-3">
                <AppLink href={`/${org.id}/teams/${child.id}`} className="text-ui font-medium">
                  {child.name}
                </AppLink>
                <p className="text-meta text-muted-foreground">
                  {membersOf(people, child.id).length === 1 ? "1 member" : `${membersOf(people, child.id).length} members`}
                </p>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {dialog?.kind === "rename" ? (
        <TeamForm
          editing={{ kind: "rename", team }}
          tops={[]}
          onClose={close}
          onSave={async (name) => {
            const renamed = await api.renameTeam(org.id, team.id, name);
            setTeams((current) => current?.map((item) => (item.id === renamed.id ? { ...item, ...renamed } : item)) ?? null);
            close();
          }}
        />
      ) : null}
      {dialog?.kind === "add" ? (
        <AddPeopleDialog
          api={api}
          orgId={org.id}
          team={team}
          candidates={candidates}
          onClose={() => {
            close();
            void load();
          }}
        />
      ) : null}
      <DeleteTeamDialog
        api={api}
        orgId={org.id}
        team={dialog?.kind === "delete" ? team : null}
        teams={teams}
        people={people}
        onClose={close}
        onDeleted={() => navigate(listHref)}
      />
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing ? nameOf(removing) : "this person"} from ${team.name}?`}
        description="They stay in the organization. Their devices drop this team's rules at the next sync."
        confirmLabel="Remove"
        destructive
        busy={busy !== null}
        error={removing && rowError?.key === removing.person_id ? rowError.error : null}
        onClose={close}
        onConfirm={async () => {
          if (!removing || busy) return;
          setBusy(removing.person_id);
          setRowError(null);
          try {
            await api.removeMember(team.id, removing.person_id);
            setPeople((rows) =>
              rows.map((row) =>
                row.person_id === removing.person_id ? { ...row, teams: row.teams.filter((item) => item.owner_id !== team.id) } : row,
              ),
            );
            setDialog(null);
          } catch (failure) {
            setRowError({ key: removing.person_id, error: failure });
          } finally {
            setBusy(null);
          }
        }}
      />
    </section>
  );
}
