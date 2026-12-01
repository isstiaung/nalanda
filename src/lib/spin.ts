// "What should we spin tonight?" (ARCH.md §16 #107): what the household may ask of its records, each from something the
// catalogue already holds — the form a record is held in (`items.formats`, §16 #75), a tag (genre lives in tags), the
// decade of `published`, and how long since it was last put on (`plays`, §16 #54). Pure functions: the filters from a
// URL and back. src/db/queries/plays.ts filters, src/routes/spin.tsx renders.
import { FORMATS, formatLabel } from './formats';

/** The forms a record is held in, as the item form offers them. */
export const SPIN_FORMATS = FORMATS.vinyl;

/** "Not played in the last…" choices the form offers, in months. Any whole number of months up to 99 works from the URL. */
export const REST_CHOICES = [1, 3, 6, 12, 24] as const;
export const MAX_REST_MONTHS = 99;
const MAX_TAG = 100;

/**
 * What the household asked for; each null means "any". `rest` is a number of months without a play (a record never
 * played counts, as the shelf's "Not played lately" does) or `'never'`, only records with no play at all.
 */
export type SpinFilters = { format: string | null; tag: string | null; decade: number | null; rest: number | 'never' | null };

/** The filters from a query string. Anything that isn't one of the allowed values reads as "any", never an error. */
export function parseSpinFilters(q: Record<string, string | undefined>): SpinFilters {
  const format = (q['format'] ?? '').trim().toLowerCase();
  const tag = (q['tag'] ?? '').trim().toLowerCase(); // tags are stored lowercase
  const decade = (q['decade'] ?? '').trim();
  const rest = (q['rest'] ?? '').trim();
  const months = /^\d{1,2}$/.test(rest) ? Number(rest) : 0;
  return {
    format: SPIN_FORMATS.some((f) => f.code === format) ? format : null,
    tag: tag && tag.length <= MAX_TAG ? tag : null,
    decade: /^(18|19|20)\d0$/.test(decade) ? Number(decade) : null,
    rest: rest === 'never' ? 'never' : months >= 1 && months <= MAX_REST_MONTHS ? months : null,
  };
}

/** The filters as a query string, for links and the "Not this one" form: only what's set, in a fixed order. */
export function spinFilterParams(f: SpinFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.format !== null) p.set('format', f.format);
  if (f.tag !== null) p.set('tag', f.tag);
  if (f.decade !== null) p.set('decade', String(f.decade));
  if (f.rest !== null) p.set('rest', String(f.rest));
  return p;
}

export const anySpinFilter = (f: SpinFilters): boolean => f.format !== null || f.tag !== null || f.decade !== null || f.rest !== null;

/** "the last month", "the last 6 months", "the last year", "the last 2 years". */
export function restLabel(months: number): string {
  if (months === 1) return 'the last month';
  if (months % 12 === 0) return months === 12 ? 'the last year' : `the last ${months / 12} years`;
  return `the last ${months} months`;
}

/** "on LP, tagged jazz, from the 1970s, not played in the last 6 months" — what was asked, as the status line says it. */
export function describeSpinFilters(f: SpinFilters): string {
  const parts: string[] = [];
  if (f.format !== null) parts.push(`on ${formatLabel(f.format)}`);
  if (f.tag !== null) parts.push(`tagged ${f.tag}`);
  if (f.decade !== null) parts.push(`from the ${f.decade}s`);
  if (f.rest === 'never') parts.push('never played');
  else if (f.rest !== null) parts.push(`not played in ${restLabel(f.rest)}`);
  return parts.join(', ');
}
