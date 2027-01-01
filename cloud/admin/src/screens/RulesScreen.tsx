import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { CloudRecord } from "../api";
import type { ScreenProps } from "../Console";
import { runsOrg } from "../roles";
import { Heading, Notice } from "../ui";

interface RulePayload {
  kind?: unknown;
  body?: unknown;
  status?: unknown;
}

/** The organization's own live taste rules. */
export function liveRules(records: CloudRecord[]): CloudRecord[] {
  return records.filter((record) => {
    if (record.collection !== "taste_rule" || record.deleted) return false;
    const status = (record.payload as RulePayload | null)?.status;
    return status !== "deleted";
  });
}

const KIND_LABELS: Record<string, string> = { prefer: "Prefer", avoid: "Avoid", require: "Require", code_prefer: "Prefer", review_prefer: "Prefer in review", review_avoid: "Avoid in review" };

export function RulesScreen({ api, org }: ScreenProps) {
  const admin = runsOrg(org);
  const [rules, setRules] = useState<CloudRecord[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: string; error: unknown } | null>(null);

  useEffect(() => {
    let live = true;
    api.allRecords(org.ownerId).then(
      (records) => live && setRules(liveRules(records)),
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, org.ownerId]);

  const toggle = async (rule: CloudRecord) => {
    if (busy) return;
    setBusy(rule.id);
    setRowError(null);
    try {
      const next = await api.setLocked(org.ownerId, rule.collection, rule.id, !rule.locked);
      setRules((current) => current?.map((row) => (row.id === rule.id ? { ...row, ...next } : row)) ?? null);
    } catch (failure) {
      setRowError({ id: rule.id, error: failure });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="rules-title">
      <Heading
        id="rules-title"
        title="Rules"
        description="The organization's own taste rules. A locked rule reaches every member as is: nobody can change, pause or delete it until it is unlocked."
      />
      <Notice error={error} />
      {rules === null && !error ? (
        <SkeletonRegion label="Rules">
          <SkeletonRows rows={4} />
        </SkeletonRegion>
      ) : rules && rules.length === 0 ? (
        <p className="text-ui text-muted-foreground">
          The organization has no rules of its own yet. Rules shared to the organization from Bridge appear here.
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border" aria-label="Rules">
          {(rules ?? []).map((rule) => {
            const payload = (rule.payload ?? {}) as RulePayload;
            const body = typeof payload.body === "string" ? payload.body : "";
            const kind = typeof payload.kind === "string" ? (KIND_LABELS[payload.kind] ?? payload.kind) : null;
            return (
              <li key={rule.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1 basis-80">
                  <div className="flex flex-wrap items-center gap-2">
                    {kind ? <Badge variant="secondary">{kind}</Badge> : null}
                    {rule.locked ? <Badge variant="outline">Locked</Badge> : null}
                    {payload.status === "paused" ? <Badge variant="muted">Paused</Badge> : null}
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-ui">{body}</p>
                  {rowError?.id === rule.id ? <Notice error={rowError.error} /> : null}
                </div>
                {admin ? (
                  <Button
                    variant="outline"
                    disabled={busy !== null}
                    className={pendingClass(busy === rule.id) || undefined}
                    aria-label={`${rule.locked ? "Unlock" : "Lock"} rule: ${body.slice(0, 60)}`}
                    onClick={() => void toggle(rule)}
                  >
                    {rule.locked ? "Unlock" : "Lock"}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
