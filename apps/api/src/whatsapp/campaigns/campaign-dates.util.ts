export const DATE_PRESETS = ['today', 'yesterday', 'last7', 'last30', 'this_month', 'custom'] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

/** Reporting days follow India time, like the other admin reports. */
export const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 366;

export type DateRange = { from: Date; to: Date; label: string };

export class DateRangeError extends Error {}

/** Midnight IST of the day containing `instant`, as a UTC Date. */
export function startOfIstDay(instant: Date): Date {
  const shifted = instant.getTime() + IST_OFFSET_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - IST_OFFSET_MS);
}

export function istDayKey(instant: Date): string {
  return new Date(instant.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function parseIstDay(value: string, field: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new DateRangeError(`${field} must be a date in YYYY-MM-DD format.`);
  const date = new Date(`${value}T00:00:00+05:30`);
  if (Number.isNaN(date.getTime()) || istDayKey(date) !== value) throw new DateRangeError(`${field} is not a valid date.`);
  return date;
}

/**
 * Resolves a UI date filter to a half-open [from, to) range of instants.
 * Returns null for "no filter" (preset omitted).
 */
export function resolveDateRange(
  preset: string | undefined | null,
  custom: { from?: string | null; to?: string | null } = {},
  now: Date = new Date(),
): DateRange | null {
  if (!preset) return null;
  if (!(DATE_PRESETS as readonly string[]).includes(preset)) throw new DateRangeError('Unknown date filter.');
  const today = startOfIstDay(now);
  const tomorrow = new Date(today.getTime() + DAY_MS);
  switch (preset as DatePreset) {
    case 'today':
      return { from: today, to: tomorrow, label: 'Today' };
    case 'yesterday':
      return { from: new Date(today.getTime() - DAY_MS), to: today, label: 'Yesterday' };
    case 'last7':
      return { from: new Date(today.getTime() - 6 * DAY_MS), to: tomorrow, label: 'Last 7 days' };
    case 'last30':
      return { from: new Date(today.getTime() - 29 * DAY_MS), to: tomorrow, label: 'Last 30 days' };
    case 'this_month': {
      const key = istDayKey(now);
      const first = parseIstDay(`${key.slice(0, 8)}01`, 'month start');
      return { from: first, to: tomorrow, label: 'This month' };
    }
    case 'custom': {
      if (!custom.from || !custom.to) throw new DateRangeError('Choose both a start and an end date.');
      const from = parseIstDay(custom.from, 'Start date');
      const toDay = parseIstDay(custom.to, 'End date');
      if (toDay.getTime() < from.getTime()) throw new DateRangeError('The end date is before the start date.');
      const to = new Date(toDay.getTime() + DAY_MS);
      if ((to.getTime() - from.getTime()) / DAY_MS > MAX_RANGE_DAYS) {
        throw new DateRangeError(`The date range cannot exceed ${MAX_RANGE_DAYS} days.`);
      }
      return { from, to, label: `${custom.from} to ${custom.to}` };
    }
  }
}

/** Every IST day in a range, so the chart shows zero-activity days too. */
export function daysInRange(range: DateRange): string[] {
  const days: string[] = [];
  for (let t = range.from.getTime(); t < range.to.getTime(); t += DAY_MS) days.push(istDayKey(new Date(t)));
  return days;
}
