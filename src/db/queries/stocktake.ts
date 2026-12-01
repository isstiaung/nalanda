// Stocktake — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import type { MediaType } from '../schema';

// ---------- stocktake (ARCH.md §16 #112) ----------

//
// A shelf — or one location on it — checked against the barcodes someone scanned walking along it. Nothing is written
// and nothing is kept: the browser holds the barcodes and posts them, the answer is worked out from the items as they
// are, in ONE batch whatever the number of codes. The codes travel as one JSON parameter (json_each), each already
// expanded by the caller into every form the catalog may hold it under (src/lib/stocktake.ts: an EAN-13 and the
// ISBN-10 it stands for, a UPC-A with and without its leading zero).

/** Barcodes one report request takes; the browser sends a longer walk in parts. */
export const STOCKTAKE_CODES = 500;
/** Scans one stocktake holds on the device. */
export const STOCKTAKE_SCANS = 2000;
/** Items one part's answer can name: its matches are read up to this many rows, whatever its codes name. */
export const STOCKTAKE_MATCHES = STOCKTAKE_CODES * 4;
/**
 * The most items the last part can be told earlier parts found here (`seen`): every part before it — a full walk is
 * STOCKTAKE_SCANS / STOCKTAKE_CODES parts — naming as many as one answer can. One barcode can name several entries
 * (two copies catalogued apart), so this is more than the scans; it is what the browser can ever have been told, each
 * id once, so a walk the device holds is never refused for it. Only a hand-made request sends more, and gets a 400.
 */
export const STOCKTAKE_SEEN = (Math.ceil(STOCKTAKE_SCANS / STOCKTAKE_CODES) - 1) * STOCKTAKE_MATCHES;
/**
 * Rows the Missing list shows, and the Can't-be-scanned list. One answer carries up to STOCKTAKE_CODES scanned rows
 * beside them, so the three together stay near the house limit of 1,000 rows a page (§16 #57) — what one request
 * renders inside its CPU budget. The count beside each list is always the whole.
 */
export const STOCKTAKE_ROWS = 500;
export const STOCKTAKE_BY_EYE = 250;
/** Locations offered for one shelf. */
const STOCKTAKE_LOCATIONS = 500;

export type StocktakeScope = { libraryId: number; location: string | null };
export type StocktakeProbe = { code: string; keys: string[] };

export type StocktakeItem = {
  id: number;
  title: string;
  creators: string | null;
  mediaType: MediaType;
  location: string | null;
  copies: number;
};
/** A scanned barcode and the item it names; `shelf` is where the catalog says that item is. */
export type StocktakeMatch = StocktakeItem & { code: string; libraryId: number; shelf: string };
/** An item the walk should have met; `lentTo` the borrowers of its open loans, as its own page names them. */
export type StocktakeMissing = StocktakeItem & { lentTo: string | null };

export type StocktakeReport = {
  library: { id: number; name: string } | null;
  here: StocktakeMatch[];
  elsewhere: StocktakeMatch[];
  unknown: string[];
  /** Only when asked for (the last part): what the scope holds that no scan named. */
  rest: null | {
    inScope: number;
    missing: StocktakeMissing[];
    missingTotal: number;
    unscannable: StocktakeItem[];
    unscannableTotal: number;
  };
};

/**
 * An identifier as the catalog may hold it — typed with hyphens, dots, spaces or a small x, or pasted with a tab, a
 * line break or a non-breaking space — made comparable: everything classifyBarcode() sets aside when the same number
 * is scanned, so a row the Add page would find is one a stocktake finds. A missing one is '', never NULL: "not named
 * by any key" must be true for it, not unknown, or Missing would lose every such row.
 */
const SET_ASIDE = ["'-'", "'.'", "' '", 'char(9)', 'char(10)', 'char(13)', 'char(160)'];
const norm = (col: string) => SET_ASIDE.reduce((sql, ch) => `replace(${sql}, ${ch}, '')`, `upper(coalesce(${col}, ''))`);
const plain = (v: string | null) => (v ?? '').replace(/[-.\s]/g, '').toUpperCase();

/** Whether item `i` is named by one of the keys in JSON parameter `k`: its ISBN-13, its ISBN-10 or barcode, or another edition's (§16 #75). */
const named = (k: string) =>
  `(${norm('i.isbn13')} IN (SELECT value FROM json_each(${k}))
    OR ${norm('i.isbn10_upc')} IN (SELECT value FROM json_each(${k}))
    OR i.id IN (SELECT e.item_id FROM editions e WHERE e.isbn IN (SELECT value FROM json_each(${k}))))`;
/** The shelf, and the one location on it when one was chosen — exactly as stored. */
const IN_SCOPE = `i.library_id = ?1 AND (?2 IS NULL OR i.location = ?2)`;
/** Whether an item has anything a scanner could read. */
const BARCODED = `(coalesce(i.isbn13, '') <> '' OR coalesce(i.isbn10_upc, '') <> ''
  OR EXISTS (SELECT 1 FROM editions e WHERE e.item_id = i.id AND coalesce(e.isbn, '') <> ''))`;
const ITEM = `i.id, i.title, i.creators, i.media_type AS mediaType, i.location, i.copies`;

/** The locations in use on a shelf, with how many items each holds: what a stocktake may be narrowed to. One query. */
export async function stocktakeLocations(d1: D1Database, libraryId: number): Promise<Array<{ location: string; count: number }>> {
  const { results } = await d1
    .prepare(
      `SELECT location, count(*) AS count FROM items
       WHERE library_id = ?1 AND location IS NOT NULL AND location <> ''
       GROUP BY location ORDER BY location COLLATE NOCASE, location LIMIT ${STOCKTAKE_LOCATIONS}`,
    )
    .bind(libraryId)
    .all<{ location: string; count: number }>();
  return results;
}

/**
 * What the scanned barcodes say about a shelf: each code as **here** (it names an item in scope), **elsewhere** (it
 * names an item, on another shelf or at another location) or **unknown** (it names nothing). With `rest`, also what
 * the scope holds that nothing named: **missing** — owned (`copies > 0`), with something to scan, not named by these
 * codes nor among `seen` (the items earlier parts found here) — each with who has it on loan, and the items with
 * nothing to scan at all. An item is here after one scan, however many copies it has; two entries under one barcode
 * are both here after one. One batch, whatever the number of codes: one D1 call.
 */
export async function stocktake(
  d1: D1Database,
  scope: StocktakeScope,
  probes: StocktakeProbe[],
  opts: { rest: boolean; seen?: number[] } = { rest: false },
): Promise<StocktakeReport> {
  const keys = JSON.stringify([...new Set(probes.flatMap((p) => p.keys))]);
  const seen = JSON.stringify([...new Set(opts.seen ?? [])]);
  const missing = `${IN_SCOPE} AND i.copies > 0 AND ${BARCODED} AND NOT ${named('?3')} AND i.id NOT IN (SELECT value FROM json_each(?4))`;
  const statements = [
    d1.prepare('SELECT id, name FROM libraries WHERE id = ?1').bind(scope.libraryId),
    d1
      .prepare(
        `SELECT ${ITEM}, i.library_id AS libraryId, l.name AS shelf, i.isbn13, i.isbn10_upc AS isbn10Upc,
           (SELECT json_group_array(e.isbn) FROM editions e WHERE e.item_id = i.id AND e.isbn IS NOT NULL) AS also
         FROM items i JOIN libraries l ON l.id = i.library_id
         WHERE ${named('?1')} ORDER BY i.id LIMIT ${STOCKTAKE_MATCHES}`,
      )
      .bind(keys),
  ];
  if (opts.rest) {
    statements.push(
      d1
        .prepare(
          `SELECT count(*) AS inScope,
             coalesce(sum(i.copies > 0 AND ${BARCODED} AND NOT ${named('?3')} AND i.id NOT IN (SELECT value FROM json_each(?4))), 0) AS missing,
             coalesce(sum(i.copies > 0 AND NOT ${BARCODED}), 0) AS unscannable
           FROM items i WHERE ${IN_SCOPE}`,
        )
        .bind(scope.libraryId, scope.location, keys, seen),
      d1
        .prepare(
          `SELECT ${ITEM},
             (SELECT group_concat(borrower, ', ') FROM loans WHERE item_id = i.id AND returned_on IS NULL) AS lentTo
           FROM items i WHERE ${missing}
           ORDER BY i.title COLLATE NOCASE, i.id LIMIT ${STOCKTAKE_ROWS}`,
        )
        .bind(scope.libraryId, scope.location, keys, seen),
      d1
        .prepare(
          `SELECT ${ITEM} FROM items i WHERE ${IN_SCOPE} AND i.copies > 0 AND NOT ${BARCODED}
           ORDER BY i.title COLLATE NOCASE, i.id LIMIT ${STOCKTAKE_BY_EYE}`,
        )
        .bind(scope.libraryId, scope.location),
    );
  }
  const results = await d1.batch(statements);
  const library = (results[0]?.results[0] as { id: number; name: string } | undefined) ?? null;

  type Row = StocktakeItem & { libraryId: number; shelf: string; isbn13: string | null; isbn10Upc: string | null; also: string | null };
  const rows = (results[1]?.results ?? []) as Row[];
  // every identifier an item answers to → the items, oldest first
  const byKey = new Map<string, Row[]>();
  const file = (key: string, row: Row) => {
    if (!key) return;
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  };
  for (const row of rows) {
    file(plain(row.isbn13), row);
    file(plain(row.isbn10Upc), row);
    let also: unknown = [];
    try {
      also = JSON.parse(row.also ?? '[]');
    } catch {
      also = [];
    }
    if (Array.isArray(also)) for (const isbn of also) if (typeof isbn === 'string') file(isbn, row);
  }
  const inScope = (r: Row) => r.libraryId === scope.libraryId && (scope.location === null || r.location === scope.location);
  const match = (r: Row, code: string): StocktakeMatch => ({
    code,
    id: r.id,
    title: r.title,
    creators: r.creators,
    mediaType: r.mediaType,
    location: r.location,
    copies: r.copies,
    libraryId: r.libraryId,
    shelf: r.shelf,
  });
  const here: StocktakeMatch[] = [];
  const elsewhere: StocktakeMatch[] = [];
  const unknown: string[] = [];
  const listed = new Set<number>(); // an item is listed once, under the first code that named it
  for (const probe of probes) {
    const hits = [...new Set(probe.keys.flatMap((k) => byKey.get(k) ?? []))];
    if (!hits.length) {
      unknown.push(probe.code);
      continue;
    }
    const inside = hits.filter(inScope);
    for (const r of inside.length ? inside : hits) {
      if (listed.has(r.id)) continue;
      listed.add(r.id);
      (inside.length ? here : elsewhere).push(match(r, probe.code));
    }
  }

  if (!opts.rest) return { library, here, elsewhere, unknown, rest: null };
  const counts = results[2]?.results[0] as { inScope: number; missing: number; unscannable: number } | undefined;
  return {
    library,
    here,
    elsewhere,
    unknown,
    rest: {
      inScope: counts?.inScope ?? 0,
      missing: (results[3]?.results ?? []) as StocktakeMissing[],
      missingTotal: counts?.missing ?? 0,
      unscannable: (results[4]?.results ?? []) as StocktakeItem[],
      unscannableTotal: counts?.unscannable ?? 0,
    },
  };
}
