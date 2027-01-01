import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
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
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Api, Invitation, InviteInput, PersonRow, Role, Team } from "../api";
import type { ScreenProps } from "../Console";
import { runsOrg, runsUsage } from "../roles";
import { AppLink, ConfirmDialog, Heading, Notice, ROLE_LABELS } from "../ui";

const ORG_ROLES: Role[] = ["org_owner", "org_admin", "member"];
const NO_TEAM = "";

export const DIRECTORY_NOTE = "Your company's directory manages this person. Change their role in your identity provider.";
export const MANAGED_NOTE = "Your company's sign-in manages this person. Remove them in your identity provider.";

const matches = (needle: string, ...fields: (string | null | undefined)[]) =>
  fields.some((field) => field?.toLowerCase().includes(needle));

function matchSummary(found: number, total: number, invitations: number, query: string): string {
  if (found === 0 && invitations === 0) return `Nobody matches “${query}”.`;
  const people = `${found.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} people`;
  if (invitations === 0) return people;
  return `${people}, ${invitations} pending ${invitations === 1 ? "invitation" : "invitations"}`;
}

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

/** What an invitation gives: the organization role, and the team when there is one. */
function invitationTerms(invitation: Invitation): string {
  const role = ROLE_LABELS[invitation.role] ?? invitation.role;
  const team = invitation.team_name ? `, ${invitation.team_name} (${ROLE_LABELS[invitation.team_role ?? "member"]})` : "";
  return `${role}${team}. Sent ${invitation.created_at.slice(0, 10)}`;
}

function PendingInvitations({
  api,
  orgId,
  invitations,
  onChanged,
}: {
  api: Api;
  orgId: string;
  invitations: Invitation[];
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<{ id: string; error: unknown; tone: "error" | "success" } | null>(null);
  const [cancelling, setCancelling] = useState<Invitation | null>(null);
  if (invitations.length === 0) return null;

  const resend = async (invitation: Invitation) => {
    if (busy) return;
    setBusy(invitation.id);
    setRowNotice(null);
    try {
      await api.resendInvitation(orgId, invitation.id);
      // An expired invitation comes back as a new one, so the list is read again.
      await onChanged();
      setRowNotice({ id: invitation.id, error: `Sent again to ${invitation.email}.`, tone: "success" });
    } catch (failure) {
      setRowNotice({ id: invitation.id, error: failure, tone: "error" });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="pending-title" className="mt-6">
      <h2 id="pending-title" className="mb-3 text-ui font-semibold">
        Pending invitations
      </h2>
      {rowNotice && !invitations.some((item) => item.id === rowNotice.id) ? (
        <div className="mb-3">
          <Notice error={rowNotice.error} tone={rowNotice.tone} />
        </div>
      ) : null}
      <ul className="divide-y divide-border rounded-card border border-border" aria-label="Pending invitations">
        {invitations.map((invitation) => (
          <li key={invitation.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1 basis-64">
              <span className="text-ui font-medium">{invitation.email}</span>
              <p className="text-meta text-muted-foreground">{invitationTerms(invitation)}</p>
              {rowNotice?.id === invitation.id ? <Notice error={rowNotice.error} tone={rowNotice.tone} /> : null}
            </div>
            <div className={cn("flex items-center gap-1", pendingClass(busy === invitation.id))}>
              <Button variant="ghost" disabled={busy !== null} onClick={() => void resend(invitation)}>
                Resend
              </Button>
              <Button variant="destructive-ghost" disabled={busy !== null} onClick={() => setCancelling(invitation)}>
                Cancel
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={cancelling !== null}
        title={`Cancel the invitation to ${cancelling?.email ?? "them"}?`}
        description="The link in their email stops working. You can invite them again later."
        confirmLabel="Cancel invitation"
        destructive
        busy={busy !== null}
        error={cancelling && rowNotice?.id === cancelling.id && rowNotice.tone === "error" ? rowNotice.error : null}
        onClose={() => {
          setCancelling(null);
          setRowNotice(null);
        }}
        onConfirm={async () => {
          if (!cancelling || busy) return;
          setBusy(cancelling.id);
          setRowNotice(null);
          try {
            await api.cancelInvitation(orgId, cancelling.id);
            setCancelling(null);
            await onChanged();
          } catch (failure) {
            setRowNotice({ id: cancelling.id, error: failure, tone: "error" });
          } finally {
            setBusy(null);
          }
        }}
      />
    </section>
  );
}

/** Who else manages this person. What that means for a change is on hover, and read out in full. */
function ManagedBadge({ note, children }: { note: string; children: string }) {
  return (
    <Tip label={note}>
      <span className="inline-flex">
        <Badge variant="outline">{children}</Badge>
        <span className="sr-only">. {note}</span>
      </span>
    </Tip>
  );
}

/** The member rows, apart from the search box so a keystroke does not redraw a thousand of them. */
const MemberRows = memo(function MemberRows({
  people,
  org,
  selfId,
  busy,
  rowError,
  onRole,
  onRemove,
}: {
  people: PersonRow[];
  org: ScreenProps["org"];
  selfId: string;
  busy: string | null;
  rowError: { person: string; error: unknown } | null;
  onRole: (person: PersonRow, role: Role) => Promise<void>;
  onRemove: (person: PersonRow) => void;
}) {
  const admin = runsOrg(org);
  const usage = runsUsage(org);
  const roleChoices = org.role === "org_owner" ? ORG_ROLES : ORG_ROLES.filter((role) => role !== "org_owner");
  return (
    <ul className="divide-y divide-border rounded-card border border-border" aria-label="People">
      {people.map((person) => {
        const label = person.name || person.email || person.person_id;
        const self = person.person_id === selfId;
        // Only an owner grants, changes or removes an owner (the API answers 403 otherwise).
        const ownerOnly = person.role === "org_owner" && org.role !== "org_owner";
        const roleLocked = !admin || self || person.directory_managed || ownerOnly;
        const removable = admin && !self && !person.directory_managed && !person.managed && !ownerOnly;
        return (
          <li key={person.person_id} className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
            <div className="min-w-0 flex-1 basis-64">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-ui font-medium">{label}</span>
                {person.directory_managed ? (
                  <ManagedBadge note={DIRECTORY_NOTE}>From your directory</ManagedBadge>
                ) : person.managed && !self ? (
                  <ManagedBadge note={MANAGED_NOTE}>Managed</ManagedBadge>
                ) : null}
              </div>
              <p className="flex flex-wrap gap-x-4 text-meta text-muted-foreground">
                {person.email && person.email !== label ? <span>{person.email}</span> : null}
                <span>
                  {person.teams.length
                    ? person.teams.map((team) => `${team.name} (${ROLE_LABELS[team.role] ?? team.role})`).join(", ")
                    : "No team"}
                </span>
              </p>
              {rowError?.person === person.person_id ? <Notice error={rowError.error} /> : null}
            </div>
            {usage ? (
              <AppLink href={`/${org.id}/people/${encodeURIComponent(person.person_id)}`} className="text-ui text-muted-foreground">
                Agent usage
              </AppLink>
            ) : null}
            <div className={cn("flex min-w-32 items-center justify-end gap-2", pendingClass(busy === person.person_id))}>
              {roleLocked ? (
                <span className="px-3 text-ui text-muted-foreground">{ROLE_LABELS[person.role] ?? person.role}</span>
              ) : (
                <SelectField
                  label={`Role for ${label}`}
                  value={person.role}
                  onChange={(next) => void onRole(person, next as Role)}
                  options={roleChoices.map((role) => ({ value: role, label: ROLE_LABELS[role] ?? role }))}
                />
              )}
              {removable ? (
                <Button variant="destructive-ghost" onClick={() => onRemove(person)}>
                  Remove
                </Button>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
});

export function PeopleScreen({ api, org, selfId }: ScreenProps) {
  const admin = runsOrg(org);
  const [people, setPeople] = useState<PersonRow[] | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<PersonRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ person: string; error: unknown } | null>(null);
  const [search, setSearch] = useState("");
  // Filtering a thousand rows waits behind the keystroke, so the box never lags.
  const needle = useDeferredValue(search.trim().toLowerCase());
  const shown = useMemo(
    () => (needle ? (people ?? []).filter((person) => matches(needle, person.name, person.email)) : (people ?? [])),
    [people, needle],
  );
  const shownInvitations = needle ? invitations.filter((invitation) => matches(needle, invitation.email)) : invitations;

  const load = useCallback(async () => {
    try {
      const [nextPeople, nextTeams, nextInvitations] = await Promise.all([
        api.people(org.id),
        api.teams(org.id),
        admin ? api.invitations(org.id) : [],
      ]);
      setPeople(nextPeople);
      setTeams(nextTeams);
      setInvitations(nextInvitations);
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, [api, org.id, admin]);

  useEffect(() => {
    void load();
  }, [load]);

  const changeRole = useCallback(async (person: PersonRow, role: Role) => {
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
  }, [api, busy, org.ownerId]);

  return (
    <section aria-labelledby="people-title">
      <Heading
        id="people-title"
        title="Members"
        description={`Everyone in the organization, their role, and the teams they are in.${runsUsage(org) ? " What they do with agents is under Usage." : ""}`}
        action={admin ? <Button onClick={() => setInviting(true)}>Invite</Button> : undefined}
      />
      <div className="mb-4 flex flex-col gap-2 empty:hidden">
        <Notice error={error} />
        <Notice error={notice} tone="success" />
      </div>
      {people ? (
        <div className="mb-4 flex max-w-sm flex-col gap-2" role="search" aria-label="Search members">
          <Label htmlFor="members-search" className="sr-only">Find people</Label>
          <Input
            id="members-search"
            type="search"
            autoComplete="off"
            placeholder="Find people by name or email"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setSearch("");
            }}
          />
          <p className="text-meta text-muted-foreground empty:hidden" aria-live="polite">
            {needle ? matchSummary(shown.length, people.length, shownInvitations.length, search.trim()) : null}
          </p>
        </div>
      ) : null}
      {people === null && !error ? (
        <SkeletonRegion label="People">
          <SkeletonRows rows={5} />
        </SkeletonRegion>
      ) : needle && shown.length === 0 ? null : (
        <MemberRows people={shown} org={org} selfId={selfId} busy={busy} rowError={rowError} onRole={changeRole} onRemove={setRemoving} />
      )}
      <PendingInvitations api={api} orgId={org.id} invitations={shownInvitations} onChanged={load} />
      {inviting ? (
        <InviteDialog
          api={api}
          orgId={org.id}
          teams={teams}
          onClose={() => setInviting(false)}
          onSent={(email) => {
            setInviting(false);
            setNotice(`Invitation sent to ${email}. They join when they accept it.`);
            void load();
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
