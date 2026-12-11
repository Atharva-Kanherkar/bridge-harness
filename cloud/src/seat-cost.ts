/**
 * Seats (#1431): the stored row, what an admin may write, and what a seat
 * costs over a range of days. Kept apart from the Durable Object so the
 * arithmetic is tested on its own.
 */

/** A type, not an interface, so a SQL row can be read as one. */
export type Seat = {
  seat_id: string;
  person_id: string;
  harness: string;
  plan: string;
  /** What an `other` plan is called. Null for a named plan. */
  plan_label: string | null;
  monthly_microusd: number;
  billing_source: string;
  payment_ref: string | null;
  /** The first day of the seat, YYYY-MM-DD. */
  started_on: string;
  /** The first day without the seat, or null while it is open. */
  ended_on: string | null;
  approved_by: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
};

/** What opening a seat takes; the store adds the id and times. */
export type SeatInput = Omit<Seat, "seat_id" | "ended_on" | "created_at" | "updated_at">;

/** The fields a change carries over to the successor seat. */
export type SeatChange = Pick<Seat, "plan" | "plan_label" | "monthly_microusd" | "billing_source" | "payment_ref" | "approved_by" | "note">;

export type SeatFlag = "stale" | "unconfirmed";

/** A seat as the ledger lists it: when its person last used the harness, and its flag while open. */
export type SeatRow = Seat & {
  last_seen: string | null;
  flag: SeatFlag | null;
};

export interface SeatSummary {
  open: number;
  monthly_microusd: number;
  stale: number;
  unconfirmed: number;
}

/** A person with a plan reading for a harness and no open seat for it. */
export interface DetectedSeat {
  person_id: string;
  harness: string;
  /** What the Mac reported, such as "Max (20x)" or "plus". */
  reading_plan: string;
  read_at: string;
  plan: string;
  plan_label: string | null;
  /** The price of the organization's latest seat on that plan, or null. */
  monthly_microusd: number | null;
}

export interface SeatCost {
  from: string;
  to: string;
  total_microusd: number;
  by_harness: { harness: string; microusd: number }[];
  by_person: { person_id: string; harness: string; microusd: number }[];
}

/** Keyset cursor for paging the seat ledger: started_on, created_at, seat_id. */
export type SeatCursor = [string, string, string];

/** Days a seat counts as unused for: none of its harness's events in the last 14 days. */
export const STALE_DAYS = 14;

/** Least common multiple of month lengths 28, 29, 30 and 31, for exact proration. */
const MONTH_DAYS_LCM = 377_580n;

const DAY_MS = 86_400_000;
const msOf = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** `day` plus `n` days. */
export const addDays = (day: string, n: number) => dayOf(msOf(day) + n * DAY_MS);

/** Days in the calendar month `day` falls in. */
export function daysInMonth(day: string): number {
  const [year, month] = [Number(day.slice(0, 4)), Number(day.slice(5, 7))];
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * The days of `from`..`to` (inclusive) the seat is open, capped at `today`
 * for an open seat: [first, last] inclusive, or null when none.
 */
export function openDays(seat: Pick<Seat, "started_on" | "ended_on">, from: string, to: string, today: string): [string, string] | null {
  const first = seat.started_on > from ? seat.started_on : from;
  const lastOpen = seat.ended_on === null ? today : addDays(seat.ended_on, -1);
  const last = lastOpen < to ? lastOpen : to;
  return first <= last ? [first, last] : null;
}

/**
 * What the seat cost over `from`..`to`: each open day is the monthly price
 * over the days in that month, rounded once for the whole range, so a whole
 * calendar month costs exactly the monthly price.
 */
export function seatCostIn(
  seat: Pick<Seat, "started_on" | "ended_on" | "monthly_microusd">,
  from: string,
  to: string,
  today: string,
): number {
  const span = openDays(seat, from, to, today);
  if (!span) return 0;
  let [cursor] = span;
  const last = span[1];
  const monthly = BigInt(seat.monthly_microusd);
  let scaled = 0n;
  while (cursor <= last) {
    const dim = daysInMonth(cursor);
    const monthEnd = `${cursor.slice(0, 8)}${String(dim).padStart(2, "0")}`;
    const end = monthEnd < last ? monthEnd : last;
    const days = BigInt(Math.round((msOf(end) - msOf(cursor)) / DAY_MS) + 1);
    scaled += monthly * days * (MONTH_DAYS_LCM / BigInt(dim));
    cursor = addDays(end, 1);
  }
  return Number((scaled * 2n + MONTH_DAYS_LCM) / (2n * MONTH_DAYS_LCM));
}

/** The flag an open seat carries, from the latest day its person used the harness. */
export function flagOf(lastSeen: string | null, today: string): SeatFlag | null {
  if (lastSeen === null) return "unconfirmed";
  return lastSeen < addDays(today, -(STALE_DAYS - 1)) ? "stale" : null;
}
