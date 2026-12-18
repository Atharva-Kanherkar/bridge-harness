import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { Api } from "../api";
import { ConfirmDialog, Notice } from "../ui";
import { formatCount } from "../usage";

export function DeleteAgentData({
  api,
  orgId,
  personId,
  own,
  owner,
  name,
  onDeleted,
}: {
  api: Api;
  orgId: string;
  personId: string;
  own: boolean;
  owner: boolean;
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
      const { deleted, tombstone, scope, pending } = await api.deletePersonTelemetry(orgId, personId);
      setOpen(false);
      const what = scope === "all" ? "and every total built from them" : "with their prompts and transcripts";
      setNotice(
        pending
          ? `Deleted ${formatCount(deleted.events)} recorded events so far. The rest are being deleted and will be gone in a few minutes.`
          : deleted.events === 0 && deleted.rollup_rows === 0
            ? tombstone
              ? `Moved ${own ? "your" : "their"} seats, budgets and plan decisions to Deleted person.`
              : "Nothing was recorded to delete."
            : `Deleted ${formatCount(deleted.events)} recorded events ${what}.`,
      );
      onDeleted();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const whose = own ? "your" : `${name}'s`;
  const yours = own ? "yours" : "theirs";
  const description = owner
    ? `Every recorded event, prompt, transcript and total of ${yours} is deleted. ${own ? "Your" : "Their"} seats and plan decisions stay, shown as Deleted person. It cannot be undone.`
    : "Every recorded event, prompt and transcript of yours is deleted. Your daily spend totals, seats and budgets stay, so plans and budgets still add up. It cannot be undone.";
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-5">
      <Notice error={notice} tone="success" />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 basis-96">
          <h2 className="text-ui font-medium">{own ? "Delete my agent data" : "Delete agent data"}</h2>
          <p className="mt-1 text-meta text-muted-foreground">
            {owner
              ? `Deletes every recorded event, prompt, transcript and total of ${yours} in this organization.`
              : "Deletes every recorded event, prompt and transcript of yours in this organization. Your daily spend totals stay."}{" "}
            Anything sent later is recorded again.
          </p>
        </div>
        <Button variant="destructive-ghost" onClick={() => setOpen(true)}>
          {own ? "Delete my agent data" : "Delete agent data"}
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        title={`Delete ${whose} agent data?`}
        description={description}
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
