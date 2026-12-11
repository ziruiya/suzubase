// B2-D X-W8: timezone helpers for the statistics day boundary.
// Contract III fixes the daily boundary at the tenant system time zone
// (tenants.timeZone, the X-M1 definition) shared with the X-S8
// reservation instants; this module is the single implementation of
// "local day -> UTC window" used by the statistics readers and the
// worker rollup, so the two can never drift apart.

export interface ZonedParts {
  year: number; month: number; day: number;
  hour: number; minute: number; second: number;
}

export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant);
  const byType = new Map(formatted.map((part) => [part.type, part.value]));
  return {
    year: Number(byType.get('year')), month: Number(byType.get('month')), day: Number(byType.get('day')),
    hour: Number(byType.get('hour')) % 24, minute: Number(byType.get('minute')), second: Number(byType.get('second')),
  };
}

export function localDateOf(instant: Date, timeZone: string): string {
  const parts = zonedParts(instant, timeZone);
  const mm = String(parts.month).padStart(2, '0');
  const dd = String(parts.day).padStart(2, '0');
  return `${parts.year}-${mm}-${dd}`;
}

export function nextLocalDate(localDate: string): string {
  const [year, month, day] = localDate.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const mm = String(next.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(next.getUTCDate()).padStart(2, '0');
  return `${next.getUTCFullYear()}-${mm}-${dd}`;
}

// The first UTC instant whose zoned rendering falls on localDate.
// Scanning (instead of offset arithmetic) stays correct on DST gap
// days, where local midnight does not exist: the day then starts at
// the first instant that renders as that date at all.
export function dayStartUtc(localDate: string, timeZone: string): Date {
  const [year, month, day] = localDate.split('-').map(Number);
  const anchor = Date.UTC(year, month - 1, day);
  const stepMs = 15 * 60_000;
  let cursor = anchor - 16 * 3_600_000;
  const limit = anchor + 24 * 3_600_000;
  while (cursor <= limit) {
    if (localDateOf(new Date(cursor), timeZone) === localDate) {
      // Refine backwards to the first minute of the local day.
      let refined = cursor;
      while (localDateOf(new Date(refined - 60_000), timeZone) === localDate) refined -= 60_000;
      return new Date(refined);
    }
    cursor += stepMs;
  }
  throw new Error(`Cannot resolve day start for ${localDate} in ${timeZone}`);
}

export interface DayWindow { localDate: string; startUtc: Date; endUtc: Date }

export function dayWindowUtc(timeZone: string, instant: Date): DayWindow {
  const localDate = localDateOf(instant, timeZone);
  const startUtc = dayStartUtc(localDate, timeZone);
  const endUtc = dayStartUtc(nextLocalDate(localDate), timeZone);
  return { localDate, startUtc, endUtc };
}
