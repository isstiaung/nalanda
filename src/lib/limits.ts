// How long each free-text field may be (ARCH.md §16 #123). One module that the forms (`maxlength`), the routes (the
// refusal), the import (the skipped row) and the writing functions (the last guard) all read, so a field has one limit
// wherever it is filled. A value over its limit is refused, never cut: a cut can split a character in half, and what
// was typed is the member's to shorten. The one exception is text nobody here typed — a metadata provider's, another
// household's — which `fitText()` shortens at a sentence or a word, with an ellipsis.
//
// Lengths are counted in characters as a reader counts them — Unicode code points — not in UTF-16 units: an emoji, or
// a letter outside the Basic Multilingual Plane, is one. Limits that predate this module keep their own homes and
// values (docs/decisions/123-field-length-limits.md has every one in a single table); the ones a field here shares
// with them stay where they were (a series' name in src/lib/series.ts, a view's in src/db/queries/libraries.ts).

/** The item's own text columns and how long each may be. */
export const ITEM_TEXT_LIMITS = {
  title: 500,
  originalTitle: 500,
  creators: 500,
  publisher: 500,
  location: 500,
  // short by nature — "2019 or 2019-05-01", a barcode's digits — and as open as any other field until now
  published: 100,
  isbn13: 100,
  isbn10Upc: 100,
  description: 10_000,
  notes: 10_000,
  review: 10_000,
} as const;

export type ItemTextField = keyof typeof ITEM_TEXT_LIMITS;

/** Each field as a sentence names it. */
export const ITEM_TEXT_LABEL: Record<ItemTextField, string> = {
  title: 'title',
  originalTitle: 'original title',
  creators: 'creators',
  publisher: 'publisher',
  location: 'location',
  published: 'published date',
  isbn13: 'ISBN-13',
  isbn10Upc: 'ISBN-10 / UPC',
  description: 'description',
  notes: 'notes',
  review: 'review',
};

/** A review's text, wherever it is written: the item form, the review's own form, an import. */
export const MAX_REVIEW = ITEM_TEXT_LIMITS.review;
/** One tag, and how many an item takes from one form or one import row. */
export const MAX_TAG = 100;
export const MAX_TAGS_PER_ITEM = 50;
/** A new account's username (existing ones are as they are): typed by an admin, or at setup. */
export const MAX_USERNAME = 64;
/** A share link's name — the public page's title. */
export const MAX_SHARE_NAME = 500;
/**
 * The "Advanced: details JSON" box, and a file's `details` cell: the whole of it, as text. Above the most a provider
 * fills — Discogs' 400 tracks of a 300-character title and artist each, about 280,000 as JSON — so a record's details
 * always come back from its export, and its edit form, which posts them back, is never refused for them.
 */
export const MAX_DETAILS_JSON = 600_000;
/** A loan's or a borrow's free text: who, how to reach them, a note. */
export const MAX_LOAN_NAME = 200;
export const MAX_LOAN_CONTACT = 200;
export const MAX_LOAN_NOTE = 500;

/** `s` in characters (code points): a surrogate pair is one, and a half on its own is one too. */
export function charCount(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length - 1; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

/**
 * Whether `s` is longer than `max` characters. Costs nothing for the usual value — at most `max` UTF-16 units is at
 * most `max` characters — and nothing for a megabyte either: more than twice `max` units is more than `max` characters.
 */
export function longerThan(s: string | null | undefined, max: number): boolean {
  if (typeof s !== 'string' || s.length <= max) return false;
  return s.length > max * 2 || charCount(s) > max;
}

/**
 * A value over its limit: which field, what a sentence calls it, how long it is and how long it may be. `many`: the
 * limit is a count, not characters — more tags than an item takes.
 */
export type TooLong = { field: string; label: string; length: number; max: number; many?: true };

const tooLong = (field: string, label: string, value: string, max: number): TooLong => ({ field, label, length: charCount(value), max });

const count = (n: number) => n.toLocaleString('en-US');

/**
 * What a form says: the field by name, its length, and the most it takes — "Title too long: 20,000 characters, and
 * the most it takes is 500. Shorten it and save again." Worded so that "notes" and "creators" read as well as "title".
 */
export const tooLongSentence = (p: TooLong): string =>
  p.many
    ? `Too many ${p.label}: ${count(p.length)}, and the most an item takes is ${count(p.max)}.`
    : `${p.label.charAt(0).toUpperCase()}${p.label.slice(1)} too long: ${count(p.length)} characters, and the most it takes is ${count(p.max)}. Shorten it and save again.`;

/** What an import says of the rows it left out for it — "a title longer than 500 characters", "notes longer than 10,000 characters". */
export const tooLongReason = (p: Pick<TooLong, 'label' | 'max' | 'many'>): string =>
  p.many
    ? `more than ${count(p.max)} ${p.label}`
    : `${/s$/.test(p.label) ? '' : /^[aeio]/i.test(p.label) ? 'an ' : 'a '}${p.label} longer than ${count(p.max)} characters`;

/**
 * The first of an item's text fields that is over its limit, or null. Only the fields `values` has: an update that
 * sets two columns is asked about those two, so an item whose stored description is already too long (from before
 * there was a limit) can still have its cover, its copies or its shelf changed by a write that doesn't touch it.
 */
export function itemTextProblem(values: Partial<Record<ItemTextField, unknown>>): TooLong | null {
  for (const field of Object.keys(ITEM_TEXT_LIMITS) as ItemTextField[]) {
    const v = values[field];
    if (typeof v === 'string' && longerThan(v, ITEM_TEXT_LIMITS[field])) return tooLong(field, ITEM_TEXT_LABEL[field], v, ITEM_TEXT_LIMITS[field]);
  }
  return null;
}

/**
 * An item's tags over what it takes: one too long. Each is counted as it will be stored — trimmed and lowercased, as
 * normalizeTags() writes it — since lowercasing can lengthen a tag ('İ' becomes 'i' and a combining dot): counted as
 * typed, one could be stored longer than the form would then take back.
 */
export function tagsProblem(names: readonly string[]): TooLong | null {
  const long = names.map((t) => t.trim().toLowerCase()).find((t) => longerThan(t, MAX_TAG));
  if (long !== undefined) return tooLong('tags', 'tag', long, MAX_TAG);
  return null;
}

/**
 * An import row's tags past the MAX_TAGS_PER_ITEM an item takes, counted as stored — trimmed, lowercased, once each —
 * or null. The item form refuses as many (its own message); an import leaves the row out, as it does an over-long one.
 */
export function tagCountProblem(names: readonly string[]): TooLong | null {
  const n = new Set(names.map((t) => t.trim().toLowerCase()).filter(Boolean)).size;
  return n > MAX_TAGS_PER_ITEM ? { field: 'tags', label: 'tags', length: n, max: MAX_TAGS_PER_ITEM, many: true } : null;
}

/** A single named value over its limit, or null. */
export function textProblem(field: string, label: string, value: string | null | undefined, max: number): TooLong | null {
  return typeof value === 'string' && longerThan(value, max) ? tooLong(field, label, value, max) : null;
}

/**
 * Thrown by a writing function handed a value over its limit — the last guard, behind the route's own check, so a
 * new caller that forgets the check fails loudly instead of storing it. A route that sees one has a bug: it should
 * have refused first, with the field's own error.
 */
export class FieldTooLongError extends Error {
  constructor(readonly problem: TooLong) {
    super(`${problem.label} over its limit: ${problem.length} characters, at most ${problem.max}`);
    this.name = 'FieldTooLongError';
  }
}

/** The writing functions' guard for an item's columns: throws on the first over its limit. */
export function assertItemText(values: Partial<Record<ItemTextField, unknown>>): void {
  const problem = itemTextProblem(values);
  if (problem) throw new FieldTooLongError(problem);
}

/** The guard for any other single value. */
export function assertText(field: string, value: string | null | undefined, max: number): void {
  const problem = textProblem(field, field, value, max);
  if (problem) throw new FieldTooLongError(problem);
}

/** The guard for a list of tags. */
export function assertTags(names: readonly string[]): void {
  const problem = tagsProblem(names);
  if (problem) throw new FieldTooLongError(problem);
}

/** What an import checks of a row it mapped: the item, its tags, its series, its reviews, its loans and borrows. */
export type ImportedText = {
  item: Partial<Record<ItemTextField, unknown>> & { details?: unknown; beganOn?: unknown; completedOn?: unknown };
  tags?: readonly string[];
  series?: { name: string } | null;
  reviews?: ReadonlyArray<{ review?: string | null }>;
  loans?: ReadonlyArray<{ borrower: string; contact?: string | null; note?: string | null }>;
  borrows?: ReadonlyArray<{ borrower: string; contact?: string | null; note?: string | null }>;
};

/** A date as a file writes it — free text in the column — and the longest one kept. */
const MAX_DATE_TEXT = 100;

/**
 * The first value of an import's row that is over its limit, or null (§16 #123). A row with one is left out whole and
 * counted, with the field named — never cut to fit, and never half-imported. `seriesMax` is the series name's limit,
 * passed in so this module needs nothing of src/lib/series.ts.
 */
export function importRowProblem(row: ImportedText, seriesMax: number): TooLong | null {
  const loanText = (l: { borrower: string; contact?: string | null; note?: string | null }, who: string) =>
    textProblem('loans', `${who}’s name`, l.borrower, MAX_LOAN_NAME) ??
    textProblem('loans', 'loan’s contact', l.contact, MAX_LOAN_CONTACT) ??
    textProblem('loans', 'loan’s note', l.note, MAX_LOAN_NOTE);
  const first = <T>(list: ReadonlyArray<T> | undefined, check: (v: T) => TooLong | null): TooLong | null => {
    for (const v of list ?? []) {
      const p = check(v);
      if (p) return p;
    }
    return null;
  };
  return (
    itemTextProblem(row.item) ??
    tagsProblem(row.tags ?? []) ??
    tagCountProblem(row.tags ?? []) ??
    textProblem('series', 'series name', row.series?.name, seriesMax) ??
    first(row.reviews, (r) => textProblem('reviews', 'review', r.review, MAX_REVIEW)) ??
    first(row.loans, (l) => loanText(l, 'borrower')) ??
    first(row.borrows, (l) => loanText(l, 'lender')) ??
    textProblem('details', 'details cell', typeof row.item.details === 'string' ? row.item.details : null, MAX_DETAILS_JSON) ??
    textProblem('beganOn', 'date', typeof row.item.beganOn === 'string' ? row.item.beganOn : null, MAX_DATE_TEXT) ??
    textProblem('completedOn', 'date', typeof row.item.completedOn === 'string' ? row.item.completedOn : null, MAX_DATE_TEXT)
  );
}

/** The guard behind the import's own check: a row over a limit is never written by a caller that didn't look. */
export function assertImportRow(row: ImportedText, seriesMax: number): void {
  const problem = importRowProblem(row, seriesMax);
  if (problem) throw new FieldTooLongError(problem);
}

/**
 * The first `n` characters of `s`, ending between two characters — never inside a surrogate pair. For the few
 * values that were always kept to a length by cutting (a quote, an edition's publisher, a loan's due text from a
 * file): the cut stays, and no longer leaves half a character. Nothing new is cut — a new field refuses.
 */
export function firstChars(s: string, n: number): string {
  let i = 0;
  for (let taken = 0; taken < n && i < s.length; taken++) {
    const c = s.charCodeAt(i);
    const pair = c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff;
    i += pair ? 2 : 1;
  }
  return s.slice(0, i);
}

/**
 * `s` in at most `n` UTF-16 units, ended between two characters — for what is sent to another household, whose own
 * check counts units (src/federation): a value stored here before there were limits may be longer than a peer takes,
 * and was cut with `slice`, which can leave half a character at the end. Null for no value.
 */
export function cutUnits(s: string, n: number): string;
export function cutUnits(s: string | null | undefined, n: number): string | null;
export function cutUnits(s: string | null | undefined, n: number): string | null {
  if (s === null || s === undefined) return null;
  if (s.length <= n) return s;
  const last = s.charCodeAt(n - 1);
  const next = s.charCodeAt(n);
  const splits = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return s.slice(0, splits ? n - 1 : n);
}

const ELLIPSIS = '…';

/**
 * Text nobody here typed — a provider's description, another household's title — made to fit `max` characters: as it
 * is when it fits; otherwise ended at the last sentence that fits, or failing that the last word, with an ellipsis,
 * so what is kept reads as shortened and no character is split. A member's own text is never passed here: theirs is
 * refused with the reason, for them to shorten (§16 #123).
 */
export function fitText(text: string, max: number): string {
  if (!longerThan(text, max)) return text;
  if (max < 2) return firstChars(text, max);
  const room = firstChars(text, max - 2); // a space and the ellipsis
  // a sentence's end — its full stop, question or exclamation mark (Latin, Devanagari's danda, CJK), closing quotes
  // after it — followed by a space or a line break; only when it keeps at least half of what fits
  let end = -1;
  const sentence = /[.!?।。！？]["'”’)\]]*(?=\s)/gu;
  for (let m = sentence.exec(room); m; m = sentence.exec(room)) end = m.index + m[0].length;
  if (end >= room.length / 2) return `${room.slice(0, end)} ${ELLIPSIS}`;
  // else the last whole word — `room` may end in the middle of one
  const next = text.charAt(room.length);
  const space = /\s/u.test(next) ? room.length : room.search(/\s\S*$/u);
  const words = space >= room.length / 2 ? room.slice(0, space) : room;
  return `${words.replace(/[\s,;:–—-]+$/u, '')}${ELLIPSIS}`;
}

/** `fitText` over the fields of a record a provider or a peer described — only the ones it has. */
export function fitItemText<T extends Partial<Record<ItemTextField, string | null | undefined>>>(values: T): T {
  let out = values;
  for (const field of Object.keys(ITEM_TEXT_LIMITS) as ItemTextField[]) {
    const v = values[field];
    if (typeof v === 'string' && longerThan(v, ITEM_TEXT_LIMITS[field])) out = { ...out, [field]: fitText(v, ITEM_TEXT_LIMITS[field]) };
  }
  return out;
}
