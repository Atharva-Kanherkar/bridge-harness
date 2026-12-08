import { useState } from "react";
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
import { pendingClass } from "@/components/ui/skeleton";
import type { Api, PersonRow, Team } from "../api";
import { ConfirmDialog, Notice } from "../ui";

/** What the team list and a team's own page share. */

const NO_PARENT = "";

/** People in a team, by its membership in their rows. */
export function membersOf(people: PersonRow[], teamId: string): PersonRow[] {
  return people.filter((person) => person.teams.some((team) => team.owner_id === teamId));
}

/**
 * Asks before deleting a team. A team with child teams or members goes with
 * them (cascade); an empty one is just deleted.
 */
export function DeleteTeamDialog({
  api,
  orgId,
  team,
  teams,
  people,
  onClose,
  onDeleted,
}: {
  api: Api;
  orgId: string;
  team: Team | null;
  teams: Team[];
  people: PersonRow[];
  onClose: () => void;
  onDeleted: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const children = team ? teams.filter((item) => item.parent_owner_id === team.id) : [];
  // The cascade ends the memberships of the team and of each child team.
  const memberCount = team ? [team.id, ...children.map((item) => item.id)].reduce((sum, id) => sum + membersOf(people, id).length, 0) : 0;
  const cascade = children.length > 0 || memberCount > 0;
  const close = () => {
    setBusy(false);
    setError(null);
    onClose();
  };
  return (
    <ConfirmDialog
      open={team !== null}
      title={team ? `Delete ${team.name}?` : "Delete team?"}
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
      error={error}
      onClose={close}
      onConfirm={async () => {
        if (!team || busy) return;
        setBusy(true);
        setError(null);
        try {
          await api.deleteTeam(orgId, team.id, cascade);
        } catch (failure) {
          setError(failure);
          setBusy(false);
          return;
        }
        setBusy(false);
        await onDeleted();
      }}
    />
  );
}

export function TeamForm({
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
