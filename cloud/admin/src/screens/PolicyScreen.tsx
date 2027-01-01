import { Check } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { SelectField } from "@/components/ui/select";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { ArtifactAudience, Policy, PolicyPatch, TelemetryLevel } from "../api";
import type { ScreenProps } from "../Console";
import { runsOrg } from "../roles";
import {
  levelName,
  parseRepositories,
  READER_OPTIONS,
  recordedNames,
  TELEMETRY_LEVELS,
  typedConfirmation,
  VISIBILITY_OPTIONS,
} from "../telemetry";
import { ConfirmDialog, Heading, Notice } from "../ui";
import { TelemetryData } from "./TelemetryData";

/** The collections a policy can name, in the order they appear. */
export const COLLECTIONS: { name: string; label: string }[] = [
  { name: "settings", label: "Settings" },
  { name: "taste_rule", label: "Taste rules" },
  { name: "memory", label: "Memories about you" },
  { name: "workflow", label: "Workflows" },
  { name: "skill", label: "Shared skills" },
];

/** Who an artifact may be shared with, in the order they appear. */
export const AUDIENCES: { value: ArtifactAudience; label: string }[] = [
  { value: "people", label: "People" },
  { value: "team", label: "Teams" },
  { value: "organization", label: "The whole organization" },
  { value: "public_link", label: "Anyone with a public link" },
];

const AGENT_PUBLISH: { value: Policy["artifact_agent_publish"]; label: string }[] = [
  { value: "ask", label: "Ask the first time" },
  { value: "always_ask", label: "Ask every time" },
  { value: "allowed", label: "Allowed" },
  { value: "off", label: "Never" },
];

const AGENT_COMMENTS: { value: Policy["artifact_agent_comments"]; label: string }[] = [
  { value: "off", label: "Never" },
  { value: "owner_approve", label: "After the owner approves" },
  { value: "page_only", label: "Only on the page itself" },
];

function audienceWords(audiences: ArtifactAudience[]): string {
  const labels = AUDIENCES.filter((item) => audiences.includes(item.value)).map((item) => item.label.toLowerCase());
  if (labels.length === 0) return "no one";
  if (labels.length === 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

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
  if (before.telemetry_level !== after.telemetry_level) patch.telemetry_level = after.telemetry_level;
  if (JSON.stringify(before.telemetry_scope) !== JSON.stringify(after.telemetry_scope)) {
    patch.telemetry_scope = after.telemetry_scope;
  }
  if (before.telemetry_member_visibility !== after.telemetry_member_visibility) {
    patch.telemetry_member_visibility = after.telemetry_member_visibility;
  }
  if (before.telemetry_content_readers !== after.telemetry_content_readers) {
    patch.telemetry_content_readers = after.telemetry_content_readers;
  }
  if (before.telemetry_retention_days !== after.telemetry_retention_days) {
    patch.telemetry_retention_days = after.telemetry_retention_days;
  }
  if (before.telemetry_self_delete !== after.telemetry_self_delete) patch.telemetry_self_delete = after.telemetry_self_delete;
  if (before.artifacts !== after.artifacts) patch.artifacts = after.artifacts;
  if (JSON.stringify(before.artifact_audiences) !== JSON.stringify(after.artifact_audiences)) {
    patch.artifact_audiences = after.artifact_audiences;
  }
  if (before.artifact_people_outside_org !== after.artifact_people_outside_org) {
    patch.artifact_people_outside_org = after.artifact_people_outside_org;
  }
  if (before.artifact_agent_publish !== after.artifact_agent_publish) patch.artifact_agent_publish = after.artifact_agent_publish;
  if (before.artifact_agent_comments !== after.artifact_agent_comments) {
    patch.artifact_agent_comments = after.artifact_agent_comments;
  }
  for (const key of PAGE_RETENTION_KEYS) {
    if (before[key] !== after[key]) patch[key] = after[key];
  }
  return patch;
}

/** What a change to agent telemetry means, one sentence per key. */
function telemetrySentences(patch: PolicyPatch): string[] {
  const out: string[] = [];
  if (patch.telemetry_level === 0) {
    out.push("Bridge stops recording the agent work of the people the organization manages.");
  } else if (patch.telemetry_level !== undefined) {
    out.push(
      `Bridge records ${recordedNames(patch.telemetry_level)} of the agent work of the people the organization manages. Each of them sees this in Bridge and is told when it rises.`,
    );
  }
  if (patch.telemetry_scope) {
    const list = patch.telemetry_scope.repositories;
    out.push(
      list === null
        ? "Activity, Prompts and Transcripts are recorded in every repository."
        : list.length === 0
          ? "Activity, Prompts and Transcripts are recorded in no repository. Usage is still recorded everywhere."
          : `Activity, Prompts and Transcripts are recorded only in ${list.join(", ")}. Usage is still recorded everywhere.`,
    );
  }
  if (patch.telemetry_member_visibility) {
    const label = VISIBILITY_OPTIONS.find((option) => option.value === patch.telemetry_member_visibility)?.label;
    out.push(`Members can see: ${label?.toLowerCase()}.`);
  }
  if (patch.telemetry_content_readers === "org_admins") {
    out.push("Only org owners and admins can read prompts and transcripts.");
  } else if (patch.telemetry_content_readers === "org_and_team_admins") {
    out.push("Team admins can also read prompts and transcripts in their own teams.");
  }
  if (patch.telemetry_retention_days !== undefined) {
    out.push(`Recorded agent telemetry is kept for ${patch.telemetry_retention_days} days.`);
  }
  if (patch.telemetry_self_delete === true) {
    out.push("Each person can delete their own recorded events, prompts and transcripts from My usage. Their daily spend totals, seats and plan decisions stay.");
  } else if (patch.telemetry_self_delete === false) {
    out.push("Only org owners can delete a person's recorded agent work.");
  }
  return out;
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
  return [...out, ...artifactSentences(patch), ...telemetrySentences(patch)];
}

/** What a change to artifacts means, one sentence per key. */
function artifactSentences(patch: PolicyPatch): string[] {
  const out: string[] = [];
  if (patch.artifacts === "off") {
    out.push("Members stop publishing and sharing pages. Pages already shared stay readable until their owners unshare them.");
  } else if (patch.artifacts === "on") {
    out.push("Members may publish and share pages again.");
  }
  if (patch.artifact_audiences) {
    out.push(`Pages may be shared with ${audienceWords(patch.artifact_audiences)}.`);
    if (!patch.artifact_audiences.includes("public_link")) out.push("No page may have a public link.");
  }
  if (patch.artifact_people_outside_org === true) {
    out.push("Members may invite people outside the organization to a single page by email.");
  } else if (patch.artifact_people_outside_org === false) {
    out.push("Members may no longer invite people outside the organization.");
  }
  if (patch.artifact_agent_publish) {
    const label = AGENT_PUBLISH.find((item) => item.value === patch.artifact_agent_publish)?.label ?? "";
    out.push(`Agents publishing a page: ${label.toLowerCase()}.`);
  }
  if (patch.artifact_agent_comments) {
    const label = AGENT_COMMENTS.find((item) => item.value === patch.artifact_agent_comments)?.label ?? "";
    out.push(`Agents answering comments: ${label.toLowerCase()}.`);
  }
  for (const key of PAGE_RETENTION_KEYS) {
    if (!(key in patch)) continue;
    const days = patch[key];
    const kind = key === "artifact_retention_days_private" ? "Private" : "Shared";
    out.push(
      days === null || days === undefined
        ? `${kind} pages are kept until their owners delete them.`
        : `${kind} pages are deleted ${days} days after their last change, then erased for good 30 days later.`,
    );
  }
  return out;
}

const PAGE_RETENTION = { min: 7, max: 3650 };
const PAGE_RETENTION_KEYS = ["artifact_retention_days_private", "artifact_retention_days_shared"] as const;
/** An empty field keeps pages forever; NaN is text that is not a whole number. */
const pageRetentionValid = (days: number | null) => days === null || (Number.isInteger(days) && days >= PAGE_RETENTION.min && days <= PAGE_RETENTION.max);
/** Whether `after` deletes sooner than `before`; null keeps forever. */
export const pageRetentionShorter = (before: number | null, after: number | null) =>
  after !== null && !Number.isNaN(after) && (before === null || after < before);

const RETENTION = { min: 30, max: 730 };
const retentionValid = (days: number) => Number.isInteger(days) && days >= RETENTION.min && days <= RETENTION.max;

function Row({ title, sentence, children }: { title: string; sentence: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-4 py-4">
      <div className="min-w-0 max-w-2xl flex-1 basis-56">
        <h2 className="text-ui font-medium">{title}</h2>
        <p className="mt-1 text-meta text-muted-foreground">{sentence}</p>
      </div>
      <div className="max-w-full shrink-0">{children}</div>
    </div>
  );
}

const ON_OFF = (on: boolean) => (on ? "On" : "Off");
const labelIn = <T extends string>(options: { value: T; label: string }[], value: T) => options.find((option) => option.value === value)?.label ?? value;
const daysWords = (days: number | null) => (days === null ? "Kept until their owner deletes them" : `${days} days`);

/** One rule of the policy as a member reads it. */
function Fact({ title, sentence, value }: { title: string; sentence: string; value: string }) {
  return (
    <div className="grid gap-x-6 gap-y-1 px-4 py-4 @min-[640px]/main:grid-cols-[minmax(0,1fr)_18rem]">
      <dt className="text-ui font-medium">{title}</dt>
      <dd className="max-w-2xl text-meta text-muted-foreground">{sentence}</dd>
      <dd className="min-w-0 text-ui break-words @min-[640px]/main:col-start-2 @min-[640px]/main:row-span-2 @min-[640px]/main:row-start-1">{value}</dd>
    </div>
  );
}

function Facts({ title, sentence, children }: { title: string; sentence: string; children: React.ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-1 text-ui font-semibold">{title}</h2>
      <p className="mb-3 text-meta text-muted-foreground">{sentence}</p>
      <dl className="divide-y divide-border rounded-card border border-border">{children}</dl>
    </section>
  );
}

/** The policy in words, for a member it applies to: what is recorded, who can read it, and what may leave their Mac. */
function PolicyFacts({ policy }: { policy: Policy }) {
  const { telemetry_level: level, telemetry_scope: scope } = policy;
  return (
    <div className="flex flex-col gap-6">
      <Facts title="Agent telemetry" sentence="What Bridge records of the agent work of the people the organization manages. Guests are never recorded.">
        <Fact
          title="What is recorded"
          sentence={level === 0 ? "Nothing leaves members' Macs." : TELEMETRY_LEVELS.filter((item) => item.level >= 1 && item.level <= level).map((item) => item.adds).join(" ")}
          value={level === 0 ? "Nothing" : recordedNames(level)}
        />
        <Fact
          title="Repositories"
          sentence="Where Activity, Prompts and Transcripts are recorded, when they are on. Usage is recorded everywhere."
          value={scope.repositories === null ? "Every repository" : scope.repositories.length === 0 ? "None" : scope.repositories.join(", ")}
        />
        <Fact
          title="Members can see"
          sentence="You can always see your own. Totals never name anyone else."
          value={labelIn(VISIBILITY_OPTIONS, policy.telemetry_member_visibility)}
        />
        <Fact
          title="Who can read prompts and transcripts"
          sentence="Every time someone reads one, it is written to the audit log."
          value={labelIn(READER_OPTIONS, policy.telemetry_content_readers)}
        />
        <Fact title="Recorded data is kept for" sentence="Older data is deleted." value={`${policy.telemetry_retention_days} days`} />
        <Fact title="People can delete their own agent data" sentence="From My usage, when it is on. Org owners can always delete everything." value={ON_OFF(policy.telemetry_self_delete)} />
      </Facts>
      <Facts title="Sync" sentence="What may leave members' Macs for Bridge Cloud.">
        <Fact
          title="What may sync"
          sentence="For the organization, its teams and the people it manages."
          value={policy.collections_allowed === null ? "Everything" : listWords(policy.collections_allowed)}
        />
        <Fact title="Memories about people" sentence="Whether memories about you may be in your own cloud copy." value={ON_OFF(policy.about_me_memory === "allowed")} />
        <Fact title="Personal sync" sentence="Whether your own data may sync. Team and organization rules reach you either way." value={ON_OFF(policy.personal_sync === "allowed")} />
        <Fact title="Sharing needs a team admin" sentence="Whether a rule shared into a team waits for its team admin. A team's own setting wins over this." value={ON_OFF(policy.share_needs_team_admin)} />
      </Facts>
      <Facts title="Published pages" sentence="Who pages from Bridge may be shared with.">
        <Fact
          title="Publishing"
          sentence="Who a page may be shared with, when publishing is on."
          value={policy.artifacts === "off" ? "Off" : `On, with ${audienceWords(policy.artifact_audiences)}`}
        />
        <Fact title="People outside the organization" sentence="Whether someone outside may be invited to one page by email." value={policy.artifact_people_outside_org ? "Allowed" : "Not allowed"} />
        <Fact title="Agents publishing" sentence="Whether an agent may publish a page for you." value={labelIn(AGENT_PUBLISH, policy.artifact_agent_publish)} />
        <Fact title="Agents answering comments" sentence="Whether a comment on a shared page may start an agent." value={labelIn(AGENT_COMMENTS, policy.artifact_agent_comments)} />
        <Fact title="Private pages" sentence="How long after their last change they are deleted." value={daysWords(policy.artifact_retention_days_private)} />
        <Fact title="Shared pages" sentence="How long after their last change they are deleted." value={daysWords(policy.artifact_retention_days_shared)} />
      </Facts>
    </div>
  );
}

/** The organization's policy: org owners and admins change it, everyone else reads it. */
export function PolicyScreen(props: ScreenProps) {
  return runsOrg(props.org) ? <PolicyEditor {...props} /> : <PolicyReader {...props} />;
}

function PolicyReader({ api, org }: ScreenProps) {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    api.policy(org.id).then(
      (next) => live && setPolicy(next),
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, org.id]);
  return (
    <section aria-labelledby="policy-title">
      <Heading
        id="policy-title"
        title="Policy"
        description={`What ${org.name} records, who can read it, and what may leave your Mac for Bridge Cloud. Its owners and admins set it.`}
      />
      <Notice error={error} />
      {policy ? (
        <PolicyFacts policy={policy} />
      ) : error ? null : (
        <SkeletonRegion label="Policy">
          <SkeletonRows rows={4} />
        </SkeletonRegion>
      )}
    </section>
  );
}

function PolicyEditor({ api, org }: ScreenProps) {
  const [saved, setSaved] = useState<Policy | null>(null);
  const [draft, setDraft] = useState<Policy | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [confirming, setConfirming] = useState(false);
  const [removingRecords, setRemovingRecords] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The scope as typed, one pattern per line; the draft holds its parsed list.
  const [scopeText, setScopeText] = useState("");
  const [typed, setTyped] = useState("");
  // What was typed in a page retention field that is not a number yet, so it stays on screen.
  const [draftText, setDraftText] = useState<Partial<Record<(typeof PAGE_RETENTION_KEYS)[number], string>>>({});

  const showPolicy = (policy: Policy) => {
    setSaved(policy);
    setDraft(policy);
    setDraftText({});
    setScopeText((policy.telemetry_scope.repositories ?? []).join("\n"));
  };

  const load = useCallback(async () => {
    try {
      showPolicy(await api.policy(org.id));
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, [api, org.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = saved && draft ? policyChanges(saved, draft) : {};
  const changed = Object.keys(patch).length > 0;
  const limited = draft?.collections_allowed ?? null;
  const scoped = draft?.telemetry_scope.repositories ?? null;
  const retentionOk = draft ? retentionValid(draft.telemetry_retention_days) : true;
  // Shortening retention, and who may delete their own data, are the org owner's to change.
  const isOwner = org.role === "org_owner";
  const ownerNeeded = !isOwner && saved !== null && draft !== null && draft.telemetry_retention_days < saved.telemetry_retention_days;
  const pageRetentionOk = draft ? PAGE_RETENTION_KEYS.every((key) => pageRetentionValid(draft[key])) : true;
  const pageOwnerNeeded =
    !isOwner && saved !== null && draft !== null && PAGE_RETENTION_KEYS.some((key) => pageRetentionShorter(saved[key], draft[key]));
  const mustType = saved && draft ? typedConfirmation(saved.telemetry_level, draft.telemetry_level) : null;

  const save = async () => {
    if (!changed || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await api.updatePolicy(org.id, patch);
      showPolicy(next);
      setConfirming(false);
      setTyped("");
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
      <div className="mb-4 flex flex-col gap-2 empty:hidden">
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
          <h2 id="artifacts-title" className="mt-6 mb-1 text-ui font-semibold">
            Published pages
          </h2>
          <p className="mb-3 text-meta text-muted-foreground">
            Who members may share pages with. Bridge Cloud refuses anything wider. Narrowing pauses access it no longer allows on the next request, without deleting it, so allowing it again restores it.
          </p>
          <div className="divide-y divide-border rounded-card border border-border" aria-labelledby="artifacts-title" role="group">
            <Row title="Publishing" sentence="Off stops publishing and sharing, and pauses every share. Removing access is always allowed.">
              <Switch
                aria-label="Members may publish and share pages"
                checked={draft.artifacts === "on"}
                onCheckedChange={(on) => setDraft({ ...draft, artifacts: on ? "on" : "off" })}
              />
            </Row>
            <Row title="Who pages may be shared with" sentence="A public link needs no sign-in, so it is off unless chosen here.">
              <div className="flex flex-col gap-2" role="group" aria-label="Who pages may be shared with">
                {AUDIENCES.map((item) => (
                  <label key={item.value} className="flex items-center gap-2 text-ui">
                    <Checkbox
                      checked={draft.artifact_audiences.includes(item.value)}
                      disabled={draft.artifacts === "off"}
                      onCheckedChange={(checked) =>
                        setDraft({
                          ...draft,
                          artifact_audiences: AUDIENCES.map((entry) => entry.value).filter((value) =>
                            value === item.value ? checked === true : draft.artifact_audiences.includes(value),
                          ),
                        })
                      }
                    />
                    {item.label}
                  </label>
                ))}
              </div>
            </Row>
            <Row
              title="People outside the organization"
              sentence="On, members may invite someone by email to one page. They never join the organization."
            >
              <Switch
                aria-label="Members may invite people outside the organization"
                checked={draft.artifact_people_outside_org}
                disabled={draft.artifacts === "off" || !draft.artifact_audiences.includes("people")}
                onCheckedChange={(on) => setDraft({ ...draft, artifact_people_outside_org: on })}
              />
            </Row>
            <Row title="Agents publishing" sentence="Whether an agent may publish a page for a member.">
              <SelectField
                label="Agents publishing"
                className="w-72 max-w-full"
                value={draft.artifact_agent_publish}
                onChange={(value) => setDraft({ ...draft, artifact_agent_publish: value as Policy["artifact_agent_publish"] })}
                options={AGENT_PUBLISH}
              />
            </Row>
            <Row title="Agents answering comments" sentence="Whether a comment on a shared page may start an agent.">
              <SelectField
                label="Agents answering comments"
                className="w-72 max-w-full"
                value={draft.artifact_agent_comments}
                onChange={(value) => setDraft({ ...draft, artifact_agent_comments: value as Policy["artifact_agent_comments"] })}
                options={AGENT_COMMENTS}
              />
            </Row>
            {PAGE_RETENTION_KEYS.map((key) => {
              const shared = key === "artifact_retention_days_shared";
              const value = draft[key];
              const bad = !pageRetentionValid(value) || (!isOwner && saved !== null && pageRetentionShorter(saved[key], value));
              return (
                <Row
                  key={key}
                  title={shared ? "Delete shared pages after" : "Delete private pages after"}
                  sentence={`${shared ? "Pages shared with anyone, or in a team or the organization." : "Pages only their owner can open."} Counted from the last change. Empty keeps them. ${PAGE_RETENTION.min} to ${PAGE_RETENTION.max} days.`}
                >
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={shared ? "Days to keep shared pages" : "Days to keep private pages"}
                      aria-invalid={bad ? true : undefined}
                      aria-describedby={bad ? "page-retention-hint" : undefined}
                      className="w-24"
                      inputMode="numeric"
                      placeholder="Keep"
                      value={value === null ? "" : Number.isNaN(value) ? (draftText[key] ?? "") : String(value)}
                      onChange={(event) => {
                        const text = event.target.value.trim();
                        setDraftText({ ...draftText, [key]: event.target.value });
                        setDraft({ ...draft, [key]: text === "" ? null : /^\d+$/.test(text) ? Number(text) : Number.NaN });
                      }}
                    />
                    <span className="text-ui text-muted-foreground">days</span>
                  </div>
                </Row>
              );
            })}
          </div>
          {pageRetentionOk ? null : (
            <p id="page-retention-hint" className="mt-2 text-meta text-destructive">
              Keep pages between {PAGE_RETENTION.min} and {PAGE_RETENTION.max} days, or leave the field empty to keep them.
            </p>
          )}
          {pageRetentionOk && pageOwnerNeeded ? (
            <p id="page-retention-hint" className="mt-2 text-meta text-destructive">
              Only org owners can delete pages sooner. You can keep them longer.
            </p>
          ) : null}
          <h2 id="telemetry-title" className="mt-6 mb-1 text-ui font-semibold">
            Agent telemetry
          </h2>
          <p className="mb-3 text-meta text-muted-foreground">
            How much of their agent work Bridge records for the people the organization manages, and who may look.
            Guests are never recorded. Each person sees the level in Bridge and is told when it rises.
          </p>
          <div className="divide-y divide-border rounded-card border border-border" aria-labelledby="telemetry-title" role="group">
            <div className="px-4 py-4">
              <h3 id="telemetry-level-title" className="text-ui font-medium">
                What is recorded
              </h3>
              <p className="mt-1 text-meta text-muted-foreground">Each level records everything above it, plus what it lists.</p>
              <RadioGroup
                aria-labelledby="telemetry-level-title"
                value={String(draft.telemetry_level)}
                onValueChange={(value) => setDraft({ ...draft, telemetry_level: Number(value) as TelemetryLevel })}
              >
                <div className="mt-3 flex flex-col gap-3">
                  {TELEMETRY_LEVELS.map((item) => {
                    // One level is chosen; every level from Usage up to it is recorded too.
                    const included = item.level >= 1 && item.level < draft.telemetry_level;
                    const markId = `telemetry-included-${item.level}`;
                    return (
                      <label key={item.level} className="flex items-start gap-3">
                        <Radio
                          value={String(item.level)}
                          aria-label={item.name}
                          aria-describedby={included ? markId : undefined}
                          className="mt-0.5"
                        />
                        <span className="min-w-0">
                          <span className="flex flex-wrap items-center gap-x-2">
                            <span className="text-ui font-medium">{item.name}</span>
                            {included ? (
                              <span id={markId} className="inline-flex items-center gap-1 text-meta text-muted-foreground">
                                <Check aria-hidden="true" size={12} strokeWidth={2.25} className="text-foreground" />
                                Included with {levelName(draft.telemetry_level)}
                              </span>
                            ) : null}
                          </span>
                          <span className={`block text-meta ${included ? "text-foreground" : "text-muted-foreground"}`}>
                            {item.adds}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </RadioGroup>
            </div>
            <Row
              title="Repositories"
              sentence="Activity, Prompts and Transcripts are recorded only in these. Usage is recorded everywhere, so spend is always complete."
            >
              <div className="flex w-72 max-w-full flex-col gap-2">
                <SelectField
                  label="Repositories"
                  value={scoped === null ? "all" : "some"}
                  onChange={(value) => {
                    const repositories = value === "all" ? null : parseRepositories(scopeText);
                    setDraft({ ...draft, telemetry_scope: { repositories } });
                  }}
                  options={[
                    { value: "all", label: "Every repository" },
                    { value: "some", label: "Only these repositories" },
                  ]}
                />
                {scoped !== null ? (
                  <>
                    <Label htmlFor="telemetry-repositories">One owner/name per line, * for any</Label>
                    <Textarea
                      id="telemetry-repositories"
                      rows={4}
                      placeholder={"acme/*\nacme-labs/api"}
                      value={scopeText}
                      onChange={(event) => {
                        setScopeText(event.target.value);
                        setDraft({ ...draft, telemetry_scope: { repositories: parseRepositories(event.target.value) } });
                      }}
                    />
                  </>
                ) : null}
              </div>
            </Row>
            <Row title="Members can see" sentence="Beyond their own usage, which everyone can always see. Totals cover teams, repositories, outcomes, budgets and insights, and never name anyone else.">
              <SelectField
                label="Members can see"
                className="w-72 max-w-full"
                value={draft.telemetry_member_visibility}
                onChange={(value) =>
                  setDraft({ ...draft, telemetry_member_visibility: value as Policy["telemetry_member_visibility"] })
                }
                options={VISIBILITY_OPTIONS}
              />
            </Row>
            <Row title="Who can read prompts and transcripts" sentence="Every time someone reads one, it is written to the audit log.">
              <SelectField
                label="Who can read prompts and transcripts"
                className="w-72 max-w-full"
                value={draft.telemetry_content_readers}
                onChange={(value) =>
                  setDraft({ ...draft, telemetry_content_readers: value as Policy["telemetry_content_readers"] })
                }
                options={READER_OPTIONS}
              />
            </Row>
            <Row title="Keep recorded data for" sentence={`Between ${RETENTION.min} and ${RETENTION.max} days. Older data is deleted.`}>
              <div className="flex items-center gap-2">
                <Input
                  aria-label="Days to keep recorded data"
                  aria-invalid={retentionOk && !ownerNeeded ? undefined : true}
                  aria-describedby={retentionOk && !ownerNeeded ? undefined : "telemetry-retention-hint"}
                  className="w-24"
                  inputMode="numeric"
                  value={Number.isNaN(draft.telemetry_retention_days) ? "" : String(draft.telemetry_retention_days)}
                  onChange={(event) => {
                    const text = event.target.value.trim();
                    setDraft({ ...draft, telemetry_retention_days: /^\d+$/.test(text) ? Number(text) : Number.NaN });
                  }}
                />
                <span className="text-ui text-muted-foreground">days</span>
              </div>
            </Row>
            <Row
              title="People can delete their own agent data"
              sentence={`On, each person can delete the events, prompts and transcripts recorded of their agent work from My usage; their daily spend totals stay. Org owners can always delete everything.${isOwner ? "" : " Only org owners can change this."}`}
            >
              <Switch
                aria-label="People can delete their own agent data"
                disabled={!isOwner}
                checked={draft.telemetry_self_delete}
                onCheckedChange={(on) => setDraft({ ...draft, telemetry_self_delete: on })}
              />
            </Row>
          </div>
          {retentionOk ? null : (
            <p id="telemetry-retention-hint" className="mt-2 text-meta text-destructive">
              Keep recorded data between {RETENTION.min} and {RETENTION.max} days.
            </p>
          )}
          {retentionOk && ownerNeeded ? (
            <p id="telemetry-retention-hint" className="mt-2 text-meta text-destructive">
              Only org owners can keep recorded data for fewer days. You can keep it longer.
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            <Button disabled={!changed || !retentionOk || ownerNeeded || !pageRetentionOk || pageOwnerNeeded} onClick={() => setConfirming(true)}>
              Review changes
            </Button>
            <Button variant="ghost" disabled={!changed} onClick={() => saved && showPolicy(saved)}>
              Discard
            </Button>
            {/* It acts on the saved policy, so unsaved edits would make it misleading. */}
            <Button
              variant="destructive-ghost"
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
          {org.role === "org_owner" ? <TelemetryData api={api} org={org} /> : null}
        </>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title="Change the policy?"
        description="This is what changes for members. Nothing already in Bridge Cloud is deleted by saving."
        confirmLabel="Save policy"
        busy={busy}
        confirmDisabled={mustType !== null && typed.trim().toLowerCase() !== mustType}
        error={actionError}
        onClose={() => {
          setConfirming(false);
          setActionError(null);
          setTyped("");
        }}
        onConfirm={() => void save()}
      >
        <ul className="flex list-disc flex-col gap-2 pl-5 text-ui" aria-label="What changes">
          {changeSentences(patch).map((sentence) => (
            <li key={sentence}>{sentence}</li>
          ))}
        </ul>
        {mustType ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor="telemetry-confirm">
              People's {mustType === "prompts" ? "prompts" : "prompts, agent replies and tool output"} will be readable
              here. Type {mustType} to confirm.
            </Label>
            <Input
              id="telemetry-confirm"
              autoComplete="off"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
        ) : null}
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
