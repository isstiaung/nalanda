// Shelves, their totals and saved views — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { asc, eq, getTableColumns, sql } from 'drizzle-orm';
import { isCurrencyCode, type CurrencyTotal } from '../../lib/money';
import * as s from '../schema';
import type { CustomField, Library, MediaType } from '../schema';
import { db } from './core';
import { settingsOf, SITE_DEFAULTS, type SiteSettings } from './settings';
import { pruneSeries } from './series';
import { type Deleter, expiredKeys, purgeStatements, trashStatements } from './trash';
import { assertText } from '../../lib/limits';

// ---------- libraries ----------

/**
 * Every shelf, with how many items it holds — one statement. The sidebar shows it on every signed-in page, so a page
 * that lists the shelves itself hands its list to page() rather than counting again (§16 #68). The counts read every
 * item's index entry once: about one row read per item, the floor of a signed-in page.
 */
export async function listLibraries(d1: D1Database): Promise<Array<Library & { itemCount: number }>> {
  return db(d1)
    .select({
      ...getTableColumns(s.libraries),
      // written out with its table: a bare "id" inside the subquery would be the item's (see OUTER_ITEM_ID)
      itemCount: sql<number>`(SELECT count(*) FROM "items" WHERE "items"."library_id" = "libraries"."id")`.mapWith(Number),
    })
    .from(s.libraries)
    .orderBy(asc(s.libraries.position), asc(s.libraries.id));
}

/**
 * A shelf's totals (§16 #61): how many items, of which types, and what the household paid for those with a price —
 * one sum per currency, never added across currencies (no exchange rates are invented). `priced` counts the items
 * with a price in any currency.
 */
export type ShelfTotals = {
  items: number;
  byType: Array<{ mediaType: MediaType; count: number }>;
  paid: CurrencyTotal[];
  priced: number;
};

/** The household's items of one type, held (copies > 0) and not (copies = 0) — the Overview's counts. */
export type Holding = { mediaType: MediaType; owned: number; notOwned: number };

type Totals = { shelves: Map<number, ShelfTotals>; currency: string | null };

type ShelfTypeRow = { libraryId: number; mediaType: MediaType; n: number; owned: number; notOwned: number };

/**
 * shelfTotals()'s batch: the items by shelf and type — with how many of them are held, which is what the Overview's
 * holdings add up — what the household paid, and its currency. The first is read in idx_items_library_type's order, so
 * it groups without a sort (§16 #68); the second reads the priced items only (idx_items_paid).
 */
function shelfTotalsStatements(d1: D1Database, libraryId?: number): D1PreparedStatement[] {
  const where = libraryId === undefined ? '' : 'WHERE library_id = ?1';
  const bind = (st: D1PreparedStatement) => (libraryId === undefined ? st : st.bind(libraryId));
  return [
    bind(
      d1.prepare(
        `SELECT library_id AS libraryId, media_type AS mediaType, count(*) AS n,
           sum(CASE WHEN copies > 0 THEN 1 ELSE 0 END) AS owned, sum(CASE WHEN copies = 0 THEN 1 ELSE 0 END) AS notOwned
         FROM items ${where} GROUP BY library_id, media_type`,
      ),
    ),
    bind(
      d1.prepare(
        `SELECT library_id AS libraryId, purchase_currency AS currency, count(*) AS n, CAST(sum(purchase_price) AS TEXT) AS total
         FROM items ${where ? `${where} AND` : 'WHERE'} typeof(purchase_price) = 'integer' AND purchase_price >= 0
           AND purchase_currency GLOB '[A-Z][A-Z][A-Z]'
         GROUP BY library_id, purchase_currency`,
      ),
    ),
    d1.prepare('SELECT currency FROM site_settings WHERE id = 1'),
  ];
}

/**
 * Totals for one shelf, or for every shelf (keyed by shelf id), and the household's currency they're shown against.
 * Summed in SQL, in one D1 call: a batch of two grouped reads and the setting. A sum leaves SQLite as text, so a total
 * is exact however large it grows (formatMoney() takes text).
 */
export async function shelfTotals(d1: D1Database, libraryId?: number): Promise<Totals> {
  return readShelfTotals(await d1.batch(shelfTotalsStatements(d1, libraryId)));
}

/** How many loans are out, and how many of those are overdue by a day — counted in SQL, so exact however many are out. */
export type LoanCounts = { open: number; overdue: number };

/**
 * The statement behind LoanCounts, for a page's batch: the open loans, and those due before `today` (the device's
 * day, §16 #69). The Overview and the Loans page once counted activeLoans()'s list, which stops at the newest
 * ACTIVE_LOANS_SHOWN, so past that both stats under-reported, and an older loan — the likeliest overdue — was never
 * counted. sum() over a comparison is NULL with no rows: coalesced.
 */
const loanCountsStatement = (d1: D1Database, today: string): D1PreparedStatement =>
  d1.prepare('SELECT count(*) AS open, coalesce(sum(due_on < ?1), 0) AS overdue FROM loans WHERE returned_on IS NULL').bind(today);

const readLoanCounts = (r: D1Result | undefined): LoanCounts => {
  const row = (r?.results ?? [])[0] as Partial<LoanCounts> | undefined;
  return { open: row?.open ?? 0, overdue: row?.overdue ?? 0 };
};

/** The open loans and how many are overdue by `today`, one call — the Loans page's heading, whatever its table lists. */
export async function loanCounts(d1: D1Database, today: string): Promise<LoanCounts> {
  return readLoanCounts(await loanCountsStatement(d1, today).all());
}

type Shelves = { shelves: Array<Library & { itemCount: number }>; totals: Totals; holdings: Holding[]; views: SavedView[] };

/**
 * Every shelf with its count, every shelf's totals and the household's holdings by type, in one D1 call (§16 #68).
 * The Overview and a shelf's page each read listLibraries() and shelfTotals() — two passes over every item — and the
 * Overview a third for holdingsByType(); this reads one. A shelf's count is the sum of its types', which is exactly
 * what listLibraries() counts; holdings are holdingsByType()'s, in its order. Given `today`, the loans out and how
 * many are overdue by it join the batch too (`loans`) — the Overview's stats, at no further call.
 */
export async function shelvesWithTotals(d1: D1Database): Promise<Shelves>;

export async function shelvesWithTotals(d1: D1Database, today: string): Promise<Shelves & { loans: LoanCounts }>;

export async function shelvesWithTotals(d1: D1Database, today?: string): Promise<Shelves & { loans?: LoanCounts }> {
  const [libraries, ...rest] = await d1.batch([
    d1.prepare('SELECT id, name, position, share_token AS shareToken, created_at AS createdAt FROM libraries ORDER BY position, id'),
    ...shelfTotalsStatements(d1),
    // every shelf's saved views (§16 #81), in the same batch: the shelf page and the Overview both list them
    d1.prepare(SAVED_VIEWS_SQL),
    ...(today === undefined ? [] : [loanCountsStatement(d1, today)]),
  ]);
  const totals = readShelfTotals(rest);
  const shelves = ((libraries?.results ?? []) as Library[]).map((l) => ({ ...l, itemCount: totals.shelves.get(l.id)?.items ?? 0 }));
  return {
    shelves,
    totals,
    holdings: holdingsOf((rest[0]?.results ?? []) as ShelfTypeRow[]),
    views: (rest[3]?.results ?? []) as SavedView[],
    ...(today === undefined ? {} : { loans: readLoanCounts(rest[4]) }),
  };
}

/**
 * holdingsByType()'s answer from the shelves' type rows: summed across shelves, most items first, and types holding as
 * many in descending media_type order — the order SQLite gave that query's ties before it said so (§16 #68).
 */
function holdingsOf(rows: ShelfTypeRow[]): Holding[] {
  const byType = new Map<MediaType, Holding & { n: number }>();
  for (const r of rows) {
    const h = byType.get(r.mediaType) ?? { mediaType: r.mediaType, owned: 0, notOwned: 0, n: 0 };
    h.owned += r.owned;
    h.notOwned += r.notOwned;
    h.n += r.n;
    byType.set(r.mediaType, h);
  }
  return [...byType.values()]
    .sort((a, b) => b.n - a.n || (a.mediaType < b.mediaType ? 1 : a.mediaType > b.mediaType ? -1 : 0))
    .map(({ mediaType, owned, notOwned }) => ({ mediaType, owned, notOwned }));
}

function readShelfTotals([types, money, setting]: D1Result[]): Totals {
  const out = new Map<number, ShelfTotals>();
  const of = (id: number) => {
    let t = out.get(id);
    if (!t) out.set(id, (t = { items: 0, byType: [], paid: [], priced: 0 }));
    return t;
  };
  for (const r of (types?.results ?? []) as ShelfTypeRow[]) {
    const t = of(r.libraryId);
    t.items += r.n;
    t.byType.push({ mediaType: r.mediaType, count: r.n });
  }
  for (const r of (money?.results ?? []) as Array<{ libraryId: number; currency: string; n: number; total: string }>) {
    // a code Intl doesn't know — only a hand-edited row — is left out, as the item page and the export leave it out
    // (isStoredPrice): the SQL filter only checks its shape
    if (!isCurrencyCode(r.currency)) continue;
    const t = of(r.libraryId);
    t.priced += r.n;
    t.paid.push({ currency: r.currency, count: r.n, total: r.total });
  }
  const currency = ((setting?.results ?? [])[0] as { currency: string | null } | undefined)?.currency ?? SITE_DEFAULTS.currency;
  return { shelves: out, currency };
}

/**
 * A shelf and the household's settings in one call (§16 #76): what an add needs before it writes. Both reads are
 * Drizzle's, so the settings come through settingsOf() as getSiteSettings()'s do.
 */
export async function getLibraryAndSettings(
  d1: D1Database,
  id: number,
): Promise<{ library: Library | null; settings: SiteSettings; customFields: CustomField[] }> {
  const dbi = db(d1);
  const [libs, rows, fields] = await dbi.batch([
    dbi.select().from(s.libraries).where(eq(s.libraries.id, id)),
    dbi.select().from(s.siteSettings).where(eq(s.siteSettings.id, 1)),
    // the household's custom fields (§16 #95), for the form's values to be read by kind — in the same call
    dbi.select().from(s.customFields).orderBy(asc(s.customFields.position), asc(s.customFields.id)),
  ]);
  return { library: libs[0] ?? null, settings: settingsOf(rows[0]), customFields: fields };
}

export async function getLibrary(d1: D1Database, id: number): Promise<Library | null> {
  const [l] = await db(d1).select().from(s.libraries).where(eq(s.libraries.id, id));
  return l ?? null;
}

export async function createLibrary(d1: D1Database, name: string): Promise<Library> {
  const [l] = await db(d1).insert(s.libraries).values({ name }).returning();
  if (!l) throw new Error('failed to create library');
  return l;
}

export async function renameLibrary(d1: D1Database, id: number, name: string): Promise<void> {
  await db(d1).update(s.libraries).set({ name }).where(eq(s.libraries.id, id));
}

/**
 * Deletes a shelf — an admin's to do (the route checks). Its items go to the trash first (§16 #74), each with its
 * snapshot, in the same batch as the shelf: the snapshot keeps the shelf's name, so a restore goes onto a shelf made
 * again under that name. The shelf's connection views cascade with it, and with none left both activity logs go, as
 * they do when the last view is removed on the Connections page (deleteConnectionView), so a stale log can't outlive
 * every view. `expired` is the cover keys of trash rows purged on the way, for the caller to delete the objects — the
 * shelf's own items keep theirs, for a restore.
 */
export async function deleteLibrary(d1: D1Database, id: number, deletedBy: Deleter = null): Promise<{ trashed: number; expired: string[] }> {
  const [old, , inserted] = await d1.batch([
    ...purgeStatements(d1),
    ...trashStatements(d1, (table) => `${table}library_id = ?1`, id, deletedBy),
    d1.prepare('DELETE FROM libraries WHERE id = ?1').bind(id),
    d1.prepare('DELETE FROM activity_log WHERE NOT EXISTS (SELECT 1 FROM connection_views)'),
    d1.prepare('DELETE FROM member_activity WHERE NOT EXISTS (SELECT 1 FROM connection_views)'),
    pruneSeries(d1), // a series whose volumes were all on this shelf
  ]);
  return { trashed: inserted?.meta?.changes ?? 0, expired: expiredKeys(old) };
}

// ---------- saved views (ARCH.md §16 #81) ----------

export type SavedView = typeof s.savedViews.$inferSelect;

/** The most views one shelf keeps: a row of pills, not a second catalogue. */
export const MAX_SAVED_VIEWS_PER_SHELF = 20;

export const MAX_VIEW_NAME = 60;

const SAVED_VIEWS_SQL =
  'SELECT id, library_id AS libraryId, name, params, created_by AS createdBy, created_at AS createdAt FROM saved_views ORDER BY library_id, name COLLATE NOCASE';

/** The household's saved views — one shelf's, or every shelf's — by shelf, then name. The pages read them inside shelvesWithTotals()'s batch. */
export async function listSavedViews(d1: D1Database, libraryId?: number): Promise<SavedView[]> {
  const all = (await d1.prepare(SAVED_VIEWS_SQL).all<SavedView>()).results;
  return libraryId === undefined ? all : all.filter((v) => v.libraryId === libraryId);
}

/**
 * Saves a view, or replaces the one of that name on the shelf — any member's to save or replace. A shelf holds at
 * most MAX_SAVED_VIEWS_PER_SHELF, checked in the statement. The id of the view saved, or null when the shelf is
 * full or gone.
 */
export async function saveView(
  d1: D1Database,
  v: { libraryId: number; name: string; params: string; createdBy: number },
): Promise<number | null> {
  assertText('name', v.name, MAX_VIEW_NAME); // the last guard (§16 #123)
  const row = await d1
    .prepare(
      `INSERT INTO saved_views (library_id, name, params, created_by)
       SELECT ?1, ?2, ?3, ?4
       WHERE EXISTS (SELECT 1 FROM libraries WHERE id = ?1)
         AND ((SELECT count(*) FROM saved_views WHERE library_id = ?1) < ?5
              OR EXISTS (SELECT 1 FROM saved_views WHERE library_id = ?1 AND name = ?2))
       ON CONFLICT(library_id, name) DO UPDATE SET params = excluded.params, created_by = excluded.created_by
       RETURNING id`,
    )
    .bind(v.libraryId, v.name, v.params, v.createdBy, MAX_SAVED_VIEWS_PER_SHELF)
    .first<{ id: number }>();
  return row?.id ?? null;
}

/**
 * The views that name a member in "Read by" — `readBy=<id>` or `now-<id>` — each rewritten without it, for
 * deleteUser()'s batch. The id would otherwise name whoever is given it next (#56); `me`, `not-me` and `anyone`
 * name nobody in particular and stay. Compared as numbers, as the bar reads them: a view saved before readByValue()
 * wrote the id canonically may still hold `02`, which named member 2 and yet escaped a comparison of strings.
 */
export async function viewsWithoutReader(d1: D1Database, id: number): Promise<D1PreparedStatement[]> {
  const views = (await d1.prepare(SAVED_VIEWS_SQL).all<SavedView>()).results;
  const out: D1PreparedStatement[] = [];
  for (const v of views) {
    const sp = new URLSearchParams(v.params);
    const m = /^(now-)?0*(\d+)$/.exec(sp.get('readBy') ?? '');
    if (!m || Number(m[2]) !== id) continue;
    sp.delete('readBy');
    // only the version read: a view re-saved between the read and the batch keeps its newer filters
    out.push(d1.prepare('UPDATE saved_views SET params = ?2 WHERE id = ?1 AND params = ?3').bind(v.id, sp.toString(), v.params));
  }
  return out;
}

/** Removes a view — any member's to remove. */
export async function deleteSavedView(d1: D1Database, libraryId: number, id: number): Promise<boolean> {
  const res = await d1.prepare('DELETE FROM saved_views WHERE id = ?1 AND library_id = ?2').bind(id, libraryId).run();
  return res.meta.changes > 0;
}
