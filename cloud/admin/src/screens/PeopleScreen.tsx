import { useCallback, useEffect, useState } from "react";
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
import { cn } from "@/lib/utils";
import type { Api, InviteInput, PersonRow, Role, Team } from "../api";
import type { ScreenProps } from "../Console";
import { ConfirmDialog, Heading, Notice, ROLE_LABELS } from "../ui";

const ORG_ROLES: Role[] = ["org_owner", "org_admin", "member"];
const NO_TEAM = "";

export const DIRECTORY_NOTE = "Your company's directory manages this person. Change their role in your identity provider.";
export const MANAGED_NOTE = "Your company's sign-in manages this person. Remove them in your identity provider.";

function InviteDialog({ api, orgId, teams, onClose, onSent }: {
  api: Api;
  orgId: string;
  teams: Team[];
  onClose: () => void;
  onSent: (email: string) => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InviteInput["role"]>("member");
  const [team, setTeam] = useState(NO_TEAM);
  const [teamRole, setTeamRole] = useState<"team_admin" | "member">("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const open = teams.filter((item) => !item.directory_managed);
  const submit = async () => {
    if (!email.trim() || busy) return;
    setBusy(true);
    setError(null);
    const input: InviteInput = { email: email.trim(), role };
    if (team) {
      input.team_owner_id = team;
      input.team_role = teamRole;
    }
    try {
      const sent = await api.invite(orgId, input);
      onSent(sent.email);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };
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
            <DialogTitle>Invite someone</DialogTitle>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="invite-email">Email</Label>
              <Input
                id="invite-email"
                type="email"
                autoComplete="off"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoFocus
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label>Role in the organization</Label>
              <SelectField
                label="Role in the organization"
                value={role}
                onChange={(next) => setRole(next as InviteInput["role"])}
                options={[
                  { value: "member", label: "Member" },
                  { value: "org_admin", label: "Admin" },
                ]}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label>Team</Label>
              <SelectField
                label="Team"
                value={team}
                onChange={setTeam}
                options={[{ value: NO_TEAM, label: "No team" }, ...open.map((item) => ({ value: item.id, label: item.name }))]}
              />
            </div>
            {team ? (
              <div className="flex flex-col gap-2">
                <Label>Role in the team</Label>
                <SelectField
                  label="Role in the team"
                  value={teamRole}
                  onChange={(next) => setTeamRole(next as "team_admin" | "member")}
                  options={[
                    { value: "member", label: "Member" },
                    { value: "team_admin", label: "Team admin" },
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
            <Button type="submit" disabled={busy || !email.trim()} className={pendingClass(busy) || undefined}>
              Send invitation
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function PeopleScreen({ api, org, selfId }: ScreenProps) {
  const [people, setPeople] = useState<PersonRow[] | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<PersonRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ person: string; error: unknown } | null>(null);

  const load = useCallback(async () => {
    try {
      const [nextPeople, nextTeams] = await Promise.all([api.people(org.id), api.teams(org.id)]);
      setPeople(nextPeople);
      setTeams(nextTeams);
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, [api, org.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const roleChoices = org.role === "org_owner" ? ORG_ROLES : ORG_ROLES.filter((role) => role !== "org_owner");

  const changeRole = async (person: PersonRow, role: Role) => {
    if (role === person.role || busy) return;
    setBusy(person.person_id);
    setRowError(null);
    try {
      await api.changeRole(org.ownerId, person.person_id, role);
      setPeople((current) => current?.map((row) => (row.person_id === person.person_id ? { ...row, role } : row)) ?? null);
    } catch (failure) {
      setRowError({ person: person.person_id, error: failure });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="people-title">
      <Heading
        id="people-title"
        title="People"
        description="Everyone in the organization, their role, and the teams they are in."
        action={<Button onClick={() => setInviting(true)}>Invite</Button>}
      />
      <div className="mb-4 flex flex-col gap-2">
        <Notice error={error} />
        <Notice error={notice} tone="success" />
      </div>
      {people === null && !error ? (
        <SkeletonRegion label="People">
          <SkeletonRows rows={5} />
        </SkeletonRegion>
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border" aria-label="People">
          {(people ?? []).map((person) => {
            const label = person.name || person.email || person.person_id;
            const self = person.person_id === selfId;
            // Only an owner grants, changes or removes an owner (the API answers 403 otherwise).
            const ownerOnly = person.role === "org_owner" && org.role !== "org_owner";
            const roleLocked = self || person.directory_managed || ownerOnly;
            const removable = !self && !person.directory_managed && !person.managed && !ownerOnly;
            return (
              <li key={person.person_id} className="flex flex-wrap items-start gap-3 px-4 py-3">
                <div className="min-w-0 flex-1 basis-64">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-ui font-medium">{label}</span>
                    {person.directory_managed ? <Badge variant="outline">From your directory</Badge> : null}
                  </div>
                  {person.email && person.email !== label ? (
                    <p className="text-meta text-muted-foreground">{person.email}</p>
                  ) : null}
                  <p className="text-meta text-muted-foreground">
                    {person.teams.length
                      ? person.teams.map((team) => `${team.name} (${ROLE_LABELS[team.role] ?? team.role})`).join(", ")
                      : "No team"}
                  </p>
                  {person.directory_managed ? (
                    <p className="text-meta text-muted-foreground">{DIRECTORY_NOTE}</p>
                  ) : person.managed && !self ? (
                    <p className="text-meta text-muted-foreground">{MANAGED_NOTE}</p>
                  ) : null}
                  {rowError?.person === person.person_id ? <Notice error={rowError.error} /> : null}
                </div>
                <div className={cn("flex items-center gap-2", pendingClass(busy === person.person_id))}>
                  {roleLocked ? (
                    <span className="text-ui text-muted-foreground">{ROLE_LABELS[person.role] ?? person.role}</span>
                  ) : (
                    <SelectField
                      label={`Role for ${label}`}
                      value={person.role}
                      onChange={(next) => void changeRole(person, next as Role)}
                      options={roleChoices.map((role) => ({ value: role, label: ROLE_LABELS[role] ?? role }))}
                      size="sm"
                    />
                  )}
                  {removable ? (
                    <Button variant="destructive-quiet" size="sm" onClick={() => setRemoving(person)}>
                      Remove
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {inviting ? (
        <InviteDialog
          api={api}
          orgId={org.id}
          teams={teams}
          onClose={() => setInviting(false)}
          onSent={(email) => {
            setInviting(false);
            setNotice(`Invitation sent to ${email}. They join when they accept it.`);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.name || removing?.email || "this person"}?`}
        description="They leave the organization and its teams, and their devices drop its rules at the next sync. Their own rules stay theirs."
        confirmLabel="Remove"
        destructive
        busy={busy !== null}
        error={rowError && removing && rowError.person === removing.person_id ? rowError.error : null}
        onClose={() => {
          setRemoving(null);
          setRowError(null);
        }}
        onConfirm={async () => {
          if (!removing || busy) return;
          setBusy(removing.person_id);
          setRowError(null);
          try {
            await api.removeMember(org.ownerId, removing.person_id);
            setRemoving(null);
            await load();
          } catch (failure) {
            setRowError({ person: removing.person_id, error: failure });
          } finally {
            setBusy(null);
          }
        }}
      />
    </section>
  );
}
