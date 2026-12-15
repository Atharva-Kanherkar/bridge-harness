/**
 * A sharing change an agent asked for that widens who can see a page (A6).
 *
 * The agent's `notes_share` (or `notes_publish`) answered `needs_approval`;
 * nothing has reached Bridge Cloud. This card reads the change Bridge stored
 * (never the agent's words about it), lists each change in plain words, and
 * lets the person approve it once or decline it. Approving sends exactly
 * what was stored; if sharing moved meanwhile Bridge sends nothing and says
 * so.
 */

import { useCallback, useEffect, useState } from "react";
import { Check, Globe, Share2, X } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { AgentArtifactChange } from "../types";

const HARNESS_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode" };

export function harnessName(harness: string): string {
  return HARNESS_NAMES[harness] ?? "The agent";
}

const SETTLED: Record<string, string> = {
  approved: "Shared as approved.",
  declined: "Declined. Nothing was shared.",
  expired: "This request expired. Nothing was shared.",
  moved: "Sharing changed since the agent asked. Nothing was sent; ask it again.",
  failed: "Bridge could not share it.",
};

export function AgentSharingCard({ approvalId, sessionId, readOnly = false }: {
  approvalId: string;
  sessionId?: string;
  readOnly?: boolean;
}) {
  const [change, setChange] = useState<AgentArtifactChange | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    bridgeApi.getAgentArtifactChange(approvalId)
      .then(found => {
        if (!live) return;
        // A change is only ever decided from the chat that asked for it.
        if (sessionId && found.sessionId !== sessionId) setGone("This request belongs to another chat.");
        else setChange(found);
      })
      .catch(cause => { if (live) setGone(friendlyError(cause, "This request is no longer available.")); });
    return () => { live = false; };
  }, [approvalId, sessionId]);

  const decide = useCallback(async (decision: "approve" | "deny") => {
    setBusy(true);
    setError(null);
    try {
      setChange(await bridgeApi.decideAgentArtifactChange(approvalId, decision));
    } catch (cause) {
      setError(friendlyError(cause, "Couldn't record that."));
    } finally {
      setBusy(false);
    }
  }, [approvalId]);

  if (gone) {
    return (
      <div data-agent-sharing="gone" className="flex items-center gap-2 text-meta text-muted-foreground">
        <Share2 size={13} aria-hidden="true" />
        <span>Sharing request not available: {gone}</span>
      </div>
    );
  }
  if (!change) {
    return <div data-agent-sharing="loading" className="h-24 animate-pulse rounded-card border border-border" aria-label="Loading sharing request" />;
  }

  const pending = change.status === "pending";
  const who = harnessName(change.harness);
  const reachesPublic = change.changes.some(line => line.toLowerCase().includes("anyone on the internet"));
  return (
    <section
      data-agent-sharing={change.status}
      aria-label={`${who} asks to share ${change.pageTitle || "a page"}`}
      className="overflow-hidden rounded-card border border-border-card bg-card shadow-float"
    >
      <div className="flex flex-col gap-3 px-4 py-3.5 sm:px-5">
        <header className="flex min-w-0 items-start gap-2">
          {reachesPublic
            ? <Globe size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            : <Share2 size={15} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <div className="min-w-0">
            <h3 className="text-body font-medium text-foreground">
              {who} asks to share <span className="break-words">{change.pageTitle || "this page"}</span>
            </h3>
            <p className="text-meta text-muted-foreground">
              Nothing changes until you approve. Approve only if you asked for this.
            </p>
          </div>
        </header>
        <ul className="flex flex-col gap-1 pl-6">
          {change.changes.map(line => (
            <li key={line} className="list-disc text-body text-foreground/90">{line}</li>
          ))}
        </ul>
        {!pending && (
          <p data-agent-sharing-outcome className={cn("text-meta", change.status === "approved" ? "text-foreground/85" : "text-muted-foreground")}>
            {change.status === "failed" && change.error ? `${SETTLED.failed} ${change.error}` : SETTLED[change.status] ?? change.status}
          </p>
        )}
        {error && <p role="alert" className="text-meta text-destructive">{error}</p>}
        {pending && !readOnly && (
          <div className="flex items-center justify-end gap-2">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void decide("deny")}>
              <X size={13} aria-hidden="true" /> Decline
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void decide("approve")}>
              <Check size={13} aria-hidden="true" /> Approve and share
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
