// Items, tags, search, creators and the cover backfill — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { and, asc, count, desc, eq, getTableColumns, gt, gte, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { readsFromColumns } from '../../lib/reads';
import { countName, nameKey, sortNames, splitCreators, type NameCount } from '../../lib/creators';
import { monthsBefore } from '../../lib/dates';
import type { EditionDraft } from '../../lib/formats';
import { DEFAULT_LANGUAGE } from '../../lib/language';
import { ftsMatch, parseSearch } from '../../lib/search';
import { PLAYABLE_TYPES } from '../../lib/plays';
import { stampReviews } from '../../lib/reviews';
import type { SeriesDraft } from '../../lib/series';
import * as s from '../schema';
import type { Item, ItemStatus, MediaType, NewItem } from '../schema';
import { chunked, db, refusedBy } from './core';
import { pruneSeries, seriesUpsert, withSeries } from './series';
import { formReadStatements, readInsertStatements, refreshReadState, withReadState } from './reads';
import { redateReviewActivity, refreshReviewState, reviewInsertStatements, reviewsFromColumns, reviewWriteStatements, withReviewState } from './reviews';
import { wantInsertStatements } from './wants';
import { editionInsertStatements } from './importexport';
import { type Deleter, HISTORY_DAYS, TRASH_DAYS, trashItems } from './trash';
import { assertItemText, assertTags, assertText, MAX_REVIEW } from '../../lib/limits';

// ---------- items ----------

export const PAGE_SIZE = 60;

export type ItemFilters = {
  mediaTypes?: MediaType[]; // any-of; empty/omitted = all types
  statuses?: ItemStatus[]; // any-of; empty/omitted = any status; In progress includes a re-read (statusWhere, §16 #64)
  owned?: boolean; // true = copies > 0, false = copies = 0 (reading-log entries)
  q?: string; // title/creators/location substring, case-insensitive — the signed-in shelf's only, never a view's
  tag?: string; // only items carrying this tag (tags are stored lowercase)
  // held in any of these formats (§16 #75) — the shelf's filter only: share links don't capture it (shareFilters)
  formats?: string[];
  // only items on this member's want list (§16 #53) — what a gift list captures, and the want-list page shows
  wantedBy?: number;
  // 'wanted': newest on the want list first — only with wantedBy
  sort?: 'added' | 'title' | 'author' | 'rating' | 'completed' | 'wanted'; // author: the first creator's surname (§16 #83)
  page?: number; // 1-based
};

/**
 * Who has read an item, for the shelf's "Read by" filter (ARCH.md §16 #43): finished by someone (`finished`), not
 * finished by them (`unfinished`), or being read by them now (`reading`). `readerId` null means anyone in the
 * household. Deliberately not part of ItemFilters: those are what a share link or a connection view captures, and
 * who read what must never be published — shareFilters() can't carry this because the type has no room for it.
 */
export type ReaderFilter = { readerId: number | null; mode: 'finished' | 'unfinished' | 'reading' };

/**
 * The decluttering filters (ARCH.md §16 #81): items added `addedYearsAgo` years ago or more, and games and records
 * with no play in the last `unplayedMonths` months (never played counts). In the app only, like ReaderFilter — a
 * share or connection view has no room for them, so "not played in a year" is never published. `today` is the
 * device's day (#69), handed in by the route.
 */
export type StaleFilter = {
  today: string;
  addedYearsAgo?: number;
  unplayedMonths?: number;
  // the Holding filter once Borrowed is among its choices (§16 #82): any of these, in the app only — a share captures
  // `owned` alone, so it can never say what is borrowed from whom
  holding?: Array<'owned' | 'not_owned' | 'borrowed'>;
};

function readerFilterWhere(r: ReaderFilter): SQL {
  const status = r.mode === 'reading' ? 'in_progress' : 'completed';
  const reader = r.readerId === null ? sql`` : sql` AND ${s.reads.readerId} = ${r.readerId}`;
  if (r.mode === 'unfinished') {
    return sql`NOT EXISTS (SELECT 1 FROM ${s.reads} WHERE ${s.reads.itemId} = ${s.items.id} AND ${s.reads.status} = ${status}${reader})`;
  }
  // the same set as EXISTS (reads.item_id is never NULL), found from the reads — by idx_reads_status_ended — rather than
  // by probing every item on the shelf (§16 #68)
  return sql`${s.items.id} IN (SELECT ${s.reads.itemId} FROM ${s.reads} WHERE ${s.reads.status} = ${status}${reader})`;
}

/**
 * A Status filter as SQL — the twin of matchesStatus() (§16 #64): any of `statuses`, and with In progress among them a
 * book being read again too, which keeps its Completed status. Shelves, share links and connection views filter by it.
 */
export function statusWhere(statuses: readonly ItemStatus[]): SQL | undefined {
  if (!statuses.length) return undefined;
  const any = inArray(s.items.status, [...statuses]);
  return statuses.includes('in_progress') ? or(any, eq(s.items.rereading, true)) : any;
}

const CREATORS_SQL = "trim(coalesce(creators, ''))";

/**
 * The first creator's surname, lower-cased, for the shelf's "Author A–Z" (ARCH.md §16 #83) — the SQL twin of
 * splitCreators()'s "Last, First" rule (YEAR_CREATORS carries it too): one person written "Le Guin, Ursula K." sorts
 * under "le guin"; otherwise the first person — before a ',', ';' or ' & ' — sorts under their last word ("Ursula K.
 * Le Guin" under "guin", "N. K. Jemisin" under "jemisin"), as surname() takes it. SQLite has no "last word", so the
 * trailing word is what remains when rtrim() strips every non-space character from the right; a trailing suffix
 * ("Martin Luther King Jr.", "Ralph Bunche II") gives way to the word before it. Nobody named sorts last. lower() folds
 * ASCII only — a surname starting with Å or Č keeps its capital and sorts after every ASCII name (a known limit).
 */
const AUTHOR_SORT_SQL = (() => {
  const cr = CREATORS_SQL;
  const a = `trim(substr(${cr}, 1, instr(${cr}, ',') - 1))`;
  const b = `trim(substr(${cr}, instr(${cr}, ',') + 1))`;
  const onePerson = `(instr(${cr}, ',') > 0 AND instr(${b}, ',') = 0 AND instr(${cr}, ';') = 0 AND instr(${cr}, '&') = 0 AND ${a} <> '' AND ${b} <> '' AND instr(${a}, '.') = 0 AND lower(${b}) NOT IN ('jr', 'jr.', 'sr', 'sr.', 'ii', 'iii', 'iv') AND (instr(${b}, ' ') = 0 OR ${b} GLOB '*[A-Z].'))`;
  const names = `replace(replace(${cr}, ';', ','), ' & ', ',')`;
  const first = `trim(substr(${names}, 1, instr(${names} || ',', ',') - 1))`;
  const lastWordOf = (x: string) => `substr(${x}, length(rtrim(${x}, replace(${x}, ' ', ''))) + 1)`;
  const last = lastWordOf(first);
  const beforeSuffix = `trim(substr(${first}, 1, length(${first}) - length(${last})))`;
  const surname = `CASE WHEN lower(${last}) IN ('jr', 'jr.', 'sr', 'sr.', 'ii', 'iii', 'iv') AND ${beforeSuffix} <> '' THEN ${lastWordOf(beforeSuffix)} ELSE ${last} END`;
  return `lower(CASE WHEN ${onePerson} THEN ${a} ELSE ${surname} END)`;
})();

/** The WHERE behind both listItems and countMatchingItems — one definition, so a
 *  count can never disagree with the list it is counting. */
export function itemFilterWhere(libraryId: number | null, f: ItemFilters, reader?: ReaderFilter, stale?: StaleFilter): SQL | undefined {
  const conds: SQL[] = [];
  if (libraryId !== null) conds.push(eq(s.items.libraryId, libraryId));
  if (f.mediaTypes?.length) conds.push(inArray(s.items.mediaType, f.mediaTypes));
  if (f.statuses?.length) conds.push(statusWhere(f.statuses)!);
  if (f.owned !== undefined) conds.push(f.owned ? gt(s.items.copies, 0) : eq(s.items.copies, 0));
  if (f.formats?.length) {
    // the column is a comma-joined set; a code matches between commas, so "cd" never matches "cdr"
    conds.push(or(...f.formats.map((code) => sql`(',' || ${s.items.formats} || ',') LIKE ${`%,${code},%`}`))!);
  }
  // The tag's and the want list's items as IN, not a correlated EXISTS: the same set (neither item_id is ever NULL), but
  // SQLite starts from the tag's links (idx_item_tags_tag) or the member's wants (their primary key) instead of probing
  // every item in the catalogue — 829 rows read rather than 4,274 to count a tag of 276 items (§16 #68).
  if (f.tag) {
    conds.push(
      sql`${s.items.id} IN (SELECT ${s.itemTags.itemId} FROM ${s.itemTags} INNER JOIN ${s.tags} ON ${s.tags.id} = ${s.itemTags.tagId} WHERE ${s.tags.name} = ${f.tag})`,
    );
  }
  if (f.wantedBy !== undefined) {
    conds.push(sql`${s.items.id} IN (SELECT ${s.wants.itemId} FROM ${s.wants} WHERE ${s.wants.userId} = ${f.wantedBy})`);
  }
  if (f.q) {
    const needle = `%${f.q.replace(/[%_\\]/g, '\\$&')}%`;
    // location is private (§16 #51) and matches here only because no share or connection view captures `q`
    // (shareFilters, shelfPage): a published view filtered by it would reveal where things are kept
    conds.push(
      sql`(${s.items.title} LIKE ${needle} ESCAPE '\\' OR ${s.items.creators} LIKE ${needle} ESCAPE '\\' OR ${s.items.location} LIKE ${needle} ESCAPE '\\')`,
    );
  }
  if (reader) conds.push(readerFilterWhere(reader));
  if (stale?.addedYearsAgo !== undefined) {
    // the days are worked out here, never by SQLite: its month and year arithmetic runs past a short month's end
    // (a month before 31 March is "31 February", so 3 March; three years before 29 February is 1 March)
    conds.push(sql`substr(${s.items.addedAt}, 1, 10) <= ${monthsBefore(stale.today, stale.addedYearsAgo * 12)}`);
  }
  if (stale?.unplayedMonths !== undefined) {
    conds.push(inArray(s.items.mediaType, [...PLAYABLE_TYPES]));
    conds.push(
      sql`NOT EXISTS (SELECT 1 FROM ${s.plays} WHERE ${s.plays.itemId} = ${s.items.id} AND ${s.plays.playedOn} >= ${monthsBefore(stale.today, stale.unplayedMonths)})`,
    );
  }
  if (stale?.holding?.length) {
    const kinds = stale.holding.map((h) =>
      h === 'owned'
        ? gt(s.items.copies, 0)
        : h === 'not_owned'
          ? eq(s.items.copies, 0)
          : sql`(${s.items.copies} = 0 AND ${s.items.id} IN (SELECT ${s.borrows.itemId} FROM ${s.borrows} WHERE ${s.borrows.returnedOn} IS NULL))`,
    );
    conds.push(or(...kinds)!);
  }
  return and(...conds);
}

/**
 * The ids of the items a set of filters selects, as SQL for a hand-written statement to put inside `IN (…)`, its binds
 * numbered from `first` — so a statement written as text (the year in review's, §16 #115) counts over exactly the
 * items a share link's listing shows, by the one definition above rather than a second one. Drizzle writes each bind
 * as a bare `?`; they are numbered here so the statement's own `?1`, `?2`… stay what they were.
 */
export function itemIdsSql(d1: D1Database, libraryId: number | null, f: ItemFilters, first: number): { sql: string; binds: unknown[] } {
  const query = db(d1).select({ id: s.items.id }).from(s.items).where(itemFilterWhere(libraryId, f)).toSQL();
  let seen = 0;
  const numbered = query.sql.replace(/\?/g, () => `?${first + seen++}`);
  // a `?` that isn't a bind — none is written today — would shift every number after it: refuse rather than guess
  if (seen !== query.params.length) throw new Error('itemIdsSql: the filter’s SQL and its binds disagree');
  return { sql: numbered, binds: [...query.params] };
}

/** How many items a set of filters exposes, without paying for a page of rows. */
export async function countMatchingItems(
  d1: D1Database,
  libraryId: number | null,
  f: ItemFilters = {},
): Promise<number> {
  const [row] = await db(d1).select({ n: count() }).from(s.items).where(itemFilterWhere(libraryId, f));
  return row?.n ?? 0;
}

/**
 * countMatchingItems for many views at once, as one batch — a single D1 call however many views there are
 * (measured: a batch counts once against the per-invocation cap, ARCH.md §16 #37). Each statement keeps its
 * own parameters, so D1's 100-per-statement limit never adds up across views.
 */
export async function countMatchingItemsMany(
  d1: D1Database,
  views: Array<{ libraryId: number | null; filters: ItemFilters }>,
): Promise<number[]> {
  if (!views.length) return [];
  const dbi = db(d1);
  const [first, ...rest] = views.map((v) => dbi.select({ n: count() }).from(s.items).where(itemFilterWhere(v.libraryId, v.filters)));
  const results = await dbi.batch([first!, ...rest]);
  return results.map((rows) => rows[0]?.n ?? 0);
}

export async function listItems(
  d1: D1Database,
  libraryId: number | null, // null = across all shelves (share views)
  f: ItemFilters = {},
  reader?: ReaderFilter, // the signed-in shelf's "Read by" — never a share's (see ReaderFilter)
  // How many items `f` and `reader` select, when the caller already counted them: an unfiltered shelf's count is
  // listLibraries()'s, which the shelf page has read anyway. Saves counting every item on the shelf again (§16 #68).
  knownTotal?: number,
  stale?: StaleFilter, // the signed-in shelf's decluttering filters (§16 #81) — never a share's, like `reader`
): Promise<{ items: Item[]; total: number; page: number; pages: number }> {
  const dbi = db(d1);
  const where = itemFilterWhere(libraryId, f, reader, stale);

  const order =
    f.sort === 'wanted' && f.wantedBy !== undefined
      ? [
          sql`(SELECT ${s.wants.createdAt} FROM ${s.wants} WHERE ${s.wants.itemId} = ${s.items.id} AND ${s.wants.userId} = ${f.wantedBy}) DESC`,
          desc(s.items.id),
        ]
      : f.sort === 'title'
      ? [asc(s.items.title)]
      : f.sort === 'author'
        ? [sql.raw(`${CREATORS_SQL} = ''`), sql.raw(AUTHOR_SORT_SQL), sql`lower(${s.items.creators})`, asc(s.items.title)]
      : f.sort === 'rating'
        ? [sql`${s.items.rating} IS NULL, ${s.items.rating} DESC`, asc(s.items.title)]
        : f.sort === 'completed'
          ? [sql`${s.items.completedOn} IS NULL, ${s.items.completedOn} DESC`, asc(s.items.title)]
          : [desc(s.items.addedAt), desc(s.items.id)];

  const total = knownTotal ?? (await dbi.select({ n: count() }).from(s.items).where(where))[0]?.n ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, f.page ?? 1), pages);

  const items = await dbi
    .select()
    .from(s.items)
    .where(where)
    .orderBy(...order)
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE);

  return { items, total, page, pages };
}

export async function getItem(d1: D1Database, id: number): Promise<Item | null> {
  const [i] = await db(d1).select().from(s.items).where(eq(s.items.id, id));
  return i ?? null;
}

/**
 * An item and the reads its status and dates stand for (readsFromColumns), and the review its rating and review
 * stand for, in one batch — both its adder's (added_by; nobody's when it has none). The app adds items through
 * createItemWithTags and the imports; tests seed through this, so what they seed is shaped as the app would have
 * made it.
 */
export async function createItem(d1: D1Database, values: NewItem): Promise<Item> {
  assertItemText(values); // the last guard (§16 #123)
  const reads = readsFromColumns(values.status ?? 'not_started', values.beganOn, values.completedOn);
  const reviews = stampReviews(reviewsFromColumns(values));
  const q = db(d1).insert(s.items).values(withReviewState(withReadState(values, reads), reviews)).returning({ id: s.items.id }).toSQL();
  const [created] = await d1.batch([
    d1.prepare(q.sql).bind(...q.params),
    ...readInsertStatements(d1, 'newest', reads, values.addedBy ?? null),
    refreshReadState(d1, 'newest'),
    ...reviewInsertStatements(d1, 'newest', reviews, values.addedBy ?? null),
    refreshReviewState(d1, 'newest'),
  ]);
  const id = (created?.results[0] as { id: number } | undefined)?.id;
  const item = id ? await getItem(d1, id) : null;
  if (!item) throw new Error('failed to create item');
  return item;
}

/** Who is writing an item (ARCH.md §16 #84): the member's id and session key, for the history triggers; null when nobody is. */
export type Writer = Deleter;

/**
 * `writes` between the statements that set and clear the `acting` row (§16 #84), so the item-history triggers know who
 * — one batch, one transaction, so no other request ever sees the row. With nobody writing, the writes as they are.
 */
export function asWriter(d1: D1Database, who: Writer | undefined, writes: D1PreparedStatement[]): D1PreparedStatement[] {
  // every item write also lets the history past HISTORY_DAYS go — one indexed delete, so retention holds without a page
  const sweep = d1.prepare(`DELETE FROM item_history WHERE at < datetime('now', '-${HISTORY_DAYS} days')`);
  // and the trash's snapshots past TRASH_DAYS (§16 #74) — the private part: notes, location, borrowers, everyone's
  // reads — so that retention holds in a household that deletes nothing for a month and never opens the page. The
  // line stays, with its cover's key, for the next delete, or the next button pressed on the Trash page, to purge with the object (never a visit: a GET
  // writes nothing, §16 #120): a statement has no
  // hand to delete objects with. A restore is refused by the row's date, whatever it holds.
  const letGo = d1.prepare(`UPDATE trash SET payload = '{}' WHERE deleted_at < datetime('now', '-${TRASH_DAYS} days') AND payload <> '{}'`);
  if (!who) return [...writes, sweep, letGo];
  return [
    d1.prepare('INSERT OR REPLACE INTO acting (id, user_id, session_key) VALUES (1, ?1, ?2)').bind(who.id, who.sessionKey),
    ...writes,
    sweep,
    letGo,
    d1.prepare('DELETE FROM acting WHERE id = 1'),
  ];
}

export async function updateItem(d1: D1Database, id: number, values: Partial<NewItem>, who?: Writer): Promise<void> {
  assertItemText(values); // only the columns this write sets (§16 #123)
  const q = db(d1)
    .update(s.items)
    .set({ ...values, updatedAt: sql`(datetime('now'))` })
    .where(eq(s.items.id, id))
    .toSQL();
  await d1.batch(asWriter(d1, who, [d1.prepare(q.sql).bind(...q.params)]));
}

/**
 * Writes what "Refresh from Discogs" filled in (§16 #55) — only if the fields it read are still as it read them.
 * The Discogs request between the read and this write takes a moment; an edit saved meanwhile would otherwise be
 * replaced wholesale by a `details` built from the older copy. False when something changed: nothing is written.
 */
export async function applyPressingFill(
  d1: D1Database,
  id: number,
  before: Pick<Item, 'details' | 'publisher' | 'published' | 'length'>,
  after: Pick<Item, 'details' | 'publisher' | 'published' | 'length'>,
  who?: Writer,
): Promise<boolean> {
  const stmt = d1
    .prepare(
      `UPDATE items SET details = ?1, publisher = ?2, published = ?3, length = ?4, updated_at = datetime('now')
       WHERE id = ?5 AND details = ?6 AND publisher IS ?7 AND published IS ?8 AND length IS ?9`,
    )
    .bind(after.details, after.publisher, after.published, after.length, id, before.details, before.publisher, before.published, before.length);
  const results = await d1.batch(asWriter(d1, who, [stmt]));
  return (results[who ? 1 : 0]?.meta.changes ?? 0) > 0;
}

/**
 * Writes what "Refresh from BGG" filled in (§16 #60) — only if the game's details and length are still as it read
 * them, so an edit saved while BGG was asked wins. False when something changed: nothing is written.
 */
export async function applyGameFill(
  d1: D1Database,
  id: number,
  before: Pick<Item, 'details' | 'length'>,
  after: Pick<Item, 'details' | 'length'>,
  who?: Writer,
): Promise<boolean> {
  const stmt = d1
    .prepare(
      `UPDATE items SET details = ?1, length = ?2, updated_at = datetime('now')
       WHERE id = ?3 AND media_type = 'boardgame' AND details = ?4 AND length IS ?5`,
    )
    .bind(after.details, after.length, id, before.details, before.length);
  const results = await d1.batch(asWriter(d1, who, [stmt]));
  return (results[who ? 1 : 0]?.meta.changes ?? 0) > 0;
}

/**
 * Deletes an item into the trash (§16 #74), and its series with it if it was the series' last volume here (§16 #52).
 * The cover keys of trash rows purged on the way, for the caller to delete the objects.
 */
export async function deleteItem(d1: D1Database, id: number, deletedBy: Deleter = null): Promise<string[]> {
  return (await trashItems(d1, [id], deletedBy)).expired;
}

/**
 * `items.id` and `items.copies`, written out with their table. Drizzle writes a column inside a single-table select's
 * `sql` field bare ("id"), and inside a subquery a bare name means the subquery's own table first: `"item_id" = "id"`
 * under `FROM loans` compares loans.item_id with loans.id. WHERE and ORDER BY qualify their columns; select fields
 * don't, so a correlated subquery there names the outer row through these.
 */
const OUTER_ITEM_ID = sql.raw('"items"."id"');

const OUTER_ITEM_COPIES = sql.raw('"items"."copies"');

/** On someone's want list and not owned — the "Wanted" badge (§16 #53) — as a select field of a query over items. */
const wantedField = () => sql`${OUTER_ITEM_COPIES} = 0 AND EXISTS (SELECT 1 FROM ${s.wants} WHERE ${s.wants.itemId} = ${OUTER_ITEM_ID})`;

/** The newest items, with the badges a shelf gives them — "Lent", and "Wanted" beside "Not owned" (§16 #53) — in the same query. */
export async function recentItems(d1: D1Database, limit = 12): Promise<Array<Item & { onLoan: boolean; wanted: boolean }>> {
  return db(d1)
    .select({
      ...getTableColumns(s.items),
      onLoan: sql`EXISTS (SELECT 1 FROM ${s.loans} WHERE ${s.loans.itemId} = ${OUTER_ITEM_ID} AND ${s.loans.returnedOn} IS NULL)`.mapWith(Boolean),
      wanted: wantedField().mapWith(Boolean),
    })
    .from(s.items)
    .orderBy(desc(s.items.addedAt), desc(s.items.id))
    .limit(limit);
}

/** What the Overview's "Read next" card shows of its pick. */
export type ReadNextPick = Pick<Item, 'id' | 'title' | 'creators' | 'coverKey' | 'copies' | 'mediaType'> & { wanted: boolean };

/**
 * A random book for `readerId` to read next, or null when there is none: any book, owned or not, that they haven't
 * finished and aren't reading now — their own reads only, so someone else's finish or open read doesn't take a book
 * out, and a read they stopped doesn't either. `notId` (the pick just shown) sorts last, so "Another" never shows it
 * again while any other book qualifies, and still shows it when it's the only one. One call; the pool is filtered by
 * the reads index.
 *
 * The pick is the book with the least random key, kept in one pass: with a single `min()` in the query, SQLite takes
 * the other columns from the row that holds it. `ORDER BY random() LIMIT 1` picked the same way, uniformly, but D1
 * counts every row a sort passes through as read again, so it read the pool twice (§16 #68). Each key is
 * `random() >> 2`, within ±2^61; `notId`'s has 2^62 added, so it is least only when it is alone, and nothing overflows.
 * Only whether there was a key comes back — a key is wider than a JavaScript number holds — and with no book in the
 * pool there wasn't: the one row the aggregate returns is all NULL, and there is no pick.
 */
export async function pickNextRead(d1: D1Database, readerId: number, notId: number | null = null): Promise<ReadNextPick | null> {
  const [row] = await db(d1)
    .select({
      id: s.items.id,
      title: s.items.title,
      creators: s.items.creators,
      coverKey: s.items.coverKey,
      copies: s.items.copies,
      mediaType: s.items.mediaType,
      // the "Wanted" badge beside "Not owned" (§16 #53), in the same query
      wanted: wantedField().mapWith(Boolean),
      none: sql<number>`min((random() >> 2)${notId === null ? sql`` : sql` + (${OUTER_ITEM_ID} = ${notId}) * 4611686018427387904`}) IS NULL`,
    })
    .from(s.items)
    .where(
      and(
        eq(s.items.mediaType, 'book'),
        sql`NOT EXISTS (SELECT 1 FROM ${s.reads} WHERE ${s.reads.itemId} = ${s.items.id} AND ${s.reads.readerId} = ${readerId} AND ${s.reads.status} IN ('completed', 'in_progress'))`,
      ),
    );
  if (!row || row.none) return null;
  const { none: _none, ...pick } = row;
  return pick;
}

// ---------- tags ----------

export function normalizeTags(names: string[]): string[] {
  return [...new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean))];
}

/**
 * The statements that link an item to `names`, adding any tag not seen before. `item` is its id, or
 * 'newest' for an item inserted earlier in the same batch: rowids only grow, and nothing else writes inside
 * a batch, so the newest item is that one.
 */
export function tagLinkStatements(d1: D1Database, item: number | 'newest', names: string[]): D1PreparedStatement[] {
  const normalized = normalizeTags(names);
  if (!normalized.length) return [];
  const json = JSON.stringify(normalized);
  const itemRef = item === 'newest' ? '(SELECT max(id) FROM items)' : '?2';
  const params = item === 'newest' ? [json] : [json, item];
  return [
    // "WHERE true" keeps SQLite from reading ON CONFLICT as a join constraint
    d1.prepare('INSERT INTO tags (name) SELECT value FROM json_each(?1) WHERE true ON CONFLICT (name) DO NOTHING').bind(json),
    d1
      .prepare(
        `INSERT INTO item_tags (item_id, tag_id) SELECT ${itemRef}, id FROM tags
         WHERE name IN (SELECT value FROM json_each(?1)) ON CONFLICT DO NOTHING`,
      )
      .bind(...params),
  ];
}

/**
 * Makes an item's tags exactly `names`, in one batch. It cleared the old links, then added the new ones, as
 * separate calls, so a failure partway left the item with no tags until it was saved again.
 */
export async function setItemTags(d1: D1Database, itemId: number, names: string[]): Promise<void> {
  assertTags(names);
  await d1.batch([d1.prepare('DELETE FROM item_tags WHERE item_id = ?1').bind(itemId), ...tagLinkStatements(d1, itemId, names)]);
}

/**
 * A new item, its tags, and the read and review the form's status, dates, rating and review stand for — the adder's
 * (§16 #43) — in one batch: a failure between them saved it without them, and the person's second try saved it
 * twice. `wantedBy`: "Want it" on a scan or search result (§16 #53) — the item joins that member's want list in the
 * same batch. `before` and `after`: statements of the same change that go first and last in that batch — a
 * recommendation taken onto the want list (§16 #58) claims itself first, so a claim that can't be made writes nothing.
 * Returns its id.
 */
export async function createItemWithTags(
  d1: D1Database,
  values: NewItem,
  names: string[],
  series: SeriesDraft | null = null,
  opts: { wantedBy?: number; before?: D1PreparedStatement[]; after?: D1PreparedStatement[]; editions?: EditionDraft[] } = {},
): Promise<number> {
  // the last guard behind every route's own check (§16 #123): nothing over its limit is written by a caller that forgot
  assertItemText(values);
  assertTags(names);
  const reads = readsFromColumns(values.status ?? 'not_started', values.beganOn, values.completedOn);
  const reviews = stampReviews(reviewsFromColumns(values));
  const q = db(d1)
    .insert(s.items)
    .values(withSeries(withReviewState(withReadState(values, reads), reviews), series))
    .returning({ id: s.items.id })
    .toSQL();
  const upsert = seriesUpsert(d1, series);
  const before = opts.before ?? [];
  const results = await d1.batch([
    ...before,
    ...upsert,
    d1.prepare(q.sql).bind(...q.params),
    ...tagLinkStatements(d1, 'newest', names),
    ...readInsertStatements(d1, 'newest', reads, values.addedBy ?? null),
    refreshReadState(d1, 'newest'),
    ...reviewInsertStatements(d1, 'newest', reviews, values.addedBy ?? null),
    refreshReviewState(d1, 'newest'),
    ...(opts.wantedBy !== undefined ? wantInsertStatements(d1, 'newest', [{ userId: opts.wantedBy, at: null }]) : []),
    ...editionInsertStatements(d1, 'newest', opts.editions ?? []),
    ...(opts.after ?? []),
  ]);
  const row = results[before.length + upsert.length]?.results[0] as { id: number } | undefined;
  if (!row) throw new Error('failed to create item');
  return row.id;
}

/**
 * Items from a run of scans (ARCH.md §16 #94): each a bare record as its lookup described it — no cover, no tags, no
 * reads or review — in one batch, so a request's twenty land whole or not at all. `who` is the member adding them,
 * for the history triggers (#84: a creation records nothing, but the marker and the sweeps ride as with every item
 * write). Their activity to connections is today's, as an Add from the page is — not an import's. Returns the ids
 * in the rows' order, from the batch's own results.
 */
export async function addScannedItems(d1: D1Database, rows: Array<{ item: NewItem; series?: SeriesDraft | null }>, who?: Writer): Promise<number[]> {
  if (!rows.length) return [];
  const writes: D1PreparedStatement[] = [];
  const itemAt: number[] = []; // each row's insert, as an index into the batch's results
  for (const r of rows) {
    assertItemText(r.item); // a provider's text arrives fitted (fitCandidate, §16 #123)
    const q = db(d1)
      .insert(s.items)
      .values(withSeries(withReviewState(withReadState(r.item, []), []), r.series))
      .returning({ id: s.items.id })
      .toSQL();
    writes.push(...seriesUpsert(d1, r.series));
    itemAt.push(writes.length + (who ? 1 : 0)); // asWriter's marker leads the batch when someone is writing
    writes.push(d1.prepare(q.sql).bind(...q.params));
  }
  const results = await d1.batch(asWriter(d1, who, writes));
  return rows.map((_, i) => (results[itemAt[i]!]?.results[0] as { id: number }).id);
}

/**
 * What the edit form says about its person's reading (§16 #43): it describes that person's read that decides their
 * status. `clearReads` is "Not started" for an item with no Reading section to delete reads from — a record, a board
 * game — whose reads of theirs then go (the route allows it only there).
 */
export type FormRead = { status: ItemStatus; beganOn: string | null; completedOn: string | null; clearReads?: boolean };

/** What the edit form says about its person's rating and review. Both empty means they have none. */
export type FormReview = { rating: number | null; review: string | null };

/**
 * An edit, the item's new tags, and what the form says about its person's reading and review, in one batch, so a
 * failure can't save one without the others. The form's status and dates edit that person's read that decides their
 * status — their last finished one, or their open one, or their last stopped one — or make their first read; its
 * rating and review are theirs. items.status, rating and their neighbours are then recomputed from everyone's reads
 * and reviews, never written from the form. "Not started" writes no read: the route refuses it for a book with
 * reads. `person` is who is editing: the reads and review are theirs whoever else has any.
 *
 * A `copies` given never goes below what is out on loan (§16 #13), and never counts a copy while a borrow is open
 * (§16 #82) — both checked in the statement: it sets NULL instead, the column's NOT NULL fails the whole batch, and
 * D1 rolls a batch back, so a refused count saves nothing of the form — tags, reads and review included — rather
 * than everything but the count. False then: the route reads what refused it and says so.
 */
export async function updateItemWithTags(
  d1: D1Database,
  id: number,
  values: Partial<NewItem>,
  names: string[],
  formRead?: FormRead,
  person: number | null = null,
  formReview?: FormReview,
  series?: SeriesDraft | null, // undefined leaves the item's series as it is; null takes it out of one (§16 #52)
  editions?: EditionDraft[], // undefined leaves "also held as" as it is; a list replaces it (§16 #75)
  who?: Writer, // who is saving, for the item's history (§16 #84)
): Promise<boolean> {
  // the last guard (§16 #123): the columns this write sets, its tags and its review
  assertItemText(values);
  assertTags(names);
  assertText('review', formReview?.review, MAX_REVIEW);
  // reading state and the rating and review come from reads and reviews alone; the series only from `series`
  const {
    status: _s,
    beganOn: _b,
    completedOn: _c,
    readCount: _n,
    rereading: _r,
    progressPage: _p,
    rating: _g,
    review: _v,
    seriesId: _i,
    seriesNumber: _k,
    ...rest
  } = values;
  const copies = rest.copies;
  const guarded: Partial<NewItem> =
    copies === undefined || copies === null
      ? rest
      : {
          ...rest,
          // an SQL value where the row's shape says a number, as withSeries does for the series' id
          copies: sql`CASE WHEN ${copies} >= (SELECT count(*) FROM loans WHERE item_id = ${s.items.id} AND returned_on IS NULL)
                 AND (${copies} = 0 OR NOT EXISTS (SELECT 1 FROM borrows WHERE item_id = ${s.items.id} AND returned_on IS NULL))
            THEN ${copies} ELSE NULL END` as unknown as number,
        };
  const q = db(d1)
    .update(s.items)
    .set({ ...(series === undefined ? guarded : withSeries(guarded, series)), updatedAt: sql`(datetime('now'))` })
    .where(eq(s.items.id, id))
    .toSQL();
  try {
    await d1.batch(asWriter(d1, who, [
      ...seriesUpsert(d1, series),
      d1.prepare(q.sql).bind(...q.params),
      // the series it left, if this was that series' last volume
      ...(series === undefined ? [] : [pruneSeries(d1)]),
      d1.prepare('DELETE FROM item_tags WHERE item_id = ?1').bind(id),
      ...tagLinkStatements(d1, id, names),
      ...(editions ? [d1.prepare('DELETE FROM editions WHERE item_id = ?1').bind(id), ...editionInsertStatements(d1, id, editions)] : []),
      ...(formRead ? formReadStatements(d1, id, person, formRead) : []),
      refreshReadState(d1, [id]),
      // reads first, as everywhere: a rating given with a finish is dated by it inside an import (§16 #40)
      ...(formReview ? reviewWriteStatements(d1, id, person, formReview, 'replace') : []),
      refreshReviewState(d1, [id]),
      redateReviewActivity(d1, [id]),
    ]));
  } catch (err) {
    if (refusedBy(err, 'items.copies')) return false;
    throw err;
  }
  return true;
}

export async function tagsForItem(d1: D1Database, itemId: number): Promise<string[]> {
  const rows = await db(d1)
    .select({ name: s.tags.name })
    .from(s.itemTags)
    .innerJoin(s.tags, eq(s.itemTags.tagId, s.tags.id))
    .where(eq(s.itemTags.itemId, itemId))
    .orderBy(asc(s.tags.name));
  return rows.map((r) => r.name);
}

export async function tagsForItems(d1: D1Database, itemIds: number[]): Promise<Map<number, string[]>> {
  const result = new Map<number, string[]>();
  if (!itemIds.length) return result;
  const rows = (
    await Promise.all(
      chunked(itemIds).map((ids) =>
        db(d1)
          .select({ itemId: s.itemTags.itemId, name: s.tags.name })
          .from(s.itemTags)
          .innerJoin(s.tags, eq(s.itemTags.tagId, s.tags.id))
          .where(inArray(s.itemTags.itemId, ids)),
      ),
    )
  ).flat();
  for (const r of rows) {
    const list = result.get(r.itemId) ?? [];
    list.push(r.name);
    result.set(r.itemId, list);
  }
  return result;
}

export async function listTagsWithCounts(d1: D1Database): Promise<Array<{ name: string; n: number }>> {
  return db(d1)
    .select({ name: s.tags.name, n: count(s.itemTags.itemId) })
    .from(s.tags)
    .leftJoin(s.itemTags, eq(s.tags.id, s.itemTags.tagId))
    .groupBy(s.tags.id)
    .orderBy(asc(s.tags.name));
}

// ---------- full-text search ----------

/**
 * The year an item's `published` names, in SQL: the four digits it starts with ("2019", "2019-05-01") or ends with
 * ("May 2019", "c. 1999"), else NULL. The page's yearOf() reads the first four digits anywhere; SQLite has no regex,
 * and these two shapes are what providers and files write.
 */
const PUBLISHED_YEAR_SQL = `CASE WHEN published GLOB '[0-9][0-9][0-9][0-9]*' THEN CAST(substr(published, 1, 4) AS INTEGER)
       WHEN published GLOB '*[0-9][0-9][0-9][0-9]' THEN CAST(substr(published, -4) AS INTEGER) END`;

/**
 * FTS5 lives outside Drizzle's DSL; ids come from a raw query, rows from Drizzle. The query's operators (§16 #80,
 * src/lib/search.ts) are applied inside that one id query: title: and author: as FTS5 column filters, tag:, status:,
 * year:, lang: and type: as a subquery on `items` — so a narrowed search still finds up to `limit` items, and the
 * page makes the same two calls whatever was typed. A query of operators alone lists by title instead of by rank.
 */
export async function searchItems(d1: D1Database, query: string, limit = 50, reader?: ReaderFilter): Promise<Item[]> {
  const found = searchIdQuery(query, limit, reader);
  if (!found) return [];
  const idRows = await d1
    .prepare(found.sql)
    .bind(...found.params)
    .all<{ id: number }>();
  const ids = idRows.results.map((r) => r.id);
  if (!ids.length) return [];
  const rows = await db(d1).select().from(s.items).where(inArray(s.items.id, ids));
  const pos = new Map(ids.map((id, i) => [id, i]));
  return rows.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
}

/**
 * The one id query a search is: the ids of up to `limit` items, best first, with its parameters — null when the query
 * asks for nothing. searchItems() runs it and reads the rows; the command palette (§16 #111) joins the few columns it
 * shows onto it, inside its one batch.
 */
function searchIdQuery(query: string, limit: number, reader?: ReaderFilter): { sql: string; params: unknown[] } | null {
  const parsed = parseSearch(query);
  const match = ftsMatch(parsed);
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `?${params.length}`;
  };
  const conds: string[] = [];
  for (const tag of parsed.tags) {
    conds.push(`id IN (SELECT item_id FROM item_tags INNER JOIN tags ON tags.id = item_tags.tag_id WHERE tags.name = ${p(tag)})`);
  }
  if (parsed.statuses.length) {
    // the twin of statusWhere(): In progress holds a re-read (§16 #64)
    const list = parsed.statuses.map(p).join(', ');
    conds.push(parsed.statuses.includes('in_progress') ? `(status IN (${list}) OR rereading = 1)` : `status IN (${list})`);
  }
  if (parsed.years.length) {
    conds.push(`(${parsed.years.map((y) => `${PUBLISHED_YEAR_SQL} BETWEEN ${p(y.from)} AND ${p(y.to)}`).join(' OR ')})`);
  }
  if (parsed.languages.length) {
    // an item with no language of its own is in the household's (§16 #76), as its pill says
    conds.push(
      `coalesce(language, (SELECT language FROM site_settings WHERE id = 1), ${p(DEFAULT_LANGUAGE)}) IN (${parsed.languages.map(p).join(', ')})`,
    );
  }
  if (parsed.types.length) conds.push(`media_type IN (${parsed.types.map(p).join(', ')})`);
  if (!match && !conds.length) return null;
  // "Read by" narrows the match inside the query too, so a filtered search still finds up to `limit` items
  const readerSql = (idCol: string) => {
    if (!reader) return '';
    const status = reader.mode === 'reading' ? 'in_progress' : 'completed';
    const who = reader.readerId === null ? '' : ` AND reader_id = ${p(reader.readerId)}`;
    return `AND ${idCol} ${reader.mode === 'unfinished' ? 'NOT IN' : 'IN'} (SELECT item_id FROM reads WHERE status = ${p(status)}${who})`;
  };
  const idSql = match
    ? `SELECT rowid AS id FROM items_fts WHERE items_fts MATCH ${p(match)} ${
        conds.length ? `AND rowid IN (SELECT id FROM items WHERE ${conds.join(' AND ')})` : ''
      } ${readerSql('rowid')} ORDER BY rank LIMIT ${p(limit)}`
    : `SELECT id FROM items WHERE ${conds.join(' AND ')} ${readerSql('id')} ORDER BY title COLLATE NOCASE, id LIMIT ${p(limit)}`;
  return { sql: idSql, params };
}

// ---------- the command palette (ARCH.md §16 #111) ----------

export type PaletteItem = { id: number; title: string; creators: string | null; mediaType: MediaType; shelf: string | null };
export type PaletteMatches = {
  items: PaletteItem[];
  shelves: Array<{ id: number; name: string }>;
  tags: string[];
  creators: string[];
  series: Array<{ id: number; name: string }>;
};

/** How many creators strings the palette reads to find a few names in: distinct ones, so one prolific author is one row. */
const PALETTE_CREATOR_ROWS = 40;

/**
 * Everything the palette offers for what was typed, in ONE D1 call — a batch of up to five statements, a few rows each.
 * Items are the search page's own id query (the full-text index, operators and all) with the columns a row shows
 * joined on, best first; creators come from the index's `creators` column — there is no creators table (§16 #72) — as
 * distinct strings, split and matched here; shelves, tags and series are substring matches on their own small tables.
 * Publishers are left out: no index holds `items.publisher`, so matching one is a pass over every item on every pause
 * in typing — a row read per item, which is what D1's free plan rations (§16 #68); the Publishers page, one of the palette's pages,
 * narrows by name.
 * Signed-in only: the index matches notes and `location`, so nothing here may ever serve a share page or a connection.
 */
export async function paletteMatches(d1: D1Database, query: string, limits: { items: number; others: number } = { items: 6, others: 4 }): Promise<PaletteMatches> {
  const out: PaletteMatches = { items: [], shelves: [], tags: [], creators: [], series: [] };
  const needle = query.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle) return out;
  const statements: D1PreparedStatement[] = [];
  const take: Array<(rows: unknown[]) => void> = [];
  const add = <T>(statement: D1PreparedStatement, read: (rows: T[]) => void) => {
    statements.push(statement);
    take.push(read as (rows: unknown[]) => void);
  };

  const found = searchIdQuery(query, limits.items);
  if (found) {
    // CROSS JOIN: SQLite never reorders one, so the hits — sorted and cut by the subquery — stay the outer loop and
    // the rows come back best first, as the search page lists them
    add<PaletteItem>(
      d1
        .prepare(
          `SELECT i.id AS id, i.title AS title, i.creators AS creators, i.media_type AS mediaType,
                  (SELECT name FROM libraries WHERE id = i.library_id) AS shelf
           FROM (${found.sql}) hits CROSS JOIN items i ON i.id = hits.id`,
        )
        .bind(...found.params),
      (rows) => {
        out.items = rows;
      },
    );
  }

  // creators: the words typed, as prefixes in the index's creators column; a name is kept when it holds every word
  const parsed = parseSearch(query);
  const words = [...parsed.text, ...parsed.author];
  const creatorMatch = ftsMatch({ text: [], title: [], author: words, tags: [], statuses: [], years: [], languages: [], types: [] });
  if (creatorMatch) {
    add<{ creators: string | null }>(
      d1.prepare('SELECT DISTINCT creators FROM items_fts WHERE items_fts MATCH ?1 LIMIT ?2').bind(creatorMatch, PALETTE_CREATOR_ROWS),
      (rows) => {
        const keys = words.map(nameKey).filter(Boolean);
        const seen = new Set<string>();
        for (const r of rows) {
          for (const name of splitCreators(r.creators)) {
            const key = nameKey(name);
            if (seen.has(key) || !keys.every((w) => key.includes(w))) continue;
            seen.add(key);
            if (out.creators.length < limits.others) out.creators.push(name.replace(/\s+/g, ' ').trim());
          }
        }
      },
    );
  }

  // Shelves and series are matched here, not in SQL: SQLite's lower() folds ASCII only, so a shelf called "Österreich"
  // would meet neither "österreich" nor its own name as typed, the needle being folded already. Each statement reads
  // its whole small table either way — instr() uses no index — so D1 reads the same rows; the folding is JavaScript's,
  // as the needle's is. Earliest match first, then by name.
  const named = <T extends { id: number; name: string }>(rows: T[]): T[] =>
    rows
      .map((row) => ({ row, at: row.name.replace(/\s+/g, ' ').toLowerCase().indexOf(needle) }))
      .filter((m) => m.at >= 0)
      .sort((x, y) => x.at - y.at || x.row.name.localeCompare(y.row.name, 'en', { sensitivity: 'base' }) || x.row.id - y.row.id)
      .slice(0, limits.others)
      .map((m) => m.row);
  add<{ id: number; name: string }>(d1.prepare('SELECT id, name FROM libraries'), (rows) => {
    out.shelves = named(rows);
  });
  // tags are stored lowercase; one no item carries has no page (/tags/:name is a 404), so it isn't offered
  add<{ name: string }>(
    d1
      .prepare(
        `SELECT name FROM tags WHERE instr(name, ?1) > 0 AND EXISTS (SELECT 1 FROM item_tags WHERE tag_id = tags.id)
         ORDER BY instr(name, ?1), name LIMIT ?2`,
      )
      .bind(needle, limits.others),
    (rows) => {
      out.tags = rows.map((r) => r.name);
    },
  );
  // a series no item is in has no volumes to show, so it isn't offered
  add<{ id: number; name: string }>(d1.prepare('SELECT id, name FROM series WHERE id IN (SELECT series_id FROM items WHERE series_id IS NOT NULL)'), (rows) => {
    out.series = named(rows);
  });
  const results = await d1.batch(statements);
  results.forEach((r, i) => take[i]!((r.results ?? []) as unknown[]));
  return out;
}

/**
 * Id-ordered paging over items for the streaming CSV export, by keyset: the next page starts after the last
 * id seen. OFFSET would read every skipped row again on each page, and D1 bills rows read.
 */
export async function pageItems(
  d1: D1Database,
  opts: { libraryId?: number; afterId: number; limit: number },
): Promise<Item[]> {
  const dbi = db(d1);
  return dbi
    .select()
    .from(s.items)
    .where(and(gt(s.items.id, opts.afterId), opts.libraryId ? eq(s.items.libraryId, opts.libraryId) : undefined))
    .orderBy(asc(s.items.id))
    .limit(opts.limit);
}

/**
 * Tags for every item whose id lies in [fromId, toId]. The export pages through items in id order,
 * so a page is one contiguous id range: one query with two parameters, however large the page,
 * where an IN list would need one parameter per id and, chunked, one query per 90 ids against
 * the 50-query budget. Items outside the page's library filter can come back too; callers look up
 * the ids they have, so those are simply never read.
 */
export async function tagsForIdRange(
  d1: D1Database,
  fromId: number,
  toId: number,
  libraryId?: number,
): Promise<Map<number, string[]>> {
  const result = new Map<number, string[]>();
  const rows = await db(d1)
    .select({ itemId: s.itemTags.itemId, name: s.tags.name })
    .from(s.itemTags)
    .innerJoin(s.tags, eq(s.itemTags.tagId, s.tags.id))
    .where(
      and(
        gte(s.itemTags.itemId, fromId),
        lte(s.itemTags.itemId, toId),
        // scoped to one shelf, a page's id range can span every other shelf's rows too — skip them in SQL
        libraryId ? sql`${s.itemTags.itemId} IN (SELECT id FROM items WHERE library_id = ${libraryId})` : undefined,
      ),
    );
  for (const r of rows) {
    const list = result.get(r.itemId) ?? [];
    list.push(r.name);
    result.set(r.itemId, list);
  }
  return result;
}

// ---------- cover backfill ----------

// Anything short of a cover or a description qualifies: the barcode pass needs an ISBN/UPC, but the
// title-and-author pass works for identifier-less items too, and every matched record carries details.
const backfillable = () => or(isNull(s.items.coverKey), isNull(s.items.description), eq(s.items.description, ''));

export type BackfillCounts = { total: number; noCover: number; noDescription: number };

/**
 * Items that could gain a cover or details: how many in all (what a run walks), and how many lack
 * each. The two gaps overlap, so noCover + noDescription can exceed total. One query either way.
 */
export async function countBackfillable(d1: D1Database): Promise<BackfillCounts> {
  const [row] = await db(d1)
    .select({
      total: count(),
      noCover: sql<number>`coalesce(sum(case when ${s.items.coverKey} is null then 1 else 0 end), 0)`,
      noDescription: sql<number>`coalesce(sum(case when ${s.items.description} is null or ${s.items.description} = '' then 1 else 0 end), 0)`,
    })
    .from(s.items)
    .where(backfillable());
  return { total: row?.total ?? 0, noCover: Number(row?.noCover ?? 0), noDescription: Number(row?.noDescription ?? 0) };
}

/** Cursor-paged (by id) so the client can walk the whole catalog in small batches. */
export async function nextBackfillable(d1: D1Database, afterId: number, limit: number): Promise<Item[]> {
  return db(d1)
    .select()
    .from(s.items)
    .where(and(backfillable(), gt(s.items.id, afterId)))
    .orderBy(asc(s.items.id))
    .limit(limit);
}

// ---------- creators and publishers (ARCH.md §16 #72) ----------

/**
 * Every creator the catalog names, with how many items of each kind: one pass over `creators`, split into people in
 * TypeScript (splitCreators, the twin of YEAR_CREATORS). Reads one row per item that has creators — a 2,000-item
 * catalogue reads 2,000 — once per visit to the index.
 */
export async function listCreators(d1: D1Database): Promise<NameCount[]> {
  const rows = await d1
    .prepare(`SELECT media_type AS mediaType, creators FROM items WHERE creators IS NOT NULL AND trim(creators) <> ''`)
    .all<{ mediaType: MediaType; creators: string }>();
  const counts = new Map<string, NameCount>();
  for (const r of rows.results) for (const name of splitCreators(r.creators)) countName(counts, name, r.mediaType);
  return sortNames([...counts.values()]);
}

/** Every publisher (a record's label), with how many items of each kind: grouped in SQL, one row per name and kind. */
export async function listPublishers(d1: D1Database): Promise<NameCount[]> {
  const rows = await d1
    .prepare(
      `SELECT min(trim(publisher)) AS name, media_type AS mediaType, count(*) AS n FROM items
       WHERE publisher IS NOT NULL AND trim(publisher) <> ''
       GROUP BY lower(trim(publisher)), media_type`,
    )
    .all<{ name: string; mediaType: MediaType; n: number }>();
  const counts = new Map<string, NameCount>();
  for (const r of rows.results) for (let i = 0; i < r.n; i++) countName(counts, r.name, r.mediaType);
  return sortNames([...counts.values()]);
}

export type ByNameRow = Item & { finishedByMe: boolean };

/**
 * Every item one creator is named on, by title, with whether the viewer has finished it. The column holds several
 * people in one string, so SQL narrows to rows that contain the name's last word and TypeScript keeps those where the
 * split names it exactly, without case: "Ann Leckie" is not on "Ann Leckie Jr."'s page, and "Le Guin, Ursula K." is on
 * Ursula K. Le Guin's. SQLite's lower() folds ASCII only, so the narrowing is used only when that word is plain ASCII;
 * "Jens Østergaard" reads every row with creators instead — one row per item, as the index does — and the exact match
 * decides.
 */
export async function itemsByCreator(d1: D1Database, name: string, viewer: number): Promise<ByNameRow[]> {
  const key = nameKey(name);
  if (!key) return [];
  const last = key.split(' ').at(-1) ?? '';
  const narrow = /^[\x00-\x7f]+$/.test(last)
    ? sql`instr(lower(${s.items.creators}), ${last}) > 0`
    : sql`${s.items.creators} IS NOT NULL AND trim(${s.items.creators}) <> ''`;
  const rows = await db(d1)
    .select({ item: s.items, finished: finishedByViewer(viewer) })
    .from(s.items)
    .where(narrow)
    .orderBy(asc(s.items.title), asc(s.items.id));
  return rows
    .filter((r) => splitCreators(r.item.creators).some((n) => nameKey(n) === key))
    .map((r) => ({ ...r.item, finishedByMe: !!r.finished }));
}

/** Every item one publisher put out, by title, with whether the viewer has finished it. An exact name, without case. */
export async function itemsByPublisher(d1: D1Database, name: string, viewer: number): Promise<ByNameRow[]> {
  const key = nameKey(name);
  if (!key) return [];
  const rows = await db(d1)
    .select({ item: s.items, finished: finishedByViewer(viewer) })
    .from(s.items)
    .where(sql`lower(trim(${s.items.publisher})) = ${key}`)
    .orderBy(asc(s.items.title), asc(s.items.id));
  return rows.filter((r) => nameKey(r.item.publisher ?? '') === key).map((r) => ({ ...r.item, finishedByMe: !!r.finished }));
}

/** Whether the viewer has a finished read of the item — as seriesWithVolumes() asks it. */
const finishedByViewer = (viewer: number) =>
  sql<number>`EXISTS (SELECT 1 FROM reads r WHERE r.item_id = "items"."id" AND r.reader_id = ${viewer} AND r.status = 'completed')`.as(
    'finished_by_me',
  );

/**
 * Points an item at a cover, or at none (§16 #73): the key it had before, so the caller can delete that object. One
 * batch — a RETURNING clause sees the row as updated, so the old key is read in the statement before the write.
 */
export async function setCover(d1: D1Database, id: number, coverKey: string | null, who?: Writer): Promise<{ before: string | null } | null> {
  const results = await d1.batch(asWriter(d1, who, [
    d1.prepare('SELECT cover_key AS before FROM items WHERE id = ?1').bind(id),
    d1.prepare(`UPDATE items SET cover_key = ?2, updated_at = datetime('now') WHERE id = ?1`).bind(id, coverKey),
  ]));
  const [was, did] = results.slice(who ? 1 : 0);
  const row = (was?.results?.[0] as { before: string | null } | undefined) ?? null;
  return row && did?.meta?.changes ? row : null;
}

// ---------- new from authors you've finished (ARCH.md §16 #78) ----------

/**
 * The authors of the books a member has finished, most finished first: the creators of each book with one of their
 * completed reads, split into people (splitCreators), each counted once per book. One query, reading only their
 * finished reads.
 */
export async function finishedAuthors(d1: D1Database, userId: number, limit = 20): Promise<Array<{ name: string; books: number }>> {
  const rows = (
    await d1
      .prepare(
        `SELECT DISTINCT i.id, i.creators FROM reads r JOIN items i ON i.id = r.item_id
         WHERE r.reader_id = ?1 AND r.status = 'completed' AND i.media_type = 'book' AND i.creators IS NOT NULL`,
      )
      .bind(userId)
      .all<{ id: number; creators: string }>()
  ).results;
  const counts = new Map<string, { name: string; books: number }>();
  for (const r of rows) {
    for (const name of splitCreators(r.creators)) {
      const key = nameKey(name);
      const c = counts.get(key) ?? { name, books: 0 };
      c.books += 1;
      counts.set(key, c);
    }
  }
  return [...counts.values()].sort((a, b) => b.books - a.books || a.name.localeCompare(b.name, 'en')).slice(0, limit);
}

/** The catalog's books that name an author, lightly: id, title, creators and ISBN, for telling a found work from one already here. */
export async function booksNamed(d1: D1Database, author: string): Promise<Array<{ id: number; title: string; creators: string | null; isbn13: string | null }>> {
  const key = nameKey(author);
  if (!key) return [];
  const last = key.split(' ').at(-1) ?? '';
  const narrow = /^[\x00-\x7f]+$/.test(last) ? sql`instr(lower(${s.items.creators}), ${last}) > 0` : sql`${s.items.creators} IS NOT NULL`;
  const rows = await db(d1)
    .select({ id: s.items.id, title: s.items.title, creators: s.items.creators, isbn13: s.items.isbn13 })
    .from(s.items)
    .where(and(eq(s.items.mediaType, 'book'), narrow));
  return rows.filter((r) => splitCreators(r.creators).some((n) => nameKey(n) === key));
}
