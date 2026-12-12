import { BILLING_SOURCES, isBillingSource, isPlanFor, isSeatHarness, OTHER_PLAN, plansFor, SEAT_HARNESSES } from "./plans";
import { addDays } from "./seat-cost";

/**
 * Seat fields as an admin writes them, from the JSON routes or a CSV import
 * (#1431): checked into the stored shape, or a list of plain reasons.
 */

/** The columns a seat CSV has, in order. */
export const SEAT_CSV_COLUMNS = [
  "email",
  "harness",
  "plan",
  "monthly_usd",
  "billing_source",
  "payment_ref",
  "started_on",
  "approved_by",
  "note",
] as const;

export const CSV_LIMITS = { maxBytes: 1024 * 1024, maxRows: 2000 } as const;

/** The highest monthly price a seat takes: $10,000. */
export const MAX_MONTHLY_MICROUSD = 10_000_000_000;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const USD = /^(0|[1-9]\d{0,4})(?:\.(\d{1,2}))?$/;

/** A real calendar day as YYYY-MM-DD. */
export function isDay(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DAY.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A day a seat may start or end on: from 2000-01-01 to a year after today. */
export const dayInReach = (value: string, today: string) => value >= "2000-01-01" && value <= addDays(today, 366);

/** Dollars with at most two decimals, as micro-dollars; null when not such a number. */
export function usdToMicro(text: string): number | null {
  const match = USD.exec(text.trim());
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents * 10_000;
}

/** Printable text: no control characters, 1 to `max` characters. */
function printable(value: string, max: number): boolean {
  if (value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export interface SeatFieldsInput {
  harness?: unknown;
  plan?: unknown;
  plan_label?: unknown;
  monthly_microusd?: unknown;
  billing_source?: unknown;
  payment_ref?: unknown;
  started_on?: unknown;
  approved_by?: unknown;
  note?: unknown;
}

export interface SeatFields {
  harness: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number;
  billing_source: string;
  payment_ref: string | null;
  started_on: string;
  approved_by: string | null;
  note: string | null;
}

/** Optional text: absent, null or blank is null; else printable up to `max`. */
function optionalText(value: unknown, field: string, max: number, reasons: string[]): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    reasons.push(`${field}: text`);
    return null;
  }
  const text = value.trim();
  if (text === "") return null;
  if (!printable(text, max)) reasons.push(`${field}: at most ${max} printable characters`);
  return text;
}

/**
 * The fields checked, or the reasons they are not. `started_on` defaults to
 * `today`. Reasons name the field and the rule, never echo the value.
 */
export function checkSeatFields(raw: SeatFieldsInput, today: string): { fields: SeatFields } | { reasons: string[] } {
  const reasons: string[] = [];
  const harness = raw.harness;
  if (!isSeatHarness(harness)) reasons.push(`harness: one of ${SEAT_HARNESSES.join(", ")}`);
  const plan = typeof raw.plan === "string" ? raw.plan : "";
  if (isSeatHarness(harness) && !isPlanFor(harness, plan)) reasons.push(`plan: for ${harness}, one of ${plansFor(harness).join(", ")}`);
  let planLabel = optionalText(raw.plan_label, "plan_label", 64, reasons);
  if (plan === OTHER_PLAN && planLabel === null) reasons.push("plan_label: needed for an other plan");
  if (plan !== OTHER_PLAN) planLabel = null;
  const price = raw.monthly_microusd;
  if (typeof price !== "number" || !Number.isSafeInteger(price) || price < 0 || price > MAX_MONTHLY_MICROUSD) {
    reasons.push("monthly price: from $0 to $10,000");
  }
  if (!isBillingSource(raw.billing_source)) reasons.push(`billing_source: one of ${BILLING_SOURCES.join(", ")}`);
  const paymentRef = optionalText(raw.payment_ref, "payment_ref", 128, reasons);
  const approvedBy = optionalText(raw.approved_by, "approved_by", 128, reasons);
  const note = optionalText(raw.note, "note", 500, reasons);
  let startedOn = today;
  if (raw.started_on !== undefined && raw.started_on !== null && raw.started_on !== "") {
    if (!isDay(raw.started_on) || !dayInReach(raw.started_on, today)) {
      reasons.push("started_on: a day as YYYY-MM-DD, from 2000-01-01 to a year from today");
    } else {
      startedOn = raw.started_on;
    }
  }
  if (reasons.length > 0) return { reasons };
  return {
    fields: {
      harness: harness as string,
      plan,
      plan_label: planLabel,
      monthly_microusd: price as number,
      billing_source: raw.billing_source as string,
      payment_ref: paymentRef,
      started_on: startedOn,
      approved_by: approvedBy,
      note,
    },
  };
}

/**
 * RFC 4180 rows: quoted fields may hold commas, quotes ("") and line breaks;
 * CRLF or LF ends a row; a leading byte order mark is dropped; blank lines are
 * skipped. Null when a quote is left open or a quoted field runs into text.
 */
export function parseCsv(text: string): string[][] | null {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let wasQuoted = false;
  let i = 0;
  const endRow = () => {
    row.push(field);
    if (!(row.length === 1 && row[0] === "" && !wasQuoted)) rows.push(row);
    row = [];
    field = "";
    wasQuoted = false;
  };
  while (i < source.length) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        const next = source[i];
        if (next !== undefined && next !== "," && next !== "\n" && next !== "\r") return null;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"') {
      if (field !== "") return null;
      quoted = true;
      wasQuoted = true;
      i += 1;
    } else if (char === ",") {
      row.push(field);
      field = "";
      wasQuoted = false;
      i += 1;
    } else if (char === "\r" || char === "\n") {
      endRow();
      i += char === "\r" && source[i + 1] === "\n" ? 2 : 1;
    } else {
      field += char;
      i += 1;
    }
  }
  if (quoted) return null;
  if (field !== "" || row.length > 0 || wasQuoted) endRow();
  return rows;
}

/** A spreadsheet's formula guard (a leading apostrophe) undone, as the console's export writes it. */
const unguard = (cell: string) => (/^'[=+\-@\t\r]/.test(cell) ? cell.slice(1) : cell);

export interface CsvSeatRow {
  /** The row's line in the file, the header being 1. */
  row: number;
  email: string;
  fields: SeatFieldsInput;
  reasons: string[];
}

/**
 * The rows of a seat CSV, each with its reasons so far (shape and values),
 * or a file-level reason: an unreadable file, a wrong header, no rows, or too
 * many.
 */
export function readSeatCsv(text: string): { rows: CsvSeatRow[] } | { reason: string } {
  const table = parseCsv(text);
  if (table === null) return { reason: "The file is not valid CSV: a quoted field is not closed." };
  const [header, ...body] = table;
  const expected = SEAT_CSV_COLUMNS.join(",");
  if (!header || header.map((cell) => cell.trim().toLowerCase()).join(",") !== expected) {
    return { reason: `The first line must be the header: ${expected}` };
  }
  if (body.length === 0) return { reason: "The file has no seats under its header." };
  if (body.length > CSV_LIMITS.maxRows) return { reason: `At most ${CSV_LIMITS.maxRows} seats a file.` };
  return {
    rows: body.map((cells, index) => {
      const reasons: string[] = [];
      if (cells.length !== SEAT_CSV_COLUMNS.length) reasons.push(`${SEAT_CSV_COLUMNS.length} columns, not ${cells.length}`);
      const cell = (column: (typeof SEAT_CSV_COLUMNS)[number]) => unguard((cells[SEAT_CSV_COLUMNS.indexOf(column)] ?? "").trim());
      const usd = cell("monthly_usd");
      const micro = usdToMicro(usd.replace(/^\$/, ""));
      if (micro === null) reasons.push("monthly_usd: dollars with at most two decimals, such as 200 or 19.99");
      const planCell = cell("plan");
      // `other:Label` names an other plan in one column.
      const [plan, planLabel] = planCell.toLowerCase().startsWith(`${OTHER_PLAN}:`)
        ? [OTHER_PLAN, planCell.slice(OTHER_PLAN.length + 1)]
        : [planCell.toLowerCase(), null];
      return {
        row: index + 2,
        email: cell("email").toLowerCase(),
        fields: {
          harness: cell("harness").toLowerCase(),
          plan,
          plan_label: planLabel,
          // A bad price already has its reason; 0 keeps it from a second one.
          monthly_microusd: micro ?? 0,
          billing_source: cell("billing_source").toLowerCase(),
          payment_ref: cell("payment_ref"),
          started_on: cell("started_on"),
          approved_by: cell("approved_by"),
          note: cell("note"),
        },
        reasons,
      };
    }),
  };
}
