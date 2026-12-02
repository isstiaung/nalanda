// Quotes and highlights (ARCH.md §16 #77): what a quote is, how the form and the Kindle import tidy one, and the
// export's `quotes` cell. Pure functions; the queries are in src/db/queries.ts, the pages in routes/quotes.tsx and the
// item page, the Kindle file's parsing in public/kindle.js (the browser's, as the CSV import's is).
import { isIsoDate } from './reads';
import { MAX_PROGRESS_PAGE } from './progress';

import { firstChars, longerThan } from './limits';

export const MAX_QUOTE_TEXT = 5_000;
export const MAX_QUOTE_NOTE = 2_000;
export const MAX_QUOTE_PAGE = 40;
/** Enough for any reader of one book, and a bound on what a crafted file can make one row insert. */
export const MAX_QUOTES_PER_ITEM = 500;

/** A quote as the form, the file and the trash carry it. */
export type QuoteDraft = {
  text: string;
  page: string | null;
  note: string | null;
  shared: boolean;
  at?: string | null; // 'YYYY-MM-DD HH:MM:SS'; null or absent takes now
  source?: string | null;
};
/** A quote in the export's cell: whose by username, null for a member removed since, absent for whoever imports it. */
export type CellQuote = QuoteDraft & { by?: string | null };
/** A quote on its way in, and whose: a member's id, null for nobody here, absent for whoever brings it in. */
export type PersonQuote = QuoteDraft & { userId?: number | null };

const SQL_DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** Text as a quote keeps it: line breaks kept, trailing space dropped, bounded; null when nothing is left. */
export function quoteText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // the lookbehind starts a run of blanks only at its first one: without it the pattern starts over at every blank of a
  // run that no line break ends, and "a", forty thousand spaces and "b" cost seconds — before the cut to MAX_QUOTE_TEXT
  const t = raw.replace(/\r\n?/g, '\n').replace(/(?<![ \t])[ \t]+\n/g, '\n').trim();
  return t ? firstChars(t, MAX_QUOTE_TEXT) : null; // between two characters, never through one (§16 #123)
}

/** A page or location as typed or as Kindle wrote it: one line, short; null when empty. */
export const quotePage = (raw: unknown): string | null =>
  typeof raw === 'string' && raw.trim() ? firstChars(raw.replace(/\s+/g, ' ').trim(), MAX_QUOTE_PAGE) : null;

export const quoteNote = (raw: unknown): string | null => {
  const t = quoteText(raw);
  return t ? firstChars(t, MAX_QUOTE_NOTE) : null;
};

/** What a form or a file says about one quote, tidied; null when it has no text. */
export function cleanQuote(raw: Partial<Record<keyof QuoteDraft, unknown>>): QuoteDraft | null {
  const text = quoteText(raw.text);
  if (!text) return null;
  const at = typeof raw.at === 'string' && SQL_DATETIME.test(raw.at) ? raw.at : null;
  return {
    text,
    page: quotePage(raw.page),
    note: quoteNote(raw.note),
    shared: raw.shared === true || raw.shared === 1 || raw.shared === '1' || raw.shared === 'true',
    at,
    source: raw.source === 'kindle' ? 'kindle' : null,
  };
}

// ---------- the export's `quotes` cell ----------
//
// JSON, one object per quote, oldest first:
//   [{"by":"asha","text":"…","page":"42","note":null,"shared":true,"at":"2026-09-01 10:00:00","source":"kindle"}]
// `by` is null for a member removed since; a quote with no `by` at all is the importer's, as the reviews cell has it.

export function formatQuotesCell(quotes: CellQuote[]): string {
  if (!quotes.length) return '';
  return JSON.stringify(
    quotes.map((q) => ({ by: q.by ?? null, text: q.text, page: q.page, note: q.note, shared: q.shared, at: q.at ?? null, source: q.source ?? null })),
  );
}

/** A `quotes` cell back, each tidied, at most MAX_QUOTES_PER_ITEM; anything unreadable is none. */
export function parseQuotesCell(cell: string | null | undefined): CellQuote[] {
  const text = (cell ?? '').trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: CellQuote[] = [];
  for (const entry of parsed.slice(0, MAX_QUOTES_PER_ITEM)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const q = cleanQuote(e);
    if (!q) continue;
    const by = !('by' in e) ? undefined : typeof e.by === 'string' && e.by.trim() ? e.by : null;
    out.push({ ...(by === undefined ? {} : { by }), ...q });
  }
  return out;
}

/** What the Kindle import posts for one book: its highlights, each as Kindle wrote it (parsed in the browser). */
export type KindleBook = {
  title: string;
  author: string | null;
  highlights: KindleHighlight[];
  // what the member ticked of this book's reading suggestions in the preview (§16 #125); absent, nothing is written
  accept?: { start: boolean; page: boolean };
};
export type KindleHighlight = { text: string; page: string | null; note: string | null; at: string | null };

export const MAX_KINDLE_BOOKS_PER_REQUEST = 25;
/** A Kindle book's title and its author, as an item's title and creators (src/lib/limits.ts). */
const MAX_KINDLE_NAME = 500;

const oneLine = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/**
 * A posted Kindle book whose title or author is longer than an item's may be (§16 #123): left out whole and counted,
 * as a CSV import's row is — it used to be cut at 500 UTF-16 units, through a character now and then.
 */
export function kindleBookTooLong(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const b = raw as Record<string, unknown>;
  return longerThan(oneLine(b.title), MAX_KINDLE_NAME) || longerThan(oneLine(b.author), MAX_KINDLE_NAME);
}
export const MAX_KINDLE_HIGHLIGHTS_PER_REQUEST = 2_000;

/** A posted Kindle book, checked field by field; null when it isn't one. */
export function cleanKindleBook(raw: unknown): KindleBook | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  if (kindleBookTooLong(raw)) return null;
  const title = oneLine(b.title);
  if (!title || !Array.isArray(b.highlights)) return null;
  const author = oneLine(b.author) || null;
  const highlights: KindleHighlight[] = [];
  for (const h of b.highlights.slice(0, MAX_QUOTES_PER_ITEM)) {
    if (!h || typeof h !== 'object') continue;
    const x = h as Record<string, unknown>;
    const text = quoteText(x.text);
    if (!text) continue;
    highlights.push({
      text,
      page: quotePage(x.page),
      note: quoteNote(x.note),
      at: typeof x.at === 'string' && SQL_DATETIME.test(x.at) ? x.at : null,
    });
  }
  const accept = b.accept && typeof b.accept === 'object' ? (b.accept as Record<string, unknown>) : null;
  return highlights.length
    ? { title, author, highlights, ...(accept ? { accept: { start: accept.start === true, page: accept.page === true } } : {}) }
    : null;
}

// ---------- reading progress from a Kindle file (ARCH.md §16 #125) ----------

/** A clipping's page — "p. 212", or the far end of "p. 211-212" — or null: a Location is not a page, nor is "p. xii". */
export function clippingPage(place: string | null): number | null {
  const m = /^p\.\s?(\d{1,6})(?:\s?-\s?(\d{1,6}))?$/.exec(place ?? '');
  if (!m) return null;
  const page = Math.max(Number(m[1]), Number(m[2] ?? 0));
  return page >= 1 && page <= MAX_PROGRESS_PAGE ? page : null;
}

/** Where the member's own reading of a book stands: whether they have any read of it, and their open one if any. */
// maxAt: when the open read's latest page was recorded, 'YYYY-MM-DD HH:MM:SS' as a clipping's `at`; null with none
export type MyReading = { reads: number; open: { beganOn: string | null; maxPage: number; maxAt: string | null } | null };

/** What a Kindle file suggests about one book's reading: a read to start, a page reached. Each is a suggestion, never a finish. */
export type ClippingSuggestion = { start: string | null; page: { page: number; at: string; on: string } | null };

/**
 * A book's suggestions from its clippings (§16 #125), given where the member's own reading of it stands. Only dated
 * clippings count, and none dated after `today` (the device's day). The page is the furthest a clipping carrying a
 * page names, dated by the first clipping that reached it — a Location is never turned into a page, since Kindle's
 * locations don't map onto any edition's pages. A read is offered only to a member with no read of the book at all, on
 * the day of their first clipping; a page only to one with no read (it then opens one, as recording a page does,
 * §16 #34) or an open read it would move forwards — past every page that read has, dated at or after the latest of them (else it
 * would land behind a page recorded later), on or after the day it began. A
 * member whose reads are all finished or stopped is offered nothing: reading again is their "Read again". Null when
 * there's nothing to suggest.
 */
export function clippingSuggestion(highlights: KindleHighlight[], mine: MyReading, today: string): ClippingSuggestion | null {
  const dated = highlights.filter((h): h is KindleHighlight & { at: string } => h.at !== null && isIsoDate(h.at.slice(0, 10)) && h.at.slice(0, 10) <= today);
  if (!dated.length) return null;
  const first = dated.reduce((a, b) => (b.at < a.at ? b : a)).at.slice(0, 10);
  let best: { page: number; at: string } | null = null;
  for (const h of dated) {
    const page = clippingPage(h.page);
    if (page !== null && (!best || page > best.page || (page === best.page && h.at < best.at))) best = { page, at: h.at };
  }
  const start = mine.reads === 0 ? first : null;
  const open = mine.open;
  const forwards =
    best !== null &&
    (mine.reads === 0 || (open !== null &&
      best.page > open.maxPage &&
      (!open.maxAt || best.at >= open.maxAt) &&
      (!open.beganOn || open.beganOn <= best.at.slice(0, 10))));
  const page = forwards && best ? { page: best.page, at: best.at, on: best.at.slice(0, 10) } : null;
  return start || page ? { start, page } : null;
}
