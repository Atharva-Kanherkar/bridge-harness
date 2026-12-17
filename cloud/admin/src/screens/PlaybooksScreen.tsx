import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import type { Api, Playbook, PlaybookInput, PlaybookKind, PlaybookMetric, PlaybookPeople, PlaybookResult, PlaybookReview, PlaybookRuleKind, ReachingPlaybook } from "../api";
import type { OrgView, ScreenProps } from "../Console";
import { takeDraft, type PlaybookDraft } from "../playbookDraft";
import { bytesOf, renderBody, teamLine, verbOf } from "../playbookLine";
import { SEAT_HARNESSES } from "../seatPlans";
import { Heading, Notice } from "../ui";
import { formatCost, formatCount, harnessName } from "../usage";
import { TRACK } from "./OverviewScreen";

/**
 * Playbooks (#1440): rules and recommendations admins publish to a team or
 * the whole organization. An admin writes one by hand, or decides a member's
 * proposal; a published rule reaches every agent of the team at its next
 * sync, Required ones locked. Each live one has a before and after card.
 * Members propose, and see what they proposed and what reaches them.
 */

const KIND_LABELS: Record<PlaybookKind, string> = { rule: "Rule", mcp_setup: "MCP setup", model_default: "Model default" };
const RULE_KIND_LABELS: Record<PlaybookRuleKind, string> = { code_prefer: "Write code this way", review_prefer: "Reviews: prefer", review_avoid: "Reviews: avoid" };
const STATUS_LABELS: Record<Playbook["status"], string> = {
  candidate: "Waiting for review",
  active: "Active",
  flagged: "Flagged",
  dismissed: "Declined",
  withdrawn: "Withdrawn",
  retired: "Retired",
};
const METRIC_LABELS: Record<PlaybookMetric["kind"], string> = {
  tool_failure_rate: "Failures of one tool",
  turn_failure_rate: "Failed turns",
  denial_rate: "Denied approvals",
  cost_per_session: "Cost per session",
};
const VERDICT_LABELS: Record<PlaybookResult["verdict"], string> = {
  measuring: "Measuring",
  likely_helped: "Likely helped",
  no_detectable_change: "No detectable change",
  likely_hurt: "Likely hurt",
  not_enough_data: "Not enough data",
};
const NO_DATA_LABELS: Record<NonNullable<PlaybookResult["reason"]>, string> = {
  too_few_sessions: "fewer than 30 sessions on one side",
  too_few_people: "fewer than 5 people on one side",
  too_few_observations: "fewer than 30 of what it counts (calls, turns or approvals) in one window",
  delivery_unknown: "too few of the team's sessions were sent at Activity or above to tell whether agents got it",
  no_comparison: "it reaches everyone, so there is nobody to compare with",
  no_metric: "it names no number to move",
  pretrend: "the team was already changing before it was published",
  not_adopted: "fewer than 30% of the team's sessions got it",
};
const FLAG_LABELS = { hurt: "Flagged: the number it should move got worse", unused: "Flagged: no session got it in two weeks" } as const;

const percent = (value: number) => `${Math.round(value * 100)}%`;
const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "never");
const nameOf = (people: PlaybookPeople, id: string) => people[id]?.name || people[id]?.email || "Someone";
/** Harnesses a model default can name. */
const MODEL_HARNESSES = SEAT_HARNESSES.filter((harness) => harness !== "other");

/**
 * Exactly what an agent is given: the verb the desktop adds, the text on one
 * line, and every path it is limited to. Shown wherever a rule is decided, so
 * nothing in a proposal reaches agents unseen.
 */
function RuleAsSent({ playbook, text }: { playbook: Pick<Playbook, "rule_kind" | "path_globs">; text: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-control border border-border px-3 py-2" data-rendered>
      <p className="text-meta text-muted-foreground">Agents read</p>
      <p className="whitespace-pre-wrap break-words font-mono text-meta">{`${verbOf(playbook.rule_kind)}: ${renderBody(text)}`}</p>
      {playbook.path_globs.length > 0 ? (
        <>
          <p className="text-meta text-muted-foreground">{playbook.path_globs.length === 1 ? "Only in this path" : `Only in these ${playbook.path_globs.length} paths`}</p>
          <ul className="flex flex-col gap-0.5" aria-label="Paths">
            {playbook.path_globs.map((glob, index) => (
              <li key={`${index}:${glob}`} className="break-all font-mono text-meta">
                {glob}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-meta text-muted-foreground">In every path</p>
      )}
    </div>
  );
}

/** Where a playbook can go: the whole organization, or a team. */
interface Target {
  id: string;
  name: string;
}

const isAdmin = (org: OrgView) => org.role === "org_owner" || org.role === "org_admin";
const runs = (org: OrgView) => isAdmin(org) || org.teamAdmin === true;

/** The targets the person may write for (admins) or propose to (everyone). */
async function targetsFor(api: Api, org: OrgView): Promise<{ write: Target[]; propose: Target[] }> {
  const me = await api.me();
  const whole = { id: org.ownerId, name: `${org.name} (whole organization)` };
  const teams = me.owners.filter((owner) => owner.kind === "team" && owner.org_id === org.id);
  const propose = [whole, ...teams.map((team) => ({ id: team.id, name: team.name }))];
  if (isAdmin(org)) {
    const all = await api.teams(org.id);
    return { write: [whole, ...all.map((team) => ({ id: team.id, name: team.name }))], propose };
  }
  return { write: teams.filter((team) => team.role === "team_admin").map((team) => ({ id: team.id, name: team.name })), propose };
}

function Field({ id, label, hint, children }: { id?: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-meta text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-card border border-dashed border-border px-4 py-6 text-center text-ui text-muted-foreground">{children}</p>;
}

const TEXTAREA = "min-h-28 w-full rounded-control border border-input bg-background px-3 py-2 text-ui";

/** New playbook (admins) or Propose a playbook (anyone). */
function ComposerDialog({
  api,
  orgId,
  mode,
  targets,
  draft,
  onClose,
  onDone,
}: {
  api: Api;
  orgId: string;
  mode: "write" | "propose";
  targets: Target[];
  draft: PlaybookDraft | null;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [kind, setKind] = useState<PlaybookKind>("rule");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [target, setTarget] = useState(targets[0]?.id ?? "");
  const [ruleKind, setRuleKind] = useState<PlaybookRuleKind>("code_prefer");
  const [globs, setGlobs] = useState("");
  const [required, setRequired] = useState(false);
  const [metric, setMetric] = useState<PlaybookMetric["kind"] | "none">(draft?.metric?.kind ?? "none");
  const [tool, setTool] = useState(draft?.metric?.kind === "tool_failure_rate" ? draft.metric.tool : "");
  const [reason, setReason] = useState(draft?.reason ?? "");
  const [harness, setHarness] = useState<string>(MODEL_HARNESSES[0]);
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const input = (): PlaybookInput => {
    const body: PlaybookInput = { kind, target_owner_id: target, title: title.trim(), text: text.trim() };
    if (kind === "rule") {
      body.rule_kind = ruleKind;
      const paths = globs.split(",").map((item) => item.trim()).filter(Boolean);
      if (paths.length > 0) body.path_globs = paths;
      if (mode === "write") body.required = required;
    }
    if (kind === "model_default") {
      body.harness = harness;
      body.model = model.trim();
    }
    if (metric !== "none") body.primary_metric = metric === "tool_failure_rate" ? { kind: metric, tool: tool.trim() } : { kind: metric };
    if (reason.trim()) body.reason = reason.trim();
    return body;
  };

  const submit = async (publish: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const made = mode === "propose" ? await api.proposePlaybook(orgId, input()) : await api.createPlaybook(orgId, input(), publish);
      onDone(mode === "propose" ? `Proposed: ${made.title}. An admin decides it.` : publish ? `Published: ${made.title}. It reaches agents at their next sync.` : `Saved for review: ${made.title}.`);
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
          aria-label={mode === "propose" ? "Propose a playbook" : "New playbook"}
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(true);
          }}
        >
          <DialogHeader>
            <DialogTitle>{mode === "propose" ? "Propose a playbook" : "New playbook"}</DialogTitle>
            <DialogDescription>
              {mode === "propose"
                ? "An admin of the team reviews it, and may edit, publish or decline it. You see what they decide."
                : "Written by hand: no evidence is needed. A rule reaches every agent of the team at its next sync."}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <SelectField label="Kind" value={kind} onChange={(next) => setKind(next as PlaybookKind)} options={Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }))} />
            <SelectField label="For" value={target} onChange={setTarget} options={targets.map((item) => ({ value: item.id, label: item.name }))} />
            <Field id="playbook-title" label="Title">
              <Input id="playbook-title" value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} />
            </Field>
            <Field id="playbook-text" label="Text" hint={kind === "rule" ? "Exactly what agents read, in every chat." : "What people see on the recommendation."}>
              <textarea id="playbook-text" className={TEXTAREA} value={text} maxLength={2000} onChange={(event) => setText(event.target.value)} />
            </Field>
            {kind === "rule" ? (
              <>
                <SelectField label="Rule" value={ruleKind} onChange={(next) => setRuleKind(next as PlaybookRuleKind)} options={Object.entries(RULE_KIND_LABELS).map(([value, label]) => ({ value, label }))} />
                <Field id="playbook-globs" label="Paths (optional)" hint="Comma separated, such as payments/**">
                  <Input id="playbook-globs" value={globs} onChange={(event) => setGlobs(event.target.value)} />
                </Field>
                {mode === "write" ? (
                  <SelectField label="Enforcement"
                    value={required ? "required" : "guidance"}
                    onChange={(next) => setRequired(next === "required")}
                    options={[
                      { value: "guidance", label: "Guidance: members can switch it off for themselves" },
                      { value: "required", label: "Required: locked, members cannot switch it off" },
                    ]}
                  />
                ) : null}
              </>
            ) : null}
            {kind === "model_default" ? (
              <>
                <SelectField label="Harness" value={harness} onChange={setHarness} options={MODEL_HARNESSES.map((value) => ({ value, label: harnessName(value) }))} />
                <Field id="playbook-model" label="Model" hint="As the harness names it, such as claude-sonnet-5-5">
                  <Input id="playbook-model" value={model} maxLength={120} onChange={(event) => setModel(event.target.value)} />
                </Field>
              </>
            ) : null}
            <SelectField label="The number it should move (optional)"
              value={metric}
              onChange={(next) => setMetric(next as typeof metric)}
              options={[{ value: "none", label: "None: show reach and use only" }, ...Object.entries(METRIC_LABELS).map(([value, label]) => ({ value, label }))]}
            />
            {metric === "tool_failure_rate" ? (
              <Field id="playbook-tool" label="Tool">
                <Input id="playbook-tool" value={tool} maxLength={128} onChange={(event) => setTool(event.target.value)} />
              </Field>
            ) : null}
            <Field id="playbook-reason" label="Why (optional)">
              <Input id="playbook-reason" value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
            </Field>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            {mode === "write" ? (
              <Button type="button" variant="outline" disabled={busy} onClick={() => void submit(false)}>
                Save for review
              </Button>
            ) : null}
            <Button type="submit" disabled={busy || (kind === "model_default" && !model.trim())} className={pendingClass(busy) || undefined}>
              {mode === "propose" ? "Propose" : "Publish"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** What a reviewer weighs, and the publish itself, for one candidate. */
function ReviewDialog({
  api,
  orgId,
  playbook,
  people,
  targetName,
  suggested,
  onClose,
  onDone,
}: {
  api: Api;
  orgId: string;
  playbook: Playbook;
  people: PlaybookPeople;
  targetName: string;
  /** The live playbook an agent's draft suggests replacing, preselected. */
  suggested: Playbook | null;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [review, setReview] = useState<PlaybookReview | null>(null);
  const [text, setText] = useState(playbook.text);
  const [required, setRequired] = useState(playbook.required);
  const [replaces, setReplaces] = useState<string | null>(suggested?.playbook_id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    api.reviewPlaybook(orgId, playbook.playbook_id).then(setReview, setError);
  }, [api, orgId, playbook.playbook_id]);

  const tokens = Math.ceil(text.trim().length / 4);
  const total = review ? review.context.live_tokens + (playbook.kind === "rule" ? tokens : 0) : 0;
  // The desktop's real cap: the rendered team section in UTF-8 bytes. Past
  // it, at least one team rule is left out of every chat.
  const line = teamLine({
    id: playbook.playbook_id,
    required,
    owner_name: review?.section.owner_name ?? null,
    path_globs: playbook.path_globs,
    rule_kind: playbook.rule_kind,
    text: text.trim(),
  });
  const sectionBytes = review ? review.section.bytes + (playbook.kind === "rule" ? bytesOf(line) + 1 : 0) : 0;
  const dropped = review !== null && playbook.kind === "rule" && sectionBytes > review.section.budget;

  const publish = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const edits: Parameters<Api["publishPlaybook"]>[2] = {};
      if (text.trim() !== playbook.text) edits.text = text.trim();
      if (playbook.kind === "rule" && required !== playbook.required) edits.required = required;
      if (replaces !== null) edits.replaces = replaces;
      const published = await api.publishPlaybook(orgId, playbook.playbook_id, edits);
      onDone(`Published: ${published.title}. It reaches agents at their next sync.`);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup>
        <div role="group" aria-label="Review playbook" className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle>{playbook.title}</DialogTitle>
            <DialogDescription>
              {`${KIND_LABELS[playbook.kind]} for ${targetName}.`}
              {playbook.source === "member" ? ` From ${nameOf(people, playbook.author_person_id)}.` : ""}
              {playbook.source === "agent" ? ` ${agentLabel(playbook)}.` : ""}
              {playbook.reason ? ` Why: ${playbook.reason}` : ""}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <Field id="review-text" label="Exact text">
              <textarea id="review-text" className={TEXTAREA} value={text} maxLength={2000} onChange={(event) => setText(event.target.value)} />
            </Field>
            {playbook.kind === "rule" ? <RuleAsSent playbook={playbook} text={text} /> : null}
            {playbook.kind === "model_default" ? <p className="text-ui" data-model>{`Model: ${playbook.model ?? "none"} on ${harnessName(playbook.harness)}`}</p> : null}
            {playbook.kind === "rule" ? (
              <SelectField label="Enforcement"
                value={required ? "required" : "guidance"}
                onChange={(next) => setRequired(next === "required")}
                options={[
                  { value: "guidance", label: "Guidance" },
                  { value: "required", label: "Required (locked)" },
                ]}
              />
            ) : null}
            {review === null ? (
              error ? null : (
                <SkeletonRegion label="Reading reach and context">
                  <SkeletonRows rows={2} />
                </SkeletonRegion>
              )
            ) : (
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ui" aria-label="Review figures">
                <dt className="text-muted-foreground">Reach</dt>
                <dd data-review="reach">{`Would have applied in ${formatCount(review.reach.sessions)} sessions, ${formatCount(review.reach.people)} people, in the last ${review.reach.days} days`}</dd>
                <dt className="text-muted-foreground">Context cost</dt>
                <dd data-review="context">
                  {playbook.kind === "rule"
                    ? `+${formatCount(tokens)} tokens in every chat; always-on rules would be ${formatCount(total)} of a ${formatCount(review.context.budget)} budget`
                    : "None: a recommendation is never sent to agents"}
                </dd>
                {playbook.kind === "rule" ? (
                  <>
                    <dt className="text-muted-foreground">Team rules section</dt>
                    <dd data-review="bytes">
                      {`${formatCount(sectionBytes)} of the ${formatCount(review.section.budget)} bytes the desktop sends with every chat`}
                      {dropped ? (
                        <span className="block text-destructive">Over the cap: the desktop leaves at least one team rule out of every chat. Shorten a rule or replace one.</span>
                      ) : null}
                    </dd>
                  </>
                ) : null}
              </dl>
            )}
            {suggested && !review?.conflicts.some((conflict) => conflict.playbook_id === suggested.playbook_id) ? (
              <label className="flex items-center gap-2 text-ui">
                <input type="checkbox" checked={replaces === suggested.playbook_id} onChange={(event) => setReplaces(event.target.checked ? suggested.playbook_id : null)} />
                {`Replace this one: ${suggested.title} (suggested by the agent)`}
              </label>
            ) : null}
            {review && review.conflicts.length > 0 ? (
              <fieldset className="flex flex-col gap-2" aria-label="Conflicts">
                <legend className="text-ui font-medium">Overlaps a live rule</legend>
                {review.conflicts.map((conflict) =>
                  // Only a rule on the same target can be replaced; the others are a warning.
                  conflict.target_owner_id === playbook.target_owner_id ? (
                    <label key={conflict.playbook_id} className="flex items-center gap-2 text-ui">
                      <input
                        type="checkbox"
                        checked={replaces === conflict.playbook_id}
                        onChange={(event) => setReplaces(event.target.checked ? conflict.playbook_id : null)}
                      />
                      {`Replace this one: ${conflict.title} (${percent(conflict.overlap)} of words shared)`}
                      {conflict.playbook_id === suggested?.playbook_id ? " (suggested by the agent)" : ""}
                    </label>
                  ) : (
                    <p key={conflict.playbook_id} className="text-ui" data-conflict-elsewhere>
                      {`${conflict.title} (${percent(conflict.overlap)} of words shared) is set for a wider audience, so it cannot be replaced from here; it stays live alongside this one.`}
                    </p>
                  ),
                )}
              </fieldset>
            ) : null}
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="button" disabled={busy || !text.trim()} className={pendingClass(busy) || undefined} onClick={() => void publish()}>
              Publish
            </Button>
          </DialogFooter>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

/** Dismiss, retire, keep or withdraw, with a comment where the author sees one. */
function DecideDialog({
  api,
  orgId,
  playbook,
  verb,
  onClose,
  onDone,
}: {
  api: Api;
  orgId: string;
  playbook: Playbook;
  verb: "dismiss" | "retire" | "keep" | "withdraw";
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const words = {
    dismiss: { title: "Decline this proposal?", action: "Decline", done: "Declined", hint: "Its author sees your reason." },
    retire: { title: "Retire this playbook?", action: "Retire", done: "Retired", hint: "Its rule leaves every agent at their next sync." },
    keep: { title: "Keep this playbook?", action: "Keep", done: "Kept", hint: "It is active again; the daily check may flag it again." },
    withdraw: { title: "Withdraw your proposal?", action: "Withdraw", done: "Withdrawn", hint: "" },
  }[verb];
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.decidePlaybook(orgId, playbook.playbook_id, verb, comment.trim() || null);
      onDone(`${words.done}: ${playbook.title}.`);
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
            <DialogTitle>{words.title}</DialogTitle>
            <DialogDescription>{`${playbook.title}. ${words.hint}`}</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {verb === "withdraw" ? null : (
              <Field id="decide-comment" label="Reason (optional)">
                <Input id="decide-comment" value={comment} maxLength={500} onChange={(event) => setComment(event.target.value)} />
              </Field>
            )}
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} className={pendingClass(busy) || undefined}>
              {words.action}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** A metric's change, in the metric's own unit. */
function change(metric: PlaybookMetric | null, value: number): string {
  if (metric?.kind === "cost_per_session") return `${value < 0 ? "-" : "+"}${formatCost(Math.abs(value))} a session`;
  return `${value < 0 ? "" : "+"}${(value * 100).toFixed(1)} points`;
}

/** A metric's value in one window, in its own unit: dollars a session, or a rate. */
function valueOf(metric: PlaybookMetric | null, value: number | null): string {
  if (value === null) return "no data";
  return metric?.kind === "cost_per_session" ? formatCost(value) : percent(value);
}

/** The metric's name, with the tool it counts. */
const metricName = (metric: PlaybookMetric | null) =>
  metric === null ? "The metric" : metric.kind === "tool_failure_rate" ? `${METRIC_LABELS[metric.kind]} (${metric.tool})` : METRIC_LABELS[metric.kind];

/** The before and after card of one live playbook. */
export function ResultCard({ playbook, result, flag }: { playbook: Playbook; result: PlaybookResult | null; flag: "hurt" | "unused" | null }) {
  if (result === null) return <p className="text-meta text-muted-foreground">Measured once a day after it is published.</p>;
  const counts = result.counts;
  const side = (label: string, value: { before: { sessions: number; people: number }; after: { sessions: number; people: number } }) =>
    `${label}: ${formatCount(value.before.sessions)} sessions by ${formatCount(value.before.people)} people before, ${formatCount(value.after.sessions)} by ${formatCount(value.after.people)} after`;
  const decided = result.verdict === "likely_helped" || result.verdict === "likely_hurt" || result.verdict === "no_detectable_change";
  return (
    <div className="flex flex-col gap-1 text-meta" data-result={playbook.playbook_id}>
      {flag ? <p className="text-destructive">{FLAG_LABELS[flag]}</p> : null}
      <p>
        {result.never_used ? <Badge variant="outline">Never used</Badge> : <span>{`Last used ${day(result.last_used)}`}</span>}
        {result.verdict !== "not_enough_data" && result.adherence !== null ? <span>{` · Got it in ${percent(result.adherence)} of the team's sessions`}</span> : null}
        {result.adoption === "unknown" ? <span data-adoption="unknown">{" · Whether agents got it is unknown: too few sessions report deliveries"}</span> : null}
      </p>
      <p className="font-medium" data-verdict={result.verdict}>
        {VERDICT_LABELS[result.verdict]}
        {decided && result.estimate !== undefined && result.interval
          ? `: ${change(playbook.primary_metric, result.estimate)} (95% interval ${change(playbook.primary_metric, result.interval[0])} to ${change(playbook.primary_metric, result.interval[1])})`
          : ""}
        {result.verdict === "not_enough_data" && result.reason ? `: ${NO_DATA_LABELS[result.reason]}` : ""}
        {result.verdict === "measuring" ? `: ${result.windows.after_days} of 28 days so far` : ""}
      </p>
      {result.verdict === "not_enough_data" ? (
        <p className="text-muted-foreground" data-counts>
          {[side("This team", counts.treatment), ...(counts.comparison ? [side("Everyone else", counts.comparison)] : [])].join(". ")}
          {`. Windows: ${result.windows.before_days} days before, ${result.windows.after_days} after.`}
        </p>
      ) : null}
      {decided && result.novelty ? (
        <p className="text-muted-foreground" data-novelty>{`${metricName(playbook.primary_metric)}: weeks 1-2 ${valueOf(playbook.primary_metric, result.novelty.weeks_1_2)}, weeks 3-4 ${valueOf(playbook.primary_metric, result.novelty.weeks_3_4)}`}</p>
      ) : null}
      <p className="text-muted-foreground" data-guardrails>
        {`Descriptive only: cost per session ${result.guardrails.cost_per_session.before === null ? "none" : formatCost(result.guardrails.cost_per_session.before)} before, ${result.guardrails.cost_per_session.after === null ? "none" : formatCost(result.guardrails.cost_per_session.after)} after; pull requests merged ${result.guardrails.prs.before.merged} and closed ${result.guardrails.prs.before.closed} before, ${result.guardrails.prs.after.merged} and ${result.guardrails.prs.after.closed} after.`}
      </p>
    </div>
  );
}

function LiveResult({ api, orgId, playbook }: { api: Api; orgId: string; playbook: Playbook }) {
  const [state, setState] = useState<{ result: PlaybookResult | null; flag_reason: "hurt" | "unused" | null } | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    api.playbookResults(orgId, playbook.playbook_id).then(setState, setError);
  }, [api, orgId, playbook.playbook_id]);
  if (error) return <Notice error={error} />;
  if (state === null) {
    return (
      <SkeletonRegion label="Reading the card">
        <SkeletonRows rows={1} />
      </SkeletonRegion>
    );
  }
  return <ResultCard playbook={playbook} result={state.result} flag={state.flag_reason} />;
}

type Shown = ReachingPlaybook & Partial<Pick<Playbook, "source" | "author_person_id" | "reason" | "evidence">>;

const agentLabel = (playbook: Shown) => `Drafted by an agent (${[playbook.harness, playbook.model].filter(Boolean).join(", ") || "unknown"})`;

function PlaybookItem({ playbook, people, targetName, children, footer }: { playbook: Shown; people: PlaybookPeople; targetName: string; children?: ReactNode; footer?: ReactNode }) {
  return (
    <li className="flex flex-col gap-2 rounded-card border border-border px-4 py-3" data-playbook={playbook.playbook_id}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui font-medium">{playbook.title}</span>
        <Badge variant="outline">{KIND_LABELS[playbook.kind]}</Badge>
        {playbook.kind === "rule" ? <Badge variant="outline">{playbook.required ? "Required" : "Guidance"}</Badge> : null}
        {playbook.source === "member" && playbook.author_person_id ? <Badge variant="outline">{`From ${nameOf(people, playbook.author_person_id)}`}</Badge> : null}
        {playbook.source === "agent" ? <Badge variant="outline" data-agent>{agentLabel(playbook)}</Badge> : null}
        <span className="text-meta text-muted-foreground">{`For ${targetName}`}</span>
      </div>
      {playbook.kind === "rule" ? <RuleAsSent playbook={playbook} text={playbook.text} /> : <p className="whitespace-pre-wrap text-ui">{playbook.text}</p>}
      {playbook.kind === "model_default" ? <p className="text-meta" data-model>{`Model: ${playbook.model ?? "none"} on ${harnessName(playbook.harness)}`}</p> : null}
      {playbook.reason ? <p className="text-meta text-muted-foreground">{`Why: ${playbook.reason}`}</p> : null}
      {playbook.source === "agent" && (playbook.evidence ?? []).some((item) => item.text) ? (
        <ul className="flex flex-col gap-0.5 text-meta text-muted-foreground" aria-label="Evidence">
          {(playbook.evidence ?? []).map((item) => (
            <li key={`${item.kind}:${item.id}`}>{`${item.label ?? (item.kind === "finding" ? "Finding" : "Session")}: ${item.text ?? item.id}`}</li>
          ))}
        </ul>
      ) : null}
      {children}
      {footer ? <div className="flex flex-wrap gap-2">{footer}</div> : null}
    </li>
  );
}

type Tab = "candidates" | "active" | "flagged" | "closed";
type Lists = Record<Tab, { playbooks: Playbook[]; people: PlaybookPeople }>;
type Decide = { playbook: Playbook; verb: "dismiss" | "retire" | "keep" | "withdraw" };

function AdminView({ api, org, targets, names, openComposer }: { api: Api; org: OrgView; targets: Target[]; names: Map<string, string>; openComposer: () => void }) {
  const [tab, setTab] = useState<Tab>("candidates");
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<Playbook | null>(null);
  const [deciding, setDeciding] = useState<Decide | null>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    seq.current += 1;
    const mine = seq.current;
    Promise.all((["candidates", "active", "flagged", "closed"] as const).map((status) => api.playbooks(org.id, status))).then(
      ([candidates, active, flagged, closed]) => {
        if (mine !== seq.current) return;
        setLists({ candidates, active: { ...active, playbooks: active.playbooks.filter((item) => item.status === "active") }, flagged, closed });
        setError(null);
      },
      (failure: unknown) => {
        if (mine === seq.current) setError(failure);
      },
    );
  }, [api, org.id]);

  useEffect(() => {
    load();
  }, [load]);

  const finish = (message: string) => {
    setReviewing(null);
    setDeciding(null);
    setDone(message);
    load();
  };
  const targetName = (id: string) => names.get(id) ?? "a team";
  const people = lists ? Object.assign({}, ...Object.values(lists).map((list) => list.people)) as PlaybookPeople : {};

  return (
    <>
      <Heading
        id="playbooks-title"
        title="Playbooks"
        description="Rules and recommendations for a team or the whole organization. A published rule reaches every agent of the team at its next sync."
        action={
          targets.length > 0 ? (
            <Button
              onClick={() => {
                setDone(null);
                openComposer();
              }}
            >
              New playbook
            </Button>
          ) : null
        }
      />
      <p className="text-meta text-muted-foreground" data-agent-hint>
        To have an agent draft one from a team's last 28 days, ask Bridge on your Mac: Taste rules, Team playbooks, Draft with an agent. It shows here as a candidate.
      </p>
      <Notice error={done} tone="success" />
      <Notice error={error} />
      {lists === null ? (
        error ? null : (
          <SkeletonRegion label="Reading playbooks">
            <SkeletonRows rows={4} />
          </SkeletonRegion>
        )
      ) : (
        <Tabs value={tab} onValueChange={(next) => setTab(next as Tab)}>
          <TabsList className={TRACK}>
            <TabsTab value="candidates">{`Candidates (${formatCount(lists.candidates.playbooks.length)})`}</TabsTab>
            <TabsTab value="active">{`Active (${formatCount(lists.active.playbooks.length)})`}</TabsTab>
            <TabsTab value="flagged">{`Flagged (${formatCount(lists.flagged.playbooks.length)})`}</TabsTab>
            <TabsTab value="closed">Retired</TabsTab>
          </TabsList>
          <TabsPanel value="candidates">
            {lists.candidates.playbooks.length === 0 ? (
              <Empty>Nothing waiting. Members' proposals, saved drafts and agents' drafts show here.</Empty>
            ) : (
              <ul className="flex flex-col gap-3" aria-label="Candidates">
                {lists.candidates.playbooks.map((playbook) => (
                  <PlaybookItem
                    key={playbook.playbook_id}
                    playbook={playbook}
                    people={people}
                    targetName={targetName(playbook.target_owner_id)}
                    footer={
                      <>
                        <Button onClick={() => setReviewing(playbook)}>Review</Button>
                        <Button variant="outline" onClick={() => setDeciding({ playbook, verb: "dismiss" })}>
                          Decline
                        </Button>
                      </>
                    }
                  />
                ))}
              </ul>
            )}
          </TabsPanel>
          {(["active", "flagged"] as const).map((status) => (
            <TabsPanel key={status} value={status}>
              {lists[status].playbooks.length === 0 ? (
                <Empty>{status === "active" ? "Nothing published yet." : "Nothing flagged. The daily check flags a playbook that hurt or that nobody got."}</Empty>
              ) : (
                <ul className="flex flex-col gap-3" aria-label={status === "active" ? "Active" : "Flagged"}>
                  {lists[status].playbooks.map((playbook) => (
                    <PlaybookItem
                      key={playbook.playbook_id}
                      playbook={playbook}
                      people={people}
                      targetName={targetName(playbook.target_owner_id)}
                      footer={
                        <>
                          {status === "flagged" ? <Button variant="outline" onClick={() => setDeciding({ playbook, verb: "keep" })}>Keep</Button> : null}
                          <Button variant="outline" onClick={() => setDeciding({ playbook, verb: "retire" })}>
                            Retire
                          </Button>
                        </>
                      }
                    >
                      <LiveResult api={api} orgId={org.id} playbook={playbook} />
                    </PlaybookItem>
                  ))}
                </ul>
              )}
            </TabsPanel>
          ))}
          <TabsPanel value="closed">
            {lists.closed.playbooks.length === 0 ? (
              <Empty>Nothing retired or declined yet.</Empty>
            ) : (
              <ul className="flex flex-col gap-3" aria-label="Retired">
                {lists.closed.playbooks.map((playbook) => (
                  <PlaybookItem key={playbook.playbook_id} playbook={playbook} people={people} targetName={targetName(playbook.target_owner_id)}>
                    <p className="text-meta text-muted-foreground">{`${STATUS_LABELS[playbook.status]}${playbook.comment ? `: ${playbook.comment}` : ""}`}</p>
                  </PlaybookItem>
                ))}
              </ul>
            )}
          </TabsPanel>
        </Tabs>
      )}
      {reviewing ? (
        <ReviewDialog
          api={api}
          orgId={org.id}
          playbook={reviewing}
          people={people}
          targetName={targetName(reviewing.target_owner_id)}
          suggested={
            reviewing.replaces_suggested
              ? // Only a live rule on the same target can be replaced (#1591 review).
                ([...(lists?.active.playbooks ?? []), ...(lists?.flagged.playbooks ?? [])].find(
                  (item) => item.playbook_id === reviewing.replaces_suggested && item.target_owner_id === reviewing.target_owner_id,
                ) ?? null)
              : null
          }
          onClose={() => setReviewing(null)}
          onDone={finish}
        />
      ) : null}
      {deciding ? <DecideDialog api={api} orgId={org.id} playbook={deciding.playbook} verb={deciding.verb} onClose={() => setDeciding(null)} onDone={finish} /> : null}
    </>
  );
}

function MemberView({ api, org, names, openComposer, refresh }: { api: Api; org: OrgView; names: Map<string, string>; openComposer: () => void; refresh: number }) {
  const [mine, setMine] = useState<{ proposals: Playbook[]; active: ReachingPlaybook[]; max_open_proposals: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState<Playbook | null>(null);
  const load = useCallback(() => {
    api.myPlaybooks(org.id).then(setMine, setError);
  }, [api, org.id]);
  useEffect(() => {
    load();
  }, [load, refresh]);
  const open = mine?.proposals.filter((item) => item.status === "candidate").length ?? 0;
  const full = mine !== null && open >= mine.max_open_proposals;
  return (
    <>
      <Heading
        id="playbooks-title"
        title="Playbooks"
        description="Rules and recommendations your admins publish. Propose one and an admin of the team decides it."
        action={
          <Button disabled={full} onClick={openComposer}>
            Propose a playbook
          </Button>
        }
      />
      {full ? <p className="text-meta text-muted-foreground">{`You have ${open} proposals waiting, the most at once. Withdraw one to propose another.`}</p> : null}
      <Notice error={done} tone="success" />
      <Notice error={error} />
      {mine === null ? null : (
        <>
          <section aria-label="My proposals" className="flex flex-col gap-2">
            <h2 className="text-ui font-medium">My proposals</h2>
            {mine.proposals.length === 0 ? (
              <Empty>You have not proposed anything.</Empty>
            ) : (
              <ul className="flex flex-col gap-3">
                {mine.proposals.map((playbook) => (
                  <PlaybookItem
                    key={playbook.playbook_id}
                    playbook={playbook}
                    people={{}}
                    targetName={names.get(playbook.target_owner_id) ?? "a team"}
                    footer={playbook.status === "candidate" ? <Button variant="outline" onClick={() => setWithdrawing(playbook)}>Withdraw</Button> : null}
                  >
                    <p className="text-meta" data-status={playbook.status}>{`${STATUS_LABELS[playbook.status]}${playbook.comment ? `: ${playbook.comment}` : ""}`}</p>
                  </PlaybookItem>
                ))}
              </ul>
            )}
          </section>
          <section aria-label="Reaching you" className="flex flex-col gap-2">
            <h2 className="text-ui font-medium">Reaching your agents</h2>
            {mine.active.length === 0 ? (
              <Empty>No playbook reaches you yet.</Empty>
            ) : (
              <ul className="flex flex-col gap-3">
                {mine.active.map((playbook) => (
                  <PlaybookItem key={playbook.playbook_id} playbook={playbook} people={{}} targetName={names.get(playbook.target_owner_id) ?? "your team"} />
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      {withdrawing ? (
        <DecideDialog
          api={api}
          orgId={org.id}
          playbook={withdrawing}
          verb="withdraw"
          onClose={() => setWithdrawing(null)}
          onDone={(message) => {
            setWithdrawing(null);
            setDone(message);
            load();
          }}
        />
      ) : null}
    </>
  );
}

export function PlaybooksScreen({ api, org }: ScreenProps) {
  const [targets, setTargets] = useState<{ write: Target[]; propose: Target[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [composer, setComposer] = useState<{ draft: PlaybookDraft | null } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const admin = runs(org);

  useEffect(() => {
    targetsFor(api, org).then(
      (found) => {
        setTargets(found);
        const draft = takeDraft();
        if (draft && (admin ? found.write.length > 0 : found.propose.length > 0)) setComposer({ draft });
      },
      setError,
    );
  }, [api, org, admin]);

  const names = new Map<string, string>([...(targets?.write ?? []), ...(targets?.propose ?? [])].map((item) => [item.id, item.name]));
  return (
    <section aria-labelledby="playbooks-title" className="flex flex-col gap-4">
      <Notice error={error} />
      <Notice error={done} tone="success" />
      {admin ? (
        <AdminView key={refresh} api={api} org={org} targets={targets?.write ?? []} names={names} openComposer={() => setComposer({ draft: null })} />
      ) : (
        <MemberView api={api} org={org} names={names} refresh={refresh} openComposer={() => setComposer({ draft: null })} />
      )}
      {composer && targets ? (
        <ComposerDialog
          api={api}
          orgId={org.id}
          mode={admin ? "write" : "propose"}
          targets={admin ? targets.write : targets.propose}
          draft={composer.draft}
          onClose={() => setComposer(null)}
          onDone={(message) => {
            setComposer(null);
            setDone(message);
            setRefresh((value) => value + 1);
          }}
        />
      ) : null}
    </section>
  );
}
