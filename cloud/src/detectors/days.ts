import { addDays } from "../seat-cost";

/** Monday to Friday, UTC, as the rollups count days. */
function isWorkingDay(day: string): boolean {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

/** Full working days after `last` and before `today`: today is not over, so it never counts. */
export function workingDaysBetween(last: string, today: string): number {
  let days = 0;
  for (let day = addDays(last, 1); day < today; day = addDays(day, 1)) if (isWorkingDay(day)) days += 1;
  return days;
}
