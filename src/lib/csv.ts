// CSV export formatting + libib import mapping.
// Parsing of uploaded CSV happens in the BROWSER (public/import.js) — the Worker only
// ever sees pre-parsed JSON rows (10 ms CPU budget, ARCH.md §12).
import type { CustomField, Item, ItemStatus, MediaType, NewItem } from '../db/schema';
import { ITEM_STATUSES, MEDIA_TYPES } from '../db/schema';
import { isRecord, parseGrade } from './condition';
import { cellPrice, isStoredPrice, minorToDecimal } from './money';
import {
  formatReadsCell,
  inDisplayOrder,
  isIsoDate,
  parseReadsCell,
  readsFromColumns,
  reconcileGoodreads,
  summarizeReads,
  topUpReads,
  type CellRead,
  type GoodreadsReading,
  type PersonRead,
  type ReadDraft,
  type ReadRow,
} from './reads';
import { formatLinksCell, formatWantsCell, parseLinksCell, parseWantsCell, type CellWant, type LinkDraft } from './links';
import { formatEditionsCell, formatFormatsCell, parseEditionsCell, parseFormatsCell, type EditionDraft, normalizeFormats } from './formats';
import { DEFAULT_LANGUAGE, languageFromProvider } from './language';
import { formatQuotesCell, parseQuotesCell, type CellQuote, type PersonQuote } from './quotes';
import { formatCustomCell, parseCustomCell } from './custom';
import { formatLoansCell, parseLoansCell, type LoanDraft } from './loans';
import { formatPlaysCell, normalizePlayers, parsePlaysCell, type CellPlay, type PersonPlay, type PlayerDraft } from './plays';
import { formatReviewsCell, parseReviewsCell, summarizeReviews, type CellReview, type PersonReview } from './reviews';
import { formatSeriesNumber, MAX_SERIES_NAME, parseSeriesNumber, parseSeriesTotal, parseTitleSeries, wholeSeriesName, type SeriesDraft } from './series';
import { languageCode } from './search';
import { tidyDescription } from '../metadata/provider';
import { importRowProblem, type TooLong } from './limits';

export const EXPORT_COLUMNS = [
  'library',
  'media_type',
  'title',
  'creators',
  'isbn13',
  'isbn10_upc',
  'publisher',
  'published',
  'series', // §16 #52: the series' name, the item's number in it, and how many volumes the series has
  'series_number',
  'series_total',
  'description',
  'length',
  'progress_page',
  'status',
  'rating',
  'review',
  'reviews',
  'notes',
  'location',
  'tags',
  'copies',
  'loans',
  'purchase_price', // what was paid (§16 #61): a plain decimal in major units — 302.50 — and the currency it was in
  'purchase_currency',
  'media_condition', // a record's grades (§16 #55): Discogs' codes, M to P — the sleeve's also Generic or No Cover
  'sleeve_condition',
  'began_on',
  'completed_on',
  'read_count',
  'reads',
  'plays',
  'added_at',
  'progress_history',
  'wanted_by',
  'purchase_links',
  'formats', // the forms it is held in (§16 #75): codes, comma-joined
  'editions', // "also held as": the other editions' format, ISBN, publisher, year, as JSON
  'language', // ISO 639-1 (§16 #76); blank reads as the household's default on import
  'original_title',
  'quotes', // quotes and highlights (§16 #77): JSON, each with its writer's username
  'borrowed', // borrowed from someone not on Nalanda (§16 #82): as the loans cell, the lender in the borrower's place
  'added_by', // who added it, by username as the reads cell names people; empty for a member removed since
  'custom', // the household's custom fields' values (§16 #95): JSON by field name, so a file moves between households
  'details',
] as const;

/**
 * A text cell that a spreadsheet would read as a formula — one starting with `=`, `+`, `-`, `@`, a tab or a carriage
 * return — goes out with a `'` in front, the spreadsheets' own text marker (ARCH.md §16 #91): a title a connection sent
 * is the one place untrusted text reaches the export without passing a form. So that the round trip stays exact, a
 * cell that starts with `'` is guarded the same way, and mapNalandaRow strips one leading `'` only where it guards such a
 * character — an export from before the guard never wrote one, so a title that really begins with an apostrophe keeps it.
 * Numbers are never guarded: nothing a number says is a formula.
 */
const FORMULA_LEAD = /^[=+\-@\t\r']/;

export function csvEscape(value: unknown): string {
  const str = value === null || value === undefined ? '' : typeof value === 'string' && FORMULA_LEAD.test(value) ? `'${value}` : String(value);
  return /[",\n\r]/.test(str) ? `"${str.replaceAll('"', '""')}"` : str;
}

export function csvLine(values: unknown[]): string {
  return values.map(csvEscape).join(',') + '\r\n';
}

/**
 * The reading log in one cell: `page@timestamp`, oldest first, semicolon-separated, each followed by `#n` naming
 * its read by position in the `reads` cell (§16 #41) — none for a page from before reads, on a book with none.
 * Nothing here needs CSV quoting, and the whole history leaves with the export rather than only the latest page.
 */
export function progressHistoryCell(
  entries: { page: number; at: string; readId?: number | null }[],
  readPosition: Map<number, number> = new Map(),
): string {
  return entries
    .map((e) => {
      const n = e.readId !== null && e.readId !== undefined ? readPosition.get(e.readId) : undefined;
      return `${e.page}@${e.at}${n ? `#${n}` : ''}`;
    })
    .join(';');
}

/**
 * One item as a line of the export. `rating` and `review` are the household's summary (§16 #43); `reviews` holds
 * everyone's, and `reads` names each read's reader, so a re-import gives every member back their own. `loans` is
 * every loan, open and returned (§16 #57), and `plays` is the household's play log, oldest first, each date with
 * who logged it (§16 #54). `wanted_by` names whose want list it is on and since when, and `purchase_links` holds its
 * links (§16 #53). `addedBy` is the username of whoever added it — shown on the item's page, so it round-trips —
 * or null for a member removed since.
 */
export function itemToCsvLine(
  item: Item,
  libraryName: string,
  tags: string[],
  progress: { page: number; at: string; readId?: number | null }[] = [],
  reads: Array<ReadRow & { reader?: string | null }> = [],
  reviews: CellReview[] = [],
  loans: LoanDraft[] = [],
  plays: CellPlay[] = [],
  series: { name: string; total: number | null } | null = null,
  wants: Array<{ by: string; at: string }> = [],
  links: LinkDraft[] = [],
  editions: EditionDraft[] = [],
  quotes: CellQuote[] = [],
  borrows: LoanDraft[] = [],
  addedBy: string | null = null,
  customFields: CustomField[] = [], // the household's fields (§16 #95), whose names key the `custom` cell
): string {
  const ordered = inDisplayOrder(reads);
  const position = new Map(ordered.map((r, i) => [r.id, i + 1]));
  return csvLine([
    libraryName,
    item.mediaType,
    item.title,
    item.creators,
    item.isbn13,
    item.isbn10Upc,
    item.publisher,
    item.published,
    series?.name,
    series && item.seriesNumber !== null ? formatSeriesNumber(item.seriesNumber) : '',
    series?.total,
    item.description,
    item.length,
    item.progressPage,
    item.status,
    item.rating,
    item.review,
    formatReviewsCell(reviews),
    item.notes,
    item.location,
    tags.join(', '),
    item.copies,
    formatLoansCell(loans),
    ...priceCells(item),
    item.mediaCondition,
    item.sleeveCondition,
    item.beganOn,
    item.completedOn,
    item.readCount,
    formatReadsCell(ordered),
    formatPlaysCell(plays),
    item.addedAt,
    progressHistoryCell(progress, position),
    formatWantsCell(wants),
    formatLinksCell(links),
    formatFormatsCell(item.formats ?? ''),
    formatEditionsCell(editions),
    item.language,
    item.originalTitle,
    formatQuotesCell(quotes),
    formatLoansCell(borrows),
    addedBy,
    formatCustomCell(item.custom, customFields),
    item.details === '{}' ? '' : item.details,
  ]);
}

/** A price's two cells (§16 #61): "302.50" and "INR", or both empty — never an amount without its currency. */
function priceCells(item: Pick<Item, 'purchasePrice' | 'purchaseCurrency'>): [string, string] {
  if (!isStoredPrice(item.purchasePrice, item.purchaseCurrency)) return ['', ''];
  return [minorToDecimal(item.purchasePrice!, item.purchaseCurrency), item.purchaseCurrency];
}

/** A row's price (§16 #61), for the item: both columns, or neither. */
const rowPrice = (amount: string | undefined, currency: string | undefined, household: string | null | undefined) =>
  cellPrice(amount, currency, household) ?? { purchasePrice: null, purchaseCurrency: null };

/**
 * A row's grades (§16 #55), by code or by Discogs' wording, for a record only. A grade off the scale is dropped — never
 * kept in details, which share pages render: a condition is private.
 */
export function rowGrades(mediaType: MediaType, media: string | undefined, sleeve: string | undefined): Pick<NewItem, 'mediaCondition' | 'sleeveCondition'> {
  if (!isRecord(mediaType)) return { mediaCondition: null, sleeveCondition: null };
  return { mediaCondition: parseGrade(media ?? '', 'media') ?? null, sleeveCondition: parseGrade(sleeve ?? '', 'sleeve') ?? null };
}

// ---------- libib import mapping ----------

export type ImportOptions = {
  defaultType: MediaType;
  musicAsVinyl: boolean; // libib calls vinyl "music"; user opts in to remapping
  // the household's currency (§16 #61): what a price without a currency of its own — libib's `price` — was paid in
  currency?: string | null;
};

export type MappedRow = {
  item: Omit<NewItem, 'libraryId' | 'addedBy'>;
  tags: string[];
  // the row's reads, when the file says more than one status and pair of dates can (§16 #41); otherwise the
  // importer makes them from the item's status and dates. A Nalanda export names each read's reader (§16 #43).
  reads?: CellRead[];
  // a Nalanda export's `reviews`, each member's by name; otherwise the row's rating and review are the importer's
  reviews?: CellReview[];
  // a Nalanda export's `plays` (§16 #54), each with who logged it by name; any other file brings none
  plays?: CellPlay[];
  // a Nalanda export's `wanted_by` and `purchase_links` (§16 #53)
  wants?: CellWant[];
  links?: LinkDraft[];
  // "also held as" (§16 #75), a Nalanda export's `editions` column
  editions?: EditionDraft[];
  // quotes and highlights (§16 #77), by username as the reviews cell names people
  quotes?: CellQuote[];
  // borrowed from someone not on Nalanda (§16 #82), a Nalanda export's `borrowed` cell
  borrows?: LoanDraft[];
  // a Goodreads row's reading, which a merge reconciles with the reads already here
  goodreads?: GoodreadsReading;
  // a Nalanda export's `loans`, restored onto the item the row makes (§16 #57); libib and Goodreads have none
  loans?: LoanDraft[];
  // its series (§16 #52): a Nalanda export's columns, libib's "group", or the suffix a Goodreads title carries
  series?: SeriesDraft | null;
  // who added it, by username, as a Nalanda export names them; absent when the file names nobody (a former member,
  // an older export, any other format) — then the importer's, as every row's added_by was before
  addedBy?: string;
  // what a Nalanda export's `custom` cell left behind (§16 #95): values whose field isn't here, and values that
  // didn't fit their field's kind — for the preview to say; any other format brings none
  customDropped?: number;
  customUnfit?: number;
  // columns the mapper doesn't know, with a value (§16 #119): the importer makes them private custom fields — never details
  unknown?: UnknownCell[];
  // columns named as one of Nalanda's own that this format doesn't carry (a `details` column in a libib file): left out, and said
  reserved?: string[];
};

/** A column no mapper knows, with a value (§16 #119): the header as the file wrote it, and the cell. */
export type UnknownCell = { name: string; value: string };

/**
 * Columns no mapper lets into `details`, which share pages and connections render (§9) — nor, since §16 #119, into a
 * custom field made from an unrecognised column: each has a home of its own or none. Under every
 * name a file might carry them: Nalanda's own export missing a column and so read as libib's, or one of these added
 * to a Goodreads, StoryGraph or LibraryThing file before import. Where it lives and the notes on it (§16 #51), everyone's
 * reading and its dates (§16 #41, #43), loans and borrows (§16 #57, #82), when a game was played (§16 #54), who wants
 * what and where to buy it (§16 #53), the editions' identifiers (§16 #75), quotes (§16 #77), the copy's grades and
 * what it cost (§16 #55, #61), the copies count, and who added it. Each mapper maps what it can of these onto their own
 * columns (`location` and `notes` everywhere); the rest is dropped, never kept.
 */
export const PRIVATE_COLUMNS: ReadonlySet<string> = new Set([
  'location',
  'notes',
  'private_notes',
  'comment',
  'private_comment',
  'other_call_number',
  'began',
  'completed',
  'began_on',
  'completed_on',
  'date_read',
  'date_started',
  'last_date_read',
  'dates_read',
  'reading_dates',
  'read_count',
  'reads',
  'reviews',
  'progress_page',
  'progress_history',
  'loans',
  'borrowed',
  'lending_patron',
  'lending_status',
  'lending_start',
  'lending_end',
  'plays',
  'wanted_by',
  'purchase_links',
  'editions',
  'quotes',
  'media_condition',
  'sleeve_condition',
  'condition',
  'condition_description',
  'purchase_price',
  'purchase_currency',
  'list_price',
  'value',
  'original_purchase_date',
  'original_purchase_location',
  'acquired',
  'date_acquired',
  'from_where',
  'source',
  'copies',
  'owned_copies',
  'owned',
  'added_by',
  'recommended_for',
  'recommended_by',
  'barcode',
  'bcid',
  // the household's custom fields' values (§16 #95): private unless a field's own switch says, so never into details
  'custom',
]);

/** Nalanda's own column names: a file of another format that carries one this format doesn't read never makes a custom field of that name. */
const RESERVED_COLUMNS: ReadonlySet<string> = new Set(EXPORT_COLUMNS);

/** What a row's columns beyond the mapped ones become. */
type Leftover = { details: Record<string, string>; unknown: UnknownCell[]; reserved: string[] };

/**
 * A row's columns beyond the ones its mapper maps (ARCH.md §16 #119). Only a column the format is **known** to have
 * and that is a catalogue fact (`facts`: libib's `ensemble`, Goodreads' `binding`) goes into `details`, which share
 * pages publish whole. A column nobody recognises is `unknown`: the importer makes it a private custom field of that
 * name (`headers` gives the name as the file wrote it), never `details` — a denylist of private-sounding names was
 * all that stood between an unknown column and a share page. Never an empty cell, never a private column
 * (PRIVATE_COLUMNS), none `skip` names; a column named as one of Nalanda's own that this format doesn't read
 * (`details` in a libib file) is `reserved`: left out, and the preview says so.
 */
function leftover(
  r: Record<string, string>,
  headers: ReadonlyMap<string, string>,
  known: ReadonlySet<string>,
  facts: ReadonlySet<string>,
  skip: (key: string) => boolean = () => false,
): Leftover {
  const out: Leftover = { details: {}, unknown: [], reserved: [] };
  for (const [k, v] of Object.entries(r)) {
    if (!v || known.has(k) || PRIVATE_COLUMNS.has(k) || skip(k)) continue;
    if (facts.has(k)) out.details[k] = v;
    else if (RESERVED_COLUMNS.has(k)) out.reserved.push(headers.get(k) ?? k);
    else out.unknown.push({ name: headers.get(k) ?? k, value: v });
  }
  return out;
}

/** The leftover columns as a mapped row carries them: nothing when there are none. */
const leftoverOf = (l: Leftover): Pick<MappedRow, 'unknown' | 'reserved'> => ({
  ...(l.unknown.length ? { unknown: l.unknown } : {}),
  ...(l.reserved.length ? { reserved: l.reserved } : {}),
});

/**
 * A row with its column names as `key` reads them, and each name as the file wrote it. A header `key` makes nothing
 * of — "#", "№" — keeps a key of its own no mapper's names can meet, so its column is unknown rather than lost.
 */
function keyedRow(row: Record<string, string>, key: (header: string) => string): { r: Record<string, string>; headers: Map<string, string> } {
  const r: Record<string, string> = {};
  const headers = new Map<string, string>();
  for (const [k, v] of Object.entries(row)) {
    const name = key(k) || (k.trim() ? `\u0000${k.trim().toLowerCase()}` : '');
    if (!name) continue;
    r[name] = (v ?? '').trim();
    headers.set(name, k);
  }
  return { r, headers };
}

/**
 * Columns we map onto real item fields. Of the rest, libib's own catalogue facts (LIBIB_FACTS) are kept in `details`;
 * a column nobody recognises becomes a private custom field (§16 #119) — and a private column by any name goes to its
 * own place or nowhere, which PRIVATE_COLUMNS sees to whatever the mapper.
 */
const KNOWN_COLUMNS = new Set([
  // Nalanda's own export: reading progress is private and must never fall through into `details`,
  // which share pages and connections render. Re-importing a Nalanda export doesn't restore it.
  'progress_page',
  'progress_history',
  // and each read, with its dates and reader, is as private as the dates columns (§16 #41, #43) — and so is
  // everyone's review with their name
  'read_count',
  'reads',
  'reviews',
  // and so is every loan, with its borrower (§9)
  'loans',
  // a record's condition is its own (§16 #55), never public: it maps to its columns, and never falls into details
  'media_condition',
  'sleeve_condition',
  // and the dates a game or record was played (§16 #54): share pages may say how many, never when
  'plays',
  // who wants what is theirs to publish, as a gift list, and a link belongs to "Where to buy" (§16 #53) — neither may
  // fall into details, which every share page renders
  'wanted_by',
  'purchase_links',
  // formats and editions (§16 #75) map to their own places: the editions' ISBNs are as private as the main one
  'formats',
  'editions',
  // its language and original title (§16 #76) map to their columns
  'language',
  'original_title',
  // and quotes (§16 #77), each with its writer, private until shared
  'quotes',
  // and what is borrowed from people (§16 #82), private like the loans
  'borrowed',
  // and what was paid (§16 #61): money is never published. libib's own `price` is mapped below, and stays in details
  // — which published pages strip of money — only when it can't be read as a price in the household's currency
  'purchase_price',
  'purchase_currency',
  'item_type',
  'type',
  'ean_isbn13',
  'isbn13',
  'upc_isbn10',
  'isbn10',
  // a Nalanda export that lost a column reads as libib: its type and UPC still map, and what names its shelf, its
  // time added or a series' size says nothing about the item
  'media_type',
  'isbn10_upc',
  'library',
  'added_at',
  'series_total',
  'title',
  'creators',
  // a hand-made spreadsheet's words for the same things (§16 #119): otherwise each would take one of the household's
  // ten custom fields, and the books would arrive with no author and no ISBN
  'author',
  'authors',
  'isbn',
  'first_name',
  'last_name',
  'description',
  'publisher',
  'publish_date',
  'published',
  'group',
  'tags',
  'notes',
  // where it lives (§16 #51) is private, like notes: a file's location column must never fall through into `details`,
  // which share pages and connections render
  'location',
  'length',
  'rating',
  'review',
  'status',
  'began',
  'completed',
  'added',
  'copies',
  // a file with series columns of its own (§16 #52) — libib's own word for a series is "group"
  'series',
  'series_number',
]);

/**
 * libib's own columns that are catalogue facts, kept in `details` as they always were (§16 #119): anyone could look
 * them up. `price` is here for the one that couldn't be read as a purchase price — published pages strip money keys.
 */
const LIBIB_FACTS: ReadonlySet<string> = new Set([
  'number_of_discs',
  'number_of_players',
  'age_group',
  'ensemble',
  'aspect_ratio',
  'esrb',
  'review_date',
  'ddc',
  'lcc',
  'lccn',
  'oclc',
  'price',
]);

function mapMediaType(raw: string | undefined, opts: ImportOptions): MediaType {
  const v = (raw ?? '').toLowerCase().replace(/[\s_-]/g, '');
  if (!v) return opts.defaultType;
  if (v === 'book' || v === 'books' || v === 'ebook') return 'book';
  if (v === 'boardgame' || v === 'boardgames') return 'boardgame';
  if (v === 'videogame' || v === 'videogames') return 'videogame';
  if (v === 'movie' || v === 'movies' || v === 'film' || v === 'dvd' || v === 'bluray') return 'movie';
  if (v === 'music' || v === 'album' || v === 'cd') return opts.musicAsVinyl ? 'vinyl' : 'music';
  if (v === 'vinyl' || v === 'record' || v === 'lp') return 'vinyl';
  return (MEDIA_TYPES as readonly string[]).includes(v) ? (v as MediaType) : opts.defaultType;
}

function mapStatus(raw: string | undefined): ItemStatus | undefined {
  const v = (raw ?? '').toLowerCase().trim();
  if (!v) return undefined;
  if (v === 'not begun' || v === 'not started') return 'not_started';
  if (v === 'in progress') return 'in_progress';
  return (ITEM_STATUSES as readonly string[]).includes(v.replace(' ', '_'))
    ? (v.replace(' ', '_') as ItemStatus)
    : undefined;
}

/** libib rates 0–5 (halves allowed); we store half-stars 0–10. */
function mapRating(raw: string | undefined): number | undefined {
  const n = Number.parseFloat(raw ?? '');
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(10, Math.max(1, Math.round(n * 2)));
}

/** A location as the edit form keeps it: one line, spaces collapsed; blank is none. */
function oneLine(raw: string | undefined): string | null {
  return (raw ?? '').replace(/\s+/g, ' ').trim() || null;
}

function digits(raw: string | undefined): string {
  return (raw ?? '').replace(/\D/g, '');
}

/** Maps one parsed libib CSV row (header → value) onto our item shape. Null if unusable. */
export function mapLibibRow(row: Record<string, string>, opts: ImportOptions): MappedRow | null {
  // normalize header keys once: lowercase, every run of anything else one underscore — libib's export writes
  // `ean_isbn13`, its screens "EAN/ISBN13", and a spreadsheet "EAN ISBN13": all one column (§16 #119)
  const { r, headers } = keyedRow(row, columnKey);

  const title = r['title'];
  if (!title) return null;

  const creators = r['creators'] || r['authors'] || r['author'] || [r['first_name'], r['last_name']].filter(Boolean).join(' ') || undefined;
  // a plain `isbn` column is whichever it holds: thirteen digits, or nine and a check digit — anything else is no ISBN
  const plainIsbn = r['isbn'] ?? '';
  const isbn13 = digits(r['ean_isbn13'] ?? r['isbn13'] ?? isbn13Of(plainIsbn) ?? '');
  const isbn10Upc = (r['upc_isbn10'] ?? r['isbn10'] ?? r['isbn10_upc'] ?? isbn10Of(plainIsbn) ?? '').trim();
  const lengthNum = Number.parseInt(digits(r['length']), 10);
  const copiesNum = Number.parseInt(digits(r['copies']), 10);

  // a file's own price columns (a Nalanda export missing a column reads as libib), else libib's `price`, which has no
  // currency: the household's. One that can't be read stays in details, which nothing published shows money from.
  const own = cellPrice(r['purchase_price'], r['purchase_currency'], opts.currency);
  const libibPrice = own ? null : cellPrice(r['price'], undefined, opts.currency);
  const price = own ?? libibPrice;
  // libib's `added`, the day it was catalogued there, dates the item here (§16 #90) when it reads as a date; a known
  // column, so it never lands in details
  const added = addedAtOf(r['added']);
  // libib's price stays in details only when it couldn't be read as one; published pages strip it there (§16 #61)
  const rest = leftover(r, headers, KNOWN_COLUMNS, LIBIB_FACTS, (k) => k === 'price' && !!libibPrice);
  const details = rest.details;

  const tags = (r['tags'] ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  // libib "group" becomes a tag, as it always has — split on commas like every other tag cell, so a group of
  // "sci-fi, classics" isn't one tag the export writes and the next import splits
  tags.push(...(r['group'] ?? '').split(',').map((t) => t.trim()).filter(Boolean));
  // …and, since libib documents it as "what series an item belongs to", the item's series (§16 #52). libib keeps no
  // number; a file with a series column of its own is taken at its word first.
  const seriesName = wholeSeriesName(r['series'] || r['group']); // whole: the import refuses a row whose name is too long (§16 #123)
  const series = seriesName ? { name: seriesName, number: parseSeriesNumber(r['series_number']) ?? null } : null;

  const mediaType = mapMediaType(r['item_type'] ?? r['type'] ?? r['media_type'], opts);
  return {
    series,
    item: {
      mediaType,
      title,
      creators: creators ?? null,
      isbn13: isbn13.length === 13 ? isbn13 : null,
      isbn10Upc: isbn10Upc || null,
      publisher: r['publisher'] || null,
      published: r['publish_date'] || r['published'] || null,
      description: r['description'] || null,
      length: Number.isFinite(lengthNum) && lengthNum > 0 ? lengthNum : null,
      status: mapStatus(r['status']) ?? 'not_started',
      rating: mapRating(r['rating']) ?? null,
      review: r['review'] || null,
      notes: r['notes'] || null,
      location: oneLine(r['location']),
      copies: Number.isFinite(copiesNum) && copiesNum >= 0 ? copiesNum : 1, // 0 = cataloged, not owned
      // libib's dates, or a Nalanda export's that lost a column and is read as libib (its reads cell is not read)
      beganOn: r['began'] || r['began_on'] || null,
      completedOn: r['completed'] || r['completed_on'] || null,
      ...added,
      details: Object.keys(details).length ? JSON.stringify(details) : '{}',
      ...rowGrades(mediaType, r['media_condition'], r['sleeve_condition']),
      ...(price ?? { purchasePrice: null, purchaseCurrency: null }),
    },
    tags,
    ...leftoverOf(rest),
  };
}

// ---------- Nalanda's own export ----------

/** Our /export.csv, recognized by column names neither libib nor Goodreads uses. */
export function looksLikeNalandaExport(headers: string[]): boolean {
  const have = new Set(headers.map((h) => h.trim().toLowerCase()));
  return ['media_type', 'isbn10_upc', 'began_on', 'completed_on', 'added_at', 'details'].every((c) => have.has(c));
}

const SQL_DATETIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

/** A datetime as SQLite writes one, and a real one: a calendar date (isIsoDate) and a time of day — never 2024-13-45 00:00:00. */
function isSqlDatetime(v: string | undefined): v is string {
  const m = SQL_DATETIME.exec(v ?? '');
  return m !== null && isIsoDate(m[1]) && Number(m[2]) < 24 && Number(m[3]) < 60 && Number(m[4]) < 60;
}

/**
 * A row of our own export, mapped back exactly — the round trip every column promises (CLAUDE.md). Unlike a
 * libib row: the rating is already on our half-star 1–10 scale (libib's 0–5 mapping would double it), details
 * is our JSON merged back rather than nested as a string, and the type, identifiers and dates keep their own
 * columns. The shelf is the one chosen on the import form — `library` only names where a row came from — and
 * columns this format doesn't define are dropped, not kept in details (reading progress among them).
 */
export function mapNalandaRow(
  row: Record<string, string>,
  household: string | null = null,
  language: string = DEFAULT_LANGUAGE,
  customFields: CustomField[] = [], // this household's fields (§16 #95), which the `custom` cell's names are matched to
): MappedRow | null {
  const r: Record<string, string> = {};
  // the export's formula guard off (§16 #91): one leading `'` only where it stands before a character the guard covers,
  // so an export from before the guard — which never wrote one — keeps a title that begins with an apostrophe
  for (const [k, v] of Object.entries(row)) r[k.trim().toLowerCase()] = (v ?? '').replace(/^'(?=[=+\-@\t\r'])/, '').trim();

  const title = r['title'];
  if (!title) return null;
  // Whole numbers only, and within reason: /^\d+$/ alone let "99999999999999999999" through as 1e20.
  const int = (raw: string | undefined, max: number) => {
    if (!/^\d+$/.test(raw ?? '')) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n <= max ? n : null;
  };
  const date = (raw: string | undefined) => (isIsoDate(raw) ? raw : null); // a calendar date, as every read's is
  const status = (ITEM_STATUSES as readonly string[]).includes(r['status'] ?? '') ? (r['status'] as ItemStatus) : 'not_started';
  const rating = int(r['rating'], 10);
  const length = int(r['length'], 100_000);
  const copies = int(r['copies'], 9_999);
  let detailsObj: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(r['details'] || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detailsObj = parsed as Record<string, unknown>;
  } catch {
    // not our JSON — keep none rather than guess
  }
  // An export from before reads carries Goodreads' Read Count in details, as the import once kept it: it becomes
  // reads and leaves details, as migration 0023 did to the catalog — details are public on share pages.
  let count = int(r['read_count'], Number.MAX_SAFE_INTEGER); // capped at MAX_READS_PER_ITEM by topUpReads
  if (!('reads' in r)) {
    const legacy = int(String(detailsObj['read_count'] ?? '').trim(), Number.MAX_SAFE_INTEGER);
    if (legacy !== null) {
      count = Math.max(count ?? 0, legacy);
      delete detailsObj['read_count'];
    }
  }
  const details = JSON.stringify(detailsObj);
  // The reads column is the whole history (§16 #41); status and the two dates are only its summary, so they speak
  // only for an export from before reads, or a row whose reads cell was emptied. A read count higher than the
  // finished reads — someone edited the spreadsheet — tops them up with undated ones.
  const reads = topUpReads(
    (r['reads'] ?? '').trim() ? parseReadsCell(r['reads']) : readsFromColumns(status, date(r['began_on']), date(r['completed_on'])),
    count,
  );
  const state = summarizeReads(reads);
  // Everyone's reviews, when the file has them (§16 #43): the item's own rating and review are then only their summary.
  // Otherwise — an export from before reviews, or a row whose reviews cell was emptied — those two columns are one
  // review, the importer's.
  const reviews = parseReviewsCell(r['reviews']);
  const summary = reviews ? summarizeReviews(reviews) : { rating: rating && rating >= 1 && rating <= 10 ? rating : null, review: r['review'] || null };
  // The play log (§16 #54). An export from before plays has no such column, and its games and records arrive unplayed.
  const plays = parsePlaysCell(r['plays']);
  // Its series (§16 #52). A number or total that isn't one — someone edited the spreadsheet — is dropped, not guessed.
  const seriesName = wholeSeriesName(r['series']); // whole, as above
  const series = seriesName
    ? { name: seriesName, number: parseSeriesNumber(r['series_number']) ?? null, total: parseSeriesTotal(r['series_total']) ?? null }
    : null;
  const mediaType = (MEDIA_TYPES as readonly string[]).includes(r['media_type'] ?? '') ? (r['media_type'] as MediaType) : 'book';
  // the custom fields' values by name (§16 #95): onto this household's fields, the rest dropped and counted
  const custom = parseCustomCell(r['custom'], customFields);
  return {
    series,
    item: {
      mediaType,
      title,
      creators: r['creators'] || null,
      isbn13: /^\d{13}$/.test(r['isbn13'] ?? '') ? r['isbn13']! : null,
      isbn10Upc: r['isbn10_upc'] || null,
      publisher: r['publisher'] || null,
      published: r['published'] || null,
      description: r['description'] || null,
      length: length && length > 0 ? length : null,
      status: state.status,
      rating: summary.rating,
      review: summary.review,
      notes: r['notes'] || null,
      location: oneLine(r['location']),
      copies: copies ?? 1,
      beganOn: state.beganOn,
      completedOn: state.completedOn,
      ...(isSqlDatetime(r['added_at']) ? { addedAt: r['added_at'] } : {}),
      details,
      formats: parseFormatsCell(mediaType, r['formats']),
      // its language (§16 #76): the file's code when it is one, else the household's; and the original title as written
      language: languageFromProvider(r['language']) ?? language,
      originalTitle: oneLine(r['original_title']),
      ...rowGrades(mediaType, r['media_condition'], r['sleeve_condition']),
      // what was paid, in the currency the file says (§16 #61); one it doesn't say is the household's
      ...rowPrice(r['purchase_price'], r['purchase_currency'], household),
      custom: custom.custom,
    },
    ...(custom.dropped ? { customDropped: custom.dropped } : {}),
    ...(custom.unfit ? { customUnfit: custom.unfit } : {}),
    reads,
    ...(reviews ? { reviews } : {}),
    // every loan, open and returned, as the file has it (§16 #57); an export from before loans has none
    loans: parseLoansCell(r['loans']),
    ...(plays.length ? { plays } : {}),
    wants: parseWantsCell(r['wanted_by']),
    links: parseLinksCell(r['purchase_links']),
    editions: parseEditionsCell(mediaType, r['editions']),
    quotes: parseQuotesCell(r['quotes']),
    // an owned row keeps only the borrows given back: a copy of yours is never also someone's (§16 #82), whatever a hand-edited cell says
    borrows: parseLoansCell(r['borrowed']).filter((b) => (copies ?? 1) === 0 || b.returnedOn !== null),
    ...(r['added_by'] ? { addedBy: r['added_by'] } : {}),
    tags: (r['tags'] ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
  };
}

// ---------- whose reads and reviews an import brings (§16 #43) ----------

/**
 * How the people in a file were matched, for the preview: per name — `undefined` for reads and reviews that name
 * nobody, `null` for a member removed since — what it brings and whose it becomes here (`to`, null: nobody's).
 */
export type PeopleTally = Map<string | null | undefined, { reads: number; reviews: number; wants: number; to: number | null; known: boolean }>;

/**
 * A mapped row's reads and reviews with their people as ids here. A username that is a member here is theirs; any
 * other name is the importer's, and so is anything that names nobody — an export from before readers, a libib or
 * Goodreads row; an entry the file marks as a former member's stays unattributed. Only an admin's import keeps
 * names (`keepNames`): members change only their own reading, so a member's import is theirs, whatever the file says
 * — it can't make reads or reviews in anyone else's name, or ones only an admin could then change. Two reviews that
 * land on one person keep the one written last, as a person has one review. `tally` counts it all for the preview.
 * Who added the item (`addedBy`) follows the same rule, and is the importer when the file names nobody.
 */
export function attributePeople(
  m: MappedRow,
  members: Map<string, number>,
  importer: number,
  tally?: PeopleTally,
  keepNames = true,
): { reads?: PersonRead[]; reviews?: PersonReview[]; plays?: PersonPlay[]; wants?: Array<{ userId: number; at: string | null }>; quotes?: PersonQuote[]; addedBy: number } {
  const resolve = (name: string | null | undefined): number | null =>
    !keepNames || name === undefined ? importer : name === null ? null : (members.get(name) ?? importer);
  const count = (name: string | null | undefined, what: 'reads' | 'reviews' | 'wants', n = 1) => {
    if (!tally || n < 1) return;
    const entry = tally.get(name) ?? { reads: 0, reviews: 0, wants: 0, to: resolve(name), known: keepNames && typeof name === 'string' && members.has(name) };
    entry[what] += n;
    tally.set(name, entry);
  };

  const reads = m.reads?.map(({ reader, ...read }) => {
    count(reader, 'reads');
    return { ...read, readerId: resolve(reader) };
  });
  // a row without reads of its own makes them from its status and dates, all the importer's
  if (!m.reads) count(undefined, 'reads', readsFromColumns(m.item.status ?? 'not_started', m.item.beganOn, m.item.completedOn).length);

  let reviews: PersonReview[] | undefined;
  if (m.reviews) {
    const resolved = m.reviews.map(({ by, ...review }) => {
      count(by, 'reviews');
      return { ...review, userId: resolve(by) };
    });
    const chosen = new Map<number, number>(); // person → the index of the review kept for them
    resolved.forEach((r, i) => {
      if (r.userId === null) return;
      const j = chosen.get(r.userId);
      if (j === undefined || (r.reviewedAt ?? '') >= (resolved[j]!.reviewedAt ?? '')) chosen.set(r.userId, i);
    });
    // still oldest first, as exported: ids then break ties between equal times the same way here
    reviews = resolved.filter((r, i) => r.userId === null || chosen.get(r.userId) === i);
  } else if (m.item.rating != null || m.item.review) {
    count(undefined, 'reviews');
  }
  // Who logged each play (§16 #54) resolves as a read's reader does. Plays aren't in the preview's tally: who pressed
  // Played is kept for auditing and removal, not as anyone's history.
  // Its players (§16 #108) are different: a player is never "whoever imports". A name that is a member's here is that
  // member — in an admin's import; in a member's, only their own — and any other name sat at the table all the same,
  // so it stays, as a guest of that name. No name at all is a member removed before the export: an unnamed player.
  const player = (p: NonNullable<CellPlay['players']>[number]): PlayerDraft => {
    if (p.guest !== undefined) return { userId: null, name: p.guest, won: p.won };
    if (p.by === undefined) return { userId: null, name: null, won: p.won };
    const id = members.get(p.by);
    return id !== undefined && (keepNames || id === importer) ? { userId: id, name: null, won: p.won } : { userId: null, name: p.by, won: p.won };
  };
  const plays = m.plays?.map(({ by, players, ...play }) => ({
    ...play,
    loggedBy: resolve(by),
    ...(players?.length ? { players: normalizePlayers(players.map(player)) } : {}),
  }));
  // Wants (§16 #53) by the same rule: a member of that name here in an admin's import, else the importer. A want is
  // always someone's — there is no former member's — and one each: two names landing on one person keep the earliest.
  let wants: Array<{ userId: number; at: string | null }> | undefined;
  if (m.wants?.length) {
    const byPerson = new Map<number, string | null>();
    for (const w of m.wants) {
      count(w.by, 'wants');
      const userId = resolve(w.by) ?? importer; // never null: parseWantsCell drops a want of nobody
      const had = byPerson.get(userId);
      if (!byPerson.has(userId) || (w.at !== null && (had === null || had === undefined || w.at < had))) byPerson.set(userId, w.at);
    }
    wants = [...byPerson].map(([userId, at]) => ({ userId, at }));
  }
  // Quotes (§16 #77) resolve as a review's writer does; a former member's stay nobody's
  const quotes = m.quotes?.map(({ by, ...quote }) => ({ ...quote, userId: resolve(by) }));
  // and who added it: a name resolves to a member or the importer, never to nobody — an item is always someone's to add
  const addedBy = (m.addedBy ? resolve(m.addedBy) : null) ?? importer;
  return { ...(reads ? { reads } : {}), ...(reviews ? { reviews } : {}), ...(plays ? { plays } : {}), ...(wants ? { wants } : {}), ...(quotes ? { quotes } : {}), addedBy };
}

// ---------- Goodreads import mapping ----------

/**
 * Columns we map onto item fields, plus pure duplicates we drop (author_l-f,
 * bookshelves_with_positions). Goodreads' other columns (GOODREADS_FACTS) stay in `details`; a column that isn't
 * Goodreads' at all becomes a private custom field (§16 #119).
 */
const KNOWN_GOODREADS = new Set([
  'book_id',
  'title',
  'author',
  'author_l-f',
  'additional_authors',
  'isbn',
  'isbn13',
  'my_rating',
  'publisher',
  'number_of_pages',
  'year_published',
  'date_read',
  'bookshelves',
  'bookshelves_with_positions',
  'exclusive_shelf',
  'my_review',
  'private_notes',
  'owned_copies',
  // the older export's columns about the household's copy — when and where it was bought, its condition, who it was
  // recommended by — are as private as the copy (§16 #55, #61): never into details (review on #127)
  'original_purchase_date',
  'original_purchase_location',
  'condition',
  'condition_description',
  'bcid',
  'recommended_for',
  'recommended_by',
  // reading: read_count and date_started become reads (ARCH.md §16 #41), so they no longer land in details
  'read_count',
  'date_started',
  // when the book joined the collection over there is when it did here (§16 #90), so it no longer lands in details
  'date_added',
  // not a Goodreads column, but private if a file carried one: never into details (§16 #55, #61)
  'media_condition',
  'sleeve_condition',
  'purchase_price',
  'purchase_currency',
]);

/** Goodreads' own columns that are catalogue facts (or say only that a review has spoilers), kept in `details` (§16 #119). */
const GOODREADS_FACTS: ReadonlySet<string> = new Set(['average_rating', 'binding', 'original_publication_year', 'spoiler']);

/** Goodreads' three built-in exclusive shelves — they map to status, not tags. */
const EXCLUSIVE_SHELVES = new Set(['read', 'currently-reading', 'to-read']);

/** Goodreads wraps ISBNs in an Excel guard: ="9780…" (or ="" when absent). */
function unguard(raw: string | undefined): string {
  const v = (raw ?? '').trim();
  return v.startsWith('=') ? v.slice(1).replace(/^"|"$/g, '') : v;
}

/** A cell as an ISBN-13 — 13 digits once hyphens and spaces are gone — or null: never the digits of something else. */
function isbn13Of(raw: string): string | null {
  const v = raw.replace(/[-\s]/g, '');
  return /^\d{13}$/.test(v) ? v : null;
}

/** A cell as an ISBN-10 — nine digits and a check digit, X allowed — upper-cased, or null. */
function isbn10Of(raw: string): string | null {
  const v = raw.replace(/[-\s]/g, '').toUpperCase();
  return /^\d{9}[\dX]$/.test(v) ? v : null;
}

/** Goodreads dates are 2024/01/15; we store 2024-01-15 — and only a calendar date (isIsoDate): 2024/13/45 is none. */
function isoDate(raw: string | undefined): string | null {
  const v = (raw ?? '').trim().replaceAll('/', '-');
  return isIsoDate(v) ? v : null;
}

/**
 * A file's "date added" — Goodreads' and StoryGraph's Date Added, LibraryThing's Entry Date, libib's `added` — as the
 * item's `added_at` (§16 #90): that day at midnight, in the column's own datetime form, so a book is dated when it
 * joined the collection over there rather than when the file was imported. Nothing when the cell isn't a date, and the
 * row then takes the time of its import as before.
 */
function addedAtOf(raw: string | undefined): { addedAt: string } | Record<string, never> {
  const day = isoDate(raw);
  return day ? { addedAt: `${day} 00:00:00` } : {};
}

function goodreadsStatus(exclusive: string, shelves: string[]): ItemStatus {
  const dnf = (v: string) => v === 'abandoned' || v === 'dnf' || v === 'did-not-finish';
  if (dnf(exclusive)) return 'abandoned';
  if (exclusive === 'read') return 'completed';
  if (exclusive === 'currently-reading') return 'in_progress';
  if (shelves.some(dnf)) return 'abandoned';
  return 'not_started'; // to-read and anything unrecognized
}

// ---------- StoryGraph and LibraryThing (ARCH.md §16 #87) ----------
//
// Two more match-and-merge importers beside Goodreads': each row becomes the importer's own reads, rating and review
// on the book already here that matches (ISBN, then title and author — mergeImportItems) or a new Not owned entry.
// A column name as these files write it, lower-cased, with every run of anything but letters and digits as one
// underscore: "ISBN/UID" → isbn_uid, "Owned?" → owned, "Character- or Plot-Driven?" → character_or_plot_driven.
// Letters in any script: a column headed "Подарок от" keeps a key (and becomes a field of that name, §16 #119),
// where reading Latin letters alone made the same empty key of every such header and dropped the column.
const columnKey = (h: string) => h.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '_').replace(/^_|_$/g, '');
const keyed = (row: Record<string, string>) => keyedRow(row, columnKey);

/** A StoryGraph export is recognised by its Read Status and Dates Read columns, which no other file has. */
export function looksLikeStoryGraph(headers: string[]): boolean {
  const have = new Set(headers.map(columnKey));
  return have.has('read_status') && have.has('dates_read');
}

/** A LibraryThing export is recognised by its Primary Author column beside Entry Date or Book ID. */
export function looksLikeLibraryThing(headers: string[]): boolean {
  const have = new Set(headers.map(columnKey));
  return have.has('primary_author') && (have.has('entry_date') || have.has('book_id'));
}

/** A 0–5 rating with halves or quarters ("4.25", "5.0") as our 1–10, or null when blank, zero or not a number. */
function starsToRating(raw: string | undefined): number | null {
  const n = Number.parseFloat((raw ?? '').trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(10, Math.max(1, Math.round(n * 2)));
}

/** A book's format as these files name it, as one of ours — or none. */
function bookFormat(raw: string | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return null;
  if (/audio/.test(v)) return 'audiobook';
  if (/ebook|e-book|kindle|digital|epub/.test(v)) return 'ebook';
  if (/paperback|softcover|mass market|trade/.test(v)) return 'paperback';
  if (/hardcover|hardback|cloth/.test(v)) return 'hardcover';
  return null;
}

/** "2022/01/19" or "2022-01-19" as our date, else null. */
const dateOf = (raw: string | undefined): string | null => isoDate(raw);

const KNOWN_STORYGRAPH = new Set([
  'title',
  'authors',
  'isbn_uid',
  'format',
  'read_status',
  'date_added',
  'last_date_read',
  'dates_read',
  'read_count',
  'star_rating',
  'review',
  'tags',
  'owned',
  // not StoryGraph columns, but private if a file carried them: never into details (§16 #55, #61)
  'media_condition',
  'sleeve_condition',
  'purchase_price',
  'purchase_currency',
]);

/** StoryGraph's own catalogue fact, kept in `details` (§16 #119). */
const STORYGRAPH_FACTS: ReadonlySet<string> = new Set(['contributors']);

/** The reader's impressions StoryGraph exports, as the private notes word them. */
const STORYGRAPH_IMPRESSIONS: ReadonlyArray<readonly [string, string]> = [
  ['moods', 'moods'],
  ['pace', 'pace'],
  ['character_or_plot_driven', 'driven by'],
  ['strong_character_development', 'strong character development'],
  ['loveable_characters', 'loveable characters'],
  ['diverse_characters', 'diverse characters'],
  ['flawed_characters', 'flawed characters'],
  ['content_warnings', 'content warnings'],
  ['content_warning_description', 'content warning description'],
];
const STORYGRAPH_PRIVATE = new Set(STORYGRAPH_IMPRESSIONS.map(([k]) => k));

function storyGraphStatus(raw: string | undefined): ItemStatus {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'read') return 'completed';
  if (v === 'currently-reading') return 'in_progress';
  if (v === 'did-not-finish' || v === 'dnf') return 'abandoned';
  return 'not_started'; // to-read, and anything else
}

/**
 * StoryGraph's "Dates Read": each read as "start-end", several joined by commas, either side possibly blank —
 * "2022/01/04-2022/01/19, -2023/03/02". Dates are written with slashes there (and the dash is the range's), so a
 * range is split on its first dash between two dates; a file with dashed dates is read by the same rule.
 */
function storyGraphRanges(raw: string | undefined): Array<{ start: string | null; end: string | null }> {
  const out: Array<{ start: string | null; end: string | null }> = [];
  for (const part of (raw ?? '').split(',')) {
    const span = part.trim();
    if (!span) continue;
    const m = /^(\d{4}[/-]\d{2}[/-]\d{2})?\s*-\s*(\d{4}[/-]\d{2}[/-]\d{2})?$/.exec(span);
    if (!m) continue;
    const start = dateOf(m[1]);
    const end = dateOf(m[2]);
    if (start || end) out.push({ start, end });
  }
  return out;
}

/**
 * Maps one StoryGraph-export row (ARCH.md §16 #87) onto our item shape; null if unusable. Every dated read in "Dates
 * Read" becomes a read of its own, and Read Count tops them up with undated finishes, as it does a book with no dates
 * and as a merge does; the row's status, last read and count make the `goodreads` reading a merge reconciles with the
 * reads already here (every earlier dated range too — readingsOf in queries.ts). Owned? says whether it is a copy;
 * Format says which. Moods, pace and the rest go to the private notes; Contributors stays in details.
 */
export function mapStoryGraphRow(row: Record<string, string>): MappedRow | null {
  const { r, headers } = keyed(row);
  const title = r['title'];
  if (!title) return null;
  const rawUid = (r['isbn_uid'] ?? '').trim();
  const isbn13 = isbn13Of(rawUid);
  const isbn10 = isbn10Of(rawUid);
  const status = storyGraphStatus(r['read_status']);
  const ranges = storyGraphRanges(r['dates_read']);
  const last = ranges.at(-1);
  const countRaw = (r['read_count'] ?? '').trim();
  // the dated reads the file lists, as they are: the last one open while currently reading, or stopped on a DNF
  const dated: ReadDraft[] = ranges.map((x, i) => {
    const lastOne = i === ranges.length - 1;
    if (lastOne && status === 'in_progress' && !x.end) return { status: 'in_progress', beganOn: x.start, endedOn: null };
    if (lastOne && status === 'abandoned') return { status: 'abandoned', beganOn: x.start, endedOn: x.end };
    return { status: 'completed', beganOn: x.start, endedOn: x.end };
  });
  const goodreads: GoodreadsReading = {
    shelf: status,
    dateRead: status === 'in_progress' ? (ranges.filter((x) => x.end).at(-1)?.end ?? null) : (last?.end ?? dateOf(r['last_date_read'])),
    dateStarted: last?.start ?? null,
    // the file's count, else the finished reads it dates — an open or stopped range is never counted as a finish
    readCount: /^\d+$/.test(countRaw) ? Number(countRaw) : dated.filter((x) => x.status === 'completed').length || null,
  };
  // the dated reads, topped up to Read Count with undated finishes; without any, the same rules a merge applies, from none
  const reads: ReadDraft[] = dated.length ? topUpReads(dated, goodreads.readCount) : reconcileGoodreads([], goodreads).map((op) => op.read);
  if (dated.length && status === 'in_progress' && !reads.some((x) => x.status === 'in_progress')) reads.push({ status: 'in_progress', beganOn: null, endedOn: null });
  const state = summarizeReads(reads);
  // the reader's own impressions — moods, pace, what drove the story, the content warnings — are opinions, closer to a
  // review than to catalogue data, so they go to the private notes and never to details, which share pages publish;
  // what is left over (contributors, say) is catalogue data and stays in details
  const impressions = STORYGRAPH_IMPRESSIONS.map(([key, label]) => (r[key] ? `${label}: ${r[key]}` : null)).filter((x): x is string => x !== null);
  const rest = leftover(r, headers, KNOWN_STORYGRAPH, STORYGRAPH_FACTS, (k) => STORYGRAPH_PRIVATE.has(k));
  const details = rest.details;
  if (rawUid && !isbn13 && !isbn10) details['storygraph_uid'] = rawUid; // StoryGraph's own id, kept as it is
  const split = parseTitleSeries(title);
  const format = bookFormat(r['format']);
  return {
    series: split?.series ?? null,
    item: {
      mediaType: 'book',
      title: split?.title ?? title,
      creators: r['authors'] || null,
      isbn13,
      isbn10Upc: isbn10,
      publisher: null,
      published: null,
      description: null,
      length: null,
      status: state.status,
      rating: starsToRating(r['star_rating']),
      review: r['review'] || null,
      // a notes column someone added to the file, then the impressions; a location column likewise (never details)
      notes: [r['notes'], impressions.length ? `StoryGraph — ${impressions.join('; ')}` : null].filter(Boolean).join('\n\n') || null,
      location: oneLine(r['location']),
      copies: /^(yes|true|y)$/i.test(r['owned'] ?? '') ? 1 : 0,
      beganOn: state.beganOn,
      completedOn: state.completedOn,
      ...addedAtOf(r['date_added']), // when it joined the collection there is when it did here (§16 #90)
      formats: format ? normalizeFormats('book', [format]) : '',
      details: Object.keys(details).length ? JSON.stringify(details) : '{}',
    },
    reads,
    goodreads,
    tags: (r['tags'] ?? '').split(',').map((t) => t.trim()).filter(Boolean),
    ...leftoverOf(rest),
  };
}

const KNOWN_LIBRARYTHING = new Set([
  'book_id',
  'title',
  'sort_character',
  'primary_author',
  'primary_author_role',
  'secondary_author',
  'secondary_author_role',
  'secondary_author_roles',
  'publication',
  'date',
  'review',
  'rating',
  'comment',
  'private_comment',
  'summary',
  'media',
  'page_count',
  'date_started',
  'date_read',
  'tags',
  'collections',
  'languages',
  'isbn',
  'isbns',
  'copies',
  'entry_date',
  'series',
  'volume',
  'original_publication_year',
  'barcode',
  'bcid',
  'lending_patron',
  'lending_status',
  'lending_start',
  'lending_end',
  'reading_dates',
  // the household's copy and what it cost (§16 #55, #61), and where it is kept (§16 #51): never into details, which
  // share pages publish — Other Call Number maps to location; the rest are dropped
  'list_price',
  'value',
  'condition',
  'acquired',
  'date_acquired',
  'from_where',
  'source',
  'other_call_number',
  'purchase_price',
  // not LibraryThing columns, but private if a file carried them (§16 #55, #61)
  'media_condition',
  'sleeve_condition',
  'purchase_currency',
]);

/** LibraryThing's own columns that are catalogue facts — classification, subjects, the book's size — kept in `details` (§16 #119). */
const LIBRARYTHING_FACTS: ReadonlySet<string> = new Set([
  'physical_description',
  'weight',
  'height',
  'thickness',
  'length',
  'dimensions',
  'lccn',
  'oclc',
  'issn',
  'original_languages',
  'lc_classification',
  'subjects',
  'dewey_decimal',
  'dewey_wording',
  'work_id',
]);

/** "Mander, Jerry" as "Jerry Mander" — LibraryThing writes one person surname first; several are kept apart by "|". */
function turnedRound(raw: string | undefined): string[] {
  return (raw ?? '')
    .split('|')
    .map((name) => {
      const m = /^([^,]+),\s*([^,]+)$/.exec(name.trim());
      return m ? `${m[2]!.trim()} ${m[1]!.trim()}` : name.trim();
    })
    .filter(Boolean);
}

/**
 * Maps one LibraryThing-export row (ARCH.md §16 #87) onto our item shape; null if unusable. Date Read is a finish
 * and Date Started a start, as Goodreads' are; the collections say the rest — Currently reading, To read, Wishlist,
 * Read but unowned (read, and not a copy). Media is the format, Comment and Private Comment the notes.
 */
export function mapLibraryThingRow(row: Record<string, string>): MappedRow | null {
  const { r, headers } = keyed(row);
  const title = r['title'];
  if (!title) return null;
  const codes = `${r['isbns'] ?? ''} ${r['isbn'] ?? ''}`.replace(/[[\]]/g, ' ').split(/[\s,]+/).filter(Boolean);
  const isbn13 = codes.map(isbn13Of).find((x) => x !== null) ?? null;
  const isbn10 = codes.map(isbn10Of).find((x) => x !== null) ?? null;
  const collections = (r['collections'] ?? '').split(/[|,]/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const has = (name: string) => collections.includes(name);
  const dateRead = dateOf(r['date_read']);
  const dateStarted = dateOf(r['date_started']);
  const status: ItemStatus = dateRead
    ? 'completed'
    : has('currently reading')
      ? 'in_progress'
      : collections.some((c) => /did not finish|abandoned|dnf/.test(c))
        ? 'abandoned'
        : has('read') || has('read but unowned')
          ? 'completed'
          : 'not_started'; // to read, wishlist, and a book merely catalogued
  const goodreads: GoodreadsReading = { shelf: status, dateRead, dateStarted, readCount: null };
  const reads = reconcileGoodreads([], goodreads).map((op) => op.read);
  const state = summarizeReads(reads);
  const copiesNum = Number.parseInt((r['copies'] ?? '').replace(/\D/g, ''), 10);
  const owned = !has('read but unowned') && !has('wishlist');
  const publication = r['publication'] ?? '';
  // up to the first bracket, then trimmed: split on `/\s*\(/` it read the same and took seconds over a long run of spaces
  const publisher = publication.split('(')[0]?.trim() || null;
  const year = r['date'] || r['original_publication_year'] || /\((\d{4})\)/.exec(publication)?.[1] || null;
  const pages = Number.parseInt((r['page_count'] ?? '').replace(/\D/g, ''), 10);
  const language = languageCode((r['languages'] ?? '').split(/[|,]/)[0] ?? '');
  const rest = leftover(r, headers, KNOWN_LIBRARYTHING, LIBRARYTHING_FACTS);
  const details = rest.details;
  if (r['book_id']) details['librarything_book_id'] = r['book_id'];
  const split = parseTitleSeries(title);
  const volume = Number.parseFloat(r['volume'] ?? '');
  const series = r['series'] ? { name: r['series'], number: Number.isFinite(volume) ? volume : null, total: null } : (split?.series ?? null);
  const format = bookFormat(r['media']);
  return {
    series,
    item: {
      mediaType: 'book',
      title: r['series'] ? title : (split?.title ?? title),
      creators: [...turnedRound(r['primary_author']), ...turnedRound(r['secondary_author'])].join(', ') || null,
      isbn13,
      isbn10Upc: isbn10,
      publisher,
      published: year,
      description: null,
      length: Number.isFinite(pages) && pages > 0 ? pages : null,
      status: state.status,
      rating: starsToRating(r['rating']),
      review: r['review'] || null,
      notes: [r['comment'], r['private_comment'], r['notes']].filter(Boolean).join('\n\n') || null,
      // a location column someone added, else the household's own shelf mark, which is what Other Call Number is used
      // for: where it is kept, never published (§16 #51)
      location: oneLine(r['location'] || r['other_call_number']),
      copies: owned ? (Number.isFinite(copiesNum) && copiesNum > 0 ? copiesNum : 1) : 0,
      beganOn: state.beganOn,
      completedOn: state.completedOn,
      ...addedAtOf(r['entry_date']), // when it joined the collection there is when it did here (§16 #90)
      formats: format ? normalizeFormats('book', [format]) : '',
      ...(language ? { language } : {}),
      details: Object.keys(details).length ? JSON.stringify(details) : '{}',
    },
    reads,
    goodreads,
    tags: (r['tags'] ?? '').split(/[|,]/).map((t) => t.trim()).filter(Boolean),
    ...leftoverOf(rest),
  };
}

/** A Goodreads export is recognized by its mandatory Exclusive Shelf column. */
export function looksLikeGoodreads(headers: string[]): boolean {
  return headers.some((h) => h.trim().toLowerCase().replace(/\s+/g, '_') === 'exclusive_shelf');
}

/** Maps one parsed Goodreads-export CSV row onto our item shape. Null if unusable. */
export function mapGoodreadsRow(row: Record<string, string>): MappedRow | null {
  const { r, headers } = keyedRow(row, (k) => k.trim().toLowerCase().replace(/\s+/g, '_'));

  const title = r['title'];
  if (!title) return null;

  // an ISBN is one or nothing: hyphens and spaces aside, 13 digits, or 9 and a check digit. Reducing "n/a 1" to its
  // digits made junk cells match each other on a later batch; a cell that isn't one is kept in details, as text
  const isbn13Raw = unguard(r['isbn13']);
  const isbn10Raw = unguard(r['isbn']);
  const isbn13 = isbn13Of(isbn13Raw);
  const isbn10 = isbn10Of(isbn10Raw);
  const ratingNum = Number.parseInt(r['my_rating'] ?? '', 10); // 0–5 whole stars, 0 = unrated
  const pages = Number.parseInt(r['number_of_pages'] ?? '', 10);
  const ownedNum = Number.parseInt(r['owned_copies'] ?? '', 10);

  const shelves = (r['bookshelves'] ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  const exclusive = r['exclusive_shelf'] ?? '';
  // Custom shelves — including a custom *exclusive* shelf like "to-re-read" — become
  // tags. Only the three built-ins are dropped: status captures them fully.
  const tagShelves = new Set(shelves);
  if (exclusive) tagShelves.add(exclusive);

  const rest = leftover(r, headers, KNOWN_GOODREADS, GOODREADS_FACTS);
  const details = rest.details;
  if (r['book_id']) details['goodreads_book_id'] = r['book_id'];
  if (isbn13Raw && !isbn13) details['isbn13'] = isbn13Raw;
  if (isbn10Raw && !isbn10) details['isbn'] = isbn10Raw;

  // Read Count: a whole number, or nothing — "abc" isn't a count of anything
  const countRaw = (r['read_count'] ?? '').trim();
  const goodreads: GoodreadsReading = {
    shelf: goodreadsStatus(exclusive, shelves),
    dateRead: isoDate(r['date_read']),
    dateStarted: isoDate(r['date_started']),
    readCount: /^\d+$/.test(countRaw) ? Number(countRaw) : null,
  };
  // a new book's reads come from the same rules a merge applies, starting from none
  const reads = reconcileGoodreads([], goodreads).map((op) => op.read);
  const state = summarizeReads(reads);
  // Goodreads has no series column, but its titles carry one: "The Gunslinger (The Dark Tower, #1)". The suffix
  // becomes the series (§16 #52), and the title reads as a provider's would. Only a new book gets it — a merge never
  // touches bibliographic fields (§16 #14) — and matching ignores the suffix either way.
  const split = parseTitleSeries(title);

  return {
    series: split?.series ?? null,
    item: {
      mediaType: 'book',
      title: split?.title ?? title,
      creators: [r['author'], r['additional_authors']].filter(Boolean).join(', ') || null,
      isbn13,
      isbn10Upc: isbn10,
      publisher: r['publisher'] || null,
      published: r['year_published'] || r['original_publication_year'] || null,
      description: null,
      length: Number.isFinite(pages) && pages > 0 ? pages : null,
      status: state.status,
      rating: Number.isFinite(ratingNum) && ratingNum >= 1 && ratingNum <= 5 ? ratingNum * 2 : null,
      review: r['my_review'] ? r['my_review'].replace(/<br\s*\/?>/gi, '\n') : null,
      // Private Notes, then a notes column someone added to the file; a location column likewise (never details)
      notes: [r['private_notes'], r['notes']].filter(Boolean).join('\n\n') || null,
      location: oneLine(r['location']),
      copies: Number.isFinite(ownedNum) && ownedNum > 0 ? ownedNum : 0, // default: reading log, not owned
      beganOn: state.beganOn,
      completedOn: state.completedOn,
      ...addedAtOf(r['date_added']),
      details: Object.keys(details).length ? JSON.stringify(details) : '{}',
    },
    reads,
    goodreads,
    tags: [...tagShelves].filter((sh) => !EXCLUSIVE_SHELVES.has(sh)),
    ...leftoverOf(rest),
  };
}

// ---------- Calibre (ARCH.md §16 #124) ----------
//
// Calibre's catalogue CSV ("Convert books → Create a catalog of the books in your calibre library → CSV", or
// `calibredb catalog`), and `calibredb list --for-machine`'s JSON once public/calibre.js has flattened it to the same
// cells. Each row is a book held as an e-book: matched to a book already here and only ever added to
// (mergeCalibreItems), or added. The column names were written from Calibre's documentation and from memory, with no
// real export to hand — docs/decisions/124 lists the ones to check.

/** A Calibre custom column: "#genre" in the catalogue, "*genre" in calibredb's JSON. */
const CALIBRE_CUSTOM = /^[#*]\s*(?=\S)/;

/**
 * A Calibre header as a key. A custom column keeps a key nothing maps — "#isbn" must never be read as Calibre's own
 * `isbn` — so it takes the unknown-column path (§16 #119) under its name without the mark.
 */
const calibreKey = (h: string) => (CALIBRE_CUSTOM.test(h.trim()) ? `\u0000${h.trim().toLowerCase()}` : columnKey(h));

/** Columns only a Calibre catalogue has: two of them beside a title, and the file is Calibre's. */
const CALIBRE_MARKS = ['author_sort', 'title_sort', 'series_index', 'identifiers', 'uuid', 'library_name', 'pubdate'];

/** A Calibre catalogue is recognised by a `title` beside at least two of the columns only Calibre writes. */
export function looksLikeCalibre(headers: string[]): boolean {
  const have = new Set(headers.map(calibreKey));
  return have.has('title') && CALIBRE_MARKS.filter((c) => have.has(c)).length >= 2;
}

/** Calibre's own columns: mapped below, or dropped — the ids, sizes and file paths say nothing a catalogue keeps. */
const KNOWN_CALIBRE = new Set([
  'title',
  'title_sort',
  'authors',
  'author',
  'author_sort',
  'isbn',
  'identifiers',
  'publisher',
  'pubdate',
  'timestamp',
  'tags',
  'series',
  'series_index',
  'series_sort',
  'rating',
  'languages',
  'language',
  'comments',
  // paths on someone's disk, and what only their Calibre means: read for the kind of file at most, never stored
  'formats',
  'cover',
  'path',
  'id',
  'uuid',
  'size',
  'library_name',
  'last_modified',
  'ondevice',
  'marked',
  'template',
  'au_map',
  'book_producer',
  'has_cover',
]);

const NO_FACTS: ReadonlySet<string> = new Set(); // nothing of a Calibre row goes to `details`, which is published

/** File kinds that are listened to; every other kind in a Calibre library is read. */
const AUDIO_KINDS = new Set(['mp3', 'm4b', 'm4a', 'aax', 'aa', 'aac', 'ogg', 'oga', 'opus', 'flac', 'wma', 'wav']);

/**
 * How a Calibre book is held (§16 #75), from its `formats` cell — kinds ("epub, azw3") or whole paths, of which only
 * what follows the last full stop is read, and nothing is kept. An e-book, unless every file is audio; both when it
 * has both. A cell that names no file is still an e-book: it is in a Calibre library.
 */
export function calibreFormats(cell: string | undefined): string {
  const kinds = (cell ?? '')
    .split(/[,;|\n]/)
    .map((part) => part.trim().replace(/['"[\]]/g, ''))
    .filter(Boolean)
    .map((part) => part.slice(part.lastIndexOf('.') + 1).toLowerCase())
    // a path with a comma in a folder's name leaves pieces that are no kind of file: a kind is one short word
    .filter((kind) => /^[a-z0-9_]{2,14}$/.test(kind));
  const audio = kinds.filter((k) => AUDIO_KINDS.has(k)).length;
  return normalizeFormats('book', audio === 0 ? ['ebook'] : audio === kinds.length ? ['audiobook'] : ['ebook', 'audiobook']);
}

/**
 * Calibre's identifiers — "isbn:9780…,amazon:B00…,goodreads:123", or a dictionary as Python prints one — read for two
 * things only: an ISBN, from `isbn` or from an `amazon` id that is one (Amazon uses a printed book's ISBN-10 as its
 * id); and a Kindle ASIN, from `amazon`, `amazon_<country>`, `asin` or `mobi-asin`, when it has the shape of one (ten
 * characters starting B0). An ASIN is never a barcode. Every other identifier is dropped.
 */
export function calibreIdentifiers(cell: string | undefined): { isbn13: string | null; isbn10: string | null; asin: string | null } {
  const out = { isbn13: null as string | null, isbn10: null as string | null, asin: null as string | null };
  // one book's ids, but anyone's to write: a bounded piece of it, each pattern bounded too. The piece is only searched,
  // never stored, and what is kept is ASCII — a surrogate pair cut at the end matches nothing
  for (const m of (cell ?? '').slice(0, 2_000).matchAll(/([a-z][a-z0-9_-]{0,30})['"]?\s{0,4}:\s{0,4}['"]?([^,;'"{}\s]{1,40})/gi)) {
    const key = m[1]!.toLowerCase();
    const value = m[2]!;
    if (key === 'isbn') {
      out.isbn13 ??= isbn13Of(value);
      out.isbn10 ??= isbn10Of(value);
    } else if (key === 'asin' || key === 'mobi-asin' || key === 'mobi_asin' || /^amazon(_[a-z.]{2,6})?$/.test(key)) {
      if (/^B0[0-9A-Z]{8}$/i.test(value)) out.asin ??= value.toUpperCase();
      else out.isbn10 ??= isbn10Of(value);
    }
  }
  return out;
}

/** "Le Guin, Ursula K." → "Ursula K. Le Guin": between Calibre's " & " each piece is one person, so one comma turns a name round. */
function calibrePerson(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  const m = /^([^,]+),\s*([^,]+)$/.exec(name);
  if (!m || /^(jr|sr|ii|iii|iv)\.?$/i.test(m[2]!.trim())) return name;
  return `${m[2]!.trim()} ${m[1]!.trim()}`;
}

/** Calibre's authors, joined with " & " (and "|" where it stores a comma inside a name), as our creators: ", " between people. */
const calibreAuthors = (cell: string | undefined): string | null =>
  (cell ?? '')
    .replaceAll('|', ',')
    .split(/ & |;/)
    .map(calibrePerson)
    .filter(Boolean)
    .join(', ') || null;

/**
 * A Calibre date — "2011-06-14T00:00:00+00:00", the day as the file writes it — or null. Calibre's "undefined" date
 * is the year 101, so anything before the year 1000 is none.
 */
function calibreDay(raw: string | undefined): string | null {
  const day = (raw ?? '').trim().slice(0, 10);
  return isIsoDate(day) && day >= '1000' ? day : null;
}

/**
 * Whether a file's ratings are out of ten: Calibre keeps a rating as half-stars, 0–10, and its catalogue writes that
 * number — but some versions and tools write the stars, 0–5. A file can't say which, so the largest rating decides:
 * past 5 it is out of ten; a file whose every rating is 5 or under is read as stars (the other reading would mean
 * nobody in the library rated a book above two and a half). `max` is the whole file's (public/import.js sends it), so
 * every batch reads its ratings the same way.
 */
export const calibreRatingOutOfTen = (max: number | null | undefined): boolean => typeof max === 'number' && max > 5;

function calibreRating(raw: string | undefined, outOfTen: boolean): number | null {
  const n = Number.parseFloat((raw ?? '').trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(10, Math.max(1, Math.round(outOfTen ? n : n * 2)));
}

export type CalibreOptions = {
  owned: boolean; // the import page's choice: e-books the household has (one copy), or catalogued as not owned
  ratingOutOfTen: boolean; // calibreRatingOutOfTen() of the file's largest rating
};

/** Why a row of a file is left out, for the preview to say. */
export type RowLeftOut = 'no_title';

/** The private custom field a Kindle ASIN is kept in (§16 #124): no identifier column of ours takes one. */
export const ASIN_FIELD = 'ASIN';

/**
 * One Calibre row: accepted as an item, or left out with the reason — the one place this importer decides it, so a
 * rule that leaves a row out is added here and nowhere else. Nothing is cut to fit: a row with a value longer than its
 * field takes — a title, the authors or the publisher over 500 characters, the description (`comments`, tidied) or
 * notes over 10,000, a tag, the series' name — is left out whole, `tooLong` naming the field, as importRowProblem()
 * decides it for every other importer (§16 #123).
 *
 * A book, held as an e-book (or audiobook: calibreFormats), owned or not as the import page's choice says. Authors
 * from `authors`, else `author_sort`; ISBNs from `isbn`, then the identifiers; `comments` through the providers'
 * tidying (tidyDescription — HTML out, kept whole); `pubdate`'s day; the first of `languages` as ISO 639-1, an unknown one left
 * to the household's default; `timestamp` as the date added (§16 #90); `series` with `series_index`; `rating` as the
 * importer's, 1–10. Calibre keeps no reading: the row brings no read. Its ASIN, custom columns and any column nobody
 * recognises are `unknown` — private custom fields (§16 #119). Never a path: `formats` is read for kinds, `cover` not at all.
 */
export function acceptCalibreRow(
  row: Record<string, string>,
  opts: CalibreOptions,
): { row: MappedRow } | { left: RowLeftOut } | { tooLong: TooLong } {
  const { r, headers } = keyedRow(row, calibreKey);
  const title = r['title'];
  if (!title) return { left: 'no_title' };

  const ids = calibreIdentifiers(r['identifiers']);
  const isbn13 = isbn13Of(r['isbn'] ?? '') ?? ids.isbn13;
  const isbn10 = isbn10Of(r['isbn'] ?? '') ?? ids.isbn10;
  const seriesName = wholeSeriesName(r['series']); // whole: a name too long leaves the row out, below (§16 #123)
  const language = languageFromProvider((r['languages'] || r['language'] || '').split(/[,;&|]/)[0]?.trim());
  const rest = leftover(r, headers, KNOWN_CALIBRE, NO_FACTS);
  const unknown: UnknownCell[] = [
    ...(ids.asin ? [{ name: ASIN_FIELD, value: ids.asin }] : []),
    // a custom column's field is named without Calibre's mark: "#genre" is the field "genre"
    ...rest.unknown.map((u) => ({ name: u.name.trim().replace(CALIBRE_CUSTOM, ''), value: u.value })),
  ];
  const mapped: MappedRow = {
    series: seriesName ? { name: seriesName, number: parseSeriesNumber(r['series_index']) ?? null } : null,
    item: {
      mediaType: 'book',
      title,
      creators: calibreAuthors(r['authors'] || r['author'] || r['author_sort']),
      isbn13,
      isbn10Upc: isbn10,
      publisher: r['publisher'] || null,
      published: calibreDay(r['pubdate']),
      // the member's file, so kept whole and measured — never fitted as a provider's would be (§16 #123, #124)
      description: tidyDescription(r['comments']),
      length: null,
      status: 'not_started',
      rating: calibreRating(r['rating'], opts.ratingOutOfTen),
      review: null,
      // columns someone added to the file, as every mapper takes them (never details)
      notes: r['notes'] || null,
      location: oneLine(r['location']),
      copies: opts.owned ? 1 : 0,
      beganOn: null,
      completedOn: null,
      ...addedAtOf(calibreDay(r['timestamp']) ?? undefined),
      formats: calibreFormats(r['formats']),
      ...(language ? { language } : {}),
      details: '{}',
    },
    tags: (r['tags'] ?? '').split(',').map((t) => t.trim()).filter(Boolean),
    ...(unknown.length ? { unknown } : {}),
    ...(rest.reserved.length ? { reserved: rest.reserved } : {}),
  };
  // over a field's limit: the row is left out whole and counted by what was too long, never cut (§16 #123)
  const tooLong = importRowProblem(mapped, MAX_SERIES_NAME);
  return tooLong ? { tooLong } : { row: mapped };
}
