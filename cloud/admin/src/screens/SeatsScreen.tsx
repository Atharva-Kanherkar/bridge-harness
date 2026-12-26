import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectField } from "@/components/ui/select";
import { pendingClass, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { ApiError, DELETED_PERSON, isDeletedPerson, type Api, type DetectedSeat, type PersonRow, type SeatFieldsInput, type SeatRow, type SeatSummary } from "../api";
import type { ScreenProps } from "../Console";
import { downloadCsv } from "../csv";
import {
  BILLING_SOURCE_LABELS,
  dollarsToMicro,
  microToDollars,
  OTHER_PLAN,
  planName,
  planOptions,
  SEAT_CSV_TEMPLATE,
  SEAT_HARNESSES,
} from "../seatPlans";
import { Heading, Notice } from "../ui";
import { formatCost, formatCount, harnessName } from "../usage";
import { TRACK } from "./OverviewScreen";
import { SeatRoiPanel } from "./SeatRoi";

/**
 * The seat ledger (#1431): every paid agent seat in the organization, one per
 * person per harness. Seats end, they are never deleted; History keeps them.
 * Org owners and org admins only.
 */

const todayUtc = () => new Date().toISOString().slice(0, 10);
const defaultSeatDay = (startedOn?: string) => {
  const today = todayUtc();
  return startedOn && startedOn > today ? startedOn : today;
};
const personOf = (row: { name: string | null; email: string | null; person_id: string }) =>
  isDeletedPerson(row.person_id) ? DELETED_PERSON : row.name || row.email || row.person_id;
const paidBy = (source: string) => BILLING_SOURCE_LABELS[source] ?? source;
const seatHarnessLabel = (value: string) => (value === "other" ? "Other" : harnessName(value));
const MAX_CSV_BYTES = 1024 * 1024;

const CELL = "px-3 py-2 align-top";
const NUMBER = `${CELL} text-right tabular-nums whitespace-nowrap`;

function Figures({ summary }: { summary: SeatSummary }) {
  const card = (label: string, value: string, note: string) => (
    <div key={label} className="rounded-card border border-border px-4 py-3">
      <dt className="text-meta text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-ui font-semibold tabular-nums">{value}</dd>
      <dd className="text-meta text-muted-foreground">{note}</dd>
    </div>
  );
  return (
    <dl aria-label="Seat figures" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {card("Open seats", formatCount(summary.open), "One per person per harness")}
      {card("Monthly total", formatCost(summary.monthly_microusd), "Open seats at their monthly price")}
      {card("Stale", formatCount(summary.stale), "No use in the last 14 days")}
      {card("Unconfirmed", formatCount(summary.unconfirmed), "Never seen in Bridge yet")}
    </dl>
  );
}

function SeatTable({ label, head, children }: { label: string; head: { text: string; numeric?: boolean }[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-card border border-border">
      <table aria-label={label} className="w-full text-left text-ui">
        <thead className="text-meta text-muted-foreground">
          <tr className="border-b border-border">
            {head.map((column) => (
              <th key={column.text} scope="col" className={column.numeric ? "px-3 py-2 text-right font-normal" : "px-3 py-2 font-normal"}>
                {column.text}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">{children}</tbody>
      </table>
    </div>
  );
}

function Person({ row }: { row: { name: string | null; email: string | null; person_id: string } }) {
  const label = personOf(row);
  return (
    <div className="flex min-w-36 flex-col">
      <span className="font-medium">{label}</span>
      {row.email && row.email !== label ? <span className="text-meta text-muted-foreground">{row.email}</span> : null}
    </div>
  );
}

function Use({ seat }: { seat: SeatRow }) {
  return (
    <div className="flex flex-col items-start gap-0.5">
      <span className={seat.last_seen ? "tabular-nums" : "text-muted-foreground"}>{seat.last_seen ?? "Never seen"}</span>
      {seat.flag === "stale" ? (
        <Badge variant="warning" title="No use of this harness in the last 14 days">
          Stale
        </Badge>
      ) : null}
      {seat.flag === "unconfirmed" ? (
        <Badge variant="dashed" title="Bridge has not seen this person use this harness. They may not have Bridge yet.">
          Unconfirmed
        </Badge>
      ) : null}
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-card border border-dashed border-border px-4 py-6 text-center text-ui text-muted-foreground">{children}</p>;
}

/** What the add dialog starts from: blank, or a detected seat's person, plan and price. */
interface SeatPreset {
  person_id?: string;
  harness?: string;
  plan?: string;
  plan_label?: string | null;
  monthly_microusd?: number | null;
}

type DialogState =
  | { kind: "add"; preset: SeatPreset }
  | { kind: "change"; seat: SeatRow }
  | { kind: "end"; seat: SeatRow }
  | { kind: "import" }
  | null;

function Field({ id, label, hint, children }: { id?: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-meta text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/** Add a seat, or change an open one's plan, price or payer from a day on. */
function SeatDialog({
  api,
  orgId,
  people,
  state,
  onClose,
  onDone,
}: {
  api: Api;
  orgId: string;
  people: PersonRow[];
  state: { kind: "add"; preset: SeatPreset } | { kind: "change"; seat: SeatRow };
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const seat = state.kind === "change" ? state.seat : null;
  const preset = state.kind === "add" ? state.preset : {};
  const [personId, setPersonId] = useState(seat?.person_id ?? preset.person_id ?? "");
  const [harness, setHarness] = useState(seat?.harness ?? preset.harness ?? "claude");
  const [plan, setPlan] = useState(seat?.plan ?? preset.plan ?? planOptions(seat?.harness ?? preset.harness ?? "claude")[0]?.value ?? OTHER_PLAN);
  const [planLabel, setPlanLabel] = useState(seat?.plan_label ?? preset.plan_label ?? "");
  const startPrice = seat?.monthly_microusd ?? preset.monthly_microusd ?? null;
  const [price, setPrice] = useState(startPrice === null ? "" : microToDollars(startPrice));
  const [source, setSource] = useState(seat?.billing_source ?? "company_card");
  const [day, setDay] = useState(() => defaultSeatDay(seat?.started_on));
  const [paymentRef, setPaymentRef] = useState(seat?.payment_ref ?? "");
  const [approvedBy, setApprovedBy] = useState(seat?.approved_by ?? "");
  const [note, setNote] = useState(seat?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const pickHarness = (next: string) => {
    setHarness(next);
    setPlan(planOptions(next)[0]?.value ?? OTHER_PLAN);
    setPlanLabel("");
  };
  const who = seat ? personOf(seat) : null;
  const title = seat ? `Change ${who}'s ${seatHarnessLabel(seat.harness)} seat` : "Add a seat";

  const submit = async () => {
    if (busy) return;
    const micro = dollarsToMicro(price);
    if (micro === null) {
      setError("Enter a monthly price in dollars, from 0 to 10,000, such as 200 or 19.99.");
      return;
    }
    if (!personId) {
      setError("Pick the person this seat is for.");
      return;
    }
    if (plan === OTHER_PLAN && !planLabel.trim()) {
      setError("Name the plan, such as Cursor Business.");
      return;
    }
    if (!day) {
      setError("Pick a valid date.");
      return;
    }
    if (seat && day < seat.started_on) {
      setError(`The date must be on or after ${seat.started_on}.`);
      return;
    }
    const fields: SeatFieldsInput = {
      plan,
      plan_label: plan === OTHER_PLAN ? planLabel.trim() : null,
      monthly_microusd: micro,
      billing_source: source,
      payment_ref: paymentRef.trim() || null,
      approved_by: approvedBy.trim() || null,
      note: note.trim() || null,
    };
    setBusy(true);
    setError(null);
    try {
      if (seat) {
        await api.changeSeat(orgId, seat.seat_id, { ...fields, on: day });
        onDone(`Changed ${who}'s ${seatHarnessLabel(seat.harness)} seat to ${planName({ harness, plan, plan_label: fields.plan_label })} from ${day}.`);
      } else {
        await api.openSeat(orgId, { ...fields, person_id: personId, harness, started_on: day });
        const person = people.find((row) => row.person_id === personId);
        onDone(`Added a ${planName({ harness, plan, plan_label: fields.plan_label })} seat for ${person ? personOf(person) : "them"}.`);
      }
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
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {seat ? (
              <p className="text-ui text-muted-foreground">
                The current {planName(seat)} seat ends on the day below and a new one starts, so History keeps both.
              </p>
            ) : (
              <>
                <Field label="Person">
                  <SelectField
                    label="Person"
                    value={personId}
                    placeholder="Pick a person"
                    onChange={setPersonId}
                    options={people.map((row) => ({ value: row.person_id, label: personOf(row) }))}
                  />
                </Field>
                <Field label="Harness">
                  <SelectField
                    label="Harness"
                    value={harness}
                    onChange={pickHarness}
                    options={SEAT_HARNESSES.map((value) => ({ value, label: seatHarnessLabel(value) }))}
                  />
                </Field>
              </>
            )}
            <Field label="Plan">
              <SelectField label="Plan" value={plan} onChange={setPlan} options={planOptions(harness)} />
            </Field>
            {plan === OTHER_PLAN ? (
              <Field id="seat-plan-label" label="Plan name">
                <Input id="seat-plan-label" value={planLabel} maxLength={64} onChange={(event) => setPlanLabel(event.target.value)} />
              </Field>
            ) : null}
            <Field id="seat-price" label="Monthly price (USD)" hint="What the organization pays each month for this seat.">
              <Input id="seat-price" inputMode="decimal" autoComplete="off" value={price} onChange={(event) => setPrice(event.target.value)} />
            </Field>
            <Field label="Paid by">
              <SelectField
                label="Paid by"
                value={source}
                onChange={setSource}
                options={Object.entries(BILLING_SOURCE_LABELS).map(([value, label]) => ({ value, label }))}
              />
            </Field>
            <Field id="seat-day" label={seat ? "Change from" : "Starts on"}>
              <Input id="seat-day" type="date" min={seat?.started_on} value={day} onChange={(event) => setDay(event.target.value)} />
            </Field>
            <Field id="seat-payment-ref" label="Payment reference (optional)">
              <Input id="seat-payment-ref" value={paymentRef} maxLength={128} onChange={(event) => setPaymentRef(event.target.value)} />
            </Field>
            <Field id="seat-approved-by" label="Approved by (optional)">
              <Input id="seat-approved-by" value={approvedBy} maxLength={128} onChange={(event) => setApprovedBy(event.target.value)} />
            </Field>
            <Field id="seat-note" label="Note (optional)">
              <Input id="seat-note" value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
            </Field>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} className={pendingClass(busy) || undefined}>
              {seat ? "Save change" : "Add seat"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function EndDialog({ api, orgId, seat, onClose, onDone }: { api: Api; orgId: string; seat: SeatRow; onClose: () => void; onDone: (message: string) => void }) {
  const [day, setDay] = useState(() => defaultSeatDay(seat.started_on));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const who = personOf(seat);
  const submit = async () => {
    if (busy) return;
    if (!day) {
      setError("Pick a valid date.");
      return;
    }
    if (day < seat.started_on) {
      setError(`The date must be on or after ${seat.started_on}.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.endSeat(orgId, seat.seat_id, day);
      onDone(`Ended ${who}'s ${seatHarnessLabel(seat.harness)} seat on ${day}. It stays in History.`);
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
            <DialogTitle>{`End ${who}'s ${seatHarnessLabel(seat.harness)} seat?`}</DialogTitle>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <Field id="seat-end-day" label="Ends on" hint="The seat costs nothing from this day. It stays in History.">
              <Input id="seat-end-day" type="date" min={seat.started_on} value={day} onChange={(event) => setDay(event.target.value)} />
            </Field>
            <Notice error={error} />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="destructive" disabled={busy} className={pendingClass(busy) || undefined}>
              End seat
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/** A picked file's strict UTF-8 text, capped before reading into memory. */
function readText(file: Blob): Promise<string> {
  if (file.size > MAX_CSV_BYTES) return Promise.reject(new ApiError(413, "body_too_large"));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      try {
        resolve(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(reader.result as ArrayBuffer));
      } catch {
        reject("Choose a UTF-8 CSV file.");
      }
    });
    reader.addEventListener("error", () => reject(new ApiError(0, "unsupported_media_type")));
    reader.readAsArrayBuffer(file);
  });
}

/** Whether a preview row's price was unreadable: the Worker then carries 0, which is not the file's price. */
const badPrice = (errors: string[]) => errors.some((reason) => reason.startsWith("monthly_usd:"));

function ImportDialog({ api, orgId, onClose, onDone }: { api: Api; orgId: string; onClose: () => void; onDone: (message: string) => void }) {
  const [csv, setCsv] = useState<string | null>(null);
  const [preview, setPreview] = useState<Awaited<ReturnType<Api["previewSeatImport"]>> | null>(null);
  const [busy, setBusy] = useState<"reading" | "importing" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const pickSeq = useRef(0);

  useEffect(() => {
    return () => {
      pickSeq.current += 1;
    };
  }, []);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    const seq = (pickSeq.current += 1);
    setPreview(null);
    setCsv(null);
    setError(null);
    setFileName(file.name);
    setBusy("reading");
    try {
      const text = await readText(file);
      const checked = await api.previewSeatImport(orgId, text);
      if (pickSeq.current !== seq) return;
      setCsv(text);
      setPreview(checked);
    } catch (failure) {
      if (pickSeq.current !== seq) return;
      setError(failure instanceof ApiError && failure.code === "invalid_file" && failure.detail ? failure.detail : failure);
    } finally {
      if (pickSeq.current === seq) setBusy(null);
    }
  };
  const run = async () => {
    if (!csv || !preview?.valid || busy) return;
    const seq = pickSeq.current;
    setBusy("importing");
    setError(null);
    try {
      const count = await api.importSeats(orgId, csv);
      if (pickSeq.current !== seq) return;
      onDone(`Imported ${formatCount(count)} ${count === 1 ? "seat" : "seats"}.`);
    } catch (failure) {
      if (pickSeq.current !== seq) return;
      setError(failure);
      setBusy(null);
    }
  };
  const bad = preview ? preview.rows.filter((row) => row.errors.length > 0).length : 0;

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Import seats from a CSV</DialogTitle>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <p className="text-ui text-muted-foreground">
            One seat per row. Bridge checks every row first; if one is wrong, nothing is imported. Name an other plan as{" "}
            <code className="text-meta">other:Cursor Business</code>.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {/* The native control's own text fails contrast in dark, so a Button opens it. */}
            <input
              ref={picker}
              id="seat-csv"
              type="file"
              accept=".csv,text/csv"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                void pick(file);
              }}
            />
            <Button type="button" variant="outline" disabled={busy !== null} onClick={() => picker.current?.click()}>
              {fileName ? "Choose another file" : "Choose a CSV file"}
            </Button>
            <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">{fileName ?? "No file chosen"}</span>
            <Button type="button" variant="ghost" onClick={() => downloadCsv(SEAT_CSV_TEMPLATE, "bridge-seats-template.csv")}>
              Download template
            </Button>
          </div>
          {busy === "reading" ? (
            <SkeletonRegion label="Checking the file">
              <SkeletonRows rows={3} />
            </SkeletonRegion>
          ) : null}
          {preview ? (
            <>
              <p role="status" className="text-ui">
                {bad === 0
                  ? `All ${formatCount(preview.rows.length)} rows are ready to import.`
                  : `${formatCount(bad)} of ${formatCount(preview.rows.length)} rows cannot be imported. Fix them and pick the file again.`}
              </p>
              <SeatTable
                label="Import preview"
                head={[{ text: "Row", numeric: true }, { text: "Person" }, { text: "Harness" }, { text: "Plan" }, { text: "Monthly", numeric: true }, { text: "Check" }]}
              >
                {preview.rows.map((row) => (
                  <tr key={row.row} data-row={row.row}>
                    <td className={NUMBER}>{row.row}</td>
                    <td className={CELL}>{row.name ? `${row.name} (${row.email})` : row.email || "No email"}</td>
                    <td className={CELL}>{row.seat ? seatHarnessLabel(row.seat.harness) : ""}</td>
                    <td className={CELL}>{row.seat ? planName(row.seat) : ""}</td>
                    <td className={NUMBER}>{row.seat && !badPrice(row.errors) ? formatCost(row.seat.monthly_microusd) : ""}</td>
                    <td className={CELL}>
                      {row.errors.length === 0 ? (
                        <span className="text-muted-foreground">Ready</span>
                      ) : (
                        <ul className="flex flex-col gap-0.5 text-destructive">
                          {row.errors.map((reason, index) => (
                            <li key={`${index}:${reason}`}>{reason}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))}
              </SeatTable>
            </>
          ) : null}
          <Notice error={error} />
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={!preview?.valid || busy !== null} className={pendingClass(busy === "importing") || undefined} onClick={() => void run()}>
            {preview?.valid ? `Import ${formatCount(preview.rows.length)} ${preview.rows.length === 1 ? "seat" : "seats"}` : "Import"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

async function everySeat(api: Api, orgId: string, status: "open" | "ended", isCurrent: () => boolean) {
  const rows: SeatRow[] = [];
  let summary: SeatSummary = { open: 0, monthly_microusd: 0, stale: 0, unconfirmed: 0 };
  let cursor: string | undefined;
  do {
    if (!isCurrent()) return null;
    const page = await api.seats(orgId, status, cursor);
    rows.push(...page.seats);
    summary = page.summary;
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return { rows, summary };
}

interface Ledger {
  open: SeatRow[];
  ended: SeatRow[];
  detected: DetectedSeat[];
  summary: SeatSummary;
}

export function SeatsScreen({ api, org }: ScreenProps) {
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [tab, setTab] = useState<"active" | "history" | "detected" | "roi">("active");
  const [dialog, setDialog] = useState<DialogState>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = (loadSeq.current += 1);
    const isCurrent = () => loadSeq.current === seq;
    try {
      const [open, ended, detected] = await Promise.all([
        everySeat(api, org.id, "open", isCurrent),
        everySeat(api, org.id, "ended", isCurrent),
        api.detectedSeats(org.id),
      ]);
      if (!isCurrent() || !open || !ended) return;
      setLedger({ open: open.rows, ended: ended.rows, detected, summary: open.summary });
      setError(null);
    } catch (failure) {
      if (!isCurrent()) return;
      setError(failure);
    }
  }, [api, org.id]);

  useEffect(() => {
    let active = true;
    setLedger(null);
    setPeople([]);
    setError(null);
    setDone(null);
    setDialog(null);
    void load();
    api.people(org.id).then(
      (rows) => {
        if (active) setPeople(rows);
      },
      () => {
        if (active) setPeople([]);
      },
    );
    return () => {
      active = false;
      loadSeq.current += 1;
    };
  }, [api, org.id, load]);

  const finish = (message: string) => {
    setDialog(null);
    setDone(message);
    void load();
  };

  const actions = (
    <>
      <Button variant="outline" onClick={() => setDialog({ kind: "import" })}>
        Import CSV
      </Button>
      <Button onClick={() => setDialog({ kind: "add", preset: {} })}>Add seat</Button>
    </>
  );

  return (
    <section aria-labelledby="seats-title" className="flex flex-col gap-4">
      <Heading
        id="seats-title"
        title="Seats"
        description="Paid agent plans, one per person per harness. A seat that ends stays in History; nothing is deleted."
        action={actions}
      />
      <Notice error={done} tone="success" />
      <Notice error={error} />
      {ledger === null ? (
        error ? null : (
          <SkeletonRegion label="Reading seats">
            <SkeletonRows rows={4} />
          </SkeletonRegion>
        )
      ) : (
        <>
          <Figures summary={ledger.summary} />
          <Tabs value={tab} onValueChange={(next) => setTab(next as typeof tab)}>
            <TabsList className={TRACK}>
              <TabsTab value="active">{`Active (${formatCount(ledger.open.length)})`}</TabsTab>
              <TabsTab value="history">{`History (${formatCount(ledger.ended.length)})`}</TabsTab>
              <TabsTab value="detected">{`Detected (${formatCount(ledger.detected.length)})`}</TabsTab>
              <TabsTab value="roi">ROI</TabsTab>
            </TabsList>
            <TabsPanel value="active">
              {ledger.open.length === 0 ? (
                <Empty>No open seats. Add one, import a CSV, or add one Bridge detected.</Empty>
              ) : (
                <SeatTable
                  label="Open seats"
                  head={[
                    { text: "Person" },
                    { text: "Harness" },
                    { text: "Plan" },
                    { text: "Monthly", numeric: true },
                    { text: "Paid by" },
                    { text: "Started" },
                    { text: "Last used" },
                    { text: "Actions" },
                  ]}
                >
                  {ledger.open.map((seat) => (
                    <tr key={seat.seat_id} data-seat={seat.seat_id}>
                      <td className={CELL}>
                        <Person row={seat} />
                      </td>
                      <td className={CELL}>{seatHarnessLabel(seat.harness)}</td>
                      <td className={CELL}>{planName(seat)}</td>
                      <td className={NUMBER}>{formatCost(seat.monthly_microusd)}</td>
                      <td className={CELL}>{paidBy(seat.billing_source)}</td>
                      <td className={`${CELL} tabular-nums`}>{seat.started_on}</td>
                      <td className={CELL}>
                        <Use seat={seat} />
                      </td>
                      <td className={`${CELL} whitespace-nowrap`}>
                        <Button
                          variant="ghost"
                         
                          aria-label={`Change ${personOf(seat)}'s ${seatHarnessLabel(seat.harness)} seat`}
                          onClick={() => setDialog({ kind: "change", seat })}
                        >
                          Change
                        </Button>
                        <Button
                          variant="destructive-ghost"
                         
                          aria-label={`End ${personOf(seat)}'s ${seatHarnessLabel(seat.harness)} seat`}
                          onClick={() => setDialog({ kind: "end", seat })}
                        >
                          End
                        </Button>
                      </td>
                    </tr>
                  ))}
                </SeatTable>
              )}
            </TabsPanel>
            <TabsPanel value="history">
              {ledger.ended.length === 0 ? (
                <Empty>No seat has ended yet. Ended and changed seats stay here.</Empty>
              ) : (
                <SeatTable
                  label="Ended seats"
                  head={[
                    { text: "Person" },
                    { text: "Harness" },
                    { text: "Plan" },
                    { text: "Monthly", numeric: true },
                    { text: "Paid by" },
                    { text: "Started" },
                    { text: "Ended" },
                  ]}
                >
                  {ledger.ended.map((seat) => (
                    <tr key={seat.seat_id} data-seat={seat.seat_id}>
                      <td className={CELL}>
                        <Person row={seat} />
                      </td>
                      <td className={CELL}>{seatHarnessLabel(seat.harness)}</td>
                      <td className={CELL}>{planName(seat)}</td>
                      <td className={NUMBER}>{formatCost(seat.monthly_microusd)}</td>
                      <td className={CELL}>{paidBy(seat.billing_source)}</td>
                      <td className={`${CELL} tabular-nums`}>{seat.started_on}</td>
                      <td className={`${CELL} tabular-nums`}>{seat.ended_on}</td>
                    </tr>
                  ))}
                </SeatTable>
              )}
            </TabsPanel>
            <TabsPanel value="detected">
              {ledger.detected.length === 0 ? (
                <Empty>Nothing detected. People show up here when their Mac reports a plan they have no seat for.</Empty>
              ) : (
                <SeatTable
                  label="Detected seats"
                  head={[
                    { text: "Person" },
                    { text: "Harness" },
                    { text: "Plan reported" },
                    { text: "Suggested plan" },
                    { text: "Monthly", numeric: true },
                    { text: "Reported" },
                    { text: "Actions" },
                  ]}
                >
                  {ledger.detected.map((row) => (
                    <tr key={`${row.person_id}:${row.harness}`} data-detected={`${row.person_id}:${row.harness}`}>
                      <td className={CELL}>
                        <Person row={row} />
                      </td>
                      <td className={CELL}>{seatHarnessLabel(row.harness)}</td>
                      <td className={CELL}>{row.reading_plan}</td>
                      <td className={CELL}>{planName(row)}</td>
                      <td className={NUMBER}>
                        {row.monthly_microusd === null ? <span className="text-muted-foreground">Enter on add</span> : formatCost(row.monthly_microusd)}
                      </td>
                      <td className={`${CELL} tabular-nums`}>{row.read_at.slice(0, 10)}</td>
                      <td className={CELL}>
                        <Button
                          variant="outline"
                         
                          aria-label={`Add ${personOf(row)}'s ${seatHarnessLabel(row.harness)} seat`}
                          onClick={() =>
                            setDialog({
                              kind: "add",
                              preset: { person_id: row.person_id, harness: row.harness, plan: row.plan, plan_label: row.plan_label, monthly_microusd: row.monthly_microusd },
                            })
                          }
                        >
                          Add
                        </Button>
                      </td>
                    </tr>
                  ))}
                </SeatTable>
              )}
            </TabsPanel>
            <TabsPanel value="roi">
              <SeatRoiPanel api={api} orgId={org.id} />
            </TabsPanel>
          </Tabs>
        </>
      )}
      {dialog?.kind === "add" || dialog?.kind === "change" ? (
        <SeatDialog api={api} orgId={org.id} people={people} state={dialog} onClose={() => setDialog(null)} onDone={finish} />
      ) : null}
      {dialog?.kind === "end" ? <EndDialog api={api} orgId={org.id} seat={dialog.seat} onClose={() => setDialog(null)} onDone={finish} /> : null}
      {dialog?.kind === "import" ? <ImportDialog api={api} orgId={org.id} onClose={() => setDialog(null)} onDone={finish} /> : null}
    </section>
  );
}
