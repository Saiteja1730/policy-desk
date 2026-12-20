// Calendar arithmetic used by the rules engine and the tool service.
//
// Working days are computed here, on the server, from dates and the company holiday
// calendar. A caller cannot supply the day count for a leave request: the number that is
// checked against the balance and stored in the row is this function's output.

const MS_PER_DAY = 86_400_000;

/** Parses YYYY-MM-DD into a UTC midnight Date, or null if the string is not a real date. */
export function parseIsoDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  // Reject 2026-02-31 and friends: Date rolls them forward, the round-trip does not.
  return date.toISOString().slice(0, 10) === value ? date : null;
}

export const toIsoDate = (date: Date): string => date.toISOString().slice(0, 10);

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * MS_PER_DAY);
}

/** Inclusive calendar days between two dates. */
export function calendarDays(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / MS_PER_DAY);
}

export const isWeekend = (date: Date): boolean => {
  const day = date.getUTCDay();
  return day === 0 || day === 6;
};

/**
 * Working days from start to end inclusive, excluding weekends and the supplied holidays.
 * A weekend-only range is zero days and is refused by the caller.
 */
export function workingDays(start: Date, end: Date, holidays: ReadonlySet<string>): number {
  if (end.getTime() < start.getTime()) return 0;
  let count = 0;
  for (let cursor = start.getTime(); cursor <= end.getTime(); cursor += MS_PER_DAY) {
    const date = new Date(cursor);
    if (isWeekend(date)) continue;
    if (holidays.has(toIsoDate(date))) continue;
    count++;
  }
  return count;
}

/** Working days strictly between two dates: how much notice a request gives. */
export function workingDaysBetween(from: Date, to: Date, holidays: ReadonlySet<string>): number {
  if (to.getTime() <= from.getTime()) return 0;
  return workingDays(addDays(from, 1), addDays(to, -1), holidays);
}

/** Adds whole years in UTC, keeping the day where the calendar allows it. */
export function addYears(date: Date, years: number): Date {
  const next = new Date(date.getTime());
  next.setUTCFullYear(next.getUTCFullYear() + years);
  return next;
}
