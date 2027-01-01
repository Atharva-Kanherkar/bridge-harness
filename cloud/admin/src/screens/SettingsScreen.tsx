import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { pendingClass } from "@/components/ui/skeleton";
import type { ScreenProps } from "../Console";
import { ORG_NAME_MAX } from "../CreateOrganization";
import { runsOrg } from "../roles";
import { AppLink, ConfirmDialog, Heading, Notice } from "../ui";

/** The organization itself: its name, and leaving it. */
export function SettingsScreen({ api, org, reload }: ScreenProps) {
  const admin = runsOrg(org);
  const [name, setName] = useState(org.name);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [nameError, setNameError] = useState<unknown>(null);
  const [leaving, setLeaving] = useState(false);
  const [leaveBusy, setLeaveBusy] = useState(false);
  const [leaveError, setLeaveError] = useState<unknown>(null);

  const trimmed = name.trim();
  const changed = trimmed.length > 0 && trimmed.length <= ORG_NAME_MAX && trimmed !== org.name;

  const rename = async () => {
    if (!changed || saving) return;
    setSaving(true);
    setSaved(null);
    setNameError(null);
    let renamed: { name: string };
    try {
      renamed = await api.renameOrganization(org.id, trimmed);
    } catch (failure) {
      setNameError(failure);
      setSaving(false);
      return;
    }
    // The header and picker read the name from the person's organizations.
    await reload().catch((failure: unknown) => setNameError(failure));
    setName(renamed.name);
    setSaved(`Renamed to ${renamed.name}.`);
    setSaving(false);
  };

  return (
    <section aria-labelledby="settings-title" className="flex flex-col gap-6">
      <Heading id="settings-title" title="Settings" description={admin ? "The organization's name, and handing it over or leaving it." : "Your place in the organization."} />

      {admin ? (
        <form
          className="flex max-w-md flex-col gap-3 rounded-card border border-border p-4"
          aria-labelledby="org-name-title"
          onSubmit={(event) => {
            event.preventDefault();
            void rename();
          }}
        >
          <h2 id="org-name-title" className="text-ui font-semibold">
            Organization name
          </h2>
          <p className="text-meta text-muted-foreground">People see it in Bridge and in the emails that invite them.</p>
          <div className="flex flex-col gap-2">
            <Label htmlFor="settings-org-name">Name</Label>
            <Input
              id="settings-org-name"
              autoComplete="organization"
              maxLength={ORG_NAME_MAX}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setSaved(null);
              }}
            />
          </div>
          <Notice error={nameError} />
          <Notice tone="success" error={saved} />
          <div>
            <Button type="submit" disabled={!changed || saving} className={pendingClass(saving) || undefined}>
              Save
            </Button>
          </div>
        </form>
      ) : null}

      <div className="flex max-w-md flex-col gap-3 rounded-card border border-border p-4">
        <h2 className="text-ui font-semibold">{admin ? "Hand over or leave" : `Leave ${org.name}`}</h2>
        {admin ? (
          <p className="text-meta text-muted-foreground">
            To hand the organization over, make someone an Owner in{" "}
            <AppLink href={`/${org.id}/members`} className="underline">
              Members
            </AppLink>
            , then leave. An organization always keeps at least one owner.
          </p>
        ) : (
          <p className="text-meta text-muted-foreground">You also leave its teams, and their rules leave your devices at the next sync.</p>
        )}
        <div>
          <Button variant="destructive-ghost" onClick={() => setLeaving(true)}>
            Leave {org.name}
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={leaving}
        title={`Leave ${org.name}?`}
        description="You leave the organization and its teams, and this console closes it. An admin there can invite you back."
        confirmLabel="Leave organization"
        destructive
        busy={leaveBusy}
        error={leaveError}
        onClose={() => {
          setLeaving(false);
          setLeaveError(null);
        }}
        onConfirm={async () => {
          if (leaveBusy) return;
          setLeaveBusy(true);
          setLeaveError(null);
          try {
            await api.leave(org.ownerId);
          } catch (failure) {
            setLeaveError(failure);
            setLeaveBusy(false);
            return;
          }
          // The organization drops out of the list, and the console opens the next one.
          await reload().catch((failure: unknown) => setLeaveError(failure));
        }}
      />
    </section>
  );
}
