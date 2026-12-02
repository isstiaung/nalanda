// Reading progress arithmetic, shared by the item page, share pages and (phase 2) the connections feed.

/**
 * Percent read, or null when it can't be known: no page recorded, or no page count for the book.
 * Clamped at 100 because provider page counts are often lower than the edition in someone's hands.
 */
export function progressPercent(page: number | null, length: number | null): number | null {
  if (!page || !length || length <= 0) return null;
  return Math.min(100, Math.round((page / length) * 100));
}

/**
 * The highest page anyone can record. Beyond any printed book, and the same bound connections apply to what
 * they receive — a page above it would be kept here and silently dropped by every one of them.
 */
export const MAX_PROGRESS_PAGE = 100_000;

/** The most pages one read can have recorded: the item page lists every one of a read's, and a book has that many pages. */
export const MAX_PROGRESS_PER_READ = 1000;

/**
 * What a progress field says (ARCH.md §16 #126): a page, or how far through as a percentage. One field takes either —
 * "212" is page 212; "47%", "47 %" and "47.5%" (a comma for the point too) are that share of the book's `length`,
 * stored as a page: rounded to the nearest page, a half up (47.5% of 300 is 142.5, page 143), and never below page 1.
 * 100% is the last page — never a finish: finishing is its own button. Refused, with why: anything else (`invalid`),
 * a page past MAX_PROGRESS_PAGE or a percentage of 0 or over 100 (`range`), and a percentage for a book with no page
 * count (`no_length`) — the page can't be known, and is never guessed.
 */
export type ProgressInput = { ok: true; page: number; percent: number | null } | { ok: false; why: 'invalid' | 'range' | 'no_length' };

export function parseProgressInput(raw: unknown, length: number | null): ProgressInput {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (/^\d{1,7}$/.test(text)) {
    const page = Number(text);
    return page >= 1 && page <= MAX_PROGRESS_PAGE ? { ok: true, page, percent: null } : { ok: false, why: 'range' };
  }
  const m = /^(\d{1,3}(?:[.,]\d{1,2})?)\s?%$/.exec(text);
  if (!m) return { ok: false, why: 'invalid' };
  // in hundredths of a percent, whole numbers, so the half-up rounding is exact: 47.5 is 4750, never 47.4999…
  const [whole, frac = ''] = m[1]!.split(/[.,]/);
  const hundredths = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  const percent = hundredths / 100;
  if (hundredths <= 0 || hundredths > 10_000) return { ok: false, why: 'range' };
  if (!length || length <= 0) return { ok: false, why: 'no_length' };
  const page = Math.min(length, Math.max(1, Math.floor((hundredths * length + 5_000) / 10_000)));
  return page <= MAX_PROGRESS_PAGE ? { ok: true, page, percent } : { ok: false, why: 'range' };
}

/** The progress field's `pattern`: what parseProgressInput reads, as the browser checks it before sending (the server decides). */
export const PROGRESS_PATTERN = '[0-9]{1,6}|[0-9]{1,3}([.,][0-9]{1,2})? ?%';
