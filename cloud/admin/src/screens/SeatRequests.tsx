import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import type { Api, Decision, DecisionRequestInput, MyDecisions, RequestKind } from "../api";
import { OTHER_PLAN, planName, PLAN_LABELS, SEAT_HARNESSES } from "../seatPlans";
import { Notice } from "../ui";
import { formatCost, harnessName } from "../usage";

/**
 * A member's own seats and seat requests (#1435), on My usage: ask for a new
 * seat, another plan or an end to a seat, with a reason, and withdraw an open
 * request. Org owners and admins decide them in Plan decisions.
 */

const STATUS: Record<Decision["status"], { label: string; variant: "outline" | "muted" | "warning" | "success" | "error" }> = {
  pending: { label: "Waiting", variant: "outline" },
  held: { label: "On hold", variant: "warning" },
  approved: { label: "Approved", variant: "success" },
  dismissed: { label: "Dismissed", variant: "muted" },
  withdrawn: { label: "Withdrawn", variant: "muted" },
  expired: { label: "Expired", variant: "muted" },
};

const KIND_OPTIONS: { value: RequestKind; label: string }[] = [
  { value: "new_seat", label: "A new seat" },
  { value: "change", label: "Another plan for a seat" },
  { value: "cancel", label: "End a seat" },
];

const harnessLabel = (value: string | null) => (value === "other" ? "Other" : harnessName(value));
const planLabelOf = (harness: string, plan: string) => (plan === OTHER_PLAN ? "Other" : (PLAN_LABELS[harness]?.[plan] ?? plan));

/** A request in words, for the member who made it. */
export function requestText(request: Pick<Decision, "kind" | "harness" | "plan" | "plan_label">): string {
  const plan = request.plan ? planName({ harness: request.harness ?? "other", plan: request.plan, plan_label: request.plan_label }) : null;
  if (request.kind === "new_seat") return request.harness === "other" ? `A seat on ${plan ?? "a plan"}` : `A ${harnessLabel(request.harness)} seat on ${plan ?? "a plan"}`;
  if (request.kind === "cancel") return `End the ${harnessLabel(request.harness)} seat`;
  return `${harnessLabel(request.harness)} on ${plan ?? "another plan"}`;
}

function RequestDialog({ api, orgId, mine, onClose, onDone }: { api: Api; orgId: string; mine: MyDecisions; onClose: () => void; onDone: (message: string) => void }) {
  const kinds = KIND_OPTIONS.filter((option) => option.value === "new_seat" || mine.seats.length > 0);
  const [kind, setKind] = useState<RequestKind>("new_seat");
  const [harness, setHarness] = useState<string>(SEAT_HARNESSES.find((value) => !mine.seats.some((seat) => seat.harness === value)) ?? "claude");
  const [seatId, setSeatId] = useState(mine.seats[0]?.seat_id ?? "");
  const seat = mine.seats.find((row) => row.seat_id === seatId) ?? null;
  const forHarness = kind === "new_seat" ? harness : (seat?.harness ?? "claude");
  const plans = (mine.plans[forHarness] ?? [OTHER_PLAN]).filter((plan) => kind !== "change" || plan !== seat?.plan || plan === OTHER_PLAN);
  const [plan, setPlan] = useState("");
  const shownPlan = plans.includes(plan) ? plan : (plans[0] ?? OTHER_PLAN);
  const [planLabel, setPlanLabel] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = async () => {
    if (busy) return;
    const why = reason.trim();
    if (!why) return setError("Say why, so an admin can decide.");
    if (kind !== "new_seat" && !seat) return setError("Pick the seat.");
    if (kind !== "cancel" && shownPlan === OTHER_PLAN && !planLabel.trim()) return setError("Name the plan, such as Cursor Business.");
    const label = shownPlan === OTHER_PLAN ? planLabel.trim() : null;
    const input: DecisionRequestInput =
      kind === "new_seat"
        ? { kind, harness, plan: shownPlan, plan_label: label, reason: why }
        : kind === "change"
          ? { kind, seat_id: seatId, plan: shownPlan, plan_label: label, reason: why }
          : { kind, seat_id: seatId, reason: why };
    setBusy(true);
    setError(null);
    try {
      const made = await api.requestDecision(orgId, input);
      onDone(`Sent your request: ${requestText(made)}. An admin decides it in Plan decisions.`);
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
            <DialogTitle>Request a change</DialogTitle>
            <DialogDescription>An org owner or admin decides. Nothing changes until they approve.</DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label>What you need</Label>
              <SelectField label="What you need" value={kind} onChange={(next) => setKind(next as RequestKind)} options={kinds} />
            </div>
            {kind === "new_seat" ? (
              <div className="flex flex-col gap-2">
                <Label>Harness</Label>
                <SelectField label="Harness" value={harness} onChange={setHarness} options={SEAT_HARNESSES.map((value) => ({ value, label: harnessLabel(value) }))} />
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <Label>Seat</Label>
                <SelectField label="Seat" value={seatId} onChange={setSeatId} options={mine.seats.map((row) => ({ value: row.seat_id, label: `${harnessLabel(row.harness)} ${planName(row)}` }))} />
              </div>
            )}
            {kind === "cancel" ? null : (
              <div className="flex flex-col gap-2">
                <Label>Plan</Label>
                <SelectField label="Plan" value={shownPlan} onChange={setPlan} options={plans.map((value) => ({ value, label: planLabelOf(forHarness, value) }))} />
              </div>
            )}
            {kind !== "cancel" && shownPlan === OTHER_PLAN ? (
              <div className="flex flex-col gap-2">
                <Label htmlFor="request-plan-label">Plan name</Label>
                <Input id="request-plan-label" value={planLabel} maxLength={64} onChange={(event) => setPlanLabel(event.target.value)} />
              </div>
            ) : null}
            <div className="flex flex-col gap-2">
              <Label htmlFor="request-reason">Why</Label>
              <Input id="request-reason" value={reason} maxLength={500} placeholder="I hit the weekly limit most weeks." onChange={(event) => setReason(event.target.value)} />
            </div>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} className={pendingClass(busy) || undefined}>
              Send request
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function SeatRequests({ api, orgId }: { api: Api; orgId: string }) {
  const [mine, setMine] = useState<MyDecisions | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const seq = useRef(0);

  const load = useCallback(() => {
    seq.current += 1;
    const current = seq.current;
    api.myDecisions(orgId).then(
      (value) => {
        if (current !== seq.current) return;
        setMine(value);
        setError(null);
      },
      (failure: unknown) => {
        if (current === seq.current) setError(failure);
      },
    );
  }, [api, orgId]);

  useEffect(() => {
    load();
  }, [load]);

  const withdraw = (request: Decision) => {
    setDone(null);
    api.withdrawDecision(orgId, request.decision_id).then(
      () => {
        setDone(`Withdrew your request: ${requestText(request)}.`);
        load();
      },
      (failure: unknown) => setError(failure),
    );
  };

  return (
    <section aria-labelledby="seat-requests" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="seat-requests" className="text-ui font-semibold">
          Seat requests
        </h2>
        {mine ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setDone(null);
              setAsking(true);
            }}
          >
            Request a change
          </Button>
        ) : null}
      </div>
      <Notice error={done} tone="success" />
      <Notice error={error} />
      {mine === null ? (
        error ? null : (
          <SkeletonRegion label="Reading your seats">
            <SkeletonRows rows={2} />
          </SkeletonRegion>
        )
      ) : (
        <>
          {mine.seats.length === 0 ? (
            <p className="text-ui text-muted-foreground">You have no paid agent seat here yet.</p>
          ) : (
            <ul aria-label="Your seats" className="flex flex-col gap-1 text-ui">
              {mine.seats.map((seat) => (
                <li key={seat.seat_id} data-seat={seat.seat_id}>
                  <span className="font-medium">{`${harnessLabel(seat.harness)} ${planName(seat)}`}</span>
                  <span className="text-muted-foreground tabular-nums">{`, ${formatCost(seat.monthly_microusd)} a month, since ${seat.started_on}`}</span>
                </li>
              ))}
            </ul>
          )}
          {mine.requests.length > 0 ? (
            <div className="overflow-x-auto rounded-card border border-border">
              <table aria-label="Your requests" className="w-full text-left text-ui">
                <thead className="text-meta text-muted-foreground">
                  <tr className="border-b border-border">
                    {["Asked", "For", "Why", "Status", ""].map((text) => (
                      <th key={text || "actions"} scope="col" className="px-3 py-2 font-normal">
                        {text || <span className="sr-only">Actions</span>}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {mine.requests.map((request) => (
                    <tr key={request.decision_id} data-request={request.decision_id}>
                      <td className="px-3 py-2 align-top tabular-nums whitespace-nowrap">{request.created_at.slice(0, 10)}</td>
                      <td className="px-3 py-2 align-top">{requestText(request)}</td>
                      <td className="max-w-80 px-3 py-2 align-top">{request.reason_text}</td>
                      <td className="px-3 py-2 align-top">
                        <Badge variant={STATUS[request.status].variant} size="sm">
                          {STATUS[request.status].label}
                        </Badge>
                        {request.comment ? <span className="mt-1 block text-meta text-muted-foreground">{request.comment}</span> : null}
                      </td>
                      <td className="px-3 py-2 align-top whitespace-nowrap">
                        {request.status === "pending" || request.status === "held" ? (
                          <Button size="sm" variant="quiet" aria-label={`Withdraw: ${requestText(request)}`} onClick={() => withdraw(request)}>
                            Withdraw
                          </Button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      )}
      {asking && mine ? (
        <RequestDialog
          api={api}
          orgId={orgId}
          mine={mine}
          onClose={() => setAsking(false)}
          onDone={(message) => {
            setAsking(false);
            setDone(message);
            load();
          }}
        />
      ) : null}
    </section>
  );
}
