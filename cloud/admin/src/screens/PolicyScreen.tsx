import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { SelectField } from "@/components/ui/select";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { NO_FACTORY_RULES, type Policy, type PolicyPatch } from "../api";
import type { ScreenProps } from "../Console";
import { ConfirmDialog, Heading, Notice } from "../ui";
import { FactorySection, factoryChanges, factoryProblems, factorySentences } from "./FactoryPolicy";

/** The collections a policy can name, in the order they appear. */
export const COLLECTIONS: { name: string; label: string }[] = [
  { name: "settings", label: "Settings" },
  { name: "taste_rule", label: "Taste rules" },
  { name: "memory", label: "Memories about you" },
  { name: "workflow", label: "Workflows" },
];

const labelOf = (name: string) => COLLECTIONS.find((item) => item.name === name)?.label ?? name;

function listWords(names: string[]): string {
  const labels = names.map(labelOf);
  if (labels.length === 0) return "nothing";
  if (labels.length === 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

/** The keys that differ, as the PATCH sends them. */
export function policyChanges(before: Policy, after: Policy): PolicyPatch {
  const patch: PolicyPatch = {};
  const sameList = JSON.stringify(before.collections_allowed) === JSON.stringify(after.collections_allowed);
  if (!sameList) patch.collections_allowed = after.collections_allowed;
  if (before.about_me_memory !== after.about_me_memory) patch.about_me_memory = after.about_me_memory;
  if (before.personal_sync !== after.personal_sync) patch.personal_sync = after.personal_sync;
  if (before.share_needs_team_admin !== after.share_needs_team_admin) {
    patch.share_needs_team_admin = after.share_needs_team_admin;
  }
  const factory = factoryChanges(before.factory ?? NO_FACTORY_RULES, after.factory ?? NO_FACTORY_RULES);
  if (Object.keys(factory).length > 0) patch.factory = factory;
  return patch;
}

/** What a change means for members, one sentence per key. */
export function changeSentences(patch: PolicyPatch): string[] {
  const out: string[] = [];
  if ("collections_allowed" in patch) {
    out.push(
      patch.collections_allowed === null || patch.collections_allowed === undefined
        ? "Every kind of data may sync into the organization again."
        : `Only ${listWords(patch.collections_allowed)} may sync into the organization, its teams and the people it manages. Anything else is refused from now on.`,
    );
  }
  if (patch.about_me_memory === "off") {
    out.push("Memories about the people the organization manages stop syncing to their own cloud copy.");
  } else if (patch.about_me_memory === "allowed") {
    out.push("Memories about the people the organization manages may sync again, for those who turn it on.");
  }
  if (patch.personal_sync === "off") {
    out.push("People the organization manages stop syncing their own data. Team and organization rules still reach them.");
  } else if (patch.personal_sync === "allowed") {
    out.push("People the organization manages may sync their own data again. Each of them turns it back on themselves.");
  }
  if (patch.share_needs_team_admin === true) {
    out.push("Sharing into a team needs its team admin, for teams without their own setting.");
  } else if (patch.share_needs_team_admin === false) {
    out.push("Members may share into their teams without a team admin, for teams without their own setting.");
  }
  if (patch.factory) out.push(...factorySentences(patch.factory));
  return out;
}

function Row({ title, sentence, children }: { title: string; sentence: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-4 px-4 py-4">
      <div className="min-w-0 basis-96">
        <h2 className="text-ui font-medium">{title}</h2>
        <p className="mt-1 text-meta text-muted-foreground">{sentence}</p>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

export function PolicyScreen({ api, org }: ScreenProps) {
  const [saved, setSaved] = useState<Policy | null>(null);
  const [draft, setDraft] = useState<Policy | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirming, setConfirming] = useState(false);
  const [removingRecords, setRemovingRecords] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const policy = await api.policy(org.id);
      setSaved(policy);
      setDraft(policy);
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, [api, org.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = saved && draft ? policyChanges(saved, draft) : {};
  const problems = draft?.factory ? factoryProblems(draft.factory) : [];
  const changed = Object.keys(patch).length > 0;
  const limited = draft?.collections_allowed ?? null;

  const save = async () => {
    if (!changed || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await api.updatePolicy(org.id, patch);
      setSaved(next);
      setDraft(next);
      setConfirming(false);
      setNotice("Policy saved. Members' devices follow it at their next sync.");
    } catch (failure) {
      setActionError(failure);
    } finally {
      setBusy(false);
    }
  };

  const removeRecords = async () => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const removed = await api.removeForbidden(org.id);
      const counts = Object.entries(removed).filter(([, count]) => count > 0);
      setRemovingRecords(false);
      setNotice(
        counts.length
          ? `Removed ${counts.map(([name, count]) => `${count} ${labelOf(name).toLowerCase()}`).join(", ")}.`
          : "Nothing the policy forbids was left in Bridge Cloud.",
      );
    } catch (failure) {
      setActionError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="policy-title">
      <Heading
        id="policy-title"
        title="Policy"
        description="What may leave members' Macs for Bridge Cloud. Bridge Cloud refuses what the policy keeps out, and members' Macs stop sending it."
      />
      <div className="mb-4 flex flex-col gap-2">
        <Notice error={error} />
        <Notice error={notice} tone="success" />
      </div>
      {!draft && !error ? (
        <SkeletonRegion label="Policy">
          <SkeletonRows rows={4} />
        </SkeletonRegion>
      ) : draft ? (
        <>
          <div className="divide-y divide-border rounded-card border border-border">
            <Row
              title="What may sync"
              sentence="Kinds of data left out are refused for the organization, its teams and the people it manages."
            >
              <div className="flex flex-col gap-3">
                <SelectField
                  label="What may sync"
                  value={limited ? "some" : "all"}
                  onChange={(value) =>
                    setDraft({
                      ...draft,
                      collections_allowed: value === "all" ? null : (saved?.collections_allowed ?? COLLECTIONS.map((item) => item.name)),
                    })
                  }
                  options={[
                    { value: "all", label: "Everything" },
                    { value: "some", label: "Only the kinds chosen" },
                  ]}
                />
                {limited ? (
                  <div className="flex flex-col gap-2" role="group" aria-label="Kinds that may sync">
                    {COLLECTIONS.map((item) => (
                      <label key={item.name} className="flex items-center gap-2 text-ui">
                        <Checkbox
                          checked={limited.includes(item.name)}
                          onCheckedChange={(checked) =>
                            setDraft({
                              ...draft,
                              collections_allowed: (checked
                                ? [...limited, item.name]
                                : limited.filter((name) => name !== item.name)
                              ).sort(),
                            })
                          }
                        />
                        {item.label}
                      </label>
                    ))}
                  </div>
                ) : null}
              </div>
            </Row>
            <Row
              title="Memories about people"
              sentence="Off keeps memories about the people the organization manages out of their own cloud copy."
            >
              <Switch
                aria-label="Memories about people may sync"
                checked={draft.about_me_memory === "allowed"}
                onCheckedChange={(on) => setDraft({ ...draft, about_me_memory: on ? "allowed" : "off" })}
              />
            </Row>
            <Row
              title="Personal sync"
              sentence="Off keeps everything out of the own cloud copy of each person the organization manages. Team and organization rules still reach them."
            >
              <Switch
                aria-label="People the organization manages may sync their own data"
                checked={draft.personal_sync === "allowed"}
                onCheckedChange={(on) => setDraft({ ...draft, personal_sync: on ? "allowed" : "off" })}
              />
            </Row>
            <Row
              title="Sharing needs a team admin"
              sentence="On, a rule shared into a team waits for its team admin. A team's own setting wins over this."
            >
              <Switch
                aria-label="Sharing into a team needs its team admin"
                checked={draft.share_needs_team_admin}
                onCheckedChange={(on) => setDraft({ ...draft, share_needs_team_admin: on })}
              />
            </Row>
          </div>
          {/* A Bridge Cloud that predates the Factory rules leaves them out. */}
          {draft.factory ? <FactorySection rules={draft.factory} onChange={(factory) => setDraft({ ...draft, factory })} /> : null}
          {problems.length ? (
            <ul className="mt-3 flex flex-col gap-1 text-meta text-destructive" aria-label="Fix before saving">
              {problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            <Button disabled={!changed || problems.length > 0} onClick={() => setConfirming(true)}>
              Review changes
            </Button>
            <Button variant="ghost" disabled={!changed} onClick={() => setDraft(saved)}>
              Discard
            </Button>
            {/* It acts on the saved policy, so unsaved edits would make it misleading. */}
            <Button
              variant="destructive-outline"
              className="ml-auto"
              disabled={changed}
              aria-describedby={changed ? "policy-unsaved" : undefined}
              onClick={() => setRemovingRecords(true)}
            >
              Remove records the policy forbids
            </Button>
          </div>
          {changed ? (
            <p id="policy-unsaved" className="mt-2 text-right text-meta text-muted-foreground">
              Save or discard your changes before removing records.
            </p>
          ) : null}
        </>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title="Change the policy?"
        description="This is what changes for members. Nothing already in Bridge Cloud is deleted by saving."
        confirmLabel="Save policy"
        busy={busy}
        error={actionError}
        onClose={() => {
          setConfirming(false);
          setActionError(null);
        }}
        onConfirm={() => void save()}
      >
        <ul className="flex list-disc flex-col gap-2 pl-5 text-ui" aria-label="What changes">
          {changeSentences(patch).map((sentence) => (
            <li key={sentence}>{sentence}</li>
          ))}
        </ul>
      </ConfirmDialog>
      <ConfirmDialog
        open={removingRecords}
        title="Remove records the policy forbids?"
        description="Records the current policy keeps out are deleted from Bridge Cloud, and members' Macs drop their copies at the next sync. It cannot be undone."
        confirmLabel="Remove records"
        destructive
        busy={busy}
        error={actionError}
        onClose={() => {
          setRemovingRecords(false);
          setActionError(null);
        }}
        onConfirm={() => void removeRecords()}
      />
    </section>
  );
}
