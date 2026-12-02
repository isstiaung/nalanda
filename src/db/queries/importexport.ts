// Bulk import and the Goodreads match-and-merge — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { sql } from 'drizzle-orm';
import { oneOpenReadEach, readsFromColumns, reconcileGoodreads, type GoodreadsReading, type PersonRead, type ReadRow } from '../../lib/reads';
import { splitCreators } from '../../lib/creators';
import { FORMATS, MAX_EDITIONS_PER_ITEM, normalizeFormats, type EditionDraft } from '../../lib/formats';
import type { CellQuote, PersonQuote } from '../../lib/quotes';
import type { LinkDraft } from '../../lib/links';
import type { LoanDraft } from '../../lib/loans';
import type { CellPlay, PersonPlay } from '../../lib/plays';
import { stampReviews, type PersonReview, type ReviewDraft } from '../../lib/reviews';
import { MAX_TITLE_PARSED, seriesKey, type SeriesDraft } from '../../lib/series';
import * as s from '../schema';
import type { CustomField, NewItem, Series } from '../schema';
import { db } from './core';
import { asWriter, normalizeTags, tagLinkStatements, type Writer } from './items';
import { pruneSeries, seriesUpsert, withSeries } from './series';
import { borrowInsertStatements, groupLoans, loanInsertStatements, loansRangeStatement } from './loans';
import { type ProgressEntry, readInsertStatements, readsRangeSql, refreshReadState, withReadState } from './reads';
import { quoteInsertStatements } from './quotes';
import { refreshReviewState, reviewInsertStatements, reviewsFromColumns, reviewsRangeSql, reviewWriteStatements, withReviewState } from './reviews';
import { linkInsertStatements, type PersonWant, wantInsertStatements } from './wants';
import { cellPlay, playInsertStatements, playsRangeSql, type PlayRangeRow } from './plays';
import { customFieldsOf, customFieldsStatement } from './custom';
import { CUSTOM_FIELD_LIMIT, planUnknownColumns, type UnknownReport } from '../../lib/custom';
import { assertImportRow, ITEM_TEXT_LIMITS, MAX_TAGS_PER_ITEM } from '../../lib/limits';
import { MAX_SERIES_NAME } from '../../lib/series';

// ---------- want lists and purchase links (ARCH.md §16 #53) ----------

export type ExportCells = {
  customFields: CustomField[]; // the household's fields (§16 #95), read in the same batch: their names key each line's `custom` cell
  tags: Map<number, string[]>;
  progress: Map<number, ProgressEntry[]>;
  reads: Map<number, Array<ReadRow & { reader: string | null }>>;
  reviews: Map<number, Array<ReviewDraft & { by: string | null }>>;
  loans: Map<number, LoanDraft[]>;
  // with a loan limit: the item the loans stopped at, which may be missing some (loansForIdRange's cutAt, §16 #57)
  loanCutAt: number | null;
  borrows: Map<number, LoanDraft[]>; // borrowed from people (§16 #82), as the loans cell carries a loan
  plays: Map<number, CellPlay[]>;
  series: Map<number, Series>; // every series an item in the range belongs to, by id (§16 #52)
  wants: Map<number, Array<{ by: string; at: string }>>; // each want's member by username (§16 #53)
  links: Map<number, LinkDraft[]>;
  editions: Map<number, EditionDraft[]>; // "also held as" (§16 #75)
  quotes: Map<number, CellQuote[]>; // quotes and highlights by username (§16 #77)
};

/**
 * Everything an export page writes beside its items, for every item whose id lies in [fromId, toId] — tags, the reading
 * log, reads and reviews with their people, loans (§16 #57), plays (§16 #54), series (§16 #52), wants and purchase
 * links (§16 #53) — in ONE D1 call, a batch of nine statements, where it took eight calls before want lists and would
 * have taken nine with them. A page is then two calls with its items (three for an item with more loans than a page
 * carries, which goes out alone), so the streamed export stays well inside the 50-call design budget (§16 #37). Each
 * statement is the one its single-purpose twin runs — loans with the same `limit`, so a page ends where it did —
 * rows from other shelves skipped in SQL for a scoped export, ordered as they order them; a test holds the two paths
 * to the same answer. Series are those of the items in the range: the page is exactly the items of its scope in it.
 */
export async function exportCellsForIdRange(
  d1: D1Database,
  fromId: number,
  toId: number,
  libraryId?: number,
  loanLimit?: number,
): Promise<ExportCells> {
  const scoped = (col: string) => (libraryId ? `AND ${col} IN (SELECT id FROM items WHERE library_id = ?3)` : '');
  const bind = (sql: string) => (libraryId ? d1.prepare(sql).bind(fromId, toId, libraryId) : d1.prepare(sql).bind(fromId, toId));
  const results = await d1.batch([
    bind(
      `SELECT it.item_id AS itemId, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id
       WHERE it.item_id BETWEEN ?1 AND ?2 ${scoped('it.item_id')}`,
    ),
    bind(
      `SELECT item_id AS itemId, id, page, at, added_by AS addedBy, read_id AS readId FROM reading_progress
       WHERE item_id BETWEEN ?1 AND ?2 ${scoped('item_id')} ORDER BY at, id`,
    ),
    bind(readsRangeSql(scoped('r.item_id'))),
    bind(reviewsRangeSql(scoped('v.item_id'))),
    loansRangeStatement(d1, fromId, toId, libraryId, loanLimit),
    bind(playsRangeSql(scoped('p.item_id'))),
    bind(
      `SELECT s.id, s.name, s.key, s.total, s.created_at AS createdAt FROM series s
       WHERE s.id IN (SELECT series_id FROM items WHERE id BETWEEN ?1 AND ?2 ${libraryId ? 'AND library_id = ?3' : ''})`,
    ),
    bind(
      `SELECT w.item_id AS itemId, u.username AS by, w.created_at AS at FROM wants w JOIN users u ON u.id = w.user_id
       WHERE w.item_id BETWEEN ?1 AND ?2 ${scoped('w.item_id')} ORDER BY w.item_id, w.created_at, u.id`,
    ),
    bind(`SELECT item_id AS itemId, label, url FROM purchase_links WHERE item_id BETWEEN ?1 AND ?2 ${scoped('item_id')} ORDER BY item_id, id`),
    bind(`SELECT item_id AS itemId, format, isbn, publisher, year FROM editions WHERE item_id BETWEEN ?1 AND ?2 ${scoped('item_id')} ORDER BY item_id, id`),
    bind(
      `SELECT q.item_id AS itemId, u.username AS by, q.text, q.page, q.note, q.shared, q.at, q.source FROM quotes q LEFT JOIN users u ON u.id = q.user_id
       WHERE q.item_id BETWEEN ?1 AND ?2 ${scoped('q.item_id')} ORDER BY q.item_id, q.at, q.id`,
    ),
    bind(
      `SELECT item_id AS itemId, lender AS borrower, borrowed_on AS loanedOn, due_on AS dueOn, returned_on AS returnedOn, contact, note
       FROM borrows WHERE item_id BETWEEN ?1 AND ?2 ${scoped('item_id')} ORDER BY item_id, id`,
    ),
    customFieldsStatement(d1),
  ]);
  const rowsOf = <T,>(i: number) => (results[i]?.results ?? []) as Array<T & { itemId: number }>;
  const group = <T, U>(rows: Array<T & { itemId: number }>, pick: (r: T & { itemId: number }) => U) => {
    const out = new Map<number, U[]>();
    for (const r of rows) out.set(r.itemId, [...(out.get(r.itemId) ?? []), pick(r)]);
    return out;
  };
  const loans = groupLoans(rowsOf<LoanDraft>(4), loanLimit);
  return {
    tags: group(rowsOf<{ name: string }>(0), (r) => r.name),
    progress: group(rowsOf<ProgressEntry>(1), (r) => ({ id: r.id, page: r.page, at: r.at, addedBy: r.addedBy, readId: r.readId })),
    reads: group(rowsOf<ReadRow & { reader: string | null }>(2), (r) => ({ id: r.id, status: r.status, beganOn: r.beganOn, endedOn: r.endedOn, reader: r.reader })),
    reviews: group(rowsOf<ReviewDraft & { by: string | null }>(3), ({ itemId: _i, ...review }) => review),
    loans: loans.loans,
    loanCutAt: loans.cutAt,
    plays: group(rowsOf<PlayRangeRow>(5), cellPlay),
    series: new Map(((results[6]?.results ?? []) as Series[]).map((r) => [r.id, r])),
    wants: group(rowsOf<{ by: string; at: string }>(7), (r) => ({ by: r.by, at: r.at })),
    links: group(rowsOf<LinkDraft>(8), (r) => ({ label: r.label, url: r.url })),
    editions: group(rowsOf<EditionDraft>(9), (r) => ({ format: r.format, isbn: r.isbn, publisher: r.publisher, year: r.year })),
    quotes: group(rowsOf<{ by: string | null; text: string; page: string | null; note: string | null; shared: number; at: string; source: string | null }>(10), (r) => ({
      by: r.by,
      text: r.text,
      page: r.page,
      note: r.note,
      shared: !!r.shared,
      at: r.at,
      source: r.source,
    })),
    borrows: group(rowsOf<LoanDraft>(11), (r) => ({ borrower: r.borrower, loanedOn: r.loanedOn, dueOn: r.dueOn, returnedOn: r.returnedOn, contact: r.contact, note: r.note })),
    customFields: customFieldsOf(results[12]),
  };
}

// ---------- bulk import ----------

/**
 * An import's writes, between the statements that set and clear the marker the activity triggers look for
 * (migration 0021): an imported read is dated by its completed_on, or left out of the feed, rather than reaching
 * connections as today's news. One batch, so the marker can't outlast the import or miss a row of it.
 */
export function asImport(d1: D1Database, writes: D1PreparedStatement[]): D1PreparedStatement[] {
  return [
    d1.prepare('INSERT INTO import_in_progress (id) VALUES (1) ON CONFLICT DO NOTHING'),
    ...writes,
    d1.prepare('DELETE FROM import_in_progress'),
  ];
}

/**
 * A row as the importers hand it over. `reads` are its reads when the file says (a Nalanda export's `reads`
 * column, a Goodreads row); otherwise they come from its status and dates, as a libib row's do. `reviews` likewise
 * (a Nalanda export's `reviews` column); otherwise its rating and review are one review. Whatever doesn't name its
 * person is the importer's — the row's added_by (§16 #43). `loans` are a Nalanda export's, every one restored onto
 * the item the row makes (§16 #57).
 */
export type ImportRow = {
  item: NewItem;
  tags: string[];
  reads?: PersonRead[];
  reviews?: PersonReview[];
  loans?: LoanDraft[];
  // borrowed from someone not on Nalanda (§16 #82): a Nalanda export's `borrowed` cell, or the trash's
  borrows?: LoanDraft[];
  // a Nalanda export's `plays` (§16 #54); any other file brings none
  plays?: PersonPlay[];
  goodreads?: GoodreadsReading;
  series?: SeriesDraft | null; // its series, and the series' total when the file gives one (§16 #52)
  // a trash restore's (§16 #74): the series' own total stays over the snapshot's, which may be older than a correction
  keepSeriesTotal?: boolean;
  // a Nalanda export's want lists and purchase links (§16 #53), each want already resolved to a member here
  wants?: PersonWant[];
  links?: LinkDraft[];
  // the pages recorded, each with the read it belonged to — only a restore from the trash brings these (§16 #74)
  progress?: ProgressDraft[];
  // "also held as" (§16 #75): a Nalanda export's, or the trash's
  editions?: EditionDraft[];
  // quotes and highlights (§16 #77), each already resolved to a member here, nobody (null) or the importer
  quotes?: PersonQuote[];
  // columns no mapper knew (§16 #119), as the file named them: withUnknownColumns turns them into custom values
  unknown?: Array<{ name: string; value: string }>;
  reserved?: string[];
  // values for custom fields the same batch makes, by the field's name: its id is only known once it exists, so the
  // item's insert looks it up (customValuesSql)
  customFresh?: Record<string, string>;
};

/**
 * The household's fields an import's unrecognised columns need (§16 #119), made in the import's own batch, before
 * its items: text, private (`on_shares` 0), after the fields already here, in the file's order. ONE statement however
 * many names — an import's D1 calls don't grow with its columns. The cap and the name's uniqueness, case aside, are
 * checked here as createCustomField checks them, so an admin adding a field at the same moment can't make an
 * eleventh or two of one name: the SELECT is read whole before a row goes in, so `count(*)` is the fields there were.
 */
function customFieldCreateStatement(d1: D1Database, names: string[]): D1PreparedStatement {
  return d1
    .prepare(
      `INSERT INTO custom_fields (name, kind, on_shares, position)
       SELECT j.value, 'text', 0, coalesce((SELECT max(position) FROM custom_fields), 0) + 1 + j.key
       FROM json_each(?1) AS j
       WHERE (SELECT count(*) FROM custom_fields) + j.key < ${CUSTOM_FIELD_LIMIT}
         AND NOT EXISTS (SELECT 1 FROM custom_fields WHERE lower(name) = lower(j.value))
       ORDER BY j.key`,
    )
    .bind(JSON.stringify(names));
}

/**
 * An inserted item's `custom` when some of its values are for fields its own batch makes: the values already keyed
 * by id, patched with the fresh ones, each under the id its name has by then. A name with no field after all — the
 * cap was reached by someone else in the meantime — brings nothing, rather than a key no field owns.
 */
const customValuesSql = (known: string, fresh: Record<string, string>) =>
  sql`json_patch(${known}, (SELECT coalesce(json_group_object(CAST(f.id AS TEXT), j.value), '{}') FROM json_each(${JSON.stringify(fresh)}) AS j JOIN custom_fields AS f ON lower(f.name) = lower(j.key)))`;

/**
 * A batch of rows with their unrecognised columns turned into custom values (ARCH.md §16 #119): `rows` to hand to
 * importItems, `lead` — the one statement that makes the fields they need, to go at the head of the same batch — and
 * the report of what became of each column. Nothing is read or written here; `fields` are the household's, read by
 * the caller, and `mayCreate` is whether the importer may make one (an admin).
 */
export function withUnknownColumns(
  d1: D1Database,
  rows: ImportRow[],
  fields: CustomField[],
  mayCreate: boolean,
): { rows: ImportRow[]; lead: D1PreparedStatement[]; report: UnknownReport } {
  const plan = planUnknownColumns(rows.map((r) => ({ unknown: r.unknown, reserved: r.reserved, custom: r.item.custom })), fields, mayCreate);
  return {
    rows: rows.map((r, i) => {
      const { custom, fresh } = plan.rows[i]!;
      const hasFresh = Object.keys(fresh).length > 0;
      if (!r.unknown?.length && !hasFresh) return r;
      return { ...r, item: { ...r.item, custom }, ...(hasFresh ? { customFresh: fresh } : {}) };
    }),
    lead: plan.create.length ? [customFieldCreateStatement(d1, plan.create)] : [],
    report: plan.report,
  };
}

/** Inserts an item's editions — its id, or 'newest' for one inserted earlier in the batch — at most MAX_EDITIONS_PER_ITEM. */
export function editionInsertStatements(d1: D1Database, item: number | 'newest', editions: EditionDraft[]): D1PreparedStatement[] {
  if (!editions.length) return [];
  const itemRef = item === 'newest' ? '(SELECT max(id) FROM items)' : '?2';
  const json = JSON.stringify(editions.slice(0, MAX_EDITIONS_PER_ITEM));
  const stmt = d1.prepare(
    `INSERT INTO editions (item_id, format, isbn, publisher, year)
     SELECT ${itemRef}, json_extract(value, '$.format'), json_extract(value, '$.isbn'), json_extract(value, '$.publisher'), json_extract(value, '$.year')
     FROM json_each(?1) ORDER BY key`,
  );
  return [item === 'newest' ? stmt.bind(json) : stmt.bind(json, item)];
}

/** An item's "also held as" lines, in the order they were entered. */
export async function editionsOf(d1: D1Database, itemId: number): Promise<EditionDraft[]> {
  return (
    await d1.prepare('SELECT format, isbn, publisher, year FROM editions WHERE item_id = ?1 ORDER BY id').bind(itemId).all<EditionDraft>()
  ).results;
}

/** A page recorded, as the trash keeps it: its read named by what it was, since ids are new on restore. */
export type ProgressDraft = { page: number; at: string; addedBy: number | null; read: PersonRead | null };

/**
 * Pages recorded, for an item inserted earlier in the batch, each pointed at its read — found again by its reader,
 * status and dates among the reads inserted just before (readInsertStatements), or at no read when it had none.
 */
function progressInsertStatements(d1: D1Database, progress: ProgressDraft[]): D1PreparedStatement[] {
  if (!progress.length) return [];
  const json = JSON.stringify(progress.slice(0, MAX_PROGRESS_ROWS));
  return [
    d1
      .prepare(
        `INSERT INTO reading_progress (item_id, page, at, added_by, read_id)
         SELECT (SELECT max(id) FROM items), json_extract(value, '$.page'), json_extract(value, '$.at'), json_extract(value, '$.addedBy'),
           (SELECT r.id FROM reads r WHERE r.item_id = (SELECT max(id) FROM items)
              AND json_type(value, '$.read') = 'object'
              AND r.reader_id IS json_extract(value, '$.read.readerId') AND r.status = json_extract(value, '$.read.status')
              AND r.began_on IS json_extract(value, '$.read.beganOn') AND r.ended_on IS json_extract(value, '$.read.endedOn')
            ORDER BY r.id LIMIT 1)
         FROM json_each(?1) ORDER BY key`,
      )
      .bind(json),
  ];
}

const MAX_PROGRESS_ROWS = 5_000;

/**
 * Batched insert used by /api/import. One network round trip per batch of rows: each item goes in with the
 * reading state its reads decide and the rating and review its reviews decide, so the insert trigger dates it
 * right, then its tags, its reads and reviews, then the refreshes that fill in what only they know, then its loans
 * and its plays, which nothing on the item depends on (§16 #54). Loans go only onto the item their row makes, never
 * onto one already here. One batch, the tags inside it (§16 #39): linked after it, as they once were, a failure
 * there left the items committed without them — and a restore's trash row gone. The ids the rows were given, in
 * their order, from the batch's own results. `lead` goes before every item — the custom fields its rows' unrecognised
 * columns need (withUnknownColumns, §16 #119) — and `extra` after them all.
 *
 * Every row is held to the fields' length limits (§16 #123) — the last guard behind the import route's own check,
 * which leaves such a row out and says so — unless `stored` says the rows are this database's own, coming back: a
 * restore from the trash brings an item back as it was, whatever its lengths were before there were limits.
 */
export async function importItems(
  d1: D1Database,
  rows: ImportRow[],
  extra: D1PreparedStatement[] = [],
  lead: D1PreparedStatement[] = [],
  opts: { stored?: boolean } = {},
): Promise<number[]> {
  if (!rows.length) return [];
  if (!opts.stored) for (const r of rows) assertImportRow(r, MAX_SERIES_NAME);
  const writes: D1PreparedStatement[] = [...lead];
  const itemAt: number[] = []; // each row's item insert, as an index into the batch's results
  for (const r of rows) {
    const person = r.item.addedBy ?? null;
    const reads = oneOpenReadEach(r.reads ?? readsFromColumns(r.item.status ?? 'not_started', r.item.beganOn, r.item.completedOn), person).reads;
    const reviews = stampReviews(r.reviews ?? reviewsFromColumns(r.item));
    // A row dated by its file (§16 #90) keeps the time of its insert in created_at, so its stamp to connections is
    // still the second it was made here: ids are reused, and two books added over there on one day are the common case.
    // A row that brings its own time — a trash restore, giving the book back the stamp it had — keeps that.
    const withState = withSeries(withReviewState(withReadState(r.item, reads), reviews), r.series);
    const values = r.customFresh ? { ...withState, custom: customValuesSql(r.item.custom ?? '{}', r.customFresh) } : withState;
    const q = db(d1)
      .insert(s.items)
      .values(r.item.addedAt && r.item.createdAt == null ? { ...values, createdAt: sql`(datetime('now'))` } : values)
      .returning({ id: s.items.id })
      .toSQL();
    writes.push(...seriesUpsert(d1, r.series, r.keepSeriesTotal ? 'series' : 'draft'));
    itemAt.push(writes.length + 1); // +1: the marker leads the batch
    writes.push(
      d1.prepare(q.sql).bind(...q.params),
      ...tagLinkStatements(d1, 'newest', r.tags),
      ...readInsertStatements(d1, 'newest', reads, person),
      refreshReadState(d1, 'newest'),
      ...reviewInsertStatements(d1, 'newest', reviews, person),
      refreshReviewState(d1, 'newest'),
      ...loanInsertStatements(d1, r.loans ?? []),
      ...borrowInsertStatements(d1, r.borrows ?? []),
      ...playInsertStatements(d1, r.plays ?? [], person),
      ...wantInsertStatements(d1, 'newest', r.wants ?? []),
      ...linkInsertStatements(d1, 'newest', r.links ?? []),
      ...progressInsertStatements(d1, r.progress ?? []),
      ...editionInsertStatements(d1, 'newest', r.editions ?? []),
      ...quoteInsertStatements(d1, 'newest', r.quotes ?? [], person),
    );
  }
  const results = await d1.batch(asImport(d1, [...writes, ...extra]));
  return rows.map((_, i) => (results[itemAt[i]!]?.results[0] as { id: number }).id);
}

// ---------- Goodreads match-and-merge import ----------

/**
 * A title's stem for matching: lower-cased, a parenthesised series suffix and a subtitle after ":" dropped — series
 * suffixes and subtitles differ between sources — and every run of anything but letters and digits, in any script,
 * one space. Empty when nothing is left, and an empty stem matches nothing (TitleIndex): the ASCII-only rule before
 * reduced every Tamil, Cyrillic or CJK title to "", so two books by one author met on the surname alone (§16 #14).
 */
const normTitle = (t: string) =>
  t
    // no real title is this long, and the bracket pattern below reads to the end from every "(" that nothing closes:
    // a stored title of twenty thousand of them cost every import, Kindle file and "Add all" after it its CPU
    .slice(0, MAX_TITLE_PARSED)
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .split(':')[0]!
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * The first author's name as lower-cased tokens, full stops as spaces ("N.K. Jemisin" ≈ "N. K. Jemisin"), a name
 * written "Le Guin, Ursula K." turned round first (splitCreators) so it meets "Ursula K. Le Guin".
 */
const authorTokens = (creators: string | null): string[] =>
  (splitCreators(creators)[0] ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);

/** First author's surname: the last token of the name. */
const surname = (creators: string | null) => authorTokens(creators).at(-1) ?? '';

/**
 * The whole first-author name, its tokens sorted, initials left out: the same person however the name is ordered,
 * spaced or initialled — "Ursula Le Guin", "Ursula K. Le Guin" and "Le Guin, Ursula K." agree, "Brian Herbert" and
 * "Frank Herbert" don't. A name that is only initials keeps them all, so it still has something to agree on.
 */
const authorKey = (creators: string | null) => {
  const tokens = authorTokens(creators);
  const named = tokens.filter((t) => t.length > 1);
  return [...(named.length ? named : tokens)].sort().join(' ');
};

/** The stem and surname a row and a book meet on. Exported for tests; matching itself goes through TitleIndex. */
export const titleKey = (title: string, creators: string | null) => `${normTitle(title)}|${surname(creators)}`;

/**
 * Books by title and author, for everything that matches a row to a book already here without an ISBN: the
 * Goodreads, StoryGraph and LibraryThing imports (§16 #14, #87), the Kindle import (§16 #77) and Discover. A row meets
 * a book when the stems and the first author's surname agree — "The Dispossessed: An Ambiguous Utopia" meets "The
 * Dispossessed", a series suffix is ignored — and, when both name an author, the whole name agrees too (authorKey:
 * initials aside, written either way round): Brian Herbert's "Dune: House Atreides" never meets Frank Herbert's
 * "Dune". A title whose
 * stem is empty meets nothing. Among several books on one key the one added last is found, as before.
 */
export class TitleIndex<T = number> {
  private readonly byKey = new Map<string, Array<{ author: string; value: T }>>();

  add(title: string, creators: string | null, value: T): void {
    if (!normTitle(title)) return;
    const key = titleKey(title, creators);
    const list = this.byKey.get(key) ?? [];
    list.unshift({ author: authorKey(creators), value });
    this.byKey.set(key, list);
  }

  find(title: string, creators: string | null): T | undefined {
    if (!normTitle(title)) return undefined;
    const author = authorKey(creators);
    return this.byKey.get(titleKey(title, creators))?.find((c) => c.author === author)?.value;
  }
}

/**
 * `dated`: the matched books whose date added the file would change — and did, when the caller asked for dates.
 * `unknown`: what became of the unrecognised columns of the rows that were **added** (§16 #119), when the caller
 * passed the household's fields — a row merged onto a book already here brings its reading and nothing else, as ever.
 */
export type MergeImportResult = { inserted: number; merged: number; reads: number; dated: number; unknown?: UnknownReport; notesFull?: number; tagsFull?: number };

/** What a row says about reading, for one that came without a Goodreads reading (a test, or an older caller). */
const readingOf = (item: NewItem): GoodreadsReading => ({
  shelf: item.status ?? 'not_started',
  dateRead: item.completedOn ?? null,
  dateStarted: item.beganOn ?? null,
  readCount: null,
});

/**
 * What a row says about reading, as the readings a merge reconciles one after another: every finished read the row
 * dates beyond the one its summary names — StoryGraph's earlier "Dates Read" ranges (§16 #87) — oldest first, then
 * the summary itself. So a merge keeps every dated read an insert would, and a re-import still adds nothing: each
 * finish is checked for before it is added (reconcileGoodreads). A Goodreads or LibraryThing row dates at most the one
 * read its summary names, so it reconciles once, as before.
 */
const readingsOf = (r: ImportRow): GoodreadsReading[] => {
  const main = r.goodreads ?? readingOf(r.item);
  const earlier = (r.reads ?? [])
    .filter((x) => x.status === 'completed' && x.endedOn !== null && x.endedOn !== main.dateRead)
    .map((x): GoodreadsReading => ({ shelf: 'completed', dateRead: x.endedOn, dateStarted: x.beganOn, readCount: null }));
  return [...earlier, main];
};

/**
 * Rows matching an existing item (by ISBN-13, then ISBN-10, then normalized
 * title + first-author surname) merge their reading data onto it — Goodreads wins
 * for rating, review and notes (ARCH.md §16 #14) but never blanks a field it has no
 * value for, and never touches copies or bibliographic metadata. Its reading state
 * arrives as reads, which it adds and never removes (reconcileGoodreads, §16 #41):
 * a to-read shelf over there doesn't undo a read recorded here. Unmatched rows insert
 * as new items (typically copies = 0 reading-log entries). Re-runs are safe: rows
 * inserted last time match by ISBN or title on the next run and merge instead of
 * duplicating, and every reads rule checks for its own result first. `reads` counts
 * the reads the run adds or dates.
 *
 * A Goodreads file is one person's (§16 #43): the importer's, every row's added_by. Its reads are reconciled with
 * theirs alone, and its rating and review are theirs — someone else's reads and reviews of the same book are
 * never touched. Private notes stay the item's own, as before.
 *
 * A row's `addedAt` is when the book joined the collection over there (§16 #90): a new book is dated by it, and a
 * matched one only with `dates` — the import page's box — since it moves the book on every newest-first shelf. That
 * write keeps the row's own time in `created_at` (the stamp connections hold is taken from it) and never moves
 * `updated_at`: nothing a connection sees has changed. `dated` counts the matches whose date differs from the file's,
 * whether or not they were written, so a dry run can say what the box would do.
 */
export async function mergeImportItems(
  d1: D1Database,
  rows: ImportRow[],
  dryRun = false,
  who?: Writer,
  dates = false,
  custom?: { fields: CustomField[]; mayCreate: boolean },
): Promise<MergeImportResult> {
  if (!rows.length) return { inserted: 0, merged: 0, reads: 0, dated: 0 };
  // the last guard (§16 #123), for the rows merged as for the ones added: the route leaves an over-long row out first
  for (const r of rows) assertImportRow(r, MAX_SERIES_NAME);
  const dbi = db(d1);
  const person = rows[0]!.item.addedBy ?? null;

  // Household scale: load every item's match keys once per batch — simpler and cheaper
  // than chunked IN() lookups under D1's bound-parameter limit.
  const existing = await dbi
    .select({
      id: s.items.id,
      isbn13: s.items.isbn13,
      isbn10Upc: s.items.isbn10Upc,
      title: s.items.title,
      creators: s.items.creators,
      addedAt: s.items.addedAt,
    })
    .from(s.items);
  const byIsbn13 = new Map<string, number>();
  const byIsbn10 = new Map<string, number>();
  const byTitle = new TitleIndex();
  const addedHere = new Map<number, string>();
  for (const e of existing) {
    if (e.isbn13) byIsbn13.set(e.isbn13, e.id);
    if (e.isbn10Upc) byIsbn10.set(e.isbn10Upc.toUpperCase(), e.id);
    byTitle.add(e.title, e.creators, e.id);
    addedHere.set(e.id, e.addedAt);
  }

  const inserts: ImportRow[] = [];
  const merges: Array<{ id: number; set: Partial<NewItem>; tags: string[]; readings: GoodreadsReading[] }> = [];
  const redate = new Map<number, string>(); // matched books the file dates differently; a later row for the same book wins
  for (const r of rows) {
    const id =
      (r.item.isbn13 ? byIsbn13.get(r.item.isbn13) : undefined) ??
      (r.item.isbn10Upc ? byIsbn10.get(r.item.isbn10Upc.toUpperCase()) : undefined) ??
      byTitle.find(r.item.title, r.item.creators ?? null);
    if (!id) {
      inserts.push(r);
      continue;
    }
    if (r.item.addedAt && addedHere.get(id) !== r.item.addedAt) redate.set(id, r.item.addedAt);
    else if (r.item.addedAt) redate.delete(id);
    const set: Partial<NewItem> = {};
    if (r.item.rating != null) set.rating = r.item.rating;
    if (r.item.review) set.review = r.item.review;
    if (r.item.notes) set.notes = r.item.notes;
    merges.push({ id, set, tags: r.tags, readings: readingsOf(r) });
  }

  // the importer's reads already here for the books that matched: one query, the ids as one JSON parameter — and, in
  // the same call, which matched books' notes have no room for the file's (§16 #123): the household's notes are kept
  // and the file's added after them (§16 #87), and a note that would take them past what notes hold is left out and
  // counted, never cut and never the reason a row's reading isn't merged. A note already there is no addition.
  const readsHere = new Map<number, ReadRow[]>();
  let notesFull = 0;
  const tagsFull = new Set<number>();
  if (merges.length) {
    const noted = merges.map((m, i) => ({ i, id: m.id, notes: m.set.notes })).filter((m) => m.notes);
    const tagged = [...new Set(merges.filter((m) => m.tags.length).map((m) => m.id))];
    const [found, full, tagsNow] = await d1.batch([
      d1
        .prepare(
          `SELECT item_id AS itemId, id, status, began_on AS beganOn, ended_on AS endedOn FROM reads
           WHERE item_id IN (SELECT value FROM json_each(?1)) AND reader_id IS ?2 ORDER BY id`,
        )
        .bind(JSON.stringify([...new Set(merges.map((m) => m.id))]), person),
      d1
        .prepare(
          `SELECT json_extract(j.value, '$.i') AS i FROM json_each(?1) AS j JOIN items ON items.id = json_extract(j.value, '$.id')
           WHERE items.notes IS NOT NULL AND items.notes <> '' AND instr(items.notes, json_extract(j.value, '$.notes')) = 0
             AND length(items.notes) + 2 + length(json_extract(j.value, '$.notes')) > ?2`,
        )
        .bind(JSON.stringify(noted), ITEM_TEXT_LIMITS.notes),
      // and, in the same call, the tags of the books the file would tag: a merge adds them only up to what the item
      // form takes (tagsWithRoom), so it never leaves a book its form can't save
      d1
        .prepare('SELECT it.item_id AS itemId, t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id IN (SELECT value FROM json_each(?1))')
        .bind(JSON.stringify(tagged)),
    ]);
    for (const { itemId, ...read } of (found?.results ?? []) as Array<ReadRow & { itemId: number }>) readsHere.set(itemId, [...(readsHere.get(itemId) ?? []), read]);
    for (const { i } of (full?.results ?? []) as Array<{ i: number }>) {
      delete merges[i]!.set.notes;
      notesFull++;
    }
    const tagsHere = new Map<number, Set<string>>();
    for (const { itemId, name } of (tagsNow?.results ?? []) as Array<{ itemId: number; name: string }>) {
      (tagsHere.get(itemId) ?? tagsHere.set(itemId, new Set()).get(itemId)!).add(name);
    }
    // row by row, so two rows for one book share its room
    for (const m of merges) {
      if (!m.tags.length) continue;
      const have = tagsHere.get(m.id) ?? tagsHere.set(m.id, new Set()).get(m.id)!;
      const { fresh, full: noRoom } = tagsWithRoom(have, m.tags);
      if (noRoom) tagsFull.add(m.id);
      for (const t of fresh) have.add(t);
      m.tags = fresh;
    }
  }
  // Reconciled row by row against a working copy, so a second row for the same book (two editions matching one
  // item) sees what the first added — and may date a read the first made, which is still only a planned insert.
  // Statements are built once every row is in: new reads as inserts, changed ones as updates.
  type Working = ReadRow & { fresh: boolean; changed: boolean };
  const work = new Map<number, Working[]>();
  let standIn = 0; // ids for reads this run will insert; negative, so they never meet a real one
  for (const m of merges) {
    const list = work.get(m.id) ?? (readsHere.get(m.id) ?? []).map((r) => ({ ...r, fresh: false, changed: false }));
    for (const reading of m.readings) {
      for (const op of reconcileGoodreads(list, reading)) {
        if (op.op === 'insert') list.push({ ...op.read, id: --standIn, fresh: true, changed: true });
        else Object.assign(list.find((r) => r.id === op.id)!, op.read, { changed: true });
      }
    }
    work.set(m.id, list);
  }
  const writes: D1PreparedStatement[] = [];
  let readChanges = 0;
  for (const [itemId, list] of work) {
    const fresh = list.filter((r) => r.fresh).map(({ status, beganOn, endedOn }) => ({ status, beganOn, endedOn }));
    writes.push(...readInsertStatements(d1, itemId, fresh, person));
    for (const r of list.filter((x) => !x.fresh && x.changed)) {
      writes.push(
        d1.prepare('UPDATE reads SET status = ?2, began_on = ?3, ended_on = ?4 WHERE id = ?1').bind(r.id, r.status, r.beganOn, r.endedOn),
      );
    }
    readChanges += list.filter((r) => r.changed).length;
  }
  for (const r of inserts) readChanges += (r.reads ?? readsFromColumns(r.item.status ?? 'not_started', r.item.beganOn, r.item.completedOn)).length;

  if (!dryRun) {
    if (merges.length) {
      const ids = [...new Set(merges.map((m) => m.id))];
      // A re-import that changes nothing leaves updated_at alone — connections see it. Only books whose reads
      // changed are touched by the refresh, a note is written only when it differs, and the importer's rating and
      // review only when they differ — the item then moves only if the household's summary of them did.
      const touched = ids.filter((id) => work.get(id)?.some((r) => r.changed));
      const untouched = ids.filter((id) => !touched.includes(id));
      // the household's notes are kept, and the file's added (§16 #87): empty takes them; ones already holding the text
      // stay as they are — a re-import changes nothing, and an unchanged row isn't re-dated — else a blank line and the text
      const notes = merges
        .filter((m) => m.set.notes)
        .map((m) =>
          d1
            .prepare(
              `UPDATE items SET notes = CASE WHEN notes IS NULL OR notes = '' THEN ?2 ELSE notes || char(10) || char(10) || ?2 END,
                 updated_at = datetime('now')
               WHERE id = ?1 AND (notes IS NULL OR instr(notes, ?2) = 0)
                 AND (notes IS NULL OR notes = '' OR length(notes) + 2 + length(?2) <= ?3)`,
            )
            // the room is checked again as it is written: two rows of one batch for one book each add a note
            .bind(m.id, m.set.notes, ITEM_TEXT_LIMITS.notes),
        );
      const reviews = merges
        .filter((m) => m.set.rating != null || m.set.review)
        .flatMap((m) => reviewWriteStatements(d1, m.id, person, { rating: m.set.rating ?? null, review: m.set.review ?? null }, 'merge'));
      const refreshes = [
        ...(touched.length ? [refreshReadState(d1, touched, { touch: true })] : []),
        ...(untouched.length ? [refreshReadState(d1, untouched)] : []),
      ];
      // the file's dates, when asked (§16 #90): one statement over the pairs as JSON. The SET sees the row as it was,
      // so created_at takes the added_at being replaced — only the first time; a book re-dated again keeps it.
      const redates = dates && redate.size
        ? [
            d1
              .prepare(
                `UPDATE items SET created_at = coalesce(created_at, added_at), added_at = j.at
                 FROM (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.at') AS at FROM json_each(?1)) AS j
                 WHERE items.id = j.id AND items.added_at <> j.at`,
              )
              .bind(JSON.stringify([...redate].map(([id, at]) => ({ id, at })))),
          ]
        : [];
      // the file's tags onto the books it matched, additive, in the same batch (§16 #39)
      const tags = merges.flatMap((m) => tagLinkStatements(d1, m.id, m.tags));
      // reads and their refresh first, so a rating merged in the same batch is dated by the finish it arrived with
      await d1.batch(asImport(d1, asWriter(d1, who, [...writes, ...refreshes, ...reviews, ...notes, ...redates, refreshReviewState(d1, ids), ...tags])));
    }
  }
  // the new books' unrecognised columns (§16 #119): fields made, if any, at the head of the inserts' own batch
  const planned = custom ? withUnknownColumns(d1, inserts, custom.fields, custom.mayCreate) : null;
  if (!dryRun) await importItems(d1, planned?.rows ?? inserts, [], planned?.lead ?? []);
  return { inserted: inserts.length, merged: merges.length, reads: readChanges, dated: redate.size, ...(notesFull ? { notesFull } : {}), ...(tagsFull.size ? { tagsFull: tagsFull.size } : {}), ...(planned ? { unknown: planned.report } : {}) };
}

/**
 * The file's tags a merged book takes: those it lacks, in the file's order, while it holds fewer than the
 * MAX_TAGS_PER_ITEM the item form takes — a merge never leaves a book its own form can't save (§16 #123). `full` when
 * some were left out for it.
 */
function tagsWithRoom(have: ReadonlySet<string>, theirs: string[]): { fresh: string[]; full: boolean } {
  const fresh = normalizeTags(theirs).filter((t) => !have.has(t));
  const room = Math.max(0, MAX_TAGS_PER_ITEM - have.size);
  return { fresh: fresh.slice(0, room), full: fresh.length > room };
}

// ---------- Calibre match-and-add import (ARCH.md §16 #124) ----------

/**
 * A later row of the same batch for a book the batch adds, folded into that book's planned insert by the rules a book
 * already here gains by (mergeCalibreItems): its forms joined; its ISBN when the book has none, else another edition's
 * as "also held as"; its series when the book is in none; its tags, up to what an item holds; its rating when the book has none. Nothing the
 * first row gave is replaced, and nothing else of the later row is taken. Says what was gained, as counts.
 */
function foldCalibreRow(into: ImportRow, row: ImportRow, person: number | null): { gains: CalibreAdded; tagsFull: boolean } {
  const gains: CalibreAdded = { formats: 0, isbns: 0, editions: 0, series: 0, tags: 0, ratings: 0 };
  const { item } = row;
  const theirs = (item.formats ?? '').split(',').filter(Boolean);
  const formats = normalizeFormats('book', [...(into.item.formats ?? '').split(','), ...theirs]);
  if (formats !== (into.item.formats ?? '')) {
    into.item.formats = formats;
    gains.formats++;
  }
  const isbn13 = item.isbn13 ?? null;
  const isbn10 = item.isbn10Upc?.toUpperCase() ?? null;
  const mine = [into.item.isbn13 || null, into.item.isbn10Upc?.toUpperCase() || null];
  if ((isbn13 || isbn10) && !mine[0] && !mine[1]) {
    into.item.isbn13 = isbn13;
    into.item.isbn10Upc = isbn10;
    gains.isbns++;
  } else if (![isbn13, isbn10].some((code) => code && mine.some((m) => m && sameIsbn(code, m)))) {
    const other = isbn13 ?? isbn10;
    const have = into.editions ?? [];
    if (other && !have.some((e) => (e.isbn ?? '').toUpperCase() === other) && have.length < MAX_EDITIONS_PER_ITEM) {
      into.editions = [...have, { format: theirs[0] ?? null, isbn: other, publisher: null, year: null }];
      gains.editions++;
    }
  }
  if (row.series && !into.series) {
    into.series = row.series;
    gains.series++;
  }
  const tags = normalizeTags(into.tags);
  const { fresh, full } = tagsWithRoom(new Set(tags), row.tags);
  if (fresh.length) {
    into.tags = [...tags, ...fresh];
    gains.tags++;
  }
  if (item.rating != null && person !== null && into.item.rating == null) {
    into.item.rating = item.rating;
    gains.ratings++;
  }
  return { gains, tagsFull: full };
}

/** What a Calibre import gave the books it matched, as counts of books: nothing here is ever taken away or replaced. */
export type CalibreAdded = { formats: number; isbns: number; editions: number; series: number; tags: number; ratings: number };

export type CalibreImportResult = {
  inserted: number;
  merged: number;
  added: CalibreAdded;
  // matched books the file gave nothing new: a second import of the same file counts every book here
  unchanged: number;
  // matched books catalogued as Not owned here while the import said "owned": left as they are, and said
  notOwnedKept: number;
  // matched books the file's tags would take past MAX_TAGS_PER_ITEM: they took what fitted, and it is said
  tagsFull: number;
  unknown?: UnknownReport;
};

const BOOK_FORMATS = JSON.stringify(FORMATS.book.map((f) => f.code));

/** One edition's number either way: an ISBN-10 and the 978 EAN-13 it stands for share their nine core digits. */
const isbnCore = (code: string) => (code.length === 13 && code.startsWith('978') ? code.slice(3, 12) : code.length === 10 ? code.slice(0, 9) : code);
const sameIsbn = (a: string, b: string) => isbnCore(a.toUpperCase()) === isbnCore(b.toUpperCase());

/**
 * A Calibre catalogue's rows (§16 #124), matched to the **books** already here as a Goodreads row is — ISBN-13, then
 * ISBN-10, then title and first author (TitleIndex) — and the rest inserted. A match only ever **gains**: the forms
 * the file holds it in (`ebook`, `audiobook`) added to its own; the file's ISBNs when the book has none at all, or,
 * when it has a different one, the file's as an "also held as" edition (§16 #75), so a scan of either finds it; its
 * series when it is in none; the file's tags; and the importer's rating when they have said nothing of the book.
 * Never its title, creators, description, copies, shelf or date added, and never a rating or series already there —
 * so a second import of the same file changes nothing. Every statement holds its own condition, whatever was read.
 *
 * Three D1 calls at most, as a Goodreads batch: every item's match keys; then, only with a match, the matched books'
 * editions, tags and the importer's reviews in one batch; then every write — the new books (importItems) and the
 * additions to the matched ones — in ONE batch, inside the import marker (§16 #39). `custom` is as mergeImportItems':
 * the unrecognised columns of the rows that are added (§16 #119); a matched book takes none.
 */
export async function mergeCalibreItems(
  d1: D1Database,
  rows: ImportRow[],
  dryRun = false,
  who?: Writer,
  custom?: { fields: CustomField[]; mayCreate: boolean },
): Promise<CalibreImportResult> {
  const added: CalibreAdded = { formats: 0, isbns: 0, editions: 0, series: 0, tags: 0, ratings: 0 };
  // the last guard behind acceptCalibreRow (§16 #123): a row over a limit is never written, matched or new — the
  // matched books' writes (their ISBNs, an edition, a series, tags) take only values a checked row carries
  for (const r of rows) assertImportRow(r, MAX_SERIES_NAME);
  if (!rows.length) return { inserted: 0, merged: 0, added, unchanged: 0, notOwnedKept: 0, tagsFull: 0 };
  const person = rows[0]!.item.addedBy ?? null;
  const existing = await db(d1)
    .select({
      id: s.items.id,
      mediaType: s.items.mediaType,
      isbn13: s.items.isbn13,
      isbn10Upc: s.items.isbn10Upc,
      title: s.items.title,
      creators: s.items.creators,
      formats: s.items.formats,
      seriesId: s.items.seriesId,
      copies: s.items.copies,
    })
    .from(s.items);
  type Here = { id: number; isbn13: string | null; isbn10: string | null; formats: string; inSeries: boolean; copies: number };
  const byId = new Map<number, Here>();
  const byIsbn13 = new Map<string, number>();
  const byIsbn10 = new Map<string, number>();
  const byTitle = new TitleIndex();
  for (const e of existing) {
    if (e.mediaType !== 'book') continue; // an e-book is a book: never a record or a film of the same name
    byId.set(e.id, { id: e.id, isbn13: e.isbn13 || null, isbn10: e.isbn10Upc?.toUpperCase() || null, formats: e.formats ?? '', inSeries: e.seriesId !== null, copies: e.copies });
    if (e.isbn13) byIsbn13.set(e.isbn13, e.id);
    if (e.isbn10Upc) byIsbn10.set(e.isbn10Upc.toUpperCase(), e.id);
    byTitle.add(e.title, e.creators, e.id);
  }

  const inserts: ImportRow[] = [];
  const matches: Array<{ here: Here; row: ImportRow }> = [];
  const gained = new Set<number>();
  const matched = new Set<number>();
  const tagsFull = new Set<number>();
  let folded = 0;
  // A book this batch adds is matched by the rows after it as one already here would be — by the same keys, at a
  // negative id — and gains from them by the same rules, folded into its planned insert: the same new book twice in
  // one batch (an EPUB and an MP3 kept as two Calibre entries) is one book, as it is when the two fall in two batches.
  const adding = new Map<number, ImportRow>();
  const index = (id: number, item: NewItem) => {
    if (item.isbn13 && !byIsbn13.has(item.isbn13)) byIsbn13.set(item.isbn13, id);
    if (item.isbn10Upc && !byIsbn10.has(item.isbn10Upc.toUpperCase())) byIsbn10.set(item.isbn10Upc.toUpperCase(), id);
  };
  for (const r of rows) {
    const id =
      (r.item.isbn13 ? byIsbn13.get(r.item.isbn13) : undefined) ??
      (r.item.isbn10Upc ? byIsbn10.get(r.item.isbn10Upc.toUpperCase()) : undefined) ??
      byTitle.find(r.item.title, r.item.creators ?? null);
    const here = id === undefined ? undefined : byId.get(id);
    const into = id === undefined ? undefined : adding.get(id);
    if (here) matches.push({ here, row: r });
    else if (into && id !== undefined) {
      folded++;
      matched.add(id);
      const { gains, tagsFull: full } = foldCalibreRow(into, r, person);
      if (full) tagsFull.add(id);
      for (const k of Object.keys(gains) as Array<keyof CalibreAdded>) added[k] += gains[k];
      if (Object.values(gains).some(Boolean)) gained.add(id);
      index(id, into.item);
    } else {
      const copy: ImportRow = { ...r, item: { ...r.item }, tags: [...r.tags] }; // folded into, never the caller's
      inserts.push(copy);
      const planned = -inserts.length;
      adding.set(planned, copy);
      index(planned, copy.item);
      byTitle.add(copy.item.title, copy.item.creators ?? null, planned);
    }
  }

  // what the matched books already have that the file might add again: their editions' identifiers, their tags and
  // the importer's own reviews — one call, three statements
  const editionsHere = new Map<number, Set<string>>();
  const tagsHere = new Map<number, Set<string>>();
  const reviewed = new Set<number>();
  const setOf = (map: Map<number, Set<string>>, itemId: number) => map.get(itemId) ?? map.set(itemId, new Set()).get(itemId)!;
  if (matches.length) {
    const ids = JSON.stringify([...new Set(matches.map((m) => m.here.id))]);
    const [editions, tags, reviews] = await d1.batch<{ itemId: number; value: string | null }>([
      d1.prepare('SELECT item_id AS itemId, isbn AS value FROM editions WHERE item_id IN (SELECT value FROM json_each(?1))').bind(ids),
      d1.prepare('SELECT it.item_id AS itemId, t.name AS value FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id IN (SELECT value FROM json_each(?1))').bind(ids),
      d1.prepare('SELECT item_id AS itemId, NULL AS value FROM reviews WHERE item_id IN (SELECT value FROM json_each(?1)) AND user_id IS ?2').bind(ids, person),
    ]);
    for (const e of editions!.results) setOf(editionsHere, e.itemId).add((e.value ?? '').toUpperCase());
    for (const t of tags!.results) setOf(tagsHere, t.itemId).add(t.value ?? '');
    for (const v of reviews!.results) reviewed.add(v.itemId);
  }

  // Planned row by row against what each book has by then, so two rows for one book (an EPUB and an AZW3 kept as two
  // Calibre entries) add up rather than write twice.
  const writes: D1PreparedStatement[] = [];
  const kept = new Set<number>();
  const rated: number[] = [];
  for (const { here, row } of matches) {
    const { item } = row;
    if (here.copies === 0 && (item.copies ?? 1) > 0) kept.add(here.id);
    const theirs = (item.formats ?? '').split(',').filter(Boolean);
    const formats = normalizeFormats('book', [...here.formats.split(','), ...theirs]);
    if (formats !== here.formats) {
      // the file's forms joined to the book's as it is at the write, in the kind's order (normalizeFormats' twin)
      writes.push(
        d1
          .prepare(
            `UPDATE items SET formats = (SELECT coalesce(group_concat(code), '') FROM (SELECT o.value AS code FROM json_each(?2) AS o
                 WHERE instr(',' || items.formats || ',', ',' || o.value || ',') > 0 OR o.value IN (SELECT value FROM json_each(?3))
                 ORDER BY o.key)),
               updated_at = datetime('now')
             WHERE id = ?1 AND EXISTS (SELECT 1 FROM json_each(?3) AS a WHERE instr(',' || items.formats || ',', ',' || a.value || ',') = 0)`,
          )
          .bind(here.id, BOOK_FORMATS, JSON.stringify(theirs)),
      );
      here.formats = formats;
      added.formats++;
      gained.add(here.id);
    }
    const isbn13 = item.isbn13 ?? null;
    const isbn10 = item.isbn10Upc?.toUpperCase() ?? null;
    if ((isbn13 || isbn10) && !here.isbn13 && !here.isbn10) {
      writes.push(
        d1
          .prepare(
            `UPDATE items SET isbn13 = ?2, isbn10_upc = ?3, updated_at = datetime('now')
             WHERE id = ?1 AND coalesce(isbn13, '') = '' AND coalesce(isbn10_upc, '') = ''`,
          )
          .bind(here.id, isbn13, isbn10),
      );
      here.isbn13 = isbn13;
      here.isbn10 = isbn10;
      added.isbns++;
      gained.add(here.id);
    } else if (![isbn13, isbn10].some((code) => code && [here.isbn13, here.isbn10].some((mine) => mine && sameIsbn(code, mine)))) {
      // another edition's identifier: "also held as", so its barcode finds this book too (§16 #75)
      const other = isbn13 ?? isbn10;
      const have = setOf(editionsHere, here.id);
      if (other && !have.has(other) && have.size < MAX_EDITIONS_PER_ITEM) {
        writes.push(
          d1
            .prepare(
              `INSERT INTO editions (item_id, format, isbn) SELECT ?1, ?3, ?2
               WHERE NOT EXISTS (SELECT 1 FROM editions WHERE item_id = ?1 AND upper(isbn) = ?2)
                 AND (SELECT count(*) FROM editions WHERE item_id = ?1) < ${MAX_EDITIONS_PER_ITEM}`,
            )
            .bind(here.id, other, theirs[0] ?? null),
        );
        have.add(other);
        added.editions++;
        gained.add(here.id);
      }
    }
    if (row.series && !here.inSeries) {
      writes.push(
        ...seriesUpsert(d1, { ...row.series, total: null }),
        d1
          .prepare(
            `UPDATE items SET series_id = (SELECT id FROM series WHERE key = ?2), series_number = ?3, updated_at = datetime('now')
             WHERE id = ?1 AND series_id IS NULL`,
          )
          .bind(here.id, seriesKey(row.series.name), row.series.number ?? null),
      );
      here.inSeries = true;
      added.series++;
      gained.add(here.id);
    }
    const tags = setOf(tagsHere, here.id);
    const { fresh, full } = tagsWithRoom(tags, row.tags);
    if (full) tagsFull.add(here.id);
    if (fresh.length) {
      writes.push(...tagLinkStatements(d1, here.id, fresh));
      for (const t of fresh) tags.add(t);
      added.tags++;
      gained.add(here.id);
    }
    if (item.rating != null && person !== null && !reviewed.has(here.id)) {
      // the importer's own, and only where they have said nothing yet (whose it is: the Goodreads rule, §16 #43)
      writes.push(...reviewWriteStatements(d1, here.id, person, { rating: item.rating, review: null }, 'add'));
      reviewed.add(here.id);
      rated.push(here.id);
      added.ratings++;
      gained.add(here.id);
    }
  }
  if (rated.length) writes.push(refreshReviewState(d1, rated));
  // a series made for a book that joined another in the meantime is nobody's: let it go in the same batch
  if (added.series) writes.push(pruneSeries(d1));

  for (const m of matches) matched.add(m.here.id);
  const planned = custom ? withUnknownColumns(d1, inserts, custom.fields, custom.mayCreate) : null;
  if (!dryRun) {
    const tail = writes.length ? asWriter(d1, who, writes) : [];
    // one batch for the whole of it: importItems brackets it as an import, and with no new book the bracket is made here
    if (inserts.length) await importItems(d1, planned?.rows ?? inserts, tail, planned?.lead ?? []);
    else if (tail.length) await d1.batch(asImport(d1, tail));
  }
  return {
    inserted: inserts.length,
    merged: matches.length + folded,
    added,
    unchanged: [...matched].filter((id) => !gained.has(id)).length,
    notOwnedKept: kept.size,
    tagsFull: tagsFull.size,
    ...(planned ? { unknown: planned.report } : {}),
  };
}
