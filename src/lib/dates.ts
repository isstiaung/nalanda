// Dates as the ledger writes them (ARCH.md §16 #16: monospace for all data): "2026-09-28", and a moment as
// "2026-09-28 18:28" — everywhere a page shows one, the same way. Display only: the export, the CSV and every stored
// value keep their own formats. public/scan-review.js writes a scan's time the same way, in the device's own time.

/** "2026-09-28", from a calendar date, an SQL datetime ("2026-09-28 18:28:11") or an ISO timestamp ("…T18:28:11Z"). */
export const ledgerDate = (value: string): string => value.slice(0, 10);

/** "2026-09-28 18:28", from an SQL datetime or an ISO timestamp: the date, then the time to the minute. */
export const ledgerDateTime = (value: string): string => value.slice(0, 16).replace('T', ' ');

// ── today, where the viewer is (ARCH.md §16 #69) ──
// The server's clock is UTC, and a household east of it reaches tomorrow first: a member in Chennai finishing a book
// at 2 am would have it dated yesterday. So every "today" a page decides — the date a Finish, Played or Start form
// offers, the day a page or a return is recorded on, whether a loan is overdue, where a goal's pace stands — is the
// day in the device's own time zone. app.js writes that zone (an IANA name, from the browser) into a small `tz`
// cookie, as the sidebar's `nav` cookie is written (§16 #62), and the server reads it here. No cookie, or one that
// isn't a zone this runtime knows, means UTC, as before: the browser writes it, so it is only ever input.

export const TZ_COOKIE = 'tz';

/** Plausible IANA zone names only — "Asia/Kolkata", "America/Argentina/Buenos_Aires", "UTC" — before Intl sees one. */
const ZONE_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]{0,30}(?:\/[A-Za-z0-9_+-]{1,30}){0,2}$/;

// One formatter per zone, kept for the isolate's life: a page asks for today several times a request. The names come
// from a cookie, so the cache keeps only what the runtime accepted — a refused name is cheap to refuse again — and
// stops growing at a cap well past the zones that exist (ICU knows about 600, and accepts case variants of each):
// past it a formatter is built and not kept, so no input can grow the isolate's memory.
const formatters = new Map<string, Intl.DateTimeFormat>();
const FORMATTERS_KEPT = 1_000;

function formatterFor(zone: string): Intl.DateTimeFormat | null {
  const kept = formatters.get(zone);
  if (kept) return kept;
  try {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    if (formatters.size < FORMATTERS_KEPT) formatters.set(zone, f);
    return f;
  } catch {
    return null;
  }
}

/**
 * The zone a `tz` cookie names, when this runtime can keep time in it; otherwise 'UTC'. The name as given, not the
 * runtime's canonical one (ICU answers "Asia/Calcutta" for Asia/Kolkata): either keeps the same time.
 */
export function zoneOf(cookie: string | undefined): string {
  if (!cookie || !ZONE_SHAPE.test(cookie)) return 'UTC';
  return formatterFor(cookie) ? cookie : 'UTC';
}

/** "2026-10-02": the calendar day it is in `zone` at `at` (milliseconds since the epoch; now by default). */
export function todayIn(zone: string, at: number = Date.now()): string {
  const parts = (formatterFor(zone) ?? formatterFor('UTC')!).formatToParts(new Date(at));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year').padStart(4, '0')}-${get('month')}-${get('day')}`;
}

/** The hour it is in `zone` at `at`, 0 to 23. */
export const hourIn = (zone: string, at: number): number =>
  Number(new Intl.DateTimeFormat('en-GB', { timeZone: zoneOf(zone), hour: '2-digit', hourCycle: 'h23' }).format(new Date(at)));

/** Today for the device a request comes from: its `tz` cookie's zone, else UTC. */
export const todayFor = (cookie: string | undefined): string => todayIn(zoneOf(cookie));

/** "2026-08-17": the calendar day `days` before `day` (a YYYY-MM-DD) — calendar arithmetic, no zone in it. */
export function daysBefore(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * "2026-02-28": the same day of the month `months` months before `day` (a YYYY-MM-DD) — or that month's last day,
 * when it has no such day: a month before 31 March is 28 February (the 29th in a leap year), never 3 March. SQLite's
 * `date(day, '-1 months')` gives 3 March — 31 February, carried over — which called a record played on 1 March "not
 * played in the last month" on the 30th. Twelve months a year, so years before a day are `months = 12 × years`.
 */
export function monthsBefore(day: string, months: number): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(year, month - 1 - months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(date, lastDay))).toISOString().slice(0, 10);
}
