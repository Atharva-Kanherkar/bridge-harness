import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { ApiError, type Api, type BudgetChannel, type BudgetChannelInput, type BudgetList, type BudgetStatus, type BudgetTarget } from "../api";
import type { OrgView, ScreenProps } from "../Console";
import { runsOrg, runsUsage } from "../roles";
import { personHref, teamHref } from "../rollups";
import { TableFrame } from "../TableFrame";
import { AppLink, ConfirmDialog, Heading, Notice, Section } from "../ui";
import { formatCost } from "../usage";

/**
 * Budgets (#1434): a monthly limit on billed spend (API keys plus seats) for
 * the organization, a team or a person, with alerts at thresholds. Org owners
 * and admins set any; a team admin sets them for people in their teams.
 * API-equivalent value never counts toward a budget.
 */

const CELL = "px-3 py-2 align-top text-right tabular-nums whitespace-nowrap";
const HEAD = "px-3 py-1.5 align-bottom font-normal whitespace-nowrap";
const KIND_LABEL: Record<BudgetTarget, string> = { org: "Organization", team: "Team", person: "Person" };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (month: string) => `${MONTHS[Number(month.slice(5, 7)) - 1] ?? ""} ${month.slice(0, 4)}`;
const daysIn = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
const MAX_DOLLARS = 10_000_000;

/** "50" or "1,250.50" as microdollars, or null. */
export function budgetDollars(text: string): number | null {
  const match = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(text.trim().replace(/^\$\s*/, "").replaceAll(",", ""));
  if (!match) return null;
  const micro = (Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"))) * 10_000;
  return micro > 0 && micro <= MAX_DOLLARS * 1_000_000 ? micro : null;
}

/** "50, 80, 100" as sorted whole percentages, or null. */
export function thresholdList(text: string): number[] | null {
  const parts = text.split(",").map((part) => part.trim().replace(/%$/, ""));
  if (parts.length < 1 || parts.length > 5 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const values = parts.map(Number);
  if (values.some((value) => value < 1 || value > 200) || new Set(values).size !== values.length) return null;
  return [...values].sort((a, b) => a - b);
}

const microText = (micro: number) => {
  const cents = Math.round(micro / 10_000);
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
};

/** What a field path in a 400's detail is called on the form. */
const FIELD_NAMES: [RegExp, string][] = [
  [/^body\.target/, "Who it is for"],
  [/^body\.month_microusd/, "Monthly budget"],
  [/^body\.thresholds/, "Alert at"],
  [/^body\.channels/, "Alerts go to"],
];

function formError(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.code !== "bad_request" || !error.detail) return error;
  const [path, ...rest] = error.detail.split(": ");
  const field = FIELD_NAMES.find(([pattern]) => pattern.test(path ?? ""))?.[1];
  return field ? `${field}: ${rest.join(": ")}` : error.detail;
}

const personName = (people: BudgetList["people"], id: string) => people[id]?.name || people[id]?.email || id;

export function channelText(channel: BudgetChannel, people: BudgetList["people"]): string {
  if (channel.kind === "email") return `Email ${channel.people.map((id) => personName(people, id)).join(", ")}`;
  return `${channel.kind === "slack" ? "Slack" : "Webhook"} ${channel.hint}`;
}

function UsedBar({ percent }: { percent: number }) {
  const shown = Math.max(0, Math.min(100, percent));
  return (
    <svg viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true" className="mt-1 h-1.5 w-20">
      <rect width="100" height="6" rx="3" className="fill-muted dark:fill-background" />
      <rect width={shown} height="6" rx="3" className={percent >= 100 ? "fill-destructive" : percent >= 80 ? "fill-warning" : "fill-foreground"} />
    </svg>
  );
}

/** Cumulative billed spend this month, the forecast to month end, and the budget. */
export function BudgetChart({ budget }: { budget: BudgetStatus }) {
  const dim = daysIn(budget.month);
  const width = 720;
  const height = 160;
  const pad = 6;
  const spent = budget.spent.total_microusd;
  const top = Math.max(budget.month_microusd, budget.forecast_microusd, spent, 1) * 1.08;
  const x = (day: number) => pad + ((day - 1) / Math.max(1, dim - 1)) * (width - 2 * pad);
  const y = (micro: number) => height - pad - (micro / top) * (height - 2 * pad);
  const points = budget.days.map((item) => `${x(Number(item.day.slice(8, 10)))},${y(item.total_microusd)}`).join(" ");
  const lastDay = Number(budget.days.at(-1)?.day.slice(8, 10) ?? 1);
  const summary = `${formatCost(spent)} spent so far of a ${formatCost(budget.month_microusd)} budget; forecast ${formatCost(budget.forecast_microusd)} by month end.`;
  return (
    <figure className="flex flex-col gap-2">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Billed spend in ${monthName(budget.month)}. ${summary}`} className="h-40 w-full" preserveAspectRatio="none">
        <line x1={pad} x2={width - pad} y1={y(budget.month_microusd)} y2={y(budget.month_microusd)} className="stroke-muted-foreground" strokeWidth="1" strokeDasharray="2 4" data-line="budget" />
        {lastDay < dim ? (
          <line x1={x(lastDay)} y1={y(spent)} x2={x(dim)} y2={y(budget.forecast_microusd)} className="stroke-foreground" strokeWidth="1.5" strokeDasharray="6 5" data-line="forecast" />
        ) : null}
        <polyline points={points} fill="none" className="stroke-foreground" strokeWidth="2" strokeLinejoin="round" data-line="spent" />
      </svg>
      <figcaption className="flex flex-wrap items-center justify-between gap-3 text-meta text-muted-foreground">
        <span className="tabular-nums">{summary}</span>
        <ul aria-label="Lines" className="flex flex-wrap gap-3">
          <li>Solid: spent so far</li>
          <li>Dashed: forecast at the last 7 days' pace</li>
          <li>Dotted: budget</li>
        </ul>
      </figcaption>
      <table className="sr-only">
        <caption>Billed spend so far by day</caption>
        <tbody>
          {budget.days.map((item) => (
            <tr key={item.day}>
              <th scope="row">{item.day}</th>
              <td>{formatCost(item.total_microusd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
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

type Draft = { key: string; channel: BudgetChannelInput; text: string };

/** Create a budget, or change one's amount, thresholds and alert channels. */
function BudgetDialog({
  api,
  orgId,
  list,
  budget,
  onClose,
  onSaved,
}: {
  api: Api;
  orgId: string;
  list: BudgetList;
  budget: BudgetStatus | null;
  onClose: () => void;
  onSaved: (message: string, secrets: { label: string; secret: string }[]) => void;
}) {
  const kinds = (Object.keys(KIND_LABEL) as BudgetTarget[]).filter((kind) => list.may_create[kind]);
  const [kind, setKind] = useState<BudgetTarget>(budget?.target_kind ?? (kinds.includes("org") ? "org" : "person"));
  const [targetId, setTargetId] = useState(budget?.target_id ?? "");
  const [amount, setAmount] = useState(budget ? microText(budget.month_microusd) : "");
  const [thresholds, setThresholds] = useState((budget?.thresholds ?? [50, 80, 100]).join(", "));
  const [emailPeople, setEmailPeople] = useState<string[]>(() => [...new Set(budget?.channels?.flatMap((channel) => (channel.kind === "email" ? channel.people : [])) ?? [])]);
  const [kept, setKept] = useState<BudgetChannel[]>(() => budget?.channels?.filter((channel) => channel.kind !== "email") ?? []);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [emailPick, setEmailPick] = useState("");
  const [slackUrl, setSlackUrl] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const names = useMemo(() => {
    const map: BudgetList["people"] = { ...list.people };
    for (const row of list.choices.people) map[row.person_id] = { name: row.name, email: row.email };
    return map;
  }, [list]);
  const targetOptions =
    kind === "team"
      ? list.choices.teams.map((team) => ({ value: team.id, label: team.name }))
      : list.choices.people.map((row) => ({ value: row.person_id, label: row.name || row.email || row.person_id }));
  const channelCount = kept.length + drafts.length + (emailPeople.length > 0 ? 1 : 0);
  const emailChoices = list.choices.people.filter((row) => !emailPeople.includes(row.person_id));
  const emailTarget = emailChoices.some((row) => row.person_id === emailPick) ? emailPick : (emailChoices[0]?.person_id ?? "");

  const addDraft = (kindOf: "slack" | "webhook", url: string, clear: () => void) => {
    const trimmed = url.trim();
    if (!trimmed) return;
    if (channelCount >= 5) {
      setError("A budget has at most 5 alert channels.");
      return;
    }
    setDrafts((current) => [...current, { key: `${kindOf}:${current.length}:${trimmed}`, channel: { kind: kindOf, url: trimmed }, text: `${kindOf === "slack" ? "Slack" : "Webhook"} ${trimmed}` }]);
    clear();
    setError(null);
  };

  const submit = async () => {
    if (busy) return;
    const micro = budgetDollars(amount);
    if (micro === null) return setError("Enter a monthly budget in dollars, such as 50 or 1200.");
    const levels = thresholdList(thresholds);
    if (levels === null) return setError("Enter 1 to 5 different percentages from 1 to 200, such as 50, 80, 100.");
    if (!budget && kind !== "org" && !targetId) return setError(kind === "team" ? "Pick the team." : "Pick the person.");
    if (channelCount > 5) return setError("A budget has at most 5 alert channels.");
    const channels: BudgetChannelInput[] = [
      ...kept.map((channel) => ({ channel_id: channel.channel_id })),
      ...drafts.map((draft) => draft.channel),
      ...(emailPeople.length > 0 ? [{ kind: "email" as const, people: emailPeople }] : []),
    ];
    setBusy(true);
    setError(null);
    try {
      const saved = budget
        ? await api.updateBudget(orgId, budget.budget_id, { month_microusd: micro, thresholds: levels, channels })
        : await api.createBudget(orgId, { target_kind: kind, target_id: kind === "org" ? orgId : targetId, month_microusd: micro, thresholds: levels, channels });
      const hints = new Map((saved.budget.channels ?? []).map((channel) => [channel.channel_id, channel.kind === "email" ? "" : channel.hint]));
      onSaved(
        `${budget ? "Changed" : "Set"} the budget for ${saved.budget.target_name}: ${formatCost(saved.budget.month_microusd)} a month.`,
        saved.signing_secrets.map((item) => ({ label: hints.get(item.channel_id) ?? item.channel_id, secret: item.secret })),
      );
    } catch (failure) {
      setError(formError(failure));
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-xl">
        <form
          noValidate
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{budget ? `Edit the budget for ${budget.target_name}` : "New budget"}</DialogTitle>
            <DialogDescription>Counts billed spend only: API keys plus seats. API-equivalent value never counts.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {budget ? null : (
              <>
                <Field label="For">
                  <SelectField
                    label="For"
                    value={kind}
                    onChange={(next) => {
                      setKind(next as BudgetTarget);
                      setTargetId("");
                    }}
                    options={kinds.map((value) => ({ value, label: value === "org" ? "The organization" : value === "team" ? "A team" : "A person" }))}
                  />
                </Field>
                {kind === "org" ? null : (
                  <Field label={kind === "team" ? "Team" : "Person"}>
                    <SelectField
                      label={kind === "team" ? "Team" : "Person"}
                      value={targetId}
                      placeholder={kind === "team" ? "Pick a team" : "Pick a person"}
                      onChange={setTargetId}
                      options={targetOptions}
                    />
                  </Field>
                )}
              </>
            )}
            <Field id="budget-amount" label="Monthly budget (USD)">
              <Input id="budget-amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(event) => setAmount(event.target.value)} />
            </Field>
            <Field id="budget-thresholds" label="Alert at (% of the budget)" hint="Each fires once a month, when spend reaches it.">
              <Input id="budget-thresholds" autoComplete="off" value={thresholds} onChange={(event) => setThresholds(event.target.value)} />
            </Field>
            <fieldset className="flex flex-col gap-3">
              <legend className="mb-2 text-ui font-medium">Alerts go to</legend>
              <ul aria-label="Alert channels" className="flex flex-col gap-2">
                {emailPeople.length > 0 ? (
                  <li className="flex flex-wrap items-center gap-2 text-ui" data-channel="email">
                    <span className="text-muted-foreground">Email</span>
                    {emailPeople.map((id) => (
                      <Badge key={id} variant="outline">
                        {personName(names, id)}
                        <button type="button" className="ml-1 text-muted-foreground hover:text-foreground" aria-label={`Remove ${personName(names, id)}`} onClick={() => setEmailPeople((current) => current.filter((item) => item !== id))}>
                          ×
                        </button>
                      </Badge>
                    ))}
                  </li>
                ) : null}
                {kept.map((channel) => (
                  <li key={channel.channel_id} className="flex items-center justify-between gap-2 text-ui" data-channel={channel.kind}>
                    <span className="min-w-0 truncate">{channelText(channel, names)}</span>
                    <Button type="button" variant="ghost" onClick={() => setKept((current) => current.filter((item) => item.channel_id !== channel.channel_id))}>
                      Remove
                    </Button>
                  </li>
                ))}
                {drafts.map((draft) => (
                  <li key={draft.key} className="flex items-center justify-between gap-2 text-ui" data-channel={"kind" in draft.channel ? draft.channel.kind : "kept"}>
                    <span className="min-w-0 truncate">{draft.text}</span>
                    <Button type="button" variant="ghost" onClick={() => setDrafts((current) => current.filter((item) => item.key !== draft.key))}>
                      Remove
                    </Button>
                  </li>
                ))}
                {channelCount === 0 ? <li className="text-meta text-muted-foreground">No alerts yet. The budget still shows here and in Bridge.</li> : null}
              </ul>
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  {/* The first person left is picked, so no placeholder shows: muted text fails contrast on a dark dialog. */}
                  <Field label="Email someone">
                    <SelectField
                      label="Email someone"
                      value={emailTarget}
                      placeholder="Everyone is added"
                      disabled={emailChoices.length === 0}
                      onChange={setEmailPick}
                      options={emailChoices.map((row) => ({ value: row.person_id, label: row.name || row.email || row.person_id }))}
                    />
                  </Field>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!emailTarget || emailPeople.length >= 10}
                  onClick={() => {
                    if (emailPeople.length === 0 && channelCount >= 5) return setError("A budget has at most 5 alert channels.");
                    setEmailPeople((current) => [...current, emailTarget]);
                    setEmailPick("");
                  }}
                >
                  Add email
                </Button>
              </div>
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <Field id="budget-slack" label="Slack incoming webhook URL">
                    <Input id="budget-slack" autoComplete="off" placeholder="https://hooks.slack.com/services/…" value={slackUrl} onChange={(event) => setSlackUrl(event.target.value)} />
                  </Field>
                </div>
                <Button type="button" variant="outline" disabled={!slackUrl.trim()} onClick={() => addDraft("slack", slackUrl, () => setSlackUrl(""))}>
                  Add Slack
                </Button>
              </div>
              <div className="flex flex-col gap-2">
                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1">
                    <Field id="budget-webhook" label="Webhook URL">
                      <Input id="budget-webhook" autoComplete="off" placeholder="https://" value={hookUrl} onChange={(event) => setHookUrl(event.target.value)} />
                    </Field>
                  </div>
                  <Button type="button" variant="outline" disabled={!hookUrl.trim()} onClick={() => addDraft("webhook", hookUrl, () => setHookUrl(""))}>
                    Add webhook
                  </Button>
                </div>
                <p className="text-meta text-muted-foreground">Signed with HMAC-SHA256. The signing secret is shown once, after saving.</p>
              </div>
            </fieldset>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} className={pendingClass(busy) || undefined}>
              {budget ? "Save budget" : "Set budget"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** Each new webhook's signing secret, shown this once. */
export function SecretsDialog({ secrets, onClose }: { secrets: { label: string; secret: string }[]; onClose: () => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Copy the signing secret now</DialogTitle>
          <DialogDescription>Bridge shows it once. Your receiver checks the Bridge-Signature header with it.</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3">
          {secrets.map((item) => (
            <div key={item.secret} className="flex flex-col gap-1">
              <span className="text-meta text-muted-foreground">{item.label}</span>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-control border border-border px-2 py-1 font-mono text-meta" data-secret>
                  {item.secret}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard?.writeText(item.secret).then(() => setCopied(item.secret));
                  }}
                >
                  {copied === item.secret ? "Copied" : "Copy"}
                </Button>
              </div>
            </div>
          ))}
        </DialogPanel>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Whether the reader runs this budget's target. One that only covers them comes without its channels. */
const inFull = (budget: BudgetStatus) => budget.channels !== undefined;

function Target({ org, budget }: { org: OrgView; budget: BudgetStatus }) {
  const orgId = org.id;
  const name =
    budget.target_kind === "team" && inFull(budget) ? (
      <AppLink href={teamHref(orgId, budget.target_id, "recorded")} className="font-medium">
        {budget.target_name}
      </AppLink>
    ) : budget.target_kind === "person" && runsUsage(org) ? (
      <AppLink href={personHref(orgId, budget.target_id)} className="font-medium">
        {budget.target_name}
      </AppLink>
    ) : (
      <span className="font-medium">{budget.target_name}</span>
    );
  return (
    <>
      {name}
      <span className="block text-meta text-muted-foreground">{KIND_LABEL[budget.target_kind]}</span>
    </>
  );
}

type Dialogs = { kind: "edit"; budget: BudgetStatus | null } | { kind: "archive"; budget: BudgetStatus } | { kind: "secrets"; secrets: { label: string; secret: string }[] } | null;

export function BudgetsScreen({ api, org }: ScreenProps) {
  const [list, setList] = useState<BudgetList | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [charted, setCharted] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<{ busy: boolean; error: unknown }>({ busy: false, error: null });
  const seq = useRef(0);
  const admin = runsOrg(org);

  const load = useCallback(() => {
    seq.current += 1;
    const mine = seq.current;
    api.budgets(org.id).then(
      (next) => {
        if (mine !== seq.current) return;
        setList(next);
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

  // A member reads where the budgets that cover them stand. Who is alerted, and every change, is for whoever runs them.
  const runs = runsUsage(org);
  const mayCreate = list !== null && (list.may_create.org || list.may_create.team || list.may_create.person);
  const shown = list?.budgets.find((budget) => budget.budget_id === charted) ?? list?.budgets[0] ?? null;

  const archive = async (budget: BudgetStatus) => {
    setArchiving({ busy: true, error: null });
    try {
      await api.archiveBudget(org.id, budget.budget_id);
      setArchiving({ busy: false, error: null });
      setDialog(null);
      setMessage(`Archived the budget for ${budget.target_name}. Its alerts stopped.`);
      load();
    } catch (failure) {
      setArchiving({ busy: false, error: failure });
    }
  };

  return (
    <section aria-labelledby="budgets-title">
      <Heading
        id="budgets-title"
        title="Budgets"
        description={`Monthly limits on billed spend: API keys plus seats${list ? `, for ${monthName(list.month)}` : ""}. API-equivalent value never counts.`}
        action={
          mayCreate ? (
            <Button
              onClick={() => {
                setMessage(null);
                setDialog({ kind: "edit", budget: null });
              }}
            >
              New budget
            </Button>
          ) : null
        }
      />
      <div className="flex flex-col gap-5">
        <Notice error={error} />
        {message ? <Notice tone="success" error={message} /> : null}
        {list === null ? (
          error ? null : (
            <SkeletonRegion label="Loading budgets">
              <SkeletonRows rows={4} />
            </SkeletonRegion>
          )
        ) : (
          <>
            {list.level === 0 ? (
              <p className="text-ui text-muted-foreground">
                Agent telemetry is off, so nobody reports and spend stays at seats only.{" "}
                {admin ? <AppLink href={`/${org.id}/policy`}>Turn it on in Policy</AppLink> : "An org owner or admin can turn it on."}
              </p>
            ) : null}
            {list.budgets.length === 0 ? (
              <p className="rounded-card border border-dashed border-border px-4 py-6 text-center text-ui text-muted-foreground">No budgets yet.</p>
            ) : (
              <>
                {shown ? (
                  <Section
                    title={`${monthName(list.month)}: ${shown.target_name}`}
                    action={
                      list.budgets.length > 1 ? (
                        <SelectField
                          label="Chart"
                          className="w-56"
                          value={shown.budget_id}
                          onChange={setCharted}
                          options={list.budgets.map((budget) => ({ value: budget.budget_id, label: `${budget.target_name} (${KIND_LABEL[budget.target_kind]})` }))}
                        />
                      ) : null
                    }
                  >
                    <BudgetChart budget={shown} />
                  </Section>
                ) : null}
                <TableFrame label="Budgets">
                  <table aria-label="Budgets" className="w-full text-left text-ui">
                    <thead className="text-meta text-muted-foreground">
                      <tr className="border-b border-border">
                        <th scope="col" className={HEAD}>Budget for</th>
                        <th scope="col" className={cn(HEAD, "text-right")}>Monthly budget</th>
                        <th scope="col" className={cn(HEAD, "text-right")}>Spent</th>
                        <th scope="col" className={cn(HEAD, "text-right")}>Used</th>
                        <th scope="col" className={cn(HEAD, "text-right")}>Forecast</th>
                        <th scope="col" className={HEAD}>Alerts</th>
                        {runs ? (
                          <>
                            <th scope="col" className={HEAD}>Alerts go to</th>
                            <th scope="col" className={HEAD}>
                              <span className="sr-only">Actions</span>
                            </th>
                          </>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {list.budgets.map((budget) => (
                        <tr key={budget.budget_id} data-budget={budget.budget_id}>
                          <td className="px-3 py-2 align-top">
                            <Target org={org} budget={budget} />
                          </td>
                          <td className={CELL}>{formatCost(budget.month_microusd)}</td>
                          <td className={CELL}>
                            {formatCost(budget.spent.total_microusd)}
                            {budget.spent.api_key_microusd !== undefined && budget.spent.seats_microusd !== undefined ? (
                              <span className="block text-meta text-muted-foreground">
                                {formatCost(budget.spent.api_key_microusd)} API keys, {formatCost(budget.spent.seats_microusd)} seats
                              </span>
                            ) : null}
                            {budget.spent.unpriced_turns > 0 ? (
                              <span className="block text-meta text-muted-foreground">
                                {budget.spent.unpriced_turns} unpriced {budget.spent.unpriced_turns === 1 ? "turn" : "turns"} not counted
                              </span>
                            ) : null}
                          </td>
                          <td className={CELL}>
                            {Math.floor(budget.percent)}%
                            <span className="flex justify-end">
                              <UsedBar percent={budget.percent} />
                            </span>
                          </td>
                          <td className={CELL}>
                            {formatCost(budget.forecast_microusd)}
                            {budget.forecast_microusd > budget.month_microusd ? <span className="block text-meta text-muted-foreground">over budget</span> : null}
                          </td>
                          <td className="px-3 py-2 align-top">
                            <ul aria-label="Thresholds" className="flex flex-wrap gap-1">
                              {budget.thresholds.map((threshold) => {
                                const fired = budget.fired.includes(threshold);
                                // "Sent" only once a channel took it: with no channel, or a failing one, it was only reached.
                                const word = budget.sent?.includes(threshold) ? " sent" : fired ? " reached" : "";
                                return (
                                  <li key={threshold}>
                                    <Badge variant={fired ? (threshold >= 100 ? "error" : "warning") : "muted"} size="sm">
                                      {threshold}%{word}
                                    </Badge>
                                  </li>
                                );
                              })}
                            </ul>
                          </td>
                          {runs ? (
                            <>
                              <td className="max-w-72 px-3 py-2 align-top">
                                {!inFull(budget) ? (
                                  <span className="text-muted-foreground">Shown to those who manage it</span>
                                ) : !budget.channels?.length ? (
                                  <span className="text-muted-foreground">Only here and in Bridge</span>
                                ) : (
                                  <ul className="flex flex-col gap-0.5">
                                    {budget.channels.map((channel) => (
                                      <li key={channel.channel_id} className="truncate">
                                        {channelText(channel, list.people)}
                                      </li>
                                    ))}
                                  </ul>
                                )}
                                {budget.last_failure ? (
                                  <p className="mt-1 text-meta text-destructive" data-failure>
                                    Last alert failed on {budget.last_failure.at.slice(0, 10)}: {budget.last_failure.error}
                                  </p>
                                ) : null}
                              </td>
                              <td className="px-3 py-2 align-top whitespace-nowrap">
                                {budget.can_edit ? (
                                  <div className="flex justify-end gap-1">
                                    <Button
                                      variant="ghost"
                                      aria-label={`Edit the budget for ${budget.target_name}`}
                                      onClick={() => {
                                        setMessage(null);
                                        setDialog({ kind: "edit", budget });
                                      }}
                                    >
                                      Edit
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      aria-label={`Archive the budget for ${budget.target_name}`}
                                      onClick={() => {
                                        setMessage(null);
                                        setArchiving({ busy: false, error: null });
                                        setDialog({ kind: "archive", budget });
                                      }}
                                    >
                                      Archive
                                    </Button>
                                  </div>
                                ) : null}
                              </td>
                            </>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableFrame>
              </>
            )}
          </>
        )}
      </div>
      {dialog?.kind === "edit" && list ? (
        <BudgetDialog
          api={api}
          orgId={org.id}
          list={list}
          budget={dialog.budget}
          onClose={() => setDialog(null)}
          onSaved={(saved, secrets) => {
            setMessage(saved);
            setDialog(secrets.length > 0 ? { kind: "secrets", secrets } : null);
            load();
          }}
        />
      ) : null}
      {dialog?.kind === "secrets" ? <SecretsDialog secrets={dialog.secrets} onClose={() => setDialog(null)} /> : null}
      {dialog?.kind === "archive" ? (
        <ConfirmDialog
          open
          title={`Archive the budget for ${dialog.budget.target_name}?`}
          description="Its alerts stop and it leaves this list. Spend and seats are not changed."
          confirmLabel="Archive"
          destructive
          busy={archiving.busy}
          error={archiving.error}
          onConfirm={() => void archive(dialog.budget)}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </section>
  );
}
