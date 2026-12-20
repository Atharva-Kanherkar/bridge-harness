export type Seat = {
  seat_id: string;
  person_id: string;
  harness: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number;
  billing_source: string;
  payment_ref: string | null;
  started_on: string;
  ended_on: string | null;
  approved_by: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
};

export type SeatInput = Omit<Seat, "seat_id" | "ended_on" | "created_at" | "updated_at">;

export type SeatChange = Pick<Seat, "plan" | "plan_label" | "monthly_microusd" | "billing_source" | "payment_ref" | "approved_by" | "note">;

export type SeatFlag = "stale" | "unconfirmed";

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

export interface DetectedSeat {
  person_id: string;
  harness: string;
  reading_plan: string;
  read_at: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number | null;
}

export interface SeatCost {
  from: string;
  to: string;
  total_microusd: number;
  by_harness: { harness: string; microusd: number }[];
  by_person: { person_id: string; harness: string; microusd: number }[];
}

export type SeatCursor = [string, string, string];

export const STALE_DAYS = 14;

const MONTH_DAYS_LCM = 377_580n;

const DAY_MS = 86_400_000;
const msOf = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const addDays = (day: string, n: number) => dayOf(msOf(day) + n * DAY_MS);

export function daysInMonth(day: string): number {
  const [year, month] = [Number(day.slice(0, 4)), Number(day.slice(5, 7))];
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function openDays(seat: Pick<Seat, "started_on" | "ended_on">, from: string, to: string, today: string): [string, string] | null {
  const first = seat.started_on > from ? seat.started_on : from;
  const lastOpen = seat.ended_on === null ? today : addDays(seat.ended_on, -1);
  const last = lastOpen < to ? lastOpen : to;
  return first <= last ? [first, last] : null;
}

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

export function flagOf(lastSeen: string | null, today: string): SeatFlag | null {
  if (lastSeen === null) return "unconfirmed";
  return lastSeen < addDays(today, -(STALE_DAYS - 1)) ? "stale" : null;
}
