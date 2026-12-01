// Plays, what to play tonight, and now reading & playing — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { count, desc, sql } from 'drizzle-orm';
import { FEWEST_PLAYERS, WEIGHT_BANDS, type GameFilters } from '../../lib/games';
import type { SpinFilters } from '../../lib/spin';
import { MAX_PLAYS_PER_ITEM, RECENT_PLAYS, type CellPlay, type PersonPlay } from '../../lib/plays';
import * as s from '../schema';
import type { Item, MediaType } from '../schema';
import { type Actor, actorBinds, allowed, db, PLAYABLE_SQL } from './core';
import type { Holding } from './libraries';

// ---------- what should we play tonight (ARCH.md §16 #60) ----------

/** A game as "What should we play tonight?" lists it: what it's filtered on, as the query read it, and its last play. */
export type TonightGame = Pick<Item, 'id' | 'title' | 'creators' | 'coverKey' | 'mediaType'> & {
  playersMin: number | null;
  playersMax: number | null;
  minutes: number | null;
  weight: number | null;
  lastPlayed: string | null;
};

/**
 * A number from a game's details: a JSON number, or text that is only a number (a libib import keeps every value as
 * text). Anything else is no value. `key` is one of this file's constants, never input.
 */
const detailNumber = (key: string) => {
  const at = `'$.${key}'`;
  const v = `json_extract(d, ${at})`;
  return `CASE json_type(d, ${at})
      WHEN 'integer' THEN ${v}
      WHEN 'real' THEN ${v}
      WHEN 'text' THEN CASE WHEN trim(${v}) GLOB '[0-9]*' AND trim(${v}) NOT GLOB '*[^0-9.]*' AND trim(${v}) NOT GLOB '*.*.*'
        THEN CAST(trim(${v}) AS REAL) END
    END`;
};

const atLeastOne = (expr: string) => `CASE WHEN (${expr}) >= 1 THEN (${expr}) END`;

/**
 * Every board game that could come out tonight, each classed against the filters: `fit` 1 when everything asked
 * about is known and fits, 0 when nothing known rules it out but something asked about is missing ("not enough
 * details"), and NULL when something known rules it out. ?1 players, ?2 minutes, ?3–?4 the weight band; NULL is any.
 *
 * - Only games that are here: in the collection (copies > 0) with a copy not out on loan.
 * - Players: inside [players_min, players_max], a range typed backwards read the right way round. Only a maximum starts
 *   the range at FEWEST_PLAYERS (1); only a minimum reads as exactly that many (src/lib/games.ts).
 * - Time, conservatively: the longer end of the playing time its details give (playtime_max, else playtime_min, the
 *   larger when both are there), else the Length column (BGG's playing time), and it fits only within the minutes.
 * - Weight: BGG's 1–5 average, in the band's [from, below).
 */
const TONIGHT_CTE = `
WITH here AS (
  SELECT i.id, i.title, i.creators, i.cover_key, i.media_type, i.length,
         CASE WHEN json_valid(i.details) THEN i.details ELSE '{}' END AS d
  FROM items i
  WHERE i.media_type = 'boardgame'
    AND i.copies > (SELECT count(*) FROM loans l WHERE l.item_id = i.id AND l.returned_on IS NULL)
),
-- MATERIALIZED: each game's numbers are worked out once. Left to itself SQLite flattens these CTEs into the query,
-- copying every json_extract into each place a later step names the value — enough copies to run it out of memory.
raw AS MATERIALIZED (
  SELECT id, title, creators, cover_key, media_type, length,
         ${atLeastOne(detailNumber('players_min'))} AS p1,
         ${atLeastOne(detailNumber('players_max'))} AS p2,
         ${atLeastOne(detailNumber('playtime_min'))} AS t1,
         ${atLeastOne(detailNumber('playtime_max'))} AS t2,
         ${detailNumber('weight')} AS w
  FROM here
),
g AS MATERIALIZED (
  SELECT id, title, creators, cover_key, media_type,
         CASE WHEN p1 IS NULL AND p2 IS NOT NULL THEN ${FEWEST_PLAYERS} ELSE min(coalesce(p1, p2), coalesce(p2, p1)) END AS pmin,
         max(coalesce(p1, p2), coalesce(p2, p1)) AS pmax,
         coalesce(max(coalesce(t2, t1), coalesce(t1, t2)), CASE WHEN length >= 1 THEN length END) AS minutes,
         CASE WHEN w >= 1 AND w <= 5 THEN w END AS weight
  FROM raw
),
c AS (
  SELECT g.*,
    CASE
      WHEN (?1 IS NOT NULL AND pmin IS NOT NULL AND NOT (pmin <= ?1 AND ?1 <= pmax))
        OR (?2 IS NOT NULL AND minutes IS NOT NULL AND minutes > ?2)
        OR (?3 IS NOT NULL AND weight IS NOT NULL AND NOT (weight >= ?3 AND weight < ?4)) THEN NULL
      WHEN (?1 IS NOT NULL AND pmin IS NULL) OR (?2 IS NOT NULL AND minutes IS NULL) OR (?3 IS NOT NULL AND weight IS NULL) THEN 0
      ELSE 1
    END AS fit
  FROM g
)`;

const TONIGHT_COLUMNS = `id, title, creators, cover_key AS coverKey, media_type AS mediaType, pmin AS playersMin, pmax AS playersMax,
  minutes, weight, (SELECT max(p.played_on) FROM plays p WHERE p.item_id = r.id) AS lastPlayed`;

const tonightBinds = (f: GameFilters) => {
  const band = f.weight ? WEIGHT_BANDS[f.weight] : null;
  return [f.players, f.minutes, band?.from ?? null, band?.below ?? null];
};

/**
 * The games that fit tonight and the ones missing a detail it needs, each in random order and at most `limit` of
 * each, with how many there are in all. One D1 call, however big the catalog: the classing is one pass over the
 * board games, the random order and the counts are window functions, and the last play is read from
 * `idx_plays_item_played` for the rows returned.
 */
export async function gamesForTonight(
  d1: D1Database,
  filters: GameFilters,
  limit: number,
): Promise<{ fit: TonightGame[]; fitTotal: number; unknown: TonightGame[]; unknownTotal: number }> {
  const { results } = await d1
    .prepare(
      `${TONIGHT_CTE}
       SELECT ${TONIGHT_COLUMNS}, fit, n FROM (
         SELECT c.*, row_number() OVER (PARTITION BY fit ORDER BY random()) AS rn, count(*) OVER (PARTITION BY fit) AS n
         FROM c WHERE fit IS NOT NULL
       ) r
       WHERE rn <= ?5
       ORDER BY fit DESC, rn`,
    )
    .bind(...tonightBinds(filters), limit)
    .all<TonightGame & { fit: number; n: number }>();
  const out = { fit: [] as TonightGame[], fitTotal: 0, unknown: [] as TonightGame[], unknownTotal: 0 };
  for (const { fit, n, ...game } of results) {
    if (fit === 1) {
      out.fit.push(game);
      out.fitTotal = n;
    } else {
      out.unknown.push(game);
      out.unknownTotal = n;
    }
  }
  return out;
}

/**
 * "Pick one for us": one random game among those that fit, or null when none does — with how many fit and how many
 * are missing a detail, for the page to say so. `notId` (the pick just shown) sorts last, so "Pick another" shows it
 * again only when it is the only game that fits. One D1 call.
 */
export async function pickGameForTonight(
  d1: D1Database,
  filters: GameFilters,
  notId: number | null = null,
): Promise<{ pick: TonightGame | null; fitTotal: number; unknownTotal: number }> {
  const row = await d1
    .prepare(
      `${TONIGHT_CTE}
       SELECT ${TONIGHT_COLUMNS}, fit, sum(fit) OVER () AS fits, count(*) OVER () AS n
       FROM c r WHERE fit IS NOT NULL
       ORDER BY fit DESC, id = ?5, random()
       LIMIT 1`,
    )
    .bind(...tonightBinds(filters), notId ?? 0)
    .first<TonightGame & { fit: number; fits: number; n: number }>();
  if (!row) return { pick: null, fitTotal: 0, unknownTotal: 0 };
  const { fit, fits, n, ...game } = row;
  return { pick: fit === 1 ? game : null, fitTotal: fits, unknownTotal: n - fits };
}

// ---------- what should we spin tonight (ARCH.md §16 #107) ----------

/** A record as "What should we spin tonight?" lists it: the forms it is held in, its year when `published` starts with one, and its last play. */
export type TonightRecord = Pick<Item, 'id' | 'title' | 'creators' | 'coverKey' | 'mediaType' | 'formats'> & {
  year: number | null;
  lastPlayed: string | null;
};

/** What the form may offer, read from the records that are here: the tags on them, and the decades they come from. */
export type SpinChoices = { tags: string[]; decades: number[] };

/** At most this many tags in the form's list — a household's whole vocabulary, in practice. */
const SPIN_TAG_CHOICES = 300;

/**
 * Every record that could go on tonight — in the collection (copies > 0) with a copy not out on loan, as the games
 * are (#60). `year` is the first four digits of `published` ("1977", "1977-03-01"), else none.
 */
const SPIN_HERE = `
here AS (
  SELECT i.id, i.title, i.creators, i.cover_key, i.media_type, i.formats,
         CASE WHEN trim(i.published) GLOB '[0-9][0-9][0-9][0-9]*' THEN CAST(substr(trim(i.published), 1, 4) AS INTEGER) END AS year
  FROM items i
  WHERE i.media_type = 'vinyl'
    AND i.copies > (SELECT count(*) FROM loans l WHERE l.item_id = i.id AND l.returned_on IS NULL)
)`;

/**
 * The records that fit. ?1 a format code (one of src/lib/formats.ts's, never free text — it sits inside a LIKE), ?2 a
 * tag, ?3 a decade's first year, ?4 months without a play counted back from ?5 (the device's today), ?6 1 for never
 * played; NULL (0 for ?6) is any. A record with no format, or no year, fits only while that isn't asked about.
 */
const SPIN_CTE = `
WITH ${SPIN_HERE},
c AS (
  SELECT h.* FROM here h
  WHERE (?1 IS NULL OR (',' || h.formats || ',') LIKE '%,' || ?1 || ',%')
    AND (?2 IS NULL OR h.id IN (SELECT it.item_id FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE t.name = ?2))
    AND (?3 IS NULL OR h.year BETWEEN ?3 AND ?3 + 9)
    AND (?4 IS NULL OR NOT EXISTS (SELECT 1 FROM plays p WHERE p.item_id = h.id AND p.played_on >= date(?5, '-' || ?4 || ' months')))
    AND (?6 = 0 OR NOT EXISTS (SELECT 1 FROM plays p WHERE p.item_id = h.id))
)`;

const SPIN_COLUMNS = `id, title, creators, cover_key AS coverKey, media_type AS mediaType, formats, year,
  (SELECT max(p.played_on) FROM plays p WHERE p.item_id = r.id) AS lastPlayed`;

const spinBinds = (f: SpinFilters, today: string) => [
  f.format,
  f.tag,
  f.decade,
  typeof f.rest === 'number' ? f.rest : null,
  today,
  f.rest === 'never' ? 1 : 0,
];

/**
 * The records that fit tonight, in random order — at most `limit` of them, or with `pick` one alone, `notId` (the pick
 * just shown) sorted last so "Not this one" repeats it only when nothing else fits — and how many fit in all. With
 * `choices`, what the form offers rides in the same batch, so the page's results are one D1 call either way.
 */
export async function recordsForTonight(
  d1: D1Database,
  filters: SpinFilters,
  today: string,
  opts: { limit: number; pick?: boolean; notId?: number | null; choices?: boolean },
): Promise<{ records: TonightRecord[]; total: number; choices: SpinChoices | null }> {
  const results = opts.pick
    ? d1
        .prepare(
          `${SPIN_CTE}
           SELECT ${SPIN_COLUMNS}, count(*) OVER () AS n FROM c r ORDER BY id = ?7, random() LIMIT 1`,
        )
        .bind(...spinBinds(filters, today), opts.notId ?? 0)
    : d1
        .prepare(
          `${SPIN_CTE}
           SELECT ${SPIN_COLUMNS}, n FROM (
             SELECT c.*, row_number() OVER (ORDER BY random()) AS rn, count(*) OVER () AS n FROM c
           ) r
           WHERE rn <= ?7
           ORDER BY rn`,
        )
        .bind(...spinBinds(filters, today), opts.limit);
  const offered = d1
    .prepare(
      `WITH ${SPIN_HERE}
       SELECT kind, value FROM (
         SELECT 'tag' AS kind, t.name AS value FROM tags t
         WHERE t.id IN (SELECT it.tag_id FROM item_tags it JOIN here h ON h.id = it.item_id)
         ORDER BY t.name LIMIT ${SPIN_TAG_CHOICES}
       )
       UNION ALL
       SELECT kind, value FROM (SELECT DISTINCT 'decade' AS kind, CAST(year / 10 * 10 AS TEXT) AS value FROM here WHERE year IS NOT NULL ORDER BY 2)`,
    );
  const [found, lists] = await d1.batch<Record<string, unknown>>(opts.choices ? [results, offered] : [results]);
  const rows = (found?.results ?? []) as Array<TonightRecord & { n: number }>;
  const choices: SpinChoices | null = opts.choices ? { tags: [], decades: [] } : null;
  for (const { kind, value } of (lists?.results ?? []) as Array<{ kind: string; value: string }>) {
    if (kind === 'tag') choices?.tags.push(value);
    else choices?.decades.push(Number(value));
  }
  const records = rows.map(({ id, title, creators, coverKey, mediaType, formats, year, lastPlayed }) => ({ id, title, creators, coverKey, mediaType, formats, year, lastPlayed }));
  return { records, total: rows[0]?.n ?? 0, choices };
}

/**
 * Reading-log entries: cataloged (reviewed, rated) but not physically owned. Most items first; types holding as many
 * come in descending media_type order, which is the order SQLite gave them before it was written down — checked for
 * every pattern of ties among the seven types (§16 #68). The Overview reads the same from shelvesWithTotals().
 */
export async function holdingsByType(d1: D1Database): Promise<Holding[]> {
  return db(d1)
    .select({
      mediaType: s.items.mediaType,
      owned: sql`sum(case when ${s.items.copies} > 0 then 1 else 0 end)`.mapWith(Number),
      notOwned: sql`sum(case when ${s.items.copies} = 0 then 1 else 0 end)`.mapWith(Number),
    })
    .from(s.items)
    .groupBy(s.items.mediaType)
    .orderBy(desc(count()), desc(s.items.mediaType));
}

// ---------- plays (ARCH.md §16 #54) ----------

//
// The household's play log for board games and records. A play is one row and nothing depends on it: no item column
// summarizes plays and no trigger watches them, so a play is its own one-statement write — no refresh rides with it,
// and it never reaches connections. `logged_by` decides who may remove a play: whoever logged it, or an admin.

export type PlayEntry = { id: number; playedOn: string; loggedBy: number | null };

/**
 * An item's plays, newest first — `limit` of them from `offset` — and how many it has in all, in one D1 call: the count
 * rides on every row, so no plays at all is simply no rows and a count of 0. The item page asks for the first few; its
 * plays page for a page at a time.
 */
export async function playLog(d1: D1Database, itemId: number, limit = RECENT_PLAYS, offset = 0): Promise<{ count: number; plays: PlayEntry[] }> {
  const { results } = await d1
    .prepare(
      `SELECT id, played_on AS playedOn, logged_by AS loggedBy, (SELECT count(*) FROM plays WHERE item_id = ?1) AS total
       FROM plays WHERE item_id = ?1 ORDER BY played_on DESC, id DESC LIMIT ?2 OFFSET ?3`,
    )
    .bind(itemId, limit, offset)
    .all<PlayEntry & { total: number }>();
  // an offset past the end has no rows to carry the count: ask once more, rather than call a page of nothing "0 plays"
  const count = results[0]?.total ?? (offset > 0 ? await playCount(d1, itemId) : 0);
  return { count, plays: results.map(({ id, playedOn, loggedBy }) => ({ id, playedOn, loggedBy })) };
}

/** How many times the household has played an item — all a share page may say of its plays (§9). */
export async function playCount(d1: D1Database, itemId: number): Promise<number> {
  const row = await d1.prepare('SELECT count(*) AS n FROM plays WHERE item_id = ?1').bind(itemId).first<{ n: number }>();
  return row?.n ?? 0;
}

// ---------- now reading & playing (ARCH.md §16 #104) ----------

export type NowReading = {
  readId: number;
  readerId: number | null;
  beganOn: string | null;
  id: number;
  title: string;
  creators: string | null;
  coverKey: string | null;
  mediaType: MediaType;
  length: number | null;
  /** the read's latest page, and when it was recorded; null before any */
  page: number | null;
  pageAt: string | null;
};

export type NowPlayed = { id: number; title: string; creators: string | null; coverKey: string | null; mediaType: MediaType; lastPlayed: string; plays: number };

/** How many of each the Now page lists: every open read a household has fits the first; the second is "lately". */
export const NOW_READING_LIMIT = 100;

export const NOW_PLAYED_LIMIT = 24;

/**
 * What the household has open, for the Now page, in one D1 call: every book being read — each open read with its
 * reader, its start and its latest page, the viewer's own first, then the most recently touched — and the board games
 * and records played on or after `since`, the most recently played first, with how many plays since then. A read's
 * own status is compared here (one open read per person per item), never `items.status`. Who reads what is the
 * household's to see inside the app — the Read by filter shows the same — and nothing here leaves it.
 */
export async function nowReadingAndPlaying(
  d1: D1Database,
  viewerId: number,
  since: string,
): Promise<{ reading: NowReading[]; played: NowPlayed[]; people: Array<{ id: number; username: string }> }> {
  const [reading, played, people] = await d1.batch([
    d1
      .prepare(
        `SELECT r.id AS readId, r.reader_id AS readerId, r.began_on AS beganOn,
                i.id AS id, i.title AS title, i.creators AS creators, i.cover_key AS coverKey, i.media_type AS mediaType,
                i.length AS length,
                (SELECT p.page FROM reading_progress p WHERE p.read_id = r.id ORDER BY p.at DESC, p.id DESC LIMIT 1) AS page,
                (SELECT max(p.at) FROM reading_progress p WHERE p.read_id = r.id) AS pageAt
         FROM reads r JOIN items i ON i.id = r.item_id
         WHERE r.status = 'in_progress' AND i.media_type = 'book'
         ORDER BY r.reader_id IS ?1 DESC, coalesce(pageAt, r.began_on, r.created_at) DESC, r.id DESC
         LIMIT ?2`,
      )
      .bind(viewerId, NOW_READING_LIMIT),
    d1
      .prepare(
        `SELECT i.id AS id, i.title AS title, i.creators AS creators, i.cover_key AS coverKey, i.media_type AS mediaType,
                x.lastPlayed AS lastPlayed, x.plays AS plays
         FROM (SELECT item_id, max(played_on) AS lastPlayed, count(*) AS plays FROM plays WHERE played_on >= ?1 GROUP BY item_id) x
         JOIN items i ON i.id = x.item_id
         WHERE i.media_type IN (${PLAYABLE_SQL})
         ORDER BY x.lastPlayed DESC, i.id DESC
         LIMIT ?2`,
      )
      .bind(since, NOW_PLAYED_LIMIT),
    d1.prepare('SELECT id, username FROM users ORDER BY username, id'),
  ]);
  return {
    reading: (reading?.results ?? []) as NowReading[],
    played: (played?.results ?? []) as NowPlayed[],
    people: (people?.results ?? []) as Array<{ id: number; username: string }>,
  };
}

/**
 * Logs a play of a board game or a record on `playedOn`, by `loggedBy`. The statement checks for itself that the item
 * takes plays and has room for one more, so a hand-made request for a book logs nothing. True when a play was logged.
 */
export async function logPlay(d1: D1Database, itemId: number, playedOn: string, loggedBy: number): Promise<boolean> {
  const res = await d1
    .prepare(
      `INSERT INTO plays (item_id, played_on, logged_by)
       SELECT ?1, ?2, ?3
       WHERE EXISTS (SELECT 1 FROM items WHERE id = ?1 AND media_type IN (${PLAYABLE_SQL}))
         AND (SELECT count(*) FROM plays WHERE item_id = ?1) < ${MAX_PLAYS_PER_ITEM}`,
    )
    .bind(itemId, playedOn, loggedBy)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** One play of an item, or null — what a route checks the actor against before it says why a removal was refused. */
export async function getPlay(d1: D1Database, itemId: number, playId: number): Promise<PlayEntry | null> {
  return d1
    .prepare('SELECT id, played_on AS playedOn, logged_by AS loggedBy FROM plays WHERE id = ?1 AND item_id = ?2')
    .bind(playId, itemId)
    .first<PlayEntry>();
}

/** Removes a play — one the actor logged, or any for an admin. A play whose logger was removed since is an admin's to remove. */
export async function deletePlay(d1: D1Database, itemId: number, playId: number, by: Actor): Promise<boolean> {
  const res = await d1
    .prepare(`DELETE FROM plays WHERE id = ?1 AND item_id = ?2 AND ${allowed('logged_by', '?3', '?4')}`)
    .bind(playId, itemId, ...actorBinds(by))
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/** Plays for every item whose id lies in [fromId, toId], oldest first, with who logged each by username — as readsForIdRange. */
/** playsForIdRange's statement, shared with exportCellsForIdRange. */
export const playsRangeSql = (scoped: string) =>
  `SELECT p.item_id AS itemId, p.played_on AS playedOn, u.username AS by
   FROM plays p LEFT JOIN users u ON u.id = p.logged_by
   WHERE p.item_id BETWEEN ?1 AND ?2 ${scoped}
   ORDER BY p.item_id, p.played_on, p.id`;

export async function playsForIdRange(
  d1: D1Database,
  fromId: number,
  toId: number,
  libraryId?: number,
): Promise<Map<number, CellPlay[]>> {
  const stmt = d1.prepare(playsRangeSql(libraryId ? 'AND p.item_id IN (SELECT id FROM items WHERE library_id = ?3)' : ''));
  const rows = (
    await (libraryId ? stmt.bind(fromId, toId, libraryId) : stmt.bind(fromId, toId)).all<{ itemId: number; playedOn: string; by: string | null }>()
  ).results;
  const result = new Map<number, CellPlay[]>();
  for (const { itemId, playedOn, by } of rows) {
    const list = result.get(itemId) ?? [];
    list.push({ playedOn, by });
    result.set(itemId, list);
  }
  return result;
}

/**
 * Inserts `plays` for an item inserted earlier in the same batch, in list order. A play that names nobody is
 * `person`'s — whoever imports it.
 */
export function playInsertStatements(d1: D1Database, plays: PersonPlay[], person: number | null): D1PreparedStatement[] {
  if (!plays.length) return [];
  const json = JSON.stringify(
    plays.slice(0, MAX_PLAYS_PER_ITEM).map((p) => ({ on: p.playedOn, by: p.loggedBy === undefined ? person : p.loggedBy })),
  );
  return [
    d1
      .prepare(
        `INSERT INTO plays (item_id, played_on, logged_by)
         SELECT (SELECT max(id) FROM items), json_extract(value, '$.on'), json_extract(value, '$.by')
         FROM json_each(?1) ORDER BY key`,
      )
      .bind(json),
  ];
}
