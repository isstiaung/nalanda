// Reads, reading progress and reading goals — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import { currentOrderSql, displayOrderSql, MAX_READS_PER_CELL, MAX_READS_PER_ITEM, statusOrderSql, summarizeReads, type PersonRead, type ReadDraft, type ReadRow, todayUtc } from '../../lib/reads';
import type { EditionDraft } from '../../lib/formats';
import { DEFAULT_LANGUAGE, isLanguageCode } from '../../lib/language';
import { MAX_PROGRESS_PER_READ } from '../../lib/progress';
import { reviewOrderSql } from '../../lib/reviews';
import * as s from '../schema';
import type { Borrow, CustomField, NewItem, ReadStatus } from '../schema';
import { type Actor, actorBinds, allowed, db } from './core';
import { rekeyMoved } from './accounts';
import type { FormRead } from './items';
import { BORROW_COLUMNS } from './loans';
import { QUOTE_COLUMNS, type QuoteEntry, type QuoteRow } from './quotes';
import { finishedWantStatement, wantsAndLinksOf, wantsAndLinksStatements } from './wants';
import { customFieldsOf, customFieldsStatement } from './custom';

// ---------- reads (ARCH.md §16 #41, #43) ----------

/**
 * The item columns everyone's reads decide, in SQL — the twin of summarizeReads() in src/lib/reads.ts. status,
 * began_on and completed_on come from the read that decides status across the household (a finished one by anyone,
 * else an open one, else a stopped one), so it is Completed once anyone has finished it and completed_on is the latest
 * finish by anyone; read_count counts everyone's finishes; rereading is an open read, by anyone, of a book finished
 * before, by anyone. progress_page is the latest page recorded in any open read — someone reading it now — or, with
 * none open, the deciding read's last page; an item with no reads falls back to pages with no read, which is how a
 * page kept its place before reads. With one reader this is exactly what migration 0023 carried.
 */
export const READ_STATE_SET = `
  status = coalesce((SELECT r.status FROM reads r WHERE r.item_id = items.id ORDER BY ${statusOrderSql('r')} LIMIT 1), 'not_started'),
  began_on = (SELECT r.began_on FROM reads r WHERE r.item_id = items.id ORDER BY ${statusOrderSql('r')} LIMIT 1),
  completed_on = (SELECT r.ended_on FROM reads r WHERE r.item_id = items.id ORDER BY ${statusOrderSql('r')} LIMIT 1),
  read_count = (SELECT count(*) FROM reads r WHERE r.item_id = items.id AND r.status = 'completed'),
  rereading = EXISTS (SELECT 1 FROM reads r WHERE r.item_id = items.id AND r.status = 'in_progress')
    AND EXISTS (SELECT 1 FROM reads r WHERE r.item_id = items.id AND r.status = 'completed'),
  progress_page = (SELECT p.page FROM reading_progress p WHERE p.item_id = items.id
    AND CASE WHEN EXISTS (SELECT 1 FROM reads o WHERE o.item_id = items.id AND o.status = 'in_progress')
      THEN p.read_id IN (SELECT o.id FROM reads o WHERE o.item_id = items.id AND o.status = 'in_progress')
      ELSE p.read_id IS (SELECT r.id FROM reads r WHERE r.item_id = items.id ORDER BY ${currentOrderSql('r')} LIMIT 1) END
    ORDER BY p.at DESC, p.id DESC LIMIT 1)`;

/**
 * Brings items' reading columns in line with their reads. `ids` is a list, travelling as one JSON parameter
 * however long, or 'newest' for an item inserted earlier in the same batch (see tagLinkStatements). `touch`
 * stamps updated_at, for a change someone made to the book's reading; a page recorded doesn't (§16 #34).
 * It always writes status and completed_on, so migration 0021's update trigger runs, and records a finish only
 * when one of them actually changed.
 */
export function refreshReadState(d1: D1Database, ids: number[] | 'newest', opts: { touch?: boolean } = {}): D1PreparedStatement {
  const touch = opts.touch ? `, updated_at = datetime('now')` : '';
  return ids === 'newest'
    ? d1.prepare(`UPDATE items SET ${READ_STATE_SET}${touch} WHERE id = (SELECT max(id) FROM items)`)
    : d1.prepare(`UPDATE items SET ${READ_STATE_SET}${touch} WHERE id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids));
}

/** The item columns for reads it is inserted with, so its insert trigger sees the status and date it will have. */
export function withReadState<T extends NewItem>(values: T, reads: ReadDraft[]): T {
  const state = summarizeReads(reads);
  return { ...values, ...state };
}

/**
 * Inserts `reads` for an item — its id, or 'newest' for one inserted earlier in the batch. One statement, in list
 * order. A read without a reader of its own is `person`'s — whoever adds the item or imports it.
 */
export function readInsertStatements(d1: D1Database, item: number | 'newest', reads: PersonRead[], person: number | null): D1PreparedStatement[] {
  if (!reads.length) return [];
  const itemRef = item === 'newest' ? '(SELECT max(id) FROM items)' : '?2';
  const json = JSON.stringify(
    reads.slice(0, MAX_READS_PER_CELL).map((r) => ({ status: r.status, beganOn: r.beganOn, endedOn: r.endedOn, readerId: r.readerId === undefined ? person : r.readerId })),
  );
  const stmt = d1.prepare(
    `INSERT INTO reads (item_id, reader_id, status, began_on, ended_on)
     SELECT ${itemRef}, json_extract(value, '$.readerId'), json_extract(value, '$.status'), json_extract(value, '$.beganOn'), json_extract(value, '$.endedOn')
     FROM json_each(?1) ORDER BY key`,
  );
  return [item === 'newest' ? stmt.bind(json) : stmt.bind(json, item)];
}

/**
 * The edit form's status and dates, applied to `person`'s read that decides their status — or, when they have no
 * reads of it yet, made their first read. Every statement is conditional on the reads actually there, not on what
 * the item columns say (those are the household's). Reopening a read is skipped while they have another open (the
 * unique index would refuse it). Nobody else's reads are touched.
 */
export function formReadStatements(d1: D1Database, itemId: number, person: number | null, form: FormRead): D1PreparedStatement[] {
  if (form.status === 'not_started') {
    // pages first: reading_progress.read_id references its read without a cascade
    const theirPages = `(read_id IN (SELECT id FROM reads WHERE item_id = ?1 AND reader_id IS ?2) OR (read_id IS NULL AND added_by IS ?2))`;
    return form.clearReads
      ? [
          d1
            .prepare(`DELETE FROM activity_log WHERE progress_id IN (SELECT id FROM reading_progress WHERE item_id = ?1 AND ${theirPages})`)
            .bind(itemId, person),
          d1.prepare(`DELETE FROM reading_progress WHERE item_id = ?1 AND ${theirPages}`).bind(itemId, person),
          d1.prepare('DELETE FROM reads WHERE item_id = ?1 AND reader_id IS ?2').bind(itemId, person),
        ]
      : [];
  }
  const ended = form.status === 'in_progress' ? null : form.completedOn;
  return [
    // Marking a book Completed that they hadn't finished is finishing it: it leaves their want list (§16 #53). First,
    // while their reads still say whether they had finished it — an edit of a book they finished before leaves a
    // want to read it again where it is.
    ...(form.status === 'completed' ? [finishedWantStatement(d1, itemId, person)] : []),
    d1
      .prepare(
        `INSERT INTO reads (item_id, reader_id, status, began_on, ended_on)
         SELECT ?1, ?5, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM reads WHERE item_id = ?1 AND reader_id IS ?5)`,
      )
      .bind(itemId, form.status, form.beganOn, ended, person),
    d1
      .prepare(
        `UPDATE reads SET status = ?2, began_on = ?3, ended_on = ?4
         WHERE id = (SELECT r.id FROM reads r WHERE r.item_id = ?1 AND r.reader_id IS ?5 ORDER BY ${statusOrderSql('r')} LIMIT 1)
           AND NOT (?2 = 'in_progress' AND EXISTS (
             SELECT 1 FROM reads o WHERE o.item_id = ?1 AND o.reader_id IS ?5 AND o.status = 'in_progress' AND o.id <> reads.id))`,
      )
      .bind(itemId, form.status, form.beganOn, ended, person),
    adoptOrphanPages(d1, itemId, person),
  ];
}

/**
 * Pages recorded before an item had any read — only a book marked not started that had pages when reads arrived —
 * join their recorder's current read once they have one, as migration 0023 put everyone else's. Left behind with no
 * read, they'd drop out of the item page while still being exported and shared. A no-op for every other item.
 */
function adoptOrphanPages(d1: D1Database, itemId: number, person: number | null): D1PreparedStatement {
  return d1
    .prepare(
      `UPDATE reading_progress SET read_id = (SELECT r.id FROM reads r WHERE r.item_id = ?1 AND r.reader_id IS ?2 ORDER BY ${currentOrderSql('r')} LIMIT 1)
       WHERE item_id = ?1 AND read_id IS NULL AND added_by IS ?2 AND EXISTS (SELECT 1 FROM reads WHERE item_id = ?1 AND reader_id IS ?2)`,
    )
    .bind(itemId, person);
}

export type ReadEntry = ReadRow & { createdAt: string; readerId: number | null };

export type ReviewEntry = {
  id: number;
  userId: number | null;
  rating: number | null;
  review: string | null;
  reviewedAt: string | null;
  updatedAt: string;
};

/**
 * An item's reads, everyone's, oldest first with the open ones last; its pages; and everyone's reviews, the one the
 * household shows first — one D1 call.
 */
export async function readingLog(
  d1: D1Database,
  itemId: number,
): Promise<{ reads: ReadEntry[]; entries: ProgressEntry[]; reviews: ReviewEntry[] }> {
  return readingLogOf(await d1.batch(readingLogStatements(d1, itemId)));
}

/**
 * The item page's reading log and its want list and purchase links (§16 #53) in the same one D1 call — readingLog's
 * batch with wantsAndLinks' two statements after it — so want lists add nothing to the page's calls. `extra`: the
 * caller's own read-only statements, run last in the same batch, their results handed back in order — "Recommend
 * to…"'s households and signing name (§16 #58), which then cost the page no call either.
 */
export async function itemPageLog(
  d1: D1Database,
  itemId: number,
  extra: D1PreparedStatement[] = [],
): Promise<{
  reads: ReadEntry[];
  entries: ProgressEntry[];
  reviews: ReviewEntry[];
  want: { wanters: Array<{ id: number; username: string; at: string }>; links: Array<{ id: number; label: string; url: string }> };
  editions: EditionDraft[]; // "also held as" (§16 #75), in the same call
  householdLanguage: string; // the household's default (§16 #76), read in the same call, for the language pill
  quotes: QuoteEntry[]; // the household's quotes on it (§16 #77), in the same call
  borrows: Borrow[]; // borrowed from someone not on Nalanda (§16 #82), newest first, in the same call
  customFields: CustomField[]; // the household's custom fields (§16 #95), for the page's Fields section, in the same call
  extra: D1Result[];
}> {
  const own = [
    ...readingLogStatements(d1, itemId),
    ...wantsAndLinksStatements(d1, itemId),
    d1.prepare('SELECT language FROM site_settings WHERE id = 1'),
    d1.prepare('SELECT format, isbn, publisher, year FROM editions WHERE item_id = ?1 ORDER BY id').bind(itemId),
    d1.prepare(`SELECT ${QUOTE_COLUMNS} FROM quotes WHERE item_id = ?1 ORDER BY at, id`).bind(itemId),
    d1.prepare(`SELECT ${BORROW_COLUMNS} FROM borrows WHERE item_id = ?1 ORDER BY id DESC`).bind(itemId),
    customFieldsStatement(d1),
  ];
  const results = await d1.batch([...own, ...extra]);
  const lang = (results[own.length - 5]?.results?.[0] as { language?: string } | undefined)?.language;
  return {
    ...readingLogOf(results),
    want: wantsAndLinksOf(results.slice(3)),
    householdLanguage: isLanguageCode(lang) ? lang : DEFAULT_LANGUAGE,
    editions: (results[own.length - 4]?.results ?? []) as EditionDraft[],
    quotes: ((results[own.length - 3]?.results ?? []) as QuoteRow[]).map((q) => ({ ...q, shared: !!q.shared })),
    borrows: (results[own.length - 2]?.results ?? []) as Borrow[],
    customFields: customFieldsOf(results[own.length - 1]),
    extra: results.slice(own.length),
  };
}

// ---------- quotes and highlights (ARCH.md §16 #77) ----------

function readingLogStatements(d1: D1Database, itemId: number): D1PreparedStatement[] {
  return [
    d1
      .prepare(
        `SELECT r.id, r.status, r.began_on AS beganOn, r.ended_on AS endedOn, r.created_at AS createdAt, r.reader_id AS readerId
         FROM reads r WHERE r.item_id = ?1 ORDER BY ${displayOrderSql('r')}`,
      )
      .bind(itemId),
    d1
      .prepare('SELECT id, page, at, added_by AS addedBy, read_id AS readId FROM reading_progress WHERE item_id = ?1 ORDER BY at, id')
      .bind(itemId),
    d1
      .prepare(
        `SELECT v.id, v.user_id AS userId, v.rating, v.review, v.reviewed_at AS reviewedAt, v.updated_at AS updatedAt
         FROM reviews v WHERE v.item_id = ?1 ORDER BY ${reviewOrderSql('v')}`,
      )
      .bind(itemId),
  ];
}

function readingLogOf([reads, entries, reviews]: D1Result[]): { reads: ReadEntry[]; entries: ProgressEntry[]; reviews: ReviewEntry[] } {
  return {
    reads: (reads?.results ?? []) as ReadEntry[],
    entries: (entries?.results ?? []) as ProgressEntry[],
    reviews: (reviews?.results ?? []) as ReviewEntry[],
  };
}

/** One read of an item, or null — what a route checks the actor against before it says why a change was refused. */
export async function getRead(d1: D1Database, itemId: number, readId: number): Promise<ReadEntry | null> {
  return d1
    .prepare(
      `SELECT id, status, began_on AS beganOn, ended_on AS endedOn, created_at AS createdAt, reader_id AS readerId
       FROM reads WHERE id = ?1 AND item_id = ?2`,
    )
    .bind(readId, itemId)
    .first<ReadEntry>();
}

/**
 * Opens a read for `reader` — their first, or "Read again" on a book they've finished, which stays Completed and
 * shows as re-reading. Nothing happens while they have one open; someone else's open read doesn't matter. True when
 * a read was opened.
 */
export async function startRead(d1: D1Database, itemId: number, beganOn: string, reader: number | null = null): Promise<boolean> {
  const [inserted] = await d1.batch([...startReadStatements(d1, itemId, beganOn, reader), refreshReadState(d1, [itemId], { touch: true })]);
  return (inserted?.meta.changes ?? 0) > 0;
}

/**
 * startRead's statements, the refresh left to the caller: the Kindle import (§16 #125) runs them in a book's own batch.
 * `firstOnly` opens a read only for a reader with no read of the item at all — never "Read again" on a finished one.
 */
export function startReadStatements(
  d1: D1Database,
  itemId: number,
  beganOn: string,
  reader: number | null,
  opts: { firstOnly?: boolean } = {},
): D1PreparedStatement[] {
  const none = opts.firstOnly ? `AND NOT EXISTS (SELECT 1 FROM reads WHERE item_id = ?1 AND reader_id IS ?3)` : '';
  return [
    d1
      .prepare(
        `INSERT INTO reads (item_id, reader_id, status, began_on)
         SELECT ?1, ?3, 'in_progress', ?2
         WHERE EXISTS (SELECT 1 FROM items WHERE id = ?1)
           AND NOT EXISTS (SELECT 1 FROM reads WHERE item_id = ?1 AND reader_id IS ?3 AND status = 'in_progress') ${none}
           AND (SELECT count(*) FROM reads WHERE item_id = ?1 AND reader_id IS ?3) < ${MAX_READS_PER_ITEM}`,
      )
      .bind(itemId, beganOn, reader),
    adoptOrphanPages(d1, itemId, reader),
  ];
}

/**
 * Closes an open read: finished, or stopped. A finish after the household's last makes completed_on move to its
 * date, and migration 0021's trigger records the finish for connections, dated by it (§16 #40). Only an open read
 * that began by that date closes, and only by its reader or an admin. True when it did.
 */
export async function closeRead(
  d1: D1Database,
  itemId: number,
  readId: number,
  status: Exclude<ReadStatus, 'in_progress'>,
  endedOn: string,
  by: Actor,
): Promise<boolean> {
  const [closed] = await d1.batch([
    d1
      .prepare(
        `UPDATE reads SET status = ?3, ended_on = ?4
         WHERE id = ?1 AND item_id = ?2 AND status = 'in_progress' AND (began_on IS NULL OR began_on <= ?4)
           AND ${allowed('reader_id', '?5', '?6')}`,
      )
      .bind(readId, itemId, status, endedOn, ...actorBinds(by)),
    // A finished book leaves its reader's want list (§16 #53) — straight after the UPDATE, so changes() is its: a
    // finish refused changes nothing, and neither does this. A stop leaves the want: they still mean to read it.
    ...(status === 'completed'
      ? [
          d1
            .prepare(
              `DELETE FROM wants WHERE item_id = ?2 AND user_id = (SELECT reader_id FROM reads WHERE id = ?1 AND item_id = ?2)
                 AND changes() > 0 AND EXISTS (SELECT 1 FROM items WHERE id = ?2 AND media_type = 'book')`,
            )
            .bind(readId, itemId),
        ]
      : []),
    refreshReadState(d1, [itemId], { touch: true }),
  ]);
  return (closed?.meta.changes ?? 0) > 0;
}

/** Records one of `reader`'s reads from before — "I also read this in 2010" — finished or stopped. True when it was added. */
export async function addPastRead(d1: D1Database, itemId: number, read: ReadDraft, reader: number | null = null): Promise<boolean> {
  if (read.status === 'in_progress') return false;
  const [inserted] = await d1.batch([
    d1
      .prepare(
        `INSERT INTO reads (item_id, reader_id, status, began_on, ended_on)
         SELECT ?1, ?5, ?2, ?3, ?4
         WHERE EXISTS (SELECT 1 FROM items WHERE id = ?1)
           AND (SELECT count(*) FROM reads WHERE item_id = ?1 AND reader_id IS ?5) < ${MAX_READS_PER_ITEM}`,
      )
      .bind(itemId, read.status, read.beganOn, read.endedOn, reader),
    adoptOrphanPages(d1, itemId, reader),
    refreshReadState(d1, [itemId], { touch: true }),
  ]);
  return (inserted?.meta.changes ?? 0) > 0;
}

/**
 * Corrects one read's outcome and dates, by its reader or an admin. Making it an open read is skipped while its
 * reader has another open. True when it changed.
 */
export async function updateRead(d1: D1Database, itemId: number, readId: number, read: ReadDraft, by: Actor): Promise<boolean> {
  const [, updated] = await d1.batch([
    // Correcting an open read to Completed finishes it: the book leaves its reader's want list (§16 #53), as Finish
    // takes it off. First, while the read still says it was open, and on the same conditions the UPDATE below has.
    d1
      .prepare(
        `DELETE FROM wants WHERE ?3 = 'completed' AND item_id = ?2
           AND EXISTS (SELECT 1 FROM items WHERE id = ?2 AND media_type = 'book')
           AND user_id = (SELECT r.reader_id FROM reads r WHERE r.id = ?1 AND r.item_id = ?2 AND r.status = 'in_progress'
             AND ${allowed('r.reader_id', '?4', '?5')})`,
      )
      .bind(readId, itemId, read.status, ...actorBinds(by)),
    d1
      .prepare(
        `UPDATE reads SET status = ?3, began_on = ?4, ended_on = ?5
         WHERE id = ?1 AND item_id = ?2 AND ${allowed('reader_id', '?6', '?7')}
           AND NOT (?3 = 'in_progress' AND EXISTS (
             SELECT 1 FROM reads o WHERE o.item_id = ?2 AND o.status = 'in_progress' AND o.id <> ?1 AND o.reader_id IS reads.reader_id))`,
      )
      .bind(readId, itemId, read.status, read.beganOn, read.status === 'in_progress' ? null : read.endedOn, ...actorBinds(by)),
    refreshReadState(d1, [itemId], { touch: true }),
  ]);
  return (updated?.meta.changes ?? 0) > 0;
}

/**
 * Deletes a read and the pages recorded in it — a read's page log only means something inside that read — with
 * those pages' feed entries first, because activity_log.progress_id and reading_progress.read_id reference them
 * without a cascade (§16 #35). Only by its reader or an admin: every statement checks, so a refused delete removes
 * no page either. True when the read went.
 */
export async function deleteRead(d1: D1Database, itemId: number, readId: number, by: Actor): Promise<boolean> {
  const mayDelete = `EXISTS (SELECT 1 FROM reads g WHERE g.id = ?1 AND g.item_id = ?2 AND ${allowed('g.reader_id', '?3', '?4')})`;
  const binds = [readId, itemId, ...actorBinds(by)];
  const results = await d1.batch([
    d1
      .prepare(`DELETE FROM activity_log WHERE progress_id IN (SELECT id FROM reading_progress WHERE read_id = ?1 AND item_id = ?2) AND ${mayDelete}`)
      .bind(...binds),
    d1.prepare(`DELETE FROM reading_progress WHERE read_id = ?1 AND item_id = ?2 AND ${mayDelete}`).bind(...binds),
    d1.prepare(`DELETE FROM reads WHERE id = ?1 AND item_id = ?2 AND ${allowed('reader_id', '?3', '?4')}`).bind(...binds),
    refreshReadState(d1, [itemId], { touch: true }),
  ]);
  return (results[2]?.meta.changes ?? 0) > 0;
}

/**
 * Moves a read, and the pages recorded in it, to another member — an admin fixing history credited to the wrong
 * person (§16 #43), such as everything migration 0025 gave the first admin. Refused for anyone but an admin, for a
 * member who doesn't exist, and for an open read when that member already has one open. The household's summary
 * doesn't change, since it is everyone's, but it is refreshed with the move like every other write. True when it
 * moved.
 */
export async function moveRead(d1: D1Database, itemId: number, readId: number, to: number, by: Actor): Promise<boolean> {
  const [moved] = await d1.batch([
    d1
      .prepare(
        `UPDATE reads SET reader_id = ?3
         WHERE id = ?1 AND item_id = ?2 AND ?4 = 1 AND reader_id IS NOT ?3
           AND EXISTS (SELECT 1 FROM users WHERE id = ?3)
           AND NOT (status = 'in_progress' AND EXISTS (
             SELECT 1 FROM reads o WHERE o.item_id = ?2 AND o.reader_id = ?3 AND o.status = 'in_progress'))
           AND (SELECT count(*) FROM reads c WHERE c.item_id = ?2 AND c.reader_id = ?3) < ${MAX_READS_PER_ITEM}`,
      )
      .bind(readId, itemId, to, by.admin ? 1 : 0),
    // its entries on the per-person feed, re-keyed so connections holding them under the old name pull them again
    ...rekeyMoved(d1, { readId }),
    // its pages are its reader's: they follow it, and only once it has moved
    d1
      .prepare(
        `UPDATE reading_progress SET added_by = ?3
         WHERE read_id = ?1 AND item_id = ?2 AND EXISTS (SELECT 1 FROM reads WHERE id = ?1 AND reader_id = ?3)`,
      )
      .bind(readId, itemId, to),
    refreshReadState(d1, [itemId]),
  ]);
  return (moved?.meta.changes ?? 0) > 0;
}

/**
 * Reads for every item whose id lies in [fromId, toId], each item's in display order, with each reader's username
 * (null for a member removed since) — the export's pages are contiguous in id order, so one query covers a page
 * (see tagsForIdRange).
 */
/** readsForIdRange's statement, shared with exportCellsForIdRange so the two can't drift. */
export const readsRangeSql = (scoped: string) =>
  `SELECT r.item_id AS itemId, r.id, r.status, r.began_on AS beganOn, r.ended_on AS endedOn, u.username AS reader
   FROM reads r LEFT JOIN users u ON u.id = r.reader_id
   WHERE r.item_id BETWEEN ?1 AND ?2 ${scoped}
   ORDER BY r.item_id, ${displayOrderSql('r')}`;

export async function readsForIdRange(
  d1: D1Database,
  fromId: number,
  toId: number,
  libraryId?: number,
): Promise<Map<number, Array<ReadRow & { reader: string | null }>>> {
  const stmt = d1.prepare(readsRangeSql(libraryId ? 'AND r.item_id IN (SELECT id FROM items WHERE library_id = ?3)' : ''));
  const rows = (
    await (libraryId ? stmt.bind(fromId, toId, libraryId) : stmt.bind(fromId, toId)).all<ReadRow & { itemId: number; reader: string | null }>()
  ).results;
  const result = new Map<number, Array<ReadRow & { reader: string | null }>>();
  for (const { itemId, ...read } of rows) {
    const list = result.get(itemId) ?? [];
    list.push({ id: read.id, status: read.status, beganOn: read.beganOn, endedOn: read.endedOn, reader: read.reader });
    result.set(itemId, list);
  }
  return result;
}

// ---------- reading progress ----------

export type ProgressEntry = { id: number; page: number; at: string; addedBy: number | null; readId: number | null };

/** Oldest first: a reading log reads forwards. */
export async function listProgress(d1: D1Database, itemId: number): Promise<ProgressEntry[]> {
  return db(d1)
    .select({
      id: s.readingProgress.id,
      page: s.readingProgress.page,
      at: s.readingProgress.at,
      addedBy: s.readingProgress.addedBy,
      readId: s.readingProgress.readId,
    })
    .from(s.readingProgress)
    .where(eq(s.readingProgress.itemId, itemId))
    .orderBy(asc(s.readingProgress.at), asc(s.readingProgress.id));
}

/**
 * Records a page `reader` reached, in their open read. One batch, so the page, its read and the copy on `items`
 * can't disagree. Someone with no reads of the book gets their first, opened today, because recording a page is what
 * starting a book looks like (§16 #34); an open read with no start date takes today's, as before — `today` being the
 * reader's device's day (§16 #69), not the server's. Someone who has
 * finished or stopped it, with no read open, records nothing — reading it again is a deliberate "Read again" first
 * (§16 #41). Anyone else's reads don't matter. True when the page was recorded.
 */
export async function addProgress(
  d1: D1Database,
  itemId: number,
  page: number,
  reader: number | null,
  today: string = todayUtc(), // a route passes the device's day; the default is for calls with no device (tests)
): Promise<boolean> {
  const results = await d1.batch([
    ...progressStatements(d1, itemId, page, reader, today),
    // updated_at is deliberately untouched: connections see it, and a page is its own entry, not an edit of the book
    refreshReadState(d1, [itemId]),
  ]);
  return (results[ADDED_PROGRESS]?.meta.changes ?? 0) > 0;
}

/** Which of progressStatements() inserts the page: its result's `changes` says whether it was recorded. */
export const ADDED_PROGRESS = 3;

/**
 * addProgress()'s statements, the refresh left to the caller, for every path that records a page: addProgress itself,
 * a KOReader sync (which adds to the same batch which entry it made, §16 #116) and the Kindle import (which adds the
 * read's start and its quotes, §16 #125). The page is statement ADDED_PROGRESS; a caller ends its batch with
 * refreshReadState(). `back` is the Kindle import's: the page dated `back.at` — when the clipping was made — and
 * recorded only past every page the read has, at or after the latest of them, and on or after the day it began, so a
 * page from a file never moves anyone backwards nor lands behind a page recorded later (items.progress_page is the
 * latest by `at`). Both times are 'YYYY-MM-DD HH:MM:SS' — reading_progress.at's datetime('now') and the clipping's.
 */
export function progressStatements(
  d1: D1Database,
  itemId: number,
  page: number,
  reader: number | null,
  today: string,
  back?: { at: string },
): D1PreparedStatement[] {
  const dated = back
    ? `AND ?3 > coalesce((SELECT max(p.page) FROM reading_progress p WHERE p.read_id = reads.id), 0)
           AND ?4 >= coalesce((SELECT max(p.at) FROM reading_progress p WHERE p.read_id = reads.id), '')
           AND (reads.began_on IS NULL OR trim(reads.began_on) = '' OR reads.began_on <= substr(?4, 1, 10))`
    : '';
  return [
    d1
      .prepare(
        `INSERT INTO reads (item_id, reader_id, status, began_on)
         SELECT ?1, ?2, 'in_progress', ?3
         WHERE EXISTS (SELECT 1 FROM items WHERE id = ?1) AND NOT EXISTS (SELECT 1 FROM reads WHERE item_id = ?1 AND reader_id IS ?2)`,
      )
      .bind(itemId, reader, today),
    d1
      .prepare(
        `UPDATE reads SET began_on = ?3
         WHERE item_id = ?1 AND reader_id IS ?2 AND status = 'in_progress' AND (began_on IS NULL OR trim(began_on) = '')`,
      )
      .bind(itemId, reader, today),
    adoptOrphanPages(d1, itemId, reader),
    // at most MAX_PROGRESS_PER_READ pages on the read, checked in the statement
    d1
      .prepare(
        `INSERT INTO reading_progress (item_id, page, added_by, read_id${back ? ', at' : ''})
         SELECT ?1, ?3, ?2, id${back ? ', ?4' : ''} FROM reads WHERE item_id = ?1 AND reader_id IS ?2 AND status = 'in_progress'
           AND (SELECT count(*) FROM reading_progress p WHERE p.read_id = reads.id) < ${MAX_PROGRESS_PER_READ}
           ${dated}
         LIMIT 1`,
      )
      .bind(itemId, reader, page, ...(back ? [back.at] : [])),
  ];
}

/** How many pages `reader`'s open read of an item has recorded — what tells a refused page apart from no read open. */
export async function openReadPages(d1: D1Database, itemId: number, reader: number | null): Promise<number> {
  const row = await d1
    .prepare(
      `SELECT count(*) AS n FROM reading_progress p JOIN reads r ON r.id = p.read_id
       WHERE r.item_id = ?1 AND r.reader_id IS ?2 AND r.status = 'in_progress'`,
    )
    .bind(itemId, reader)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** A page's person: its read's reader, or — for a page from before reads — whoever recorded it. */
const pageOwner = (p: string) => `CASE WHEN ${p}.read_id IS NULL THEN ${p}.added_by ELSE (SELECT r.reader_id FROM reads r WHERE r.id = ${p}.read_id) END`;

/** One page of an item, with its person — what a route checks the actor against. */
export async function getProgressEntry(d1: D1Database, itemId: number, entryId: number): Promise<(ProgressEntry & { ownerId: number | null }) | null> {
  return d1
    .prepare(
      `SELECT p.id, p.page, p.at, p.added_by AS addedBy, p.read_id AS readId, ${pageOwner('p')} AS ownerId
       FROM reading_progress p WHERE p.id = ?1 AND p.item_id = ?2`,
    )
    .bind(entryId, itemId)
    .first<ProgressEntry & { ownerId: number | null }>();
}

/**
 * Removes one entry — a typo, usually — by its person or an admin, and puts `items.progress_page` back to whatever
 * the newest remaining entry says, or to NULL when that was the only one. Its read stays: deleting a mistyped page is
 * not the same as saying you never started the book. True when it went.
 */
export async function deleteProgress(d1: D1Database, itemId: number, entryId: number, by: Actor): Promise<boolean> {
  const mayDelete = `EXISTS (SELECT 1 FROM reading_progress p WHERE p.id = ?1 AND p.item_id = ?2 AND ${allowed(pageOwner('p'), '?3', '?4')})`;
  const binds = [entryId, itemId, ...actorBinds(by)];
  const results = await d1.batch([
    // its feed entry first: activity_log.progress_id references the update without a cascade
    // (SQLite can't add one by ALTER TABLE), and connections learn it's gone from the removal check
    d1.prepare(`DELETE FROM activity_log WHERE progress_id = ?1 AND ${mayDelete}`).bind(...binds),
    d1.prepare(`DELETE FROM reading_progress WHERE id = ?1 AND item_id = ?2 AND ${mayDelete}`).bind(...binds),
    refreshReadState(d1, [itemId]),
  ]);
  return (results[1]?.meta.changes ?? 0) > 0;
}

/**
 * Progress history for every item whose id lies in [fromId, toId] — the export's pages are contiguous
 * in id order, so one query covers a page (see tagsForIdRange for why not an IN list).
 */
export async function progressForIdRange(
  d1: D1Database,
  fromId: number,
  toId: number,
  libraryId?: number,
): Promise<Map<number, ProgressEntry[]>> {
  const result = new Map<number, ProgressEntry[]>();
  const rows = await db(d1)
    .select({
      itemId: s.readingProgress.itemId,
      id: s.readingProgress.id,
      page: s.readingProgress.page,
      at: s.readingProgress.at,
      addedBy: s.readingProgress.addedBy,
      readId: s.readingProgress.readId,
    })
    .from(s.readingProgress)
    .where(
      and(
        gte(s.readingProgress.itemId, fromId),
        lte(s.readingProgress.itemId, toId),
        // as tagsForIdRange: a scoped page's range can span other shelves' rows
        libraryId ? sql`${s.readingProgress.itemId} IN (SELECT id FROM items WHERE library_id = ${libraryId})` : undefined,
      ),
    )
    .orderBy(asc(s.readingProgress.at), asc(s.readingProgress.id));
  for (const r of rows) {
    const list = result.get(r.itemId) ?? [];
    list.push({ id: r.id, page: r.page, at: r.at, addedBy: r.addedBy, readId: r.readId });
    result.set(r.itemId, list);
  }
  return result;
}

// ---------- reading goals (ARCH.md §16 #49) ----------

/**
 * How many books the member of goal row `g` has finished in its year: each finished read of a book (not a record or a
 * game) by them with its end date in that year — re-reads included, an undated finish not. Worked out when asked, so a
 * read added, corrected, moved or deleted counts at once. Migration 0036's milestone triggers carry the same
 * expression, and a test holds the two together.
 */
export const goalCountSql = (g: string) => `(SELECT count(*) FROM reads r JOIN items i ON i.id = r.item_id
  WHERE r.reader_id = ${g}.user_id AND r.status = 'completed' AND i.media_type = 'book'
    AND CAST(substr(r.ended_on, 1, 4) AS INTEGER) = ${g}.year)`;

export type GoalProgress = { id: number; userId: number; year: number; target: number; count: number };

const GOAL_COLUMNS = `g.id, g.user_id AS userId, g.year, g.target, ${goalCountSql('g')} AS count`;

/** A member's goals, newest year first, each with where it stands. */
export async function goalsOf(d1: D1Database, userId: number): Promise<GoalProgress[]> {
  const { results } = await d1
    .prepare(`SELECT ${GOAL_COLUMNS} FROM reading_goals g WHERE g.user_id = ?1 ORDER BY g.year DESC`)
    .bind(userId)
    .all<GoalProgress>();
  return results;
}

/** A member's goal for one year, with where it stands, or null. */
export async function goalOf(d1: D1Database, userId: number, year: number): Promise<GoalProgress | null> {
  return goalStatement(d1, userId, year).first<GoalProgress>();
}

export const goalStatement = (d1: D1Database, userId: number, year: number): D1PreparedStatement =>
  d1.prepare(`SELECT ${GOAL_COLUMNS} FROM reading_goals g WHERE g.user_id = ?1 AND g.year = ?2`).bind(userId, year);

/** One goal, or null — what a route checks the actor against before it says why a change was refused. */
export async function getGoal(d1: D1Database, id: number): Promise<GoalProgress | null> {
  return d1.prepare(`SELECT ${GOAL_COLUMNS} FROM reading_goals g WHERE g.id = ?1`).bind(id).first<GoalProgress>();
}

/**
 * Sets `userId`'s goal for `year` to `target` books — a new goal, or a new target for the one there. Members set their
 * own, admins anyone's: checked here as well as in the route (§16 #43's Actor rule), so a hand-made request changes
 * nothing. A target saved unchanged changes nothing either. True when the goal now stands at that target.
 *
 * For connections (§16 #49), in the same batch (§16 #39): a new goal or a new target is news as it happens — a
 * `goal_set` entry with the target and the count now, re-keyed if there was one, so a connection holding the old one
 * withdraws it and pulls the new — recorded only while a connection view exists, like every per-person entry. The
 * old target's milestones go: "reached" a goal that now asks for more isn't true. The entry goes out only while
 * goals and names go to connections and the member has a display name (memberStillShows); recorded regardless.
 */
export async function setGoal(d1: D1Database, userId: number, year: number, target: number, by: Actor): Promise<boolean> {
  const results = await d1.batch([
    d1
      .prepare(
        `INSERT INTO reading_goals (user_id, year, target)
         SELECT ?1, ?2, ?3 WHERE ${allowed('?1', '?4', '?5')} AND EXISTS (SELECT 1 FROM users WHERE id = ?1)
         ON CONFLICT (user_id, year) DO UPDATE SET target = excluded.target, updated_at = datetime('now')
           WHERE reading_goals.target <> excluded.target`,
      )
      .bind(userId, year, target, ...actorBinds(by)),
    // straight after the goal's write: `changes()` is that statement's — no entry for a goal refused or unchanged
    d1
      .prepare(
        `INSERT OR REPLACE INTO member_activity (kind, at, goal_id, goal_target, goal_count)
         SELECT 'goal_set', datetime('now'), g.id, g.target, ${goalCountSql('g')}
         FROM reading_goals g WHERE g.user_id = ?1 AND g.year = ?2 AND changes() > 0 AND EXISTS (SELECT 1 FROM connection_views)`,
      )
      .bind(userId, year),
    d1
      .prepare(
        `DELETE FROM member_activity WHERE kind IN ('goal_halfway', 'goal_reached')
           AND goal_id IN (SELECT id FROM reading_goals WHERE user_id = ?1 AND year = ?2 AND target IS NOT member_activity.goal_target)
           AND ${allowed('?1', '?3', '?4')}`,
      )
      .bind(userId, year, ...actorBinds(by)),
    d1
      .prepare(`SELECT 1 AS ok FROM reading_goals WHERE user_id = ?1 AND year = ?2 AND target = ?3 AND ${allowed('?1', '?4', '?5')}`)
      .bind(userId, year, target, ...actorBinds(by)),
  ]);
  return (results.at(-1)?.results.length ?? 0) > 0;
}

/** Deletes a goal, by its member or an admin. True when it went. */
export async function deleteGoal(d1: D1Database, id: number, by: Actor): Promise<boolean> {
  const result = await d1
    .prepare(`DELETE FROM reading_goals WHERE id = ?1 AND ${allowed('user_id', '?2', '?3')}`)
    .bind(id, ...actorBinds(by))
    .run();
  return result.meta.changes > 0;
}
