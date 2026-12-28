/**
 * Explicit IST calendar-day key for otp_email_daily_counters.day_ist.
 *
 * Business day is computed in application code (Asia/Kolkata via aiUsageDayStart).
 * Persist/compare as a timezone-naive UTC wall-clock literal so PostgreSQL session
 * TimeZone cannot rewrite the bind (unlike passing a JS Date as timestamptz).
 */

/** Format an IST-midnight Date as `YYYY-MM-DD HH:mm:ss.sss` (UTC components, no offset). */
export function formatIstDayKey(dayIst: Date): string {
  if (!(dayIst instanceof Date) || Number.isNaN(dayIst.getTime())) {
    throw new Error('formatIstDayKey requires a valid Date');
  }
  return dayIst.toISOString().replace('T', ' ').replace('Z', '');
}
