// Quotes and highlights — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { eq } from 'drizzle-orm';
import { clippingSuggestion, MAX_QUOTES_PER_ITEM, type ClippingSuggestion, type KindleBook, type MyReading, type PersonQuote, type QuoteDraft } from '../../lib/quotes';
import * as s from '../schema';
import type { MediaType, ReadStatus } from '../schema';
import { type Actor, db } from './core';
import { createItemWithTags } from './items';
import { asImport, TitleIndex } from './importexport';
import { ADDED_PROGRESS, progressStatements, refreshReadState, startReadStatements } from './reads';

// ---------- quotes and highlights (ARCH.md §16 #77) ----------

export type QuoteEntry = { id: number; itemId: number; userId: number | null; text: string; page: string | null; note: string | null; shared: boolean; source: string | null; at: string };

/** A quotes row as D1 hands it back: `shared` an integer. */
export type QuoteRow = Omit<QuoteEntry, 'shared'> & { shared: number };

export const QUOTE_COLUMNS = 'id, item_id AS itemId, user_id AS userId, text, page, note, shared, source, at';

/**
 * Adds a member's quote to an item, dated now unless the draft says. True when added; false when the item is gone,
 * they have that text on it already, or the item holds MAX_QUOTES_PER_ITEM (checked in the statement).
 */
export async function addQuote(d1: D1Database, itemId: number, userId: number, draft: QuoteDraft): Promise<boolean> {
  const [res] = await d1.batch(quoteInsertStatements(d1, itemId, [{ ...draft, userId }], userId));
  return (res?.meta?.changes ?? 0) > 0;
}

/** How many quotes an item holds — what tells a refused quote at the cap from one already there. */
export async function quoteCount(d1: D1Database, itemId: number): Promise<number> {
  const row = await d1.prepare('SELECT count(*) AS n FROM quotes WHERE item_id = ?1').bind(itemId).first<{ n: number }>();
  return row?.n ?? 0;
}

export async function getQuote(d1: D1Database, itemId: number, quoteId: number): Promise<QuoteEntry | null> {
  const row = await d1.prepare(`SELECT ${QUOTE_COLUMNS} FROM quotes WHERE id = ?1 AND item_id = ?2`).bind(quoteId, itemId).first<QuoteRow>();
  return row ? { ...row, shared: !!row.shared } : null;
}

/** Edits a quote — its text, page, note and whether it is shared — the writer's own, or anyone's for an admin (the guard in the statement too). */
export async function updateQuote(d1: D1Database, itemId: number, quoteId: number, draft: QuoteDraft, by: Actor): Promise<boolean> {
  const res = await d1
    .prepare(`UPDATE quotes SET text = ?3, page = ?4, note = ?5, shared = ?6 WHERE id = ?1 AND item_id = ?2 AND (?7 = 1 OR user_id = ?8)`)
    .bind(quoteId, itemId, draft.text, draft.page, draft.note, draft.shared ? 1 : 0, by.admin ? 1 : 0, by.id)
    .run();
  return res.meta.changes > 0;
}

export async function deleteQuote(d1: D1Database, itemId: number, quoteId: number, by: Actor): Promise<boolean> {
  const res = await d1
    .prepare('DELETE FROM quotes WHERE id = ?1 AND item_id = ?2 AND (?3 = 1 OR user_id = ?4)')
    .bind(quoteId, itemId, by.admin ? 1 : 0, by.id)
    .run();
  return res.meta.changes > 0;
}

export type MemberQuote = QuoteEntry & { title: string; creators: string | null; coverKey: string | null; mediaType: MediaType };

export const QUOTES_PER_PAGE = 50;

/** One member's quotes, newest first, with the item each is on: one page, and whether there are more. */
export async function quotesOf(d1: D1Database, userId: number, pageNum: number): Promise<{ quotes: MemberQuote[]; more: boolean }> {
  const offset = (Math.max(1, pageNum) - 1) * QUOTES_PER_PAGE;
  const rows = (
    await d1
      .prepare(
        `SELECT q.id, q.item_id AS itemId, q.user_id AS userId, q.text, q.page, q.note, q.shared, q.source, q.at,
                i.title, i.creators, i.cover_key AS coverKey, i.media_type AS mediaType
         FROM quotes q JOIN items i ON i.id = q.item_id WHERE q.user_id = ?1 ORDER BY q.at DESC, q.id DESC LIMIT ?2 OFFSET ?3`,
      )
      .bind(userId, QUOTES_PER_PAGE + 1, offset)
      .all<Omit<MemberQuote, 'shared'> & { shared: number }>()
  ).results;
  return { quotes: rows.slice(0, QUOTES_PER_PAGE).map((q) => ({ ...q, shared: !!q.shared })), more: rows.length > QUOTES_PER_PAGE };
}

/**
 * A matched book's reading suggestions as the preview shows them: `i` is the book's place among the books handed in,
 * which the route turns into its place in the batch posted (a book it left out shifts the rest).
 */
export type KindleSuggestion = { i: number; title: string } & ClippingSuggestion;

export type KindleImportResult = {
  matched: number;
  created: number;
  quotes: number;
  duplicates: number;
  titles: Array<{ title: string; found: boolean }>;
  // reading suggestions for the books matched (§16 #125): offered by a dry run, and what a run wrote
  suggestions: KindleSuggestion[];
  started: number;
  pages: number;
};

/**
 * The Kindle import (§16 #77): each posted book's highlights become the importer's quotes on the book here that
 * matches it by title and first author (the Goodreads matcher's rule), or on a Not owned reading-log entry made for
 * it — a book you highlighted is one you read. One call to read the catalog's books, one for the importer's own reads
 * of the books matched, then one batch per book. Re-imported highlights bring nothing twice (quoteInsertStatements).
 * `dryRun` only matches, and says what the file suggests about each matched book's reading (clippingSuggestion).
 *
 * A run writes a suggestion only where the book's `accept` ticks it, recomputed here against the reads as they are
 * (§16 #125): a read started on the first clipping's day (startReadStatements, first reads only), a page reached
 * (progressStatements, dated by its clipping, forwards only — past the read's pages and at or after its latest) — the importer's own reads alone, never anyone else's,
 * never a finish — in the book's batch with its quotes and refreshReadState, inside the import marker. The progress
 * triggers don't look at the marker (migrations 0015, 0036), so the same batch takes back the feed entries the page's
 * insert made: a page from a file is never connections' news, today's or back-dated.
 */
export async function importKindle(
  d1: D1Database,
  books: KindleBook[],
  into: { libraryId: number; userId: number; today: string },
  dryRun = false,
): Promise<KindleImportResult> {
  const existing = await db(d1)
    .select({ id: s.items.id, title: s.items.title, creators: s.items.creators })
    .from(s.items)
    .where(eq(s.items.mediaType, 'book'));
  const byTitle = new TitleIndex();
  for (const e of existing) byTitle.add(e.title, e.creators, e.id);
  const out: KindleImportResult = { matched: 0, created: 0, quotes: 0, duplicates: 0, titles: [], suggestions: [], started: 0, pages: 0 };
  const ids = books.map((b) => byTitle.find(b.title, b.author));

  // where the importer's own reading of each matched book stands: one call for all of them
  const mine = new Map<number, MyReading>();
  const matchedIds = [...new Set(ids.filter((id): id is number => id !== undefined))];
  if (matchedIds.length) {
    const reads = await d1
      .prepare(
        `SELECT r.item_id AS itemId, r.status, r.began_on AS beganOn,
                (SELECT max(p.page) FROM reading_progress p WHERE p.read_id = r.id) AS maxPage,
                (SELECT max(p.at) FROM reading_progress p WHERE p.read_id = r.id) AS maxAt
         FROM reads r WHERE r.reader_id IS ?1 AND r.item_id IN (SELECT value FROM json_each(?2))`,
      )
      .bind(into.userId, JSON.stringify(matchedIds))
      .all<{ itemId: number; status: string; beganOn: string | null; maxPage: number | null; maxAt: string | null }>();
    for (const r of reads.results) {
      const m = mine.get(r.itemId) ?? { reads: 0, open: null };
      m.reads++;
      if (r.status === ('in_progress' satisfies ReadStatus)) m.open = { beganOn: r.beganOn?.trim() || null, maxPage: r.maxPage ?? 0, maxAt: r.maxAt };
      mine.set(r.itemId, m);
    }
  }

  for (const [i, book] of books.entries()) {
    const id = ids[i];
    out.titles.push({ title: book.title, found: id !== undefined });
    if (id !== undefined) out.matched++;
    else out.created++;
    const suggestion = id === undefined ? null : clippingSuggestion(book.highlights, mine.get(id) ?? { reads: 0, open: null }, into.today);
    if (dryRun) {
      out.quotes += book.highlights.length;
      if (suggestion) out.suggestions.push({ i, title: book.title, ...suggestion });
      continue;
    }
    const quotes: PersonQuote[] = book.highlights.map((h) => ({ text: h.text, page: h.page, note: h.note, shared: false, at: h.at, source: 'kindle', userId: into.userId }));
    if (id !== undefined) {
      const start = suggestion?.start && book.accept?.start ? suggestion.start : null;
      const page = suggestion?.page && book.accept?.page ? suggestion.page : null;
      const reading: D1PreparedStatement[] = [
        ...(start ? startReadStatements(d1, id, start, into.userId, { firstOnly: true }) : []),
        ...(page ? progressStatements(d1, id, page.page, into.userId, page.on, { at: page.at }) : []),
      ];
      const ofThePage = `SELECT id FROM reading_progress WHERE item_id = ?1 AND added_by IS ?2 AND at = ?3 AND page = ?4`;
      const results = await d1.batch(
        asImport(d1, [
          ...quoteInsertStatements(d1, id, quotes, into.userId),
          ...reading,
          ...(page
            ? [
                d1.prepare(`DELETE FROM activity_log WHERE progress_id IN (${ofThePage})`).bind(id, into.userId, page.at, page.page),
                d1.prepare(`DELETE FROM member_activity WHERE progress_id IN (${ofThePage})`).bind(id, into.userId, page.at, page.page),
              ]
            : []),
          ...(reading.length ? [refreshReadState(d1, [id])] : []),
        ]),
      );
      // the marker's statement first, then the quotes' one, the read's two, then the page's four
      const added = results[1]?.meta?.changes ?? 0;
      out.quotes += added;
      out.duplicates += quotes.length - added;
      if (start && (results[2]?.meta?.changes ?? 0) > 0) out.started++;
      const pageAt = 2 + (start ? 2 : 0) + ADDED_PROGRESS;
      if (page && (results[pageAt]?.meta?.changes ?? 0) > 0) out.pages++;
    } else {
      const newId = await createItemWithTags(
        d1,
        { libraryId: into.libraryId, mediaType: 'book', title: book.title, creators: book.author, copies: 0, addedBy: into.userId, details: '{}' },
        [],
        null,
        { after: quoteInsertStatements(d1, 'newest', quotes, into.userId) },
      );
      byTitle.add(book.title, book.author, newId);
      out.quotes += quotes.length;
    }
  }
  return out;
}

// ---------- bulk import ----------

/**
 * Inserts quotes for an item — its id, or 'newest' for one inserted earlier in the batch — skipping any the same
 * person already has of the same text on it (a Kindle file imported twice brings nothing twice), at most
 * MAX_QUOTES_PER_ITEM on the item, counted in the statement with what it holds already. `person` is whose a quote
 * with no `userId` is.
 */
export function quoteInsertStatements(d1: D1Database, item: number | 'newest', quotes: PersonQuote[], person: number | null): D1PreparedStatement[] {
  if (!quotes.length) return [];
  const itemRef = item === 'newest' ? '(SELECT max(id) FROM items)' : '?2';
  const json = JSON.stringify(
    quotes.slice(0, MAX_QUOTES_PER_ITEM).map((q) => ({
      userId: q.userId === undefined ? person : q.userId,
      text: q.text,
      page: q.page,
      note: q.note,
      shared: q.shared ? 1 : 0,
      at: q.at ?? null,
      source: q.source ?? null,
    })),
  );
  const stmt = d1.prepare(
    `INSERT INTO quotes (item_id, user_id, text, page, note, shared, source, at)
     SELECT ${itemRef}, json_extract(j.value, '$.userId'), json_extract(j.value, '$.text'), json_extract(j.value, '$.page'),
            json_extract(j.value, '$.note'), json_extract(j.value, '$.shared'), json_extract(j.value, '$.source'),
            coalesce(json_extract(j.value, '$.at'), datetime('now'))
     FROM json_each(?1) AS j
     WHERE NOT EXISTS (SELECT 1 FROM quotes q WHERE q.item_id = ${itemRef} AND q.user_id IS json_extract(j.value, '$.userId') AND q.text = json_extract(j.value, '$.text'))
       AND (SELECT count(*) FROM quotes q WHERE q.item_id = ${itemRef}) + j.key < ${MAX_QUOTES_PER_ITEM}
     ORDER BY j.key`,
  );
  return [item === 'newest' ? stmt.bind(json) : stmt.bind(json, item)];
}
