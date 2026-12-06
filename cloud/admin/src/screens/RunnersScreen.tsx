import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { Runner, RunnerToken } from "../api";
import type { ScreenProps } from "../Console";
import { ConfirmDialog, Heading, Notice } from "../ui";

/**
 * Factory runners: machines the organization runs in its own network. Each
 * one registers once with a token minted here, then only ever calls out to
 * Bridge Cloud for work, so its network needs no inbound hole.
 */

const PROVIDER_LABELS: Record<string, string> = {
  container: "Container",
  vpcRunner: "VPC runner",
  cloudMicrovm: "MicroVM",
};

const SOURCE_LABELS: Record<string, string> = {
  api_key: "API keys",
  cloud_provider: "Cloud provider",
  subscription: "Consumer subscription",
};

const words = (values: string[], labels: Record<string, string>) => values.map((value) => labels[value] ?? value).join(", ");

function time(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

export function RunnersScreen({ api, org }: ScreenProps) {
  const [runners, setRunners] = useState<Runner[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [minted, setMinted] = useState<RunnerToken | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<Runner | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setRunners(await api.runners(org.id));
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, [api, org.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const mint = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      setMinted(await api.createRunnerToken(org.id));
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!minted) return;
    try {
      await navigator.clipboard.writeText(minted.token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const revoke = async () => {
    if (!revoking || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const answer = await api.revokeRunner(org.id, revoking.id);
      const requeued = answer.requeued === 1 ? "Its job went back to the queue." : answer.requeued > 1 ? `Its ${answer.requeued} jobs went back to the queue.` : "";
      setNotice(`Revoked ${revoking.name}. ${requeued}`.trim());
      setRevoking(null);
      await load();
    } catch (failure) {
      setActionError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="runners-title">
      <Heading
        id="runners-title"
        title="Runners"
        description="Machines in your own network that do Bridge Factory work. A runner only calls out to Bridge Cloud; nothing calls in."
        action={
          <Button className={pendingClass(busy && !revoking) || undefined} disabled={busy} onClick={() => void mint()}>
            Create registration token
          </Button>
        }
      />
      <div className="mb-4 flex flex-col gap-2">
        <Notice error={error} />
        <Notice error={notice} tone="success" />
      </div>
      {minted ? (
        <div className="mb-5 flex flex-col gap-2 rounded-card border border-border p-4" role="region" aria-label="New registration token">
          <h2 className="text-ui font-medium">Registration token</h2>
          <p className="text-meta text-muted-foreground">
            Start a runner with this token. It works once, until {time(minted.expires_at)}, and is shown only now.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input aria-label="Registration token" className="min-w-0 flex-1 basis-80" mono readOnly value={minted.token} />
            <Button variant="outline" onClick={() => void copy()}>
              {copied ? "Copied" : "Copy"}
            </Button>
            <Button variant="ghost" onClick={() => setMinted(null)}>
              Done
            </Button>
          </div>
        </div>
      ) : null}
      {runners === null && !error ? (
        <SkeletonRegion label="Runners">
          <SkeletonRows rows={3} />
        </SkeletonRegion>
      ) : runners && runners.length === 0 ? (
        <div className="rounded-card border border-border px-4 py-8 text-center">
          <p className="text-ui font-medium">No runners yet</p>
          <p className="mt-1 text-meta text-muted-foreground">Create a registration token and start a runner with it.</p>
        </div>
      ) : (
        <ul className="divide-y divide-border rounded-card border border-border" aria-label="Runners">
          {(runners ?? []).map((runner) => (
            <li key={runner.id} className="flex flex-wrap items-start gap-3 px-4 py-3" aria-label={runner.name}>
              <div className="min-w-0 flex-1 basis-64">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ui font-medium">{runner.name}</span>
                  <Badge variant={runner.online ? "outline" : "muted"}>{runner.online ? "Online" : "Offline"}</Badge>
                  {runner.labels.map((label) => (
                    <Badge key={label} variant="secondary">
                      {label}
                    </Badge>
                  ))}
                </div>
                <p className="text-meta text-muted-foreground">
                  {words(runner.providers, PROVIDER_LABELS)} · {words(runner.credential_sources, SOURCE_LABELS)}
                </p>
                <p className="text-meta text-muted-foreground">
                  {runner.jobs.length
                    ? runner.jobs.map((job) => `Working on ${job.task_id} of ${job.run_id}`).join("; ")
                    : runner.last_seen_at
                      ? `Idle, last seen ${time(runner.last_seen_at)}`
                      : "Idle"}
                </p>
              </div>
              <Button variant="destructive-quiet" size="sm" onClick={() => setRevoking(runner)}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke ${revoking?.name ?? "this runner"}?`}
        description="Its secret stops working at once and any job it holds goes back to the queue for another runner. Registering it again needs a new token."
        confirmLabel="Revoke runner"
        destructive
        busy={busy}
        error={actionError}
        onClose={() => {
          setRevoking(null);
          setActionError(null);
        }}
        onConfirm={() => void revoke()}
      />
    </section>
  );
}
