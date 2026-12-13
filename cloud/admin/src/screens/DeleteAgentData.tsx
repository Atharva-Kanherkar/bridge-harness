import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { Api } from "../api";
import { ConfirmDialog, Notice } from "../ui";
import { formatCount } from "../usage";

/**
 * Delete one person's recorded agent work (#1436): an org owner's button on
 * the person page, or the person's own on My usage when the policy allows.
 */
export function DeleteAgentData({
  api,
  orgId,
  personId,
  own,
  name,
  onDeleted,
}: {
  api: Api;
  orgId: string;
  personId: string;
  /** The signed-in person's own data. */
  own: boolean;
  /** Who it is, for the dialog, when it is someone else. */
  name: string;
  onDeleted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { deleted } = await api.deletePersonTelemetry(orgId, personId);
      setOpen(false);
      setNotice(
        deleted.events === 0 && deleted.rollup_rows === 0
          ? "Nothing was recorded to delete."
          : `Deleted ${formatCount(deleted.events)} recorded events and every total built from them.`,
      );
      onDeleted();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const whose = own ? "your" : `${name}'s`;
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-5">
      <Notice error={notice} tone="success" />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 basis-96">
          <h2 className="text-ui font-medium">{own ? "Delete my agent data" : "Delete agent data"}</h2>
          <p className="mt-1 text-meta text-muted-foreground">
            Deletes every recorded event, prompt, transcript and total of {own ? "yours" : "theirs"} in this organization. Anything sent later is
            recorded again.
          </p>
        </div>
        <Button variant="destructive-outline" onClick={() => setOpen(true)}>
          {own ? "Delete my agent data" : "Delete agent data"}
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        title={`Delete ${whose} agent data?`}
        description={`Every recorded event, prompt, transcript and total of ${own ? "yours" : "theirs"} is deleted. ${own ? "Your" : "Their"} seats and plan decisions stay, shown as Deleted person. It cannot be undone.`}
        confirmLabel="Delete agent data"
        destructive
        busy={busy}
        error={error}
        onClose={() => {
          setOpen(false);
          setError(null);
        }}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
