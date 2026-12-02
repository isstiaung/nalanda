// Series — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { asc, count, eq, sql } from 'drizzle-orm';
import { seriesKey, type SeriesDraft } from '../../lib/series';
import * as s from '../schema';
import type { Item, NewItem, Series } from '../schema';
import { db } from './core';
import { asWriter, type Writer } from './items';
import { assertText } from '../../lib/limits';
import { MAX_SERIES_NAME } from '../../lib/series';

// ---------- series (ARCH.md §16 #52) ----------

/**
 * The statement that makes sure `draft`'s series exists — the first spelling of a name stays, since the name is
 * unique by its key — and sets its total when the draft carries one. None without a series. `totalFrom` 'series'
 * keeps the total a series already has over the draft's (a trash restore's snapshot is older than a total corrected
 * since), filling it in only where the series has none; a new series takes the draft's either way.
 */
export function seriesUpsert(d1: D1Database, draft: SeriesDraft | null | undefined, totalFrom: 'draft' | 'series' = 'draft'): D1PreparedStatement[] {
  if (!draft) return [];
  const total = totalFrom === 'draft' ? 'coalesce(excluded.total, series.total)' : 'coalesce(series.total, excluded.total)';
  return [
    d1
      .prepare(`INSERT INTO series (name, key, total) VALUES (?1, ?2, ?3) ON CONFLICT (key) DO UPDATE SET total = ${total}`)
      .bind(draft.name, seriesKey(draft.name), draft.total ?? null),
  ];
}

/** An item's values with its series: the id is looked up by key inside the item's own statement, so it rides one batch. */
export function withSeries<T extends Partial<NewItem>>(values: T, draft: SeriesDraft | null | undefined): T {
  return {
    ...values,
    seriesId: draft ? sql`(SELECT id FROM series WHERE key = ${seriesKey(draft.name)})` : null,
    seriesNumber: draft ? draft.number : null,
  };
}

/**
 * Deletes every series no item belongs to any more: the one an item just left, or whose last volume went. Its total
 * goes with it. items.series_id has no ON DELETE (§16 #35), so a series is only ever deleted once nothing points at it.
 */
export function pruneSeries(d1: D1Database): D1PreparedStatement {
  return d1.prepare('DELETE FROM series WHERE NOT EXISTS (SELECT 1 FROM items WHERE items.series_id = series.id)');
}

export async function getSeries(d1: D1Database, id: number): Promise<Series | null> {
  const [row] = await db(d1).select().from(s.series).where(eq(s.series.id, id));
  return row ?? null;
}

/** A series' volume, with whether the signed-in member finished it or is reading it now — their own reads. */
export type SeriesVolumeRow = Item & { finishedByMe: boolean; readingByMe: boolean };

/** A series and every volume in it, with the viewer's own reading of each: one D1 call. Null when there's no such series. */
export async function seriesWithVolumes(
  d1: D1Database,
  id: number,
  viewer: number,
): Promise<{ series: Series; volumes: SeriesVolumeRow[] } | null> {
  const dbi = db(d1);
  // Written out, not interpolated: in a select list Drizzle leaves columns unqualified, and "item_id" = "id" inside
  // the subquery would compare the read with itself. Aliased, because a batch returns rows keyed by column name, and
  // the two subqueries' text is the same but for their parameters — one would overwrite the other.
  const mine = (status: 'completed' | 'in_progress') =>
    sql<number>`EXISTS (SELECT 1 FROM reads r WHERE r.item_id = "items"."id" AND r.reader_id = ${viewer} AND r.status = ${status})`.as(
      status === 'completed' ? 'finished_by_me' : 'reading_by_me',
    );
  const [found, rows] = await dbi.batch([
    dbi.select().from(s.series).where(eq(s.series.id, id)),
    dbi
      .select({ item: s.items, finished: mine('completed'), reading: mine('in_progress') })
      .from(s.items)
      .where(eq(s.items.seriesId, id)),
  ]);
  const series = found[0];
  if (!series) return null;
  return { series, volumes: rows.map((r) => ({ ...r.item, finishedByMe: !!r.finished, readingByMe: !!r.reading })) };
}

export type SeriesSummary = { id: number; name: string; total: number | null; volumes: number; numbers: Array<number | null> };

/** Every series the catalog holds a volume of, by name, with the numbers it holds: one query. */
export async function listSeries(d1: D1Database): Promise<SeriesSummary[]> {
  const rows = await db(d1)
    .select({
      id: s.series.id,
      name: s.series.name,
      total: s.series.total,
      volumes: count(s.items.id),
      // a volume without a number is an empty entry, so every volume is in the list: "3,,5"
      numbers: sql<string>`group_concat(coalesce(${s.items.seriesNumber}, ''))`,
    })
    .from(s.series)
    .innerJoin(s.items, eq(s.items.seriesId, s.series.id))
    .groupBy(s.series.id)
    .orderBy(asc(s.series.key));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    total: r.total,
    volumes: r.volumes,
    numbers: String(r.numbers ?? '')
      .split(',')
      .map((n) => (n === '' ? null : Number(n))),
  }));
}

/** Every series' name, for the edit form's suggestions. */
export async function seriesNames(d1: D1Database): Promise<string[]> {
  const rows = await db(d1).select({ name: s.series.name }).from(s.series).orderBy(asc(s.series.key)).limit(1000);
  return rows.map((r) => r.name);
}

/** The series these ids name — the export's one extra query a page (one JSON parameter, however many ids). */
export async function seriesForIds(d1: D1Database, ids: Array<number | null>): Promise<Map<number, Series>> {
  const wanted = [...new Set(ids.filter((id): id is number => id !== null))];
  if (!wanted.length) return new Map();
  const rows = await db(d1)
    .select()
    .from(s.series)
    .where(sql`${s.series.id} IN (SELECT value FROM json_each(${JSON.stringify(wanted)}))`);
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Renames a series and sets its total, in one batch. A name another series already has (by key) merges this one
 * into it: its volumes move there — an item write, so `who` is named in each volume's history (§16 #84) — and the
 * total given — else the one there, else this one's — is kept. Returns the id the series has afterwards. The
 * route checks the series exists first.
 */
export async function updateSeries(d1: D1Database, id: number, name: string, total: number | null, who?: Writer): Promise<number | null> {
  assertText('name', name, MAX_SERIES_NAME); // the last guard (§16 #123)
  const key = seriesKey(name);
  const other = 'EXISTS (SELECT 1 FROM series WHERE key = ?2 AND id <> ?1)';
  const results = await d1.batch(asWriter(d1, who, [
    d1
      .prepare('UPDATE series SET total = coalesce(?3, total, (SELECT total FROM series WHERE id = ?1)) WHERE key = ?2 AND id <> ?1')
      .bind(id, key, total),
    d1.prepare(`UPDATE items SET series_id = (SELECT id FROM series WHERE key = ?2) WHERE series_id = ?1 AND ${other}`).bind(id, key),
    d1.prepare(`DELETE FROM series WHERE id = ?1 AND ${other}`).bind(id, key),
    d1.prepare('UPDATE series SET name = ?3, key = ?2, total = ?4 WHERE id = ?1').bind(id, key, name, total),
    d1.prepare('SELECT id FROM series WHERE key = ?1').bind(key),
  ]));
  const row = results[(who ? 1 : 0) + 4]?.results[0] as { id: number } | undefined;
  return row?.id ?? null;
}
