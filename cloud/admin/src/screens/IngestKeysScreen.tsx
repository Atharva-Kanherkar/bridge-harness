import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { Api, ClaudeBilling, IngestKey, IngestKeyInput } from "../api";
import type { ScreenProps } from "../Console";
import { claudeCodeSnippet, codexSnippet, keepsPrompts } from "../ingestSnippets";
import { TableFrame } from "../TableFrame";
import { ConfirmDialog, Heading, Notice } from "../ui";

/**
 * Ingest keys (Team Dashboard 18): what CI and machines without Bridge send
 * Claude Code and Codex usage with. Org owners and admins create and revoke
 * them; a key's token shows once, with the setup it goes into.
 */

const day = (at: string | null) => (at ? at.slice(0, 10) : "Never");

/** Claude Code does not report plan or API key, so the admin says, and the cost lands in the column that matches. */
const CLAUDE_BILLING: { value: ClaudeBilling; name: string; means: string }[] = [
  { value: "subscription", name: "Claude plan", means: "Pro, Max, Team or Enterprise. Their cost shows as API-equivalent value." },
  { value: "api_key", name: "API key", means: "The Claude Console, Bedrock or Vertex. Their cost shows as billed spend." },
  { value: "unknown", name: "Not sure", means: "Their cost shows only in Overview's outside-Bridge total." },
];
const billingName = (value: ClaudeBilling) => CLAUDE_BILLING.find((item) => item.value === value)?.name ?? "Not sure";
const count = (value: number) => value.toLocaleString("en-US");

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-meta text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function CreateDialog({ api, orgId, onClose, onCreated }: { api: Api; orgId: string; onClose: () => void; onCreated: (token: string) => void }) {
  const [label, setLabel] = useState("");
  const [identity, setIdentity] = useState("");
  const [repo, setRepo] = useState("");
  const [billing, setBilling] = useState<ClaudeBilling | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = async () => {
    if (busy || billing === null) return;
    setBusy(true);
    setError(null);
    const input: IngestKeyInput = { label: label.trim(), claude_billing: billing };
    if (identity.trim()) input.identity = identity.trim();
    if (repo.trim()) input.repo = repo.trim();
    try {
      const made = await api.createIngestKey(orgId, input);
      onCreated(made.token);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup>
        <form
          noValidate
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Create an ingest key</DialogTitle>
            <DialogDescription>
              With an identity, everything the key sends counts as that one service. Without one, each event must carry the email of a managed member.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <Field id="ingest-label" label="Label">
              <Input id="ingest-label" value={label} maxLength={64} autoComplete="off" onChange={(event) => setLabel(event.target.value)} />
            </Field>
            <Field id="ingest-identity" label="Identity (optional)" hint="Such as ci:acme/web. Letters, digits and . _ : / -">
              <Input id="ingest-identity" value={identity} maxLength={64} autoComplete="off" onChange={(event) => setIdentity(event.target.value)} />
            </Field>
            <Field id="ingest-repo" label="Repository (optional)" hint="owner/name, for events that name none.">
              <Input id="ingest-repo" value={repo} maxLength={201} autoComplete="off" onChange={(event) => setRepo(event.target.value)} />
            </Field>
            <div className="flex flex-col gap-2">
              <span id="ingest-claude-billing" className="font-medium text-ui/5 text-foreground">
                How do these people pay for Claude Code?
              </span>
              <p className="text-meta text-muted-foreground">Claude Code does not report it. Codex does, so this is for Claude Code only.</p>
              <RadioGroup aria-labelledby="ingest-claude-billing" value={billing} onValueChange={(value) => setBilling(value as ClaudeBilling)}>
                <div className="flex flex-col gap-3">
                  {CLAUDE_BILLING.map((item) => (
                    <label key={item.value} className="flex items-start gap-3">
                      <Radio value={item.value} aria-label={item.name} className="mt-0.5" />
                      <span className="min-w-0">
                        <span className="block text-ui font-medium">{item.name}</span>
                        <span className="block text-meta text-muted-foreground">{item.means}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </RadioGroup>
            </div>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || label.trim() === "" || billing === null} className={pendingClass(busy) || undefined}>
              Create key
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function Copyable({ name, text, multiline = false }: { name: string; text: string; multiline?: boolean }) {
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-meta text-muted-foreground">{name}</span>
        <Button
          type="button"
          variant="outline"
          aria-label={`Copy ${name}`}
          onClick={() => {
            // Denied clipboard access is said on the button; the text stays there to select.
            void navigator.clipboard?.writeText(text).then(
              () => setCopied("yes"),
              () => setCopied("failed"),
            );
          }}
        >
          {copied === "yes" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy"}
        </Button>
      </div>
      {multiline ? (
        <pre className="whitespace-pre-wrap break-all rounded-control border border-border px-3 py-2 font-mono text-meta" data-snippet={name}>
          {text}
        </pre>
      ) : (
        <code className="break-all rounded-control border border-border px-2 py-1 font-mono text-meta" data-token>
          {text}
        </code>
      )}
    </div>
  );
}

/**
 * The new key's token and the setup it goes into, shown this once. Without
 * the policy's level, the setup leaves prompts out and says so, rather than
 * claim the organization does not keep them.
 */
function TokenDialog({ token, base, level, onClose }: { token: string; base: string; level: number | null; onClose: () => void }) {
  const sent = level ?? 0;
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Copy the token now</DialogTitle>
          <DialogDescription>
            Bridge shows it once. Put it in a secret, not in the repository.{" "}
            {level === null
              ? "Bridge could not read the organization's policy, so prompts are left out. If it keeps prompts, set OTEL_LOG_USER_PROMPTS=1 and log_user_prompt = true."
              : keepsPrompts(level)
                ? "Prompts are sent, because the organization keeps them."
                : "Prompts are not sent: the organization does not keep them."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <Copyable name="Token" text={token} />
          <Copyable name="Claude Code environment" text={claudeCodeSnippet(base, token, sent)} multiline />
          <Copyable name="Codex config.toml" text={codexSnippet(base, token, sent)} multiline />
        </DialogPanel>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function IngestKeysScreen({ api, org }: ScreenProps) {
  const [keys, setKeys] = useState<IngestKey[] | null>(null);
  const [level, setLevel] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [creating, setCreating] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<IngestKey | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      setKeys(await api.ingestKeys(org.id));
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, [api, org.id]);

  // The console mounts this screen afresh for each organization (Console's key={org.id}), so nothing here outlives a switch.
  const readLevel = useCallback(() => {
    api.policy(org.id).then(
      (policy) => setLevel(policy.telemetry_level),
      () => setLevel(null),
    );
  }, [api, org.id]);

  useEffect(() => {
    setKeys(null);
    void load();
    readLevel();
  }, [load, readLevel]);

  const revoke = async () => {
    if (!revoking || revokeBusy) return;
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      await api.revokeIngestKey(org.id, revoking.id);
      setRevoking(null);
      await load();
    } catch (failure) {
      setRevokeError(failure);
    } finally {
      setRevokeBusy(false);
    }
  };

  return (
    <section aria-labelledby="ingest-keys-title">
      <Heading
        id="ingest-keys-title"
        title="Ingest keys"
        description="Send Claude Code and Codex usage from CI and machines without Bridge over OpenTelemetry. It counts in the dashboard as agents run outside Bridge, under the same policy as everything else."
        action={<Button onClick={() => setCreating(true)}>Create key</Button>}
      />
      {level === 0 ? <Notice tone="error" error="Agent data is off for this organization, so keys are refused until Policy turns it on." /> : null}
      <Notice error={error} />
      {keys === null ? (
        error ? null : (
          <SkeletonRegion label="Ingest keys">
            <SkeletonRows rows={3} />
          </SkeletonRegion>
        )
      ) : keys.length === 0 ? (
        <p className="text-ui text-muted-foreground">No keys yet.</p>
      ) : (
        <TableFrame label="Ingest keys">
          <table className="w-full text-left text-ui">
            <thead className="border-b border-border text-meta text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-2 font-medium">
                  Key
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Identity
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Created
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  Last used
                </th>
                <th scope="col" className="px-4 py-2 text-right font-medium">
                  Accepted
                </th>
                <th scope="col" className="px-4 py-2 text-right font-medium">
                  Unmatched
                </th>
                <th scope="col" className="px-4 py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {keys.map((key) => (
                <tr key={key.id} data-key-id={key.id}>
                  <td className="px-4 py-2">
                    <div className="flex flex-col">
                      <span className="flex items-center gap-2 font-medium wrap-anywhere">
                        {key.label}
                        {key.revoked_at ? <Badge variant="muted">Revoked</Badge> : null}
                      </span>
                      {key.repo ? <span className="text-meta text-muted-foreground">{key.repo}</span> : null}
                      <span className="text-meta text-muted-foreground">Claude Code: {billingName(key.claude_billing)}</span>
                    </div>
                  </td>
                  <td className="px-4 py-2 text-muted-foreground wrap-anywhere">{key.identity ?? "By email"}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">
                    {day(key.created_at)}
                    {key.created_by_name ? ` by ${key.created_by_name}` : ""}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">{day(key.last_used_at)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{count(key.accepted_events)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{count(key.unmatched_events)}</td>
                  <td className="px-4 py-2 text-right">
                    {key.revoked_at ? null : (
                      <Button variant="ghost" onClick={() => setRevoking(key)}>
                        Revoke
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableFrame>
      )}
      {creating ? (
        <CreateDialog
          api={api}
          orgId={org.id}
          onClose={() => setCreating(false)}
          onCreated={(made) => {
            setCreating(false);
            setToken(made);
            void load();
            // The setup depends on the level: one the first read missed is read again.
            if (level === null) readLevel();
          }}
        />
      ) : null}
      {token ? <TokenDialog token={token} base={api.otlpBase()} level={level} onClose={() => setToken(null)} /> : null}
      <ConfirmDialog
        open={revoking !== null}
        title={`Revoke ${revoking?.label ?? "this key"}?`}
        description="Anything still sending with it gets 401 from now on. What it already sent stays."
        confirmLabel="Revoke key"
        destructive
        busy={revokeBusy}
        error={revokeError}
        onConfirm={() => void revoke()}
        onClose={() => {
          setRevoking(null);
          setRevokeError(null);
        }}
      />
    </section>
  );
}
