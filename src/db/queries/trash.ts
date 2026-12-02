// The trash and item history — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { getTableColumns, sql } from 'drizzle-orm';
import type { EditionDraft } from '../../lib/formats';
import type { LinkDraft } from '../../lib/links';
import type { LoanDraft } from '../../lib/loans';
import * as s from '../schema';
import type { MediaType, NewItem, ReadStatus } from '../schema';
import { refusedBy, SELECTED } from './core';
import { pruneSeries } from './series';
import { importItems, type ImportRow, type ProgressDraft } from './importexport';

// ---------- item history (ARCH.md §16 #84) ----------

/** How long a change to an item's own fields is kept. */
export const HISTORY_DAYS = 90;

/** The most entries the item page lists. */
export const HISTORY_SHOWN = 200;

export type HistoryEntry = {
  id: number;
  field: string;
  before: string | null;
  after: string | null;
  at: string;
  /** who: the member's username while it is still their account (#56), 'a former member' once not, null when nobody was named */
  by: string | null;
};

/**
 * The item page's history read, for admins, in the page's batch — read-only: the item's entries inside HISTORY_DAYS,
 * newest first, with the username only while the account is still the one that made the change. The sweep past
 * HISTORY_DAYS is every item write's (asWriter), never a page's; the window here means a row the sweep hasn't reached
 * yet is never shown either.
 */
export function itemHistoryStatements(d1: D1Database, itemId: number): D1PreparedStatement[] {
  return [
    d1
      .prepare(
        `SELECT h.id, h.field, h.before, h.after, h.at, h.changed_by AS changedBy, u.username, (u.session_key = h.changed_key) AS same
         FROM item_history h LEFT JOIN users u ON u.id = h.changed_by
         WHERE h.item_id = ?1 AND h.at >= datetime('now', '-${HISTORY_DAYS} days') ORDER BY h.id DESC LIMIT ${HISTORY_SHOWN}`,
      )
      .bind(itemId),
  ];
}

export function historyOf(result: D1Result | undefined): HistoryEntry[] {
  type Row = { id: number; field: string; before: string | null; after: string | null; at: string; changedBy: number | null; username: string | null; same: number | null };
  return ((result?.results ?? []) as Row[]).map((r) => ({
    id: r.id,
    field: r.field,
    before: r.before,
    after: r.after,
    at: r.at,
    by: r.changedBy === null ? null : r.same && r.username ? r.username : 'a former member',
  }));
}

// ---------- the trash (ARCH.md §16 #74) ----------

/** How long a deleted item can be restored. Past it, the row and its cover's object are purged. */
export const TRASH_DAYS = 30;

/**
 * How many bytes of players a snapshot nests under its plays (§16 #108). D1 refuses a value over 2,000,000 bytes, and
 * a snapshot is one value: within the app's own caps — 5,000 plays, 20 players each, a guest's name 40 characters of
 * up to four bytes — a game's seats alone come to some 19 MB, and its delete failed, whole. So the snapshot keeps every
 * play, and the players of the newest plays up to this many bytes of them; an older play past it comes back from the
 * trash without its players. A million bytes is some 29,000 members' seats (34 bytes each) or 13,000 guests' with
 * 40-letter names — 5,000 plays of a household of five, entire — and leaves the other million for the plays
 * themselves (at most 280 kB) and the rest of the item.
 */
export const TRASH_SEATS_BYTES = 1_000_000;

/** SQL text for one JSON array of objects over `from`, in `order` — wrapped in json() so it nests as JSON, not as a string. */
const jsonRows = (fields: string, from: string, order = 'id') =>
  `json((SELECT coalesce(json_group_array(json_object(${fields})), '[]') FROM (SELECT * FROM ${from} ORDER BY ${order})))`;

/**
 * The snapshot an item leaves in the trash, built by SQLite in the delete's own batch. The item's columns come from
 * the schema, so a column added later is in the snapshot the day it exists (a test holds the keys to the table's);
 * what hangs off it is each dependent table as the import's row shape takes it back (ImportRow). Every play is in
 * it, and its players while they fit: the newest plays' first — a running total of their bytes, newest play first —
 * up to TRASH_SEATS_BYTES, so a game's delete can't fail on the size of who played it.
 */
function trashPayloadSql(): string {
  const cols = Object.entries(getTableColumns(s.items))
    .filter(([key]) => key !== 'id')
    .map(([key, col]) => `'${key}', i.${col.name}`)
    .join(', ');
  return `json_object(
    'item', json_object(${cols}),
    'tags', json((SELECT coalesce(json_group_array(name), '[]') FROM (SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = i.id ORDER BY t.name))),
    'series', json((SELECT json_object('name', sr.name, 'number', i.series_number, 'total', sr.total) FROM series sr WHERE sr.id = i.series_id)),
    'reads', ${jsonRows("'status', status, 'beganOn', began_on, 'endedOn', ended_on, 'readerId', reader_id", 'reads WHERE item_id = i.id')},
    'reviews', ${jsonRows("'userId', user_id, 'rating', rating, 'review', review, 'reviewedAt', reviewed_at, 'ratedAt', rated_at", 'reviews WHERE item_id = i.id')},
    'loans', ${jsonRows("'borrower', borrower, 'loanedOn', loaned_on, 'dueOn', due_on, 'returnedOn', returned_on, 'contact', contact, 'note', note, 'edition', edition", 'loans WHERE item_id = i.id')},
    'borrows', ${jsonRows("'borrower', lender, 'loanedOn', borrowed_on, 'dueOn', due_on, 'returnedOn', returned_on, 'contact', contact, 'note', note", 'borrows WHERE item_id = i.id')},
    'plays', json((SELECT coalesce(json_group_array(json_object('playedOn', pl.played_on, 'loggedBy', pl.logged_by, 'players', json(pl.seats))), '[]')
      FROM (
        SELECT played_on, logged_by,
               CASE WHEN sum(CASE WHEN seats = '[]' THEN 0 ELSE length(CAST(seats AS BLOB)) END) OVER (ORDER BY id DESC) <= ${TRASH_SEATS_BYTES}
                    THEN seats ELSE '[]' END AS seats
        FROM (
          SELECT p.id, p.played_on, p.logged_by,
                 (SELECT coalesce(json_group_array(json_object('userId', pp.user_id, 'name', pp.name, 'won', pp.won)), '[]')
                  FROM (SELECT * FROM play_players WHERE play_id = p.id ORDER BY id) pp) AS seats
          FROM plays p WHERE p.item_id = i.id
        )
        ORDER BY id
      ) pl)),
    'wants', ${jsonRows("'userId', user_id, 'at', created_at", 'wants WHERE item_id = i.id', 'created_at, user_id')},
    'links', ${jsonRows("'label', label, 'url', url", 'purchase_links WHERE item_id = i.id')},
    'editions', ${jsonRows("'format', format, 'isbn', isbn, 'publisher', publisher, 'year', year", 'editions WHERE item_id = i.id')},
    'quotes', ${jsonRows("'userId', user_id, 'text', text, 'page', page, 'note', note, 'shared', shared, 'at', at, 'source', source", 'quotes WHERE item_id = i.id', 'at, id')},
    'people', json((SELECT coalesce(json_group_object(id, session_key), '{}') FROM users)),
    'progress', json((SELECT coalesce(json_group_array(json_object(
        'page', page, 'at', at, 'addedBy', added_by,
        'read', json(CASE WHEN rid IS NULL THEN NULL ELSE json_object('status', rstatus, 'beganOn', rbegan, 'endedOn', rended, 'readerId', rreader) END)
      )), '[]')
      FROM (SELECT p.page, p.at, p.added_by, r.id AS rid, r.status AS rstatus, r.began_on AS rbegan, r.ended_on AS rended, r.reader_id AS rreader
            FROM reading_progress p LEFT JOIN reads r ON r.id = p.read_id WHERE p.item_id = i.id ORDER BY p.id)))
  )`;
}

/** Who is deleting, as the trash names them (§16 #56): the id and the account's key, never the id alone. */
export type Deleter = { id: number; sessionKey: string } | null;

/**
 * Deletes items into the trash: each one's snapshot is written, then the rows go, in one batch — nothing is ever
 * deleted without its snapshot, and nothing snapshotted stays. The delete is the one it always was: cascades take
 * the dependents, triggers tell connections, the series is pruned (§16 #52). The cover's object is left in storage.
 * The same batch purges what is past its 30 days first, so the retention holds whether or not anyone opens the
 * Trash page: `expired` is the purged rows' cover keys, for the caller to delete the objects.
 */
export async function trashItems(d1: D1Database, ids: number[], deletedBy: Deleter): Promise<{ trashed: number; expired: string[] }> {
  if (!ids.length) return { trashed: 0, expired: [] };
  const [old, , inserted] = await d1.batch([
    ...purgeStatements(d1),
    ...trashStatements(d1, (table) => `${table}${SELECTED}`, JSON.stringify(ids), deletedBy),
    pruneSeries(d1),
  ]);
  return { trashed: inserted?.meta?.changes ?? 0, expired: expiredKeys(old) };
}

/**
 * The two statements that move the items `where` selects into the trash — the snapshot of each, then the delete —
 * for a batch that leads with the purge. `where` is given the table prefix to write its column under ('i.' for the
 * snapshot's select, '' for the delete); `bind` is its ?1.
 */
export function trashStatements(d1: D1Database, where: (table: string) => string, bind: unknown, deletedBy: Deleter): [D1PreparedStatement, D1PreparedStatement] {
  return [
    d1
      .prepare(
        `INSERT INTO trash (item_id, library_id, library_name, media_type, title, creators, cover_key, payload, deleted_by, deleted_by_key)
         SELECT i.id, i.library_id, (SELECT l.name FROM libraries l WHERE l.id = i.library_id), i.media_type, i.title, i.creators, i.cover_key,
                ${trashPayloadSql()}, ?2, ?3
         FROM items i WHERE ${where('i.')} ORDER BY i.id`,
      )
      .bind(bind, deletedBy?.id ?? null, deletedBy?.sessionKey ?? null),
    d1.prepare(`DELETE FROM items WHERE ${where('')}`).bind(bind),
  ];
}

export const purgeStatements = (d1: D1Database): [D1PreparedStatement, D1PreparedStatement] => {
  const cutoff = `datetime('now', '-${TRASH_DAYS} days')`;
  return [
    d1.prepare(`SELECT cover_key AS coverKey FROM trash WHERE deleted_at < ${cutoff} AND cover_key IS NOT NULL`),
    d1.prepare(`DELETE FROM trash WHERE deleted_at < ${cutoff}`),
  ];
};

export const expiredKeys = (old: D1Result | undefined): string[] => ((old?.results ?? []) as Array<{ coverKey: string }>).map((r) => r.coverKey);

export type TrashRow = {
  id: number;
  itemId: number;
  libraryId: number | null;
  libraryName: string | null;
  mediaType: MediaType;
  title: string;
  creators: string | null;
  coverKey: string | null;
  deletedAt: string;
  deletedBy: number | null;
  deletedByKey: string | null;
};

const TRASH_COLUMNS = `id, item_id AS itemId, library_id AS libraryId, library_name AS libraryName, media_type AS mediaType, title, creators,
  cover_key AS coverKey, deleted_at AS deletedAt, deleted_by AS deletedBy, deleted_by_key AS deletedByKey`;

/**
 * What the trash holds, newest first — what can still be restored. A row past TRASH_DAYS is not listed: the page is
 * a GET and purges nothing (§16 #120), so such a row waits, unseen, for the next write that sweeps — a delete, or
 * any button on the Trash page — which takes it and its cover's object.
 */
export async function listTrash(d1: D1Database): Promise<TrashRow[]> {
  return (
    await d1
      .prepare(`SELECT ${TRASH_COLUMNS} FROM trash WHERE deleted_at >= datetime('now', '-${TRASH_DAYS} days') ORDER BY deleted_at DESC, id DESC`)
      .all<TrashRow>()
  ).results;
}

/** One trash row with its snapshot, and whether it is past TRASH_DAYS — then it is only waiting for the purge. */
export async function getTrash(d1: D1Database, id: number): Promise<(TrashRow & { payload: string; expired: boolean }) | null> {
  const row = await d1
    .prepare(`SELECT ${TRASH_COLUMNS}, payload, (deleted_at < datetime('now', ?2)) AS expired FROM trash WHERE id = ?1`)
    .bind(id, `-${TRASH_DAYS} days`)
    .first<TrashRow & { payload: string; expired: number }>();
  return row ? { ...row, expired: !!row.expired } : null;
}

/** The snapshot, as the trash row holds it. */
export type TrashPayload = {
  item: Record<string, unknown>;
  tags: string[];
  series: { name: string; number: number | null; total: number | null } | null;
  reads: Array<{ status: ReadStatus; beganOn: string | null; endedOn: string | null; readerId: number | null }>;
  reviews: Array<{ userId: number | null; rating: number | null; review: string | null; reviewedAt: string | null; ratedAt: string | null }>;
  loans: LoanDraft[];
  borrows?: LoanDraft[]; // borrowed from someone (§16 #82), as the loans are
  plays: Array<{ playedOn: string; loggedBy: number | null; players?: Array<{ userId: number | null; name: string | null; won: number | boolean }> }>; // players since §16 #108
  wants: Array<{ userId: number; at: string | null }>;
  links: LinkDraft[];
  progress: ProgressDraft[];
  editions?: EditionDraft[];
  quotes?: Array<{ userId: number | null; text: string; page: string | null; note: string | null; shared: number | boolean; at: string | null; source: string | null }>;
  /** every member at the time, id to session key (§16 #56): an id is a person only while it still has that key */
  people: Record<string, string>;
};

/**
 * Why a restore couldn't happen: the row is gone (restored or let go already), past its TRASH_DAYS, or its shelf is
 * gone — by id and name, or by name alone — and must be made first.
 */
export type RestoreRefusal = { refused: 'gone' } | { refused: 'expired' } | { refused: 'no-shelf'; shelf: string | null };

/**
 * Restores a trashed item: its snapshot goes back through the import's insert — the item under a new id, its series,
 * tags, reads, reviews, pages, plays, wants, links and loans — and the trash row goes in the same batch. The insert
 * takes the item's title through the trash row itself, while the row is still within its days: a row restored or
 * purged meanwhile — a Restore clicked twice — has none, the column's NOT NULL fails the whole batch, and D1 rolls it
 * back, so the restore can't happen twice and nothing of a second one lands (the insert alone gated would leave the
 * statements after it, which find the item as the newest, writing the snapshot's reads onto whatever is newest).
 * A member removed since is nobody on their reads, reviews, plays and pages, and their wants are dropped:
 * `members` is who exists now. Bracketed as an import, so old reads aren't news to connections (§16 #40). The new
 * item's id, from the insert's own RETURNING, or why not.
 */
export async function restoreFromTrash(d1: D1Database, trashId: number, members: Map<number, string>): Promise<{ id: number } | RestoreRefusal> {
  const row = await getTrash(d1, trashId);
  if (!row) return { refused: 'gone' };
  if (row.expired) return { refused: 'expired' };
  const p = JSON.parse(row.payload) as TrashPayload;
  if (!p.item) return { refused: 'expired' }; // a snapshot the sweep has let go of
  // a person only while the id still has the key it had (§16 #56): a member given the id since gets nothing of theirs
  const people = p.people ?? {};
  const who = (id: number | null | undefined): number | null =>
    id !== null && id !== undefined && people[String(id)] !== undefined && members.get(id) === people[String(id)] ? id : null;
  // its shelf: the one it was on, if still so named (shelf ids are reused too); else a shelf of that name; else none
  const shelf = await shelfForRestore(d1, row.libraryId, row.libraryName);
  if (shelf === null) return { refused: 'no-shelf', shelf: row.libraryName };
  const { seriesId: _series, title: _title, ...rest } = p.item as Record<string, unknown> & { seriesId?: unknown; title?: unknown };
  // the time its stamp to connections was taken from (§16 #90): kept only when the book comes back under its own id,
  // which the insert decides for itself — under any other id it would be the stamp of whatever book had that id at
  // that second — else the insert's own time, as a file-dated row takes
  const stampedAt = (rest['createdAt'] as string | null | undefined) ?? (rest['addedAt'] as string);
  const item = {
    ...rest,
    title: sql`(SELECT title FROM trash WHERE id = ${trashId} AND deleted_at >= datetime('now', ${`-${TRASH_DAYS} days`}))` as unknown as string,
    libraryId: shelf,
    addedBy: who(rest['addedBy'] as number | null),
    createdAt: sql`CASE WHEN (SELECT coalesce(max(id), 0) + 1 FROM items) = ${row.itemId} THEN ${stampedAt} ELSE datetime('now') END` as unknown as string,
  } as NewItem;
  const importRow: ImportRow = {
    item,
    tags: p.tags ?? [],
    series: p.series ? { name: p.series.name, number: p.series.number, total: p.series.total } : null,
    keepSeriesTotal: true, // the series' total as it is now, if the series is still here: the snapshot's may be older
    reads: (p.reads ?? []).map((r) => ({ status: r.status, beganOn: r.beganOn, endedOn: r.endedOn, readerId: who(r.readerId) })),
    reviews: (p.reviews ?? []).map((r) => ({ rating: r.rating, review: r.review, reviewedAt: r.reviewedAt, ratedAt: r.ratedAt, userId: who(r.userId) })),
    loans: p.loans ?? [],
    borrows: p.borrows ?? [],
    plays: (p.plays ?? []).map((pl) => ({
      playedOn: pl.playedOn,
      loggedBy: who(pl.loggedBy),
      // a member removed since stays at the table, unnamed (§16 #108)
      players: (pl.players ?? []).map((x) => ({ userId: who(x.userId), name: x.userId === null ? x.name : null, won: !!x.won })),
    })),
    wants: (p.wants ?? []).filter((w) => who(w.userId) !== null),
    links: p.links ?? [],
    editions: p.editions ?? [],
    quotes: (p.quotes ?? []).map((q) => ({ text: q.text, page: q.page, note: q.note, shared: !!q.shared, at: q.at, source: q.source, userId: who(q.userId) })),
    progress: (p.progress ?? []).map((pr) => ({
      page: pr.page,
      at: pr.at,
      addedBy: who(pr.addedBy),
      read: pr.read ? { ...pr.read, readerId: who(pr.read.readerId) } : null,
    })),
  };
  // the latest page reached is the item's own column (progress_page), which an insert derives from its reads alone —
  // the pages are inserted after it, so it is written back from the snapshot once they are
  const latestPage = typeof rest['progressPage'] === 'number' ? rest['progressPage'] : null;
  try {
    const [id] = await importItems(
      d1,
      [importRow],
      [
        ...(latestPage === null ? [] : [d1.prepare('UPDATE items SET progress_page = ?1 WHERE id = (SELECT max(id) FROM items)').bind(latestPage)]),
        d1.prepare('DELETE FROM trash WHERE id = ?1').bind(trashId),
      ],
      [],
      // what was stored comes back as it was, limits or not (§16 #123): a title from before there were any is still its title
      { stored: true },
    );
    return id === undefined ? { refused: 'gone' } : { id };
  } catch (err) {
    if (refusedBy(err, 'items.title')) return { refused: 'gone' }; // restored or purged since it was read
    throw err;
  }
}

/** The shelf a restore goes to: the id it had while that shelf is still so named, else a shelf so named, else null. */
async function shelfForRestore(d1: D1Database, id: number | null, name: string | null): Promise<number | null> {
  if (id !== null) {
    const byId = await d1.prepare('SELECT name FROM libraries WHERE id = ?1').bind(id).first<{ name: string }>();
    if (byId && (name === null || byId.name === name)) return id;
  }
  if (name === null) return null;
  const byName = await d1.prepare('SELECT id FROM libraries WHERE lower(name) = lower(?1) ORDER BY id LIMIT 1').bind(name).first<{ id: number }>();
  return byName?.id ?? null;
}

/**
 * Deletes one trash row for good, and — in the same batch — every row past TRASH_DAYS, which the Trash page purged
 * as it was opened until a GET stopped writing (§16 #120). The cover keys of all that went, for the caller to delete
 * the objects.
 */
export async function discardTrash(d1: D1Database, id: number): Promise<string[]> {
  const [old, , row] = await d1.batch([...purgeStatements(d1), d1.prepare('DELETE FROM trash WHERE id = ?1 RETURNING cover_key AS coverKey').bind(id)]);
  const coverKey = (row?.results[0] as { coverKey: string | null } | undefined)?.coverKey ?? null;
  return coverKey ? [...expiredKeys(old), coverKey] : expiredKeys(old);
}

/**
 * Purges rows older than TRASH_DAYS, in one batch: the cover keys of what went, for the caller to delete the objects.
 * Called from POSTs only (§16 #120): a restore, beside the deletes and the discard that purge in their own batches.
 */
export async function purgeTrash(d1: D1Database): Promise<string[]> {
  const [old] = await d1.batch(purgeStatements(d1));
  return expiredKeys(old);
}

/** Everyone, with the key that says which account each id is now (§16 #56) — what a restore checks the snapshot's people against. */
export async function listMembersWithKeys(d1: D1Database): Promise<Array<{ id: number; username: string; sessionKey: string }>> {
  return (await d1.prepare('SELECT id, username, session_key AS sessionKey FROM users ORDER BY id').all<{ id: number; username: string; sessionKey: string }>()).results;
}

/** The members a restore may hand things back to, by id and key. */
export const memberKeys = (members: Array<{ id: number; sessionKey: string }>): Map<number, string> => new Map(members.map((m) => [m.id, m.sessionKey]));
