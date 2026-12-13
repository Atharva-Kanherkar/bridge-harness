import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { ApiError, DELETED_PERSON, isDeletedPerson, type Api, type Decision, type DecisionList, type DecisionPeople, type DecisionRunReport, type DecisionSettings, type SkipReason } from "../api";
import type { ScreenProps } from "../Console";
import { BILLING_SOURCE_LABELS, dollarsToMicro, microToDollars, OTHER_PLAN, planName, planOptions } from "../seatPlans";
import { Heading, Notice } from "../ui";
import { formatCost, formatCount, harnessName } from "../usage";
import { TRACK } from "./OverviewScreen";

/**
 * Plan decisions (#1435): the rules' suggestions to move a seat up, down or
 * out, and members' own seat requests, for org owners and admins to approve,
 * hold or dismiss. Approving writes the seat ledger; nothing else does.
 */

const CELL = "px-3 py-2 align-top";
const todayUtc = () => new Date().toISOString().slice(0, 10);

const KIND_LABELS: Record<Decision["kind"], string> = {
  upgrade: "Upgrade",
  downgrade: "Downgrade",
  cancel: "Cancel",
  budget_warning: "Budget warning",
  new_seat: "New seat",
  change: "Change plan",
};

const STATUS_LABELS: Record<Decision["status"], string> = {
  pending: "Pending",
  held: "Held",
  approved: "Approved",
  dismissed: "Dismissed",
  withdrawn: "Withdrawn",
  expired: "Expired",
};

export const SKIP_LABELS: Record<SkipReason, string> = {
  not_seen: "never seen on that harness",
  stalled: "nobody used that harness this week",
  cooldown: "started or decided in the last 30 days",
};

/** Evidence keys in words; any other key shows as it is. */
const EVIDENCE_LABELS: Record<string, string> = {
  weekly_peaks: "Weekly peaks (%)",
  peak_weeks: "Weeks at the threshold",
  cap_hits_30d: "5-hour limit hits, 30 days",
  rate_limit_days_30d: "Rate-limited days, 30 days",
  active_days_30d: "Active days, last 30",
  active_days_prev_30d: "Active days, 30 before",
  sessions_30d: "Sessions, 30 days",
  peak_30d: "Weekly peak, last 30 days (%)",
  peak_prev_30d: "Weekly peak, 30 before (%)",
  projected_30d: "On the plan below, last 30 days (%)",
  projected_prev_30d: "On the plan below, 30 before (%)",
  seats_monthly_microusd: "Open seats a month",
  budget_month_microusd: "Organization budget",
  percent: "Share of the budget (%)",
};

const HIDDEN_EVIDENCE = new Set(["ratio_from", "ratio_to", "monthly_microusd", "cancel_active_days"]);

function evidenceValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return "Not measured";
  if (Array.isArray(value)) return value.map((item) => (item === null ? "none" : String(item))).join(", ");
  if (typeof value === "number" && key.endsWith("_microusd")) return formatCost(value);
  return String(value);
}

const nameOf = (people: DecisionPeople, id: string | null) =>
  id === null ? "The organization" : isDeletedPerson(id) ? DELETED_PERSON : people[id]?.name || people[id]?.email || id;
const planText = (harness: string | null, plan: string | null, label: string | null) => (plan === null ? null : planName({ harness: harness ?? "other", plan, plan_label: label }));

/** What the decision proposes, in words. */
export function proposalText(decision: Pick<Decision, "kind" | "harness" | "plan" | "plan_label" | "monthly_microusd">): string {
  const plan = planText(decision.harness, decision.plan, decision.plan_label);
  const price = decision.monthly_microusd === null ? "" : ` at ${formatCost(decision.monthly_microusd)} a month`;
  switch (decision.kind) {
    case "upgrade":
      return plan ? `Upgrade to ${plan}${price}` : "Upgrade (no plan above; pick one)";
    case "downgrade":
      return `Downgrade to ${plan ?? "the plan below"}${price}`;
    case "change":
      return `Change to ${plan ?? "another plan"}${price}`;
    case "new_seat":
      return `New ${harnessName(decision.harness)} seat on ${plan ?? "a plan"}${price}`;
    case "cancel":
      return "End the seat";
    case "budget_warning":
      return "Review seat spend";
  }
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

function Evidence({ evidence }: { evidence: Record<string, unknown> }) {
  const rows = Object.entries(evidence).filter(([key]) => !HIDDEN_EVIDENCE.has(key));
  if (rows.length === 0) return null;
  return (
    <details className="mt-1 text-meta">
      <summary className="cursor-pointer text-muted-foreground">Evidence</summary>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        {rows.map(([key, value]) => (
          <div key={key} className="contents">
            <dt className="text-muted-foreground">{EVIDENCE_LABELS[key] ?? key}</dt>
            <dd className="tabular-nums">{evidenceValue(key, value)}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function SeatCell({ decision }: { decision: Decision }) {
  if (decision.kind === "budget_warning") return <span className="text-muted-foreground">All open seats</span>;
  const seat = decision.seat;
  if (!seat) return <span className="text-muted-foreground">{`No ${harnessName(decision.harness)} seat yet`}</span>;
  return (
    <div className="flex flex-col">
      <span>{`${harnessName(seat.harness)} ${planName(seat)}`}</span>
      <span className="text-meta text-muted-foreground tabular-nums">
        {formatCost(seat.monthly_microusd)} a month{seat.ended_on ? `, ended ${seat.ended_on}` : ""}
      </span>
    </div>
  );
}

/** The last applied run, or a preview: what it judged, proposed and skipped. */
function RunSummary({ report, people, preview }: { report: DecisionRunReport; people: DecisionPeople; preview?: boolean }) {
  const skips = Object.entries(report.skipped_counts).filter(([, count]) => count > 0) as [SkipReason, number][];
  const totalSkipped = skips.reduce((sum, [, count]) => sum + count, 0);
  return (
    <div className="flex flex-col gap-2 text-ui" data-run={preview ? "preview" : "last"}>
      <p>
        {preview ? "Would judge" : `Last run ${report.at.slice(0, 16).replace("T", " ")} UTC judged`} {formatCount(report.seats)} {report.seats === 1 ? "seat" : "seats"}:{" "}
        {preview
          ? `${formatCount(report.proposed.filter((item) => item.action === "create").length)} new, ${formatCount(report.proposed.filter((item) => item.action === "update").length)} updated, ${formatCount(report.expired)} expired.`
          : `${formatCount(report.created)} new, ${formatCount(report.updated)} updated, ${formatCount(report.expired)} expired.`}
        {totalSkipped > 0 ? ` Skipped ${formatCount(totalSkipped)}: ${skips.map(([reason, count]) => `${formatCount(count)} ${SKIP_LABELS[reason]}`).join(", ")}.` : " Skipped none."}
      </p>
      {preview && report.proposed.length > 0 ? (
        <ul aria-label="Would propose" className="flex flex-col gap-1">
          {report.proposed.map((item) => (
            <li key={`${item.kind}:${item.seat_id ?? "org"}`}>
              <span className="font-medium">{nameOf(people, item.person_id)}</span>: {proposalText({ ...item, plan_label: null })}.{" "}
              <span className="text-muted-foreground">{item.reason_text}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {report.skipped.length > 0 ? (
        <details>
          <summary className="cursor-pointer text-muted-foreground">{`Skipped seats (${formatCount(totalSkipped)})`}</summary>
          <ul aria-label="Skipped seats" className="mt-1 flex flex-col gap-0.5">
            {report.skipped.map((item) => (
              <li key={item.seat_id}>
                {nameOf(people, item.person_id)}, {harnessName(item.harness)}: {SKIP_LABELS[item.reason]}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** Approve one decision: plan, price and day for a seat it opens, the end day for a cancel. */
function ApproveDialog({
  api,
  orgId,
  decision,
  people,
  onClose,
  onDone,
}: {
  api: Api;
  orgId: string;
  decision: Decision;
  people: DecisionPeople;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const opens = decision.kind !== "cancel" && decision.kind !== "budget_warning";
  const harness = decision.harness ?? "other";
  const seat = decision.seat;
  const proposedPlan = decision.plan ?? seat?.plan ?? planOptions(harness)[0]?.value ?? OTHER_PLAN;
  const [plan, setPlan] = useState(proposedPlan);
  const [planLabel, setPlanLabel] = useState(decision.plan_label ?? "");
  const startPrice = decision.monthly_microusd ?? null;
  const [price, setPrice] = useState(startPrice === null ? "" : microToDollars(startPrice));
  // The proposal's price belongs to its plan: another plan starts blank.
  const proposedPrice = plan === proposedPlan && startPrice !== null;
  const changePlan = (next: string) => {
    setPlan(next);
    setPrice(next === proposedPlan && startPrice !== null ? microToDollars(startPrice) : "");
  };
  const [source, setSource] = useState(seat?.billing_source ?? "company_card");
  const [day, setDay] = useState(todayUtc);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const who = nameOf(people, decision.person_id);

  const submit = async () => {
    if (busy) return;
    if (decision.kind !== "budget_warning" && !day) return setError("Pick a valid date.");
    if (seat && day && day < seat.started_on) return setError(`The date must be on or after ${seat.started_on}.`);
    let fields = {};
    if (opens) {
      const micro = dollarsToMicro(price);
      if (micro === null) return setError("Enter a monthly price in dollars, from 0 to 10,000, such as 200 or 19.99.");
      if (plan === OTHER_PLAN && !planLabel.trim()) return setError("Name the plan, such as Cursor Business.");
      fields = { plan, plan_label: plan === OTHER_PLAN ? planLabel.trim() : null, monthly_microusd: micro, billing_source: source };
    }
    setBusy(true);
    setError(null);
    try {
      await api.approveDecision(orgId, decision.decision_id, {
        ...fields,
        ...(decision.kind === "budget_warning" ? {} : { on: day }),
        comment: comment.trim() || null,
      });
      onDone(
        decision.kind === "cancel"
          ? `Ended ${who}'s ${harnessName(harness)} seat on ${day}.`
          : decision.kind === "budget_warning"
            ? "Acknowledged the budget warning."
            : `Approved: ${who} has a ${planName({ harness, plan, plan_label: planLabel.trim() || null })} seat from ${day}.`,
      );
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };

  const title =
    decision.kind === "budget_warning" ? "Acknowledge the budget warning" : decision.kind === "cancel" ? `End ${who}'s ${harnessName(harness)} seat?` : `Approve: ${proposalText(decision)}`;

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
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{decision.reason_text}</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {opens ? (
              <>
                <Field label="Plan">
                  <SelectField label="Plan" value={plan} onChange={changePlan} options={planOptions(harness)} />
                </Field>
                {plan === OTHER_PLAN ? (
                  <Field id="decision-plan-label" label="Plan name">
                    <Input id="decision-plan-label" value={planLabel} maxLength={64} onChange={(event) => setPlanLabel(event.target.value)} />
                  </Field>
                ) : null}
                <Field id="decision-price" label="Monthly price (USD)" hint={proposedPrice ? "The organization's latest price on this plan; change it if this seat costs more or less." : "What the organization pays each month for this seat."}>
                  <Input id="decision-price" inputMode="decimal" autoComplete="off" value={price} onChange={(event) => setPrice(event.target.value)} />
                </Field>
                <Field label="Paid by">
                  <SelectField label="Paid by" value={source} onChange={setSource} options={Object.entries(BILLING_SOURCE_LABELS).map(([value, label]) => ({ value, label }))} />
                </Field>
              </>
            ) : null}
            {decision.kind === "budget_warning" ? null : (
              <Field
                id="decision-day"
                label={decision.kind === "cancel" ? "Ends on" : seat ? "Change from" : "Starts on"}
                hint={seat && decision.kind !== "cancel" ? `The ${planName(seat)} seat ends on this day and the new one starts, so History keeps both.` : undefined}
              >
                <Input id="decision-day" type="date" min={seat?.started_on} value={day} onChange={(event) => setDay(event.target.value)} />
              </Field>
            )}
            <Field id="decision-comment" label="Comment (optional)">
              <Input id="decision-comment" value={comment} maxLength={500} onChange={(event) => setComment(event.target.value)} />
            </Field>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant={decision.kind === "cancel" ? "destructive" : "default"} disabled={busy} className={pendingClass(busy) || undefined}>
              {decision.kind === "budget_warning" ? "Acknowledge" : decision.kind === "cancel" ? "End seat" : "Approve"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function DismissDialog({ api, orgId, decision, people, onClose, onDone }: { api: Api; orgId: string; decision: Decision; people: DecisionPeople; onClose: () => void; onDone: (message: string) => void }) {
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.dismissDecision(orgId, decision.decision_id, comment.trim() || null);
      onDone(`Dismissed: ${nameOf(people, decision.person_id)}, ${proposalText(decision).toLowerCase()}.`);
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
            <DialogTitle>Dismiss this?</DialogTitle>
            <DialogDescription>{`${nameOf(people, decision.person_id)}: ${proposalText(decision)}. Seats do not change.`}</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <Field id="dismiss-comment" label="Comment (optional)" hint={decision.source === "request" ? "They see it on their request." : undefined}>
              <Input id="dismiss-comment" value={comment} maxLength={500} onChange={(event) => setComment(event.target.value)} />
            </Field>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} className={pendingClass(busy) || undefined}>
              Dismiss
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** "Check now": a dry run in a dialog, applied with "Run rules". */
function PreviewDialog({ api, orgId, onClose, onDone }: { api: Api; orgId: string; onClose: () => void; onDone: (message: string) => void }) {
  const [preview, setPreview] = useState<{ report: DecisionRunReport; people: DecisionPeople } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    api.runDecisions(orgId, true).then(
      (value) => live && setPreview(value),
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, orgId]);
  const apply = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { report } = await api.runDecisions(orgId, false);
      onDone(`Ran the rules: ${formatCount(report.created)} new, ${formatCount(report.updated)} updated, ${formatCount(report.expired)} expired.`);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Check the rules now</DialogTitle>
          <DialogDescription>A preview: nothing changes until you run the rules.</DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          {preview ? (
            <RunSummary report={preview.report} people={preview.people} preview />
          ) : error ? null : (
            <SkeletonRegion label="Checking the rules">
              <SkeletonRows rows={3} />
            </SkeletonRegion>
          )}
          <Notice error={error} />
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button type="button" disabled={busy || preview === null} className={pendingClass(busy) || undefined} onClick={() => void apply()}>
            Run rules
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type NumberKey = Exclude<keyof DecisionSettings, "time_zone" | "downgrade_min_monthly_microusd">;

const NUMBER_FIELDS: { key: NumberKey; label: string; hint: string }[] = [
  { key: "upgrade_peak_percent", label: "Upgrade: weekly peak at least (%)", hint: "A week counts when its highest reading reaches this." },
  { key: "upgrade_peak_weeks", label: "Upgrade: weeks at that peak, of the last 4", hint: "1 to 4." },
  { key: "upgrade_cap_hits", label: "Upgrade: or 5-hour limit hits in 30 days", hint: "Either one is enough." },
  { key: "upgrade_rate_limit_days", label: "Upgrade: or rate-limited days in 30", hint: "Not reported by Bridge yet, so it never triggers." },
  { key: "upgrade_active_days", label: "Upgrade: active days in 30 at least", hint: "Occasional use never upgrades." },
  { key: "downgrade_peak_percent", label: "Downgrade: peak on the plan below under (%)", hint: "Both of the last two 30-day windows." },
  { key: "cancel_active_days", label: "Cancel: active days under, in each of the last two 30-day windows", hint: "No use at all in 30 days always proposes a cancel." },
  { key: "budget_warning_percent", label: "Budget warning: seats reach (%) of the organization budget", hint: "Needs an organization budget." },
];

/** What a field path in a 400's detail is called on the settings form. */
function settingsError(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.code !== "bad_request" || !error.detail) return error;
  const [path, ...rest] = error.detail.split(": ");
  const key = path?.replace(/^body\./, "");
  const label = key === "time_zone" ? "Time zone" : key === "downgrade_min_monthly_microusd" ? "Downgrade: seats from" : NUMBER_FIELDS.find((field) => field.key === key)?.label;
  return label ? `${label}: ${rest.join(": ")}` : error.detail;
}

function SettingsDialog({ api, orgId, onClose, onDone }: { api: Api; orgId: string; onClose: () => void; onDone: (message: string) => void }) {
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    api.decisionSettings(orgId).then(
      (settings) => {
        if (!live) return;
        const next: Record<string, string> = { time_zone: settings.time_zone, downgrade_min_monthly_microusd: microToDollars(settings.downgrade_min_monthly_microusd) };
        for (const field of NUMBER_FIELDS) next[field.key] = String(settings[field.key]);
        setForm(next);
      },
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, orgId]);
  const set = (key: string, value: string) => setForm((current) => (current ? { ...current, [key]: value } : current));
  const submit = async () => {
    if (busy || !form) return;
    const minimum = dollarsToMicro(form.downgrade_min_monthly_microusd ?? "");
    if (minimum === null) return setError("Downgrade: seats from: enter dollars, such as 100.");
    const patch: Partial<DecisionSettings> = { time_zone: (form.time_zone ?? "").trim(), downgrade_min_monthly_microusd: minimum };
    for (const field of NUMBER_FIELDS) {
      const text = (form[field.key] ?? "").trim();
      if (!/^\d+$/.test(text)) return setError(`${field.label}: a whole number.`);
      patch[field.key] = Number(text);
    }
    setBusy(true);
    setError(null);
    try {
      await api.updateDecisionSettings(orgId, patch);
      onDone("Saved the rules' settings. The next run uses them.");
    } catch (failure) {
      setError(settingsError(failure));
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
            <DialogTitle>Rules settings</DialogTitle>
            <DialogDescription>The rules run every night at 04:00 in this time zone, over the last 30 days.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {form ? (
              <>
                <Field id="setting-time_zone" label="Time zone" hint="An IANA name, such as Europe/Berlin or Asia/Tokyo.">
                  <Input id="setting-time_zone" autoComplete="off" value={form.time_zone ?? ""} onChange={(event) => set("time_zone", event.target.value)} />
                </Field>
                {NUMBER_FIELDS.map((field) => (
                  <Field key={field.key} id={`setting-${field.key}`} label={field.label} hint={field.hint}>
                    <Input id={`setting-${field.key}`} inputMode="numeric" autoComplete="off" value={form[field.key] ?? ""} onChange={(event) => set(field.key, event.target.value)} />
                  </Field>
                ))}
                <Field id="setting-downgrade_min_monthly_microusd" label="Downgrade: seats from (USD a month)" hint="Cheaper seats are never proposed for a downgrade.">
                  <Input
                    id="setting-downgrade_min_monthly_microusd"
                    inputMode="decimal"
                    autoComplete="off"
                    value={form.downgrade_min_monthly_microusd ?? ""}
                    onChange={(event) => set("downgrade_min_monthly_microusd", event.target.value)}
                  />
                </Field>
              </>
            ) : error ? null : (
              <SkeletonRegion label="Reading the settings">
                <SkeletonRows rows={4} />
              </SkeletonRegion>
            )}
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || form === null} className={pendingClass(busy) || undefined}>
              Save settings
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

type DialogState = { kind: "approve" | "dismiss"; decision: Decision } | { kind: "preview" } | { kind: "settings" } | null;

function DecisionTable({ label, list, history, onAct }: { label: string; list: DecisionList; history: boolean; onAct: (kind: "approve" | "dismiss" | "hold", decision: Decision) => void }) {
  return (
    <div className="overflow-x-auto rounded-card border border-border">
      <table aria-label={label} className="w-full text-left text-ui">
        <thead className="text-meta text-muted-foreground">
          <tr className="border-b border-border">
            {["Person", "Seat", "Proposal", "Why", "Source", history ? "Decided" : "Made", history ? "Outcome" : "Actions"].map((text) => (
              <th key={text} scope="col" className="px-3 py-2 font-normal">
                {text}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {list.decisions.map((decision) => {
            const who = nameOf(list.people, decision.person_id);
            return (
              <tr key={decision.decision_id} data-decision={decision.decision_id}>
                <td className={`${CELL} font-medium`}>{who}</td>
                <td className={CELL}>
                  <SeatCell decision={decision} />
                </td>
                <td className={CELL}>
                  <span className="flex flex-wrap items-center gap-1">
                    <Badge variant="outline" size="sm">
                      {KIND_LABELS[decision.kind]}
                    </Badge>
                    {decision.status === "held" ? (
                      <Badge variant="muted" size="sm">
                        Held
                      </Badge>
                    ) : null}
                  </span>
                  <span className="mt-1 block">{proposalText(decision)}</span>
                </td>
                <td className={`${CELL} max-w-96`}>
                  <span>{decision.reason_text}</span>
                  <Evidence evidence={decision.evidence} />
                </td>
                <td className={CELL}>{decision.source === "rule" ? "Rule" : "Request"}</td>
                <td className={`${CELL} tabular-nums whitespace-nowrap`}>{(history ? (decision.decided_at ?? decision.updated_at) : decision.created_at).slice(0, 10)}</td>
                <td className={`${CELL} whitespace-nowrap`}>
                  {history ? (
                    <span className="flex flex-col">
                      <span>{STATUS_LABELS[decision.status]}</span>
                      {decision.comment ? <span className="text-meta text-muted-foreground whitespace-normal">{decision.comment}</span> : null}
                    </span>
                  ) : (
                    <span className="flex gap-1">
                      <Button size="sm" variant="quiet" aria-label={`Approve: ${who}, ${proposalText(decision)}`} onClick={() => onAct("approve", decision)}>
                        {decision.kind === "budget_warning" ? "Acknowledge" : "Approve"}
                      </Button>
                      {decision.status === "pending" ? (
                        <Button size="sm" variant="quiet" aria-label={`Hold: ${who}, ${proposalText(decision)}`} onClick={() => onAct("hold", decision)}>
                          Hold
                        </Button>
                      ) : null}
                      <Button size="sm" variant="quiet" aria-label={`Dismiss: ${who}, ${proposalText(decision)}`} onClick={() => onAct("dismiss", decision)}>
                        Dismiss
                      </Button>
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function DecisionsScreen({ api, org }: ScreenProps) {
  const [tab, setTab] = useState<"open" | "history">("open");
  const [lists, setLists] = useState<{ open: DecisionList; history: DecisionList } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    seq.current += 1;
    const mine = seq.current;
    Promise.all([api.decisions(org.id, "open"), api.decisions(org.id, "history")]).then(
      ([open, history]) => {
        if (mine !== seq.current) return;
        setLists({ open, history });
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
    setDialog(null);
    setDone(message);
    load();
  };

  const act = (kind: "approve" | "dismiss" | "hold", decision: Decision) => {
    setDone(null);
    if (kind !== "hold") return setDialog({ kind, decision });
    api.holdDecision(org.id, decision.decision_id).then(
      () => finish(`Held: ${nameOf(lists?.open.people ?? {}, decision.person_id)}, ${proposalText(decision).toLowerCase()}.`),
      (failure: unknown) => setError(failure),
    );
  };

  const people = lists ? { ...lists.history.people, ...lists.open.people } : {};

  return (
    <section aria-labelledby="decisions-title" className="flex flex-col gap-4">
      <Heading
        id="decisions-title"
        title="Plan decisions"
        description="Suggestions to move seats up, down or out, and members' seat requests. Approving changes the seat ledger."
        action={
          <>
            <Button variant="outline" onClick={() => setDialog({ kind: "settings" })}>
              Settings
            </Button>
            <Button
              onClick={() => {
                setDone(null);
                setDialog({ kind: "preview" });
              }}
            >
              Check now
            </Button>
          </>
        }
      />
      <Notice error={done} tone="success" />
      <Notice error={error} />
      {lists === null ? (
        error ? null : (
          <SkeletonRegion label="Reading the decision queue">
            <SkeletonRows rows={4} />
          </SkeletonRegion>
        )
      ) : (
        <>
          <section aria-label="Last run" className="rounded-card border border-border px-4 py-3">
            {lists.open.last_run ? (
              <RunSummary report={lists.open.last_run} people={lists.open.people} />
            ) : (
              <p className="text-ui text-muted-foreground">The rules have not run yet. They run every night once a seat is open, or now with Check now.</p>
            )}
          </section>
          <Tabs value={tab} onValueChange={(next) => setTab(next as typeof tab)}>
            <TabsList className={TRACK}>
              <TabsTab value="open">{`Open (${formatCount(lists.open.decisions.length)})`}</TabsTab>
              <TabsTab value="history">{`History (${formatCount(lists.history.decisions.length)})`}</TabsTab>
            </TabsList>
            <TabsPanel value="open">
              {lists.open.decisions.length === 0 ? <Empty>Nothing to decide.</Empty> : <DecisionTable label="Open decisions" list={lists.open} history={false} onAct={act} />}
            </TabsPanel>
            <TabsPanel value="history">
              {lists.history.decisions.length === 0 ? <Empty>No decisions yet.</Empty> : <DecisionTable label="Decided" list={lists.history} history onAct={act} />}
            </TabsPanel>
          </Tabs>
        </>
      )}
      {dialog?.kind === "approve" ? <ApproveDialog api={api} orgId={org.id} decision={dialog.decision} people={people} onClose={() => setDialog(null)} onDone={finish} /> : null}
      {dialog?.kind === "dismiss" ? <DismissDialog api={api} orgId={org.id} decision={dialog.decision} people={people} onClose={() => setDialog(null)} onDone={finish} /> : null}
      {dialog?.kind === "preview" ? <PreviewDialog api={api} orgId={org.id} onClose={() => setDialog(null)} onDone={finish} /> : null}
      {dialog?.kind === "settings" ? <SettingsDialog api={api} orgId={org.id} onClose={() => setDialog(null)} onDone={finish} /> : null}
    </section>
  );
}
