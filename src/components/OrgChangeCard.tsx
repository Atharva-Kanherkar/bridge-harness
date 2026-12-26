/**
 * A change to the organization an agent asked for.
 *
 * The agent's `bridge-org` write tool answered `needs_approval`; nothing has
 * reached Bridge Cloud. This card reads the change Bridge stored (never the
 * agent's words about it), shows each value now and after, and lets the
 * person approve it once or decline it. Approving sends exactly what was
 * stored; if the value moved meanwhile Bridge sends nothing and says so.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Building2, Check, X } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { OrgChange } from "../types";
import { harnessName } from "./AgentSharingCard";

const SETTLED: Record<string, string> = {
  approved: "Changed as approved.",
  declined: "Declined. Nothing was changed.",
  expired: "This request expired. Nothing was changed.",
  moved: "This changed since the agent asked. Nothing was sent; ask it again.",
  failed: "Bridge could not make the change.",
};

export function OrgChangeCard({ approvalId, sessionId, readOnly = false }: {
  approvalId: string;
  sessionId?: string;
  readOnly?: boolean;
}) {
  const requestKey = `${approvalId}:${sessionId ?? ""}`;
  const [loaded, setLoaded] = useState<{ key: string; change: OrgChange | null; gone: string | null }>({ key: requestKey, change: null, gone: null });
  const [busyDecision, setBusyDecision] = useState<{ key: string; decision: "approve" | "deny" } | null>(null);
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);
  const decidingRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const activeKeyRef = useRef(requestKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const change = loaded.key === requestKey ? loaded.change : null;
  const gone = loaded.key === requestKey ? loaded.gone : null;
  const activeDecision = busyDecision?.key === requestKey ? busyDecision.decision : null;
  const error = errorState?.key === requestKey ? errorState.message : null;

  useEffect(() => {
    activeKeyRef.current = requestKey;
    let live = true;
    bridgeApi.getOrgChange(approvalId)
      .then(found => {
        if (!live) return;
        // A change is only ever decided from the chat that asked for it.
        if (sessionId && found.sessionId !== sessionId) {
          setLoaded({ key: requestKey, change: null, gone: "This request belongs to another chat." });
        } else {
          setLoaded({ key: requestKey, change: found, gone: null });
        }
      })
      .catch(cause => {
        if (live) setLoaded({ key: requestKey, change: null, gone: friendlyError(cause, "This request is no longer available.") });
      });
    return () => { live = false; };
  }, [approvalId, sessionId, requestKey]);

  const decide = useCallback(async (decision: "approve" | "deny") => {
    if (decidingRef.current === requestKey) return;
    decidingRef.current = requestKey;
    setBusyDecision({ key: requestKey, decision });
    setErrorState(null);
    try {
      const next = await bridgeApi.decideOrgChange(approvalId, decision);
      if (mountedRef.current && activeKeyRef.current === requestKey) {
        setLoaded({ key: requestKey, change: next, gone: null });
      }
    } catch (cause) {
      if (!mountedRef.current || activeKeyRef.current !== requestKey) return;
      setErrorState({ key: requestKey, message: friendlyError(cause, "Couldn't record that.") });
      try {
        const fresh = await bridgeApi.getOrgChange(approvalId);
        if (!mountedRef.current || activeKeyRef.current !== requestKey) return;
        if (!sessionId || fresh.sessionId === sessionId) setLoaded({ key: requestKey, change: fresh, gone: null });
      } catch (refreshCause) {
        if (!mountedRef.current || activeKeyRef.current !== requestKey) return;
        setLoaded({ key: requestKey, change: null, gone: friendlyError(refreshCause, "This request is no longer available.") });
      }
    } finally {
      if (decidingRef.current === requestKey) decidingRef.current = null;
      if (mountedRef.current) setBusyDecision(prev => (prev?.key === requestKey ? null : prev));
    }
  }, [approvalId, sessionId, requestKey]);

  if (gone) {
    return (
      <div data-org-change="gone" className="flex items-center gap-2 text-meta text-muted-foreground">
        <Building2 size={13} aria-hidden="true" />
        <span>Organization change not available: {gone}</span>
      </div>
    );
  }
  if (!change) {
    return (
      <div data-org-change="loading" className="overflow-hidden rounded-card border border-border-card bg-card px-4 py-3.5 sm:px-5">
        <SkeletonRegion label="Organization change" className="flex flex-col gap-2.5">
          <Skeleton index={0} width="title" className="h-4" />
          <Skeleton index={1} width="meta" />
          <Skeleton index={2} className="w-2/3" />
        </SkeletonRegion>
      </div>
    );
  }

  const pending = change.status === "pending";
  const busy = activeDecision !== null;
  const who = harnessName(change.harness);
  return (
    <section
      data-org-change={change.status}
      aria-label={`${who} asks to change ${change.orgName}`}
      className="overflow-hidden rounded-card border border-border-card bg-card shadow-float"
    >
      <div className="flex flex-col gap-3 px-4 py-3.5 sm:px-5">
        <header className="flex min-w-0 items-start gap-2">
          <Building2 size={15} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-body font-medium text-foreground">
              {who} asks to change <span className="break-words">{change.orgName}</span>
            </h3>
            <p className="text-meta text-muted-foreground">
              {change.title}. Nothing changes until you approve. Approve only if you asked for this.
            </p>
          </div>
        </header>
        <table className="w-full table-fixed text-body">
          <thead>
            <tr className="text-left text-meta text-muted-foreground">
              <th scope="col" className="w-2/5 pb-1 font-normal">Setting</th>
              <th scope="col" className="pb-1 font-normal">Now</th>
              <th scope="col" className="pb-1 font-normal">After</th>
            </tr>
          </thead>
          <tbody>
            {change.rows.map((row, index) => (
              <tr key={`${index}:${row.label}`} className="border-t border-border-card align-top">
                <td className="break-words py-1 pr-2 text-muted-foreground">{row.label}</td>
                <td className="break-words py-1 pr-2 text-foreground/70">{row.before || "-"}</td>
                <td className="break-words py-1 font-medium text-foreground">{row.after}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!pending && (
          <p data-org-change-outcome className={cn("text-meta", change.status === "approved" ? "text-foreground/85" : "text-muted-foreground")}>
            {change.status === "failed" && change.error
              ? `${SETTLED.failed} ${change.error}`
              : change.status === "expired" && change.error
                ? change.error
                : SETTLED[change.status] ?? change.status}
          </p>
        )}
        {error && <p role="alert" className="text-meta text-destructive">{error}</p>}
        {pending && !readOnly && Boolean(sessionId) && (
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" loading={activeDecision === "deny"} disabled={busy} onClick={() => void decide("deny")}>
              <X size={13} aria-hidden="true" /> Decline
            </Button>
            <Button loading={activeDecision === "approve"} disabled={busy} onClick={() => void decide("approve")}>
              <Check size={13} aria-hidden="true" /> Approve
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
