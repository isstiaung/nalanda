// The year in review — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { emptyPlays, emptyStats, PLAYS_TOP, YEAR_TOP, yearRange, type PlayStats, type YearReview, type YearStats } from '../../lib/yearreview';
import { PLAYABLE_SQL } from './core';
import { type ItemFilters, itemIdsSql } from './items';
import { goalCountSql } from './reads';

// ---------- year in review (ARCH.md §16 #59) ----------

//
// A year of reading and playing, counted in SQL and fetched in one batch — one D1 call, however large the catalogue.
// A finish counts in the year its `ended_on` falls in (calendar dates, UTC); an undated finish is in no year. Reading
// is books only, as a goal's count is (§16 #49). Every reading statement returns rows for two scopes, 'mine' (the
// member's own reads, `reader_id`) and 'household' (everyone's, former members' included), from the one CTE below, so
// the two columns can never be counted two different ways. Plays are the household's log (§16 #54), counted once.
//
// A share link's Year in review (§16 #115) is the same statements with one condition more on the items — `within`:
// only the items the link exposes — and nobody as the member, so only the household's rows come back. One counter,
// two pages.

/**
 * What narrows the year's statements to some of the catalogue: SQL appended to a WHERE whose items are aliased `i`,
 * its binds numbered from `first`. A reading statement binds three values before it (`first` is 4), the plays
 * statement two, the years statement none.
 */
export type YearWithin = (first: number, counting: 'reads' | 'plays') => { sql: string; binds: unknown[] };

const everything: YearWithin = () => ({ sql: '', binds: [] });

/**
 * The year's finished books, twice over: `?1` is the member, `?2`/`?3` the year's first day and the next year's. `work`
 * is the book whatever the edition — its title and creators, folded — so two editions of one book count once where a
 * list counts books; a finish is still a finish, so re-reads count wherever finishes do. `fin` is materialized and the
 * two scopes joined onto it, so each statement reads the year's finishes from `reads` once, not once per scope.
 * `within` is a YearWithin's SQL, or nothing.
 */
const yearFinishes = (within: string) => `WITH fin AS MATERIALIZED (
    SELECT r.item_id, r.reader_id, r.began_on, r.ended_on, i.title, i.creators, i.length,
      lower(trim(i.title)) || char(31) || lower(trim(coalesce(i.creators, ''))) AS work
    FROM reads r JOIN items i ON i.id = r.item_id
    WHERE r.status = 'completed' AND r.ended_on >= ?2 AND r.ended_on < ?3 AND i.media_type = 'book'${within}
  ),
  scoped AS (
    SELECT s.scope, fin.* FROM (SELECT 'mine' AS scope UNION ALL SELECT 'household') s CROSS JOIN fin
    WHERE s.scope = 'household' OR fin.reader_id = ?1
  )`;

/**
 * Each reader's rating of each book they finished that year — once per reader and book, however often they finished it
 * and in however many editions, so neither a re-read nor a second edition counts a rating twice: a reader who rated two
 * editions of one book gave it the average of the two. Only the editions they finished that year count. A former
 * member's reads (no reader) meet former members' reviews (no writer), as the app's own checks treat them as one nobody
 * (§16 #43), so former members together are one reader here too.
 */
const yearRated = (within: string) => `${yearFinishes(within)},
  pairs AS (SELECT scope, reader_id, item_id, work, max(ended_on) AS last FROM scoped GROUP BY scope, reader_id, item_id),
  rated AS (
    SELECT p.scope, min(p.item_id) AS item_id, p.work, max(p.last) AS last, avg(rv.rating) AS rating FROM pairs p
    JOIN reviews rv ON rv.item_id = p.item_id AND rv.user_id IS p.reader_id
    WHERE rv.rating IS NOT NULL
    GROUP BY p.scope, p.reader_id, p.work
  )`;

/**
 * The creators of the year's finishes, one row each, ready to split into people on commas. Every provider and importer
 * joins several authors with ", " (Open Library, Google Books, BoardGameGeek, Goodreads' author and additional authors),
 * so a comma usually separates people — but a catalogue typed or imported by hand can hold one person written
 * "Last, First": "Le Guin, Ursula K.", "Tolkien, J. R. R.", "Herbert, Frank". Such a string is one person, turned round
 * ("Ursula K. Le Guin") so it meets the same author written the usual way. It is one when it has exactly one comma, no
 * ';' or '&', no full stop before the comma (so "James S. A. Corey, Someone" stays two), and given names after it: a
 * single word, or names ending in an initial ("Ursula K.", "J. R. R."), and not a suffix ("Martin Luther King, Jr."
 * keeps its order, and the lone "Jr." is dropped as nobody). Two full names ("Terry Pratchett, Neil Gaiman") stay two
 * people. ';' and ' & ' separate people too ("Pratchett & Gaiman").
 */
export const YEAR_CREATORS = `named AS (
    SELECT scope, work, ended_on, cr, trim(substr(cr, 1, instr(cr, ',') - 1)) AS a, trim(substr(cr, instr(cr, ',') + 1)) AS b
    FROM (SELECT scope, work, ended_on, trim(coalesce(creators, '')) AS cr FROM scoped)
  ),
  people AS (
    SELECT scope, work, ended_on,
      CASE WHEN instr(cr, ',') > 0 AND instr(b, ',') = 0 AND instr(cr, ';') = 0 AND instr(cr, '&') = 0
             AND a <> '' AND b <> '' AND instr(a, '.') = 0
             AND lower(b) NOT IN ('jr', 'jr.', 'sr', 'sr.', 'ii', 'iii', 'iv')
             AND (instr(b, ' ') = 0 OR b GLOB '*[A-Z].')
           THEN b || ' ' || a
           ELSE replace(replace(cr, ';', ','), ' & ', ',')
      END AS names
    FROM named
  )`;

/**
 * The years with a dated finish of a book or a play of a record or game, newest first: every year's first four
 * characters of `ended_on` or `played_on` that look like a year. Read by skipping from year to year on the indexes
 * (§16 #68) — the latest date, then the latest before that year's first four characters, and so on, each one index
 * seek — rather than reading every dated finish and play to list a dozen years. Strings sort by their first four
 * characters first, so every date before `y` has a prefix before `y`, and the skip visits each prefix once. A year then
 * counts only if a book finish (or a playable item's play) has that prefix: a range [y, the next prefix) on the index,
 * stopped at the first one found. Before §16 #68 this was a UNION over every row, and it lists the same years.
 * `reads` and `plays` are a YearWithin's SQL for each half, or nothing: a year then counts only for a finish or a play
 * of an item inside it.
 */
const yearsWithData = (reads: string, plays: string) => `WITH RECURSIVE
    finish_prefix(y) AS (
      SELECT substr(max(ended_on), 1, 4) FROM reads WHERE status = 'completed'
      UNION ALL
      SELECT (SELECT substr(max(r.ended_on), 1, 4) FROM reads r WHERE r.status = 'completed' AND r.ended_on < f.y)
      FROM finish_prefix f WHERE f.y IS NOT NULL
    ),
    play_prefix(y) AS (
      SELECT substr(max(played_on), 1, 4) FROM plays
      UNION ALL
      SELECT (SELECT substr(max(p.played_on), 1, 4) FROM plays p WHERE p.played_on < f.y) FROM play_prefix f WHERE f.y IS NOT NULL
    )
  SELECT y FROM (
    SELECT y FROM finish_prefix WHERE y GLOB '[1-9][0-9][0-9][0-9]' AND EXISTS (
      SELECT 1 FROM reads r JOIN items i ON i.id = r.item_id
      WHERE r.status = 'completed' AND r.ended_on >= y AND r.ended_on < substr(y, 1, 3) || char(unicode(substr(y, 4)) + 1)
        AND i.media_type = 'book'${reads}
    )
    UNION
    SELECT y FROM play_prefix WHERE y GLOB '[1-9][0-9][0-9][0-9]' AND EXISTS (
      SELECT 1 FROM plays p JOIN items i ON i.id = p.item_id
      WHERE p.played_on >= y AND p.played_on < substr(y, 1, 3) || char(unicode(substr(y, 4)) + 1)
        AND i.media_type IN (${PLAYABLE_SQL})${plays}
    )
  ) ORDER BY y DESC`;

/** The first `n` rows of `inner` in each scope, by `order`. */
const topPerScope = (inner: string, order: string, n: number) =>
  `SELECT * FROM (SELECT *, row_number() OVER (PARTITION BY scope ORDER BY ${order}) AS rn FROM (${inner})) WHERE rn <= ${n}`;

const scopeOf = (s: string): 'mine' | 'household' => (s === 'mine' ? 'mine' : 'household');

/**
 * The year's statements, each an aggregate over at most a year of finishes or plays: for `userId` and the household —
 * or, with `within`, over the items it lets in alone. One definition for the app's page and a share link's (§16 #115),
 * so the two can't count differently; each caller batches the ones its page shows.
 */
function yearStatements(d1: D1Database, userId: number | null, year: number, within: YearWithin = everything) {
  const [from, to] = yearRange(year);
  const reading = within(4, 'reads');
  const inYear = (query: string) => d1.prepare(query).bind(userId, from, to, ...reading.binds);
  const finishes = yearFinishes(reading.sql);
  const rated = yearRated(reading.sql);
  const playing = within(3, 'plays');
  // one set of binds for both halves of the years statement: a numbered parameter may be named twice
  const anyReads = within(1, 'reads');
  const anyPlays = within(1, 'plays');
  return {
    // finishes and pages by month
    months: inYear(
      `${finishes}
       SELECT scope, CAST(substr(ended_on, 6, 2) AS INTEGER) AS month, count(*) AS books,
         coalesce(sum(CASE WHEN length > 0 THEN length END), 0) AS pages, count(CASE WHEN length > 0 THEN 1 END) AS withLength
       FROM scoped GROUP BY scope, month`,
    ),
    // most-read authors: creators split into people (YEAR_CREATORS: "A, B" is two, "Le Guin, Ursula K." one), and a
    // lone "Jr." is nobody
    authors: inYear(
      `${finishes},
       ${YEAR_CREATORS},
       split(scope, work, ended_on, name, rest) AS (
         SELECT scope, work, ended_on, '', names || ',' FROM people
         UNION ALL
         SELECT scope, work, ended_on, trim(substr(rest, 1, instr(rest, ',') - 1)), substr(rest, instr(rest, ',') + 1)
         FROM split WHERE rest <> ''
       )
       ${topPerScope(
         `SELECT scope, min(name) AS name, count(DISTINCT work) AS books, count(*) AS finishes, max(ended_on) AS last
          FROM split WHERE name <> '' AND lower(name) NOT IN ('jr', 'jr.', 'sr', 'sr.')
          GROUP BY scope, lower(name)`,
         'books DESC, finishes DESC, last DESC, name',
         YEAR_TOP,
       )} ORDER BY scope, rn`,
    ),
    // most-used tags on the year's books — grouped by the tag's id first, so each tag's name is looked up once rather
    // than once per finish carrying it (§16 #68)
    tags: inYear(
      `${finishes}
       ${topPerScope(
         `SELECT g.scope, t.name, g.books, g.finishes, g.last FROM (
            SELECT s.scope, it.tag_id, count(DISTINCT s.work) AS books, count(*) AS finishes, max(s.ended_on) AS last
            FROM scoped s CROSS JOIN item_tags it ON it.item_id = s.item_id
            GROUP BY s.scope, it.tag_id
          ) g JOIN tags t ON t.id = g.tag_id`,
         'books DESC, finishes DESC, last DESC, name',
         YEAR_TOP,
       )} ORDER BY scope, rn`,
    ),
    // the average rating given
    ratings: inYear(`${rated} SELECT scope, avg(rating) AS average, count(*) AS n FROM rated GROUP BY scope`),
    // the highest-rated books: a book's ratings averaged across its readers and editions
    topRated: inYear(
      `${rated}
       SELECT t.scope, t.item_id AS id, i.title, i.creators, t.rating FROM (
         ${topPerScope(
           'SELECT scope, work, min(item_id) AS item_id, avg(rating) AS rating, max(last) AS last FROM rated GROUP BY scope, work',
           'rating DESC, last DESC, item_id',
           YEAR_TOP,
         )}
       ) t JOIN items i ON i.id = t.item_id ORDER BY t.scope, t.rn`,
    ),
    // the longest and the shortest book with a length
    lengths: inYear(
      `${finishes}
       SELECT 'longest' AS which, * FROM (${topPerScope('SELECT scope, item_id, title, length, ended_on FROM scoped WHERE length > 0', 'length DESC, ended_on DESC, item_id', 1)})
       UNION ALL
       SELECT 'shortest' AS which, * FROM (${topPerScope('SELECT scope, item_id, title, length, ended_on FROM scoped WHERE length > 0', 'length ASC, ended_on DESC, item_id', 1)})`,
    ),
    // the fastest read, began to ended with both days counted; a read with no start, or ending before it starts, has none
    fastest: inYear(
      `${finishes}
       ${topPerScope(
         `SELECT scope, item_id, title, CAST(julianday(ended_on) - julianday(began_on) AS INTEGER) + 1 AS days, ended_on
          FROM scoped WHERE julianday(began_on) IS NOT NULL AND julianday(ended_on) >= julianday(began_on)`,
         'days ASC, ended_on DESC, item_id',
         1,
       )}`,
    ),
    // the household's plays: a total and the most played, per type — a range on idx_plays_played_item
    plays: d1
      .prepare(
        `WITH p AS (
           SELECT i.media_type AS type, p.item_id, i.title, count(*) AS plays, max(p.played_on) AS last
           FROM plays p JOIN items i ON i.id = p.item_id
           WHERE p.played_on >= ?1 AND p.played_on < ?2 AND i.media_type IN (${PLAYABLE_SQL})${playing.sql}
           GROUP BY p.item_id
         )
         SELECT type, NULL AS id, NULL AS title, sum(plays) AS plays, count(*) AS items, 0 AS rn FROM p GROUP BY type
         UNION ALL
         SELECT type, item_id, title, plays, 1, rn FROM (
           SELECT *, row_number() OVER (PARTITION BY type ORDER BY plays DESC, last DESC, title, item_id) AS rn FROM p
         ) WHERE rn <= ${PLAYS_TOP}
         ORDER BY type, rn`,
      )
      .bind(from, to, ...playing.binds),
    // the years there is anything to show for
    years: d1.prepare(yearsWithData(anyReads.sql, anyPlays.sql)).bind(...anyReads.binds),
  };
}

const rowsOf = <T>(r: D1Result | undefined) => (r?.results ?? []) as T[];

/** What the year's statements returned, read into the page's shapes — whichever of them a caller ran. */
function readYear(
  into: { mine: YearStats; household: YearStats; plays: { vinyl: PlayStats; boardgame: PlayStats } },
  got: Partial<Record<'months' | 'authors' | 'tags' | 'ratings' | 'topRated' | 'lengths' | 'fastest' | 'plays', D1Result>>,
): void {
  for (const m of rowsOf<{ scope: string; month: number; books: number; pages: number; withLength: number }>(got.months)) {
    const s = into[scopeOf(m.scope)];
    const slot = s.months[m.month - 1];
    if (!slot) continue; // not a month: a date the app never writes
    slot.books = m.books;
    slot.pages = m.pages;
    s.books += m.books;
    s.pages += m.pages;
    s.withLength += m.withLength;
  }
  for (const a of rowsOf<{ scope: string; name: string; books: number; finishes: number }>(got.authors)) {
    into[scopeOf(a.scope)].authors.push({ name: a.name, books: a.books, finishes: a.finishes });
  }
  for (const t of rowsOf<{ scope: string; name: string; books: number }>(got.tags)) {
    into[scopeOf(t.scope)].tags.push({ name: t.name, books: t.books });
  }
  for (const r of rowsOf<{ scope: string; average: number; n: number }>(got.ratings)) {
    into[scopeOf(r.scope)].rating = { average: r.average, count: r.n };
  }
  for (const r of rowsOf<{ scope: string; id: number; title: string; creators: string | null; rating: number }>(got.topRated)) {
    into[scopeOf(r.scope)].topRated.push({ id: r.id, title: r.title, creators: r.creators, rating: r.rating });
  }
  for (const l of rowsOf<{ which: string; scope: string; item_id: number; title: string; length: number }>(got.lengths)) {
    into[scopeOf(l.scope)][l.which === 'longest' ? 'longest' : 'shortest'] = { id: l.item_id, title: l.title, length: l.length };
  }
  for (const f of rowsOf<{ scope: string; item_id: number; title: string; days: number }>(got.fastest)) {
    into[scopeOf(f.scope)].fastest = { id: f.item_id, title: f.title, days: f.days };
  }
  for (const p of rowsOf<{ type: string; id: number | null; title: string | null; plays: number; items: number; rn: number }>(got.plays)) {
    const log = p.type === 'vinyl' ? into.plays.vinyl : p.type === 'boardgame' ? into.plays.boardgame : null;
    if (!log) continue;
    if (p.rn === 0) Object.assign(log, { plays: p.plays, items: p.items });
    else if (p.id !== null) log.top.push({ id: p.id, title: p.title ?? '', plays: p.plays });
  }
}

const yearsOf = (r: D1Result | undefined) => rowsOf<{ y: string }>(r).map((row) => Number(row.y));

/**
 * Everything the Year in review page shows for `year`, for `userId` and for the household, in one D1 batch: ten
 * statements, each an aggregate over at most a year of finishes or plays, returning a few dozen rows between them.
 */
export async function yearInReview(d1: D1Database, userId: number, year: number): Promise<YearReview> {
  const st = yearStatements(d1, userId, year);
  const [months, authors, tags, ratings, topRated, lengths, fastest, plays, meta, years] = await d1.batch([
    st.months,
    st.authors,
    st.tags,
    st.ratings,
    st.topRated,
    st.lengths,
    st.fastest,
    st.plays,
    // the finished books with no end date, which are in no year, and how many members there are
    d1
      .prepare(
        `SELECT (SELECT count(*) FROM users) AS members,
           count(CASE WHEN r.reader_id = ?1 THEN 1 END) AS mine, count(*) AS household
         FROM reads r JOIN items i ON i.id = r.item_id
         WHERE r.status = 'completed' AND r.ended_on IS NULL AND i.media_type = 'book'`,
      )
      .bind(userId),
    st.years,
  ]);

  const review: YearReview = {
    year,
    mine: emptyStats(),
    household: emptyStats(),
    plays: { vinyl: emptyPlays(), boardgame: emptyPlays() },
    undated: { mine: 0, household: 0 },
    years: [],
    members: 0,
  };
  readYear(review, { months, authors, tags, ratings, topRated, lengths, fastest, plays });
  const counts = rowsOf<{ members: number; mine: number; household: number }>(meta)[0];
  review.undated = { mine: counts?.mine ?? 0, household: counts?.household ?? 0 };
  review.members = counts?.members ?? 0;
  review.years = yearsOf(years);
  return review;
}

// ---------- a share link's year in review (ARCH.md §16 #115) ----------

/**
 * A share link's items as a YearWithin: the items its own filters select (itemIdsSql() — itemFilterWhere(), as its
 * listing) — owned or not, for reading as for plays, exactly as the app's own page counts (the owner's decision of
 * 2026-12-02: a book read and not owned is still a book read). What is inside the link is the link's filters' to say:
 * one captured as owned-only counts only owned books. A Not owned item's own share page still claims no read (§16
 * #13) — that is toPublicItem()'s rule, and it is unchanged.
 */
const withinLink =
  (d1: D1Database, libraryId: number | null, f: ItemFilters): YearWithin =>
  (first) => {
    const ids = itemIdsSql(d1, libraryId, f, first);
    return { sql: ` AND i.id IN (${ids.sql})`, binds: ids.binds };
  };

/** A member's goal as a share page may show it: the display name, the target, and the count the app shows them. */
export type ShareGoal = { name: string; target: number; count: number };

/** How many goals a share page lists: a household has a handful of members. */
export const SHARE_GOALS_LIMIT = 50;

export type ShareYear = {
  year: number;
  /** the household's reading, over the link's books alone — owned or not */
  stats: YearStats;
  plays: { vinyl: PlayStats; boardgame: PlayStats };
  /** the years with a finish or a play inside the link, newest first */
  years: number[];
  goals: ShareGoal[];
};

/** The years a share link's Year in review can show: those with a dated finish or a play of an item inside it. */
export async function shareYears(d1: D1Database, libraryId: number | null, f: ItemFilters): Promise<number[]> {
  // any year stands in: the years statement doesn't read it
  return yearsOf(await yearStatements(d1, null, 2000, withinLink(d1, libraryId, f)).years.all());
}

/**
 * A share link's Year in review, in one D1 batch: the household's year counted over the items inside the link alone —
 * the app's own statements with the link's filter added and nobody as the member, so no "You", no per-member figure.
 * Not asked for at all: the fastest read (it is two dates), the undated count, how many members there are.
 * `goals` adds each goal set for that year by a member who has a display name, counted by goalCountSql() exactly as
 * the app counts it — over all that member finished, not only this link's books; the caller asks only while goals and
 * names are both on for share pages. Never a username, never a member without a display name.
 */
export async function shareYear(d1: D1Database, libraryId: number | null, f: ItemFilters, year: number, opts: { goals: boolean }): Promise<ShareYear> {
  const st = yearStatements(d1, null, year, withinLink(d1, libraryId, f));
  const statements = [st.months, st.authors, st.tags, st.ratings, st.topRated, st.lengths, st.plays, st.years];
  if (opts.goals) {
    statements.push(
      d1
        .prepare(
          `SELECT u.display_name AS name, g.target AS target, ${goalCountSql('g')} AS count
           FROM reading_goals g JOIN users u ON u.id = g.user_id
           WHERE g.year = ?1 AND trim(coalesce(u.display_name, '')) <> ''
           ORDER BY u.display_name, g.id LIMIT ${SHARE_GOALS_LIMIT}`,
        )
        .bind(year),
    );
  }
  const [months, authors, tags, ratings, topRated, lengths, plays, years, goals] = await d1.batch(statements);
  const read = { mine: emptyStats(), household: emptyStats(), plays: { vinyl: emptyPlays(), boardgame: emptyPlays() } };
  readYear(read, { months, authors, tags, ratings, topRated, lengths, plays });
  return { year, stats: read.household, plays: read.plays, years: yearsOf(years), goals: opts.goals ? rowsOf<ShareGoal>(goals) : [] };
}
