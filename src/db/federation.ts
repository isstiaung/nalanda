// All D1 access for connections between instances (docs/proposals/connections.md). Its own
// module so queries.ts stays untouched, while src/db/ remains the only code touching D1.
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { SQLiteAsyncDialect } from 'drizzle-orm/sqlite-core';
import { BORROW_REQUEST, CONNECTION, fromSql, RECOMMENDATION, type BorrowEvent } from '../lib/lifecycles';
import { matchesStatus } from '../lib/reads';
import { listItems, statusWhere, wantStatement } from './queries';
import * as s from './schema';
import { ADMIN_NOTIFICATIONS } from './schema';
import {
  BACKFILL_ENTRIES,
  MEMBER_ACTIVITY_BASE,
  MAX_FEED_REVIEW_CHARS,
  MAX_STORED_ENTRIES_PER_CONNECTION,
  OUTBOX_PULL_MINUTES,
  MAX_OPEN_RECOMMENDATIONS_PER_CONNECTION,
  MAX_RECOMMENDATIONS_PER_DAY,
  OUTBOX_RETENTION_DAYS,
  RECOMMENDATIONS_KEPT_DAYS,
  VOLUME_WINDOW_DAYS,
} from '../federation/config';
import type {
  ActivityKind,
  FeedKind,
  BorrowedItem,
  BorrowRequestRow,
  BorrowStatus,
  Comment,
  Connection,
  ConnectionInvite,
  ConnectionStatus,
  ConnectionView,
  FederationSettings,
  FeedSubscription,
  Item,
  ItemStatus,
  MediaType,
  Notification,
  NotificationKind,
  OutboxRow,
  Recommendation,
  RecommendationStatus,
} from './schema';

const db = (d1: D1Database) => drizzle(d1);
const dialect = new SQLiteAsyncDialect();

/**
 * A statement for a hand-built D1 batch, from Drizzle's sql template or a query builder — values bound, never
 * spliced. Drizzle's own batch can't take raw SQL with parameters, and some batches here need both.
 */
function statement(d1: D1Database, query: SQL | { toSQL(): { sql: string; params: unknown[] } }): D1PreparedStatement {
  const q = 'toSQL' in query ? query.toSQL() : dialect.sqlToQuery(query);
  return d1.prepare(q.sql).bind(...q.params);
}

// ---------- settings: a singleton row, id 1 ----------

export async function getFederationSettings(d1: D1Database): Promise<FederationSettings | null> {
  const [row] = await db(d1).select().from(s.federationSettings).where(eq(s.federationSettings.id, 1));
  return row ?? null;
}

export async function saveFederationSettings(
  d1: D1Database,
  values: { householdName: string; baseUrl: string },
): Promise<void> {
  await db(d1)
    .insert(s.federationSettings)
    .values({ id: 1, ...values })
    .onConflictDoUpdate({ target: s.federationSettings.id, set: { ...values, updatedAt: sql`(datetime('now'))` } });
}

// ---------- invites ----------

export async function createInvite(
  d1: D1Database,
  values: { tokenHash: string; createdBy: number; ttlDays: number },
): Promise<ConnectionInvite> {
  const [row] = await db(d1)
    .insert(s.connectionInvites)
    .values({
      tokenHash: values.tokenHash,
      createdBy: values.createdBy,
      // SQLite's own clock and format, so expiry compares cleanly with datetime('now')
      expiresAt: sql`(datetime('now', ${`+${values.ttlDays} days`}))`,
    })
    .returning();
  if (!row) throw new Error('failed to create invite');
  return row;
}

export async function listInvites(d1: D1Database): Promise<ConnectionInvite[]> {
  return db(d1).select().from(s.connectionInvites).orderBy(desc(s.connectionInvites.id));
}

/** Revokes an invite that hasn't been used. A used one is history, not a credential. */
export async function revokeInvite(d1: D1Database, id: number): Promise<void> {
  await db(d1)
    .delete(s.connectionInvites)
    .where(and(eq(s.connectionInvites.id, id), isNull(s.connectionInvites.usedAt)));
}

const redeemable = (tokenHashOrId: ReturnType<typeof eq>) =>
  and(tokenHashOrId, isNull(s.connectionInvites.usedAt), sql`${s.connectionInvites.expiresAt} > datetime('now')`);

/** An unused, unexpired invite for this token hash. Read only — consuming it is separate and atomic. */
export async function findRedeemableInvite(d1: D1Database, tokenHash: string): Promise<ConnectionInvite | null> {
  const [row] = await db(d1)
    .select()
    .from(s.connectionInvites)
    .where(redeemable(eq(s.connectionInvites.tokenHash, tokenHash)));
  return row ?? null;
}

/** Unused, unexpired invitations — each one names this library's address. */
export async function countOpenInvites(d1: D1Database): Promise<number> {
  const [row] = await db(d1)
    .select({ n: count() })
    .from(s.connectionInvites)
    .where(and(isNull(s.connectionInvites.usedAt), sql`${s.connectionInvites.expiresAt} > datetime('now')`));
  return row?.n ?? 0;
}

export type Redemption = 'pending' | 'invitation gone' | 'limit reached' | 'already connected';

/**
 * Records the pending connection and uses the invitation up in one transaction: both or neither. The
 * insert happens only while the invitation is still redeemable and the connection limit has room, so
 * two redemptions racing can't both win or push past the limit.
 */
export async function redeemInvite(
  d1: D1Database,
  inviteId: number,
  peer: { baseUrl: string; householdName: string; publicKey: string },
  maxConnections: number,
  notice?: NewNotification,
): Promise<Redemption> {
  let inserted: unknown[];
  try {
    // The notice goes in too, on the insert's own condition. Recorded after the batch, a failure between
    // the two left a pending request no admin was told about, and their retry found the invitation used.
    const notification = notice
      ? [
          notifyIfStatement(
            d1,
            notice,
            sql`EXISTS (SELECT 1 FROM connection_invites WHERE id = ${inviteId} AND used_at IS NULL AND expires_at > datetime('now'))
                AND (SELECT count(*) FROM connections) < ${maxConnections}`,
          ),
        ]
      : [];
    const results = await d1.batch([
      ...notification, // first: after the batch's update the invitation no longer reads as redeemable
      d1
        .prepare(
          `INSERT INTO connections (base_url, household_name, public_key, status, invite_id)
           SELECT ?1, ?2, ?3, 'awaiting_us', ?4
           WHERE EXISTS (SELECT 1 FROM connection_invites
                         WHERE id = ?4 AND used_at IS NULL AND expires_at > datetime('now'))
             AND (SELECT count(*) FROM connections) < ?5
           RETURNING id`,
        )
        .bind(peer.baseUrl, peer.householdName, peer.publicKey, inviteId, maxConnections),
      d1
        .prepare(
          `UPDATE connection_invites SET used_at = datetime('now')
           WHERE id = ?1 AND used_at IS NULL AND EXISTS (SELECT 1 FROM connections WHERE invite_id = ?1)`,
        )
        .bind(inviteId),
    ]);
    inserted = results[notification.length]?.results ?? [];
  } catch (err) {
    // Their address is unique: they redeemed another invitation from us meanwhile. Nothing was committed.
    if (String(err).includes('UNIQUE')) return 'already connected';
    throw err;
  }
  if (inserted.length === 1) return 'pending';
  const [invite] = await db(d1)
    .select({ id: s.connectionInvites.id })
    .from(s.connectionInvites)
    .where(redeemable(eq(s.connectionInvites.id, inviteId)));
  return invite ? 'limit reached' : 'invitation gone';
}

// ---------- connections ----------

export async function listConnections(d1: D1Database): Promise<Connection[]> {
  return db(d1).select().from(s.connections).orderBy(asc(s.connections.householdName), asc(s.connections.id));
}

/** Whether any household is connected now. One call. */
export async function hasActiveConnection(d1: D1Database): Promise<boolean> {
  return (await d1.prepare("SELECT 1 FROM connections WHERE status = 'active' LIMIT 1").first()) !== null;
}

export async function getConnection(d1: D1Database, id: number): Promise<Connection | null> {
  const [row] = await db(d1).select().from(s.connections).where(eq(s.connections.id, id));
  return row ?? null;
}

export async function getConnectionByBaseUrl(d1: D1Database, baseUrl: string): Promise<Connection | null> {
  const [row] = await db(d1).select().from(s.connections).where(eq(s.connections.baseUrl, baseUrl));
  return row ?? null;
}

/** Whether a connection still stands, and in what state — one indexed read, made on every request a peer signs. */
export async function connectionStatus(d1: D1Database, baseUrl: string): Promise<ConnectionStatus | null> {
  const [row] = await db(d1).select({ status: s.connections.status }).from(s.connections).where(eq(s.connections.baseUrl, baseUrl));
  return row?.status ?? null;
}

/** Every connection in any state, so pending requests count toward the limit too. */
export async function countConnections(d1: D1Database): Promise<number> {
  const [row] = await db(d1).select({ n: count() }).from(s.connections);
  return row?.n ?? 0;
}

export async function createConnection(
  d1: D1Database,
  values: { baseUrl: string; householdName: string; publicKey: string; status: ConnectionStatus; inviteId?: number },
): Promise<Connection> {
  const [row] = await db(d1).insert(s.connections).values(values).returning();
  if (!row) throw new Error('failed to create connection');
  return row;
}

/** An admin here confirms them (CONNECTION.moves.confirm): to active, only from waiting on us. False if it wasn't. */
export async function activateConnection(d1: D1Database, id: number): Promise<boolean> {
  const move = CONNECTION.moves.confirm;
  const rows = await db(d1)
    .update(s.connections)
    .set({ status: move.to, confirmedAt: sql`(datetime('now'))` })
    .where(and(eq(s.connections.id, id), inArray(s.connections.status, [...move.from])))
    .returning({ id: s.connections.id });
  return rows.length === 1;
}

export async function deleteConnection(d1: D1Database, id: number): Promise<void> {
  await db(d1).delete(s.connections).where(eq(s.connections.id, id));
}

// ---------- replay protection ----------

/**
 * A connection message from them — ConnectAccept (`activate`), ConnectDecline or Disconnect (`delete`) —
 * applied with its notification and its replay marker in one batch. The marker used to go in first, alone,
 * so a failure after it turned every retry away as "already processed" with nothing done: a connection left
 * waiting on an acceptance that had arrived, or never removed. Now the effect and the notice run only while
 * the id is unseen, and the marker lands with them or not at all. False when the id was seen already.
 * Each new id also prunes a few entries older than an hour, through the index, so the table stays small
 * without a scan per message.
 */
export async function applyConnectionMessage(
  d1: D1Database,
  activityId: string,
  connectionId: number,
  change: 'activate' | 'delete',
  notice: NewNotification,
): Promise<boolean> {
  const dbi = db(d1);
  const unseen = sql`NOT EXISTS (SELECT 1 FROM federation_seen WHERE activity_id = ${activityId})`;
  // activation only from waiting on them (CONNECTION.moves.confirmed), so a repeat notifies nothing
  const confirmed = CONNECTION.moves.confirmed;
  const target =
    change === 'activate'
      ? and(eq(s.connections.id, connectionId), inArray(s.connections.status, [...confirmed.from]))
      : eq(s.connections.id, connectionId);
  const notification = notifyIf(dbi, notice, sql`${unseen} AND EXISTS (SELECT 1 FROM connections WHERE ${target})`);
  const marker = dbi
    .insert(s.federationSeen)
    .values({ activityId })
    .onConflictDoNothing()
    .returning({ activityId: s.federationSeen.activityId });
  const [, , marked] =
    change === 'activate'
      ? await dbi.batch([
          notification,
          dbi
            .update(s.connections)
            .set({ status: confirmed.to, confirmedAt: sql`(datetime('now'))` })
            .where(and(target, unseen)),
          marker,
        ])
      : await dbi.batch([notification, dbi.delete(s.connections).where(and(target, unseen)), marker]);
  if (marked.length !== 1) return false;
  await d1
    .prepare(
      `DELETE FROM federation_seen WHERE activity_id IN (
         SELECT activity_id FROM federation_seen WHERE seen_at < datetime('now', '-1 hour') LIMIT 20)`,
    )
    .run();
  return true;
}

/**
 * Counts a message from a connection toward today's limit. False once the limit is reached — and then
 * nothing is written, so a connection past its limit costs reads only.
 */
export async function countPush(d1: D1Database, connectionId: number, limit: number): Promise<boolean> {
  const row = await d1
    .prepare(
      `INSERT INTO connection_push_counts (connection_id, day, pushes) VALUES (?1, date('now'), 1)
       ON CONFLICT (connection_id, day) DO UPDATE SET pushes = pushes + 1 WHERE pushes < ?2
       RETURNING pushes`,
    )
    .bind(connectionId, limit)
    .first<{ pushes: number }>();
  if (!row) return false;
  if (row.pushes === 1) {
    await d1.prepare(`DELETE FROM connection_push_counts WHERE day < date('now', '-1 day')`).run();
  }
  return true;
}

// ---------- connection views: what this household shares (phase 2) ----------

/**
 * Items inside a view. The same meaning as a share's captured filters (src/lib/share.ts): In progress holds a book
 * being read again too (§16 #64).
 */
function inView(view: ConnectionView): SQL | undefined {
  const conds: SQL[] = [];
  if (view.libraryId !== null) conds.push(eq(s.items.libraryId, view.libraryId));
  if (view.mediaType !== null) conds.push(eq(s.items.mediaType, view.mediaType));
  if (view.status !== null) conds.push(statusWhere([view.status])!);
  if (view.owned !== null) conds.push(view.owned ? gt(s.items.copies, 0) : eq(s.items.copies, 0));
  return and(...conds);
}

/**
 * What a view filtered to In progress carries of a book in it besides the item test (§16 #64): only reading still
 * going on. Before a re-read counted as In progress, a book was in such a view only while nobody had finished it, so
 * a finish took the book — and every entry about it — out. Now a book stays in while anyone is reading it, so the
 * view keeps that rule per read instead of per book:
 * - no finish, nor a goal milestone, which is one: a book finished before would otherwise bring its earlier finish —
 *   recorded while it was outside, under an id past a follower's cursor — as news the day a re-read started;
 * - a start or a page only while its read is open: once that reader finishes or stops, their start and pages are
 *   withdrawn, as a first read's were when its finish took the book out, though someone else still reading keeps the
 *   book in. A page with no read (from before reads, §16 #41) stays with its book.
 * `stream` is which log is asked about: the household's `activity_log` or the per-person `member_activity`.
 */
function readingInView(view: ConnectionView, stream: 'household' | 'member'): SQL | undefined {
  if (view.status !== 'in_progress') return undefined;
  const log = stream === 'household' ? s.activityLog : s.memberActivity;
  const closed = (readId: SQL) => sql`EXISTS (SELECT 1 FROM reads r WHERE r.id = ${readId} AND r.status <> 'in_progress')`;
  const pageClosed = closed(sql`(SELECT p.read_id FROM reading_progress p WHERE p.id = ${log.progressId})`);
  return sql`(${log.kind} NOT IN ('finished', 'goal_halfway', 'goal_reached')
    AND NOT (${log.kind} = 'progress' AND ${pageClosed})${
      stream === 'member' ? sql` AND NOT (${log.kind} = 'started' AND ${closed(sql`${s.memberActivity.readId}`)})` : sql``
    })`;
}

/**
 * Whether an item has a review, as connections see it: carriage returns dropped and surrounding whitespace
 * trimmed, the same normalisation migration 0007's triggers apply — so the CRLF a browser submits for a
 * review stored with LF is neither an edit nor a review.
 */
const hasReview = sql`trim(replace(coalesce(${s.items.review}, ''), char(13), ''), ' ' || char(9) || char(10)) <> ''`;

/**
 * An activity is shared only while its item still shows it: a review entry needs its review. A progress
 * entry needs its update to exist and the household to be sharing progress — so switching progress off
 * withdraws every entry already sent, through the same removal check that withdraws a deleted review.
 */
const stillShows = sql`(
  (${s.activityLog.kind} = 'reviewed' AND ${hasReview})
  OR (${s.activityLog.kind} = 'rated' AND coalesce(${s.items.rating}, 0) > 0)
  OR (${s.activityLog.kind} = 'finished' AND ${s.items.status} = 'completed')
  OR (${s.activityLog.kind} = 'progress'
      AND EXISTS (SELECT 1 FROM ${s.readingProgress} WHERE ${s.readingProgress.id} = ${s.activityLog.progressId})
      AND coalesce((SELECT ${s.siteSettings.progressToConnections} FROM ${s.siteSettings} WHERE ${s.siteSettings.id} = 1), 1) = 1)
)`;

/** Matches one view may add to an answer, and one answer may hold: a title asked for has a copy or two, not a page. */
const FIND_PER_VIEW = 5;
const FIND_MATCHES = 10;

/** A title as it is compared: up to its subtitle, ASCII lower case — as SQLite's lower() folds the stored side. */
export const findKey = (title: string): string =>
  (title.split(/:|\s\(/)[0]!.trim() || title.trim()).replace(/[A-Z]/g, (ch) => ch.toLowerCase());

/**
 * The owned items called `title` that connections may see, each with a view that holds it (ARCH.md §16 #129): the
 * same title, or that title and then a subtitle or a bracket. Compared with the title column alone, never the search
 * index, which matches notes and locations: an answer would say what they hold. One D1 call, however many the views.
 */
export async function findInViews(d1: D1Database, title: string, mediaType: MediaType): Promise<Array<{ viewId: number; item: Item }>> {
  const key = findKey(title);
  const views = key ? await listConnectionViews(d1) : [];
  if (!views.length) return [];
  const stored = sql`lower(${s.items.title})`;
  const named = sql`(${stored} = ${key} OR substr(${stored}, 1, length(${key}) + 1) = ${key} || ':' OR substr(${stored}, 1, length(${key}) + 2) = ${key} || ' (')`;
  const queries = views.map((view) =>
    db(d1).select().from(s.items).where(and(inView(view), eq(s.items.mediaType, mediaType), gt(s.items.copies, 0), named)).orderBy(asc(s.items.id)).limit(FIND_PER_VIEW),
  );
  const found = await db(d1).batch(queries as [(typeof queries)[0], ...typeof queries]);
  const seen = new Set<number>();
  return found
    .flatMap((items, i) => items.map((item) => ({ viewId: views[i]!.id, item })))
    .filter(({ item }) => !seen.has(item.id) && seen.add(item.id))
    .slice(0, FIND_MATCHES);
}

export async function listConnectionViews(d1: D1Database): Promise<ConnectionView[]> {
  return db(d1).select().from(s.connectionViews).orderBy(asc(s.connectionViews.name), asc(s.connectionViews.id));
}

export async function getConnectionView(d1: D1Database, id: number): Promise<ConnectionView | null> {
  const [row] = await db(d1).select().from(s.connectionViews).where(eq(s.connectionViews.id, id));
  return row ?? null;
}

export async function countConnectionViews(d1: D1Database): Promise<number> {
  const [row] = await db(d1).select({ n: count() }).from(s.connectionViews);
  return row?.n ?? 0;
}

export async function createConnectionView(
  d1: D1Database,
  values: {
    name: string;
    libraryId: number | null;
    mediaType: MediaType | null;
    status: ItemStatus | null;
    owned: boolean | null;
  },
): Promise<ConnectionView> {
  const dbi = db(d1);
  // The view and, for a first one, the log's opening entries, in one batch. Apart, a failed backfill shared a
  // first view with an empty log that nothing would ever fill, since the next view isn't a first.
  const [[row]] = await dbi.batch([
    dbi.insert(s.connectionViews).values(values).returning(),
    dbi.run(recentActivity),
    dbi.run(recentMemberActivity),
  ]);
  if (!row) throw new Error('failed to create connection view');
  return row;
}

/**
 * The triggers only record while a view exists, so a household sharing its first view would have nothing
 * for connections to follow. This starts the log with recent activity — the last VOLUME_WINDOW_DAYS, newest
 * BACKFILL_ENTRIES — in time order, so ids follow time. Only for a first view: later ones share the log.
 *
 * Every entry is dated by when it happened, never by updated_at: imports and metadata backfills rewrite
 * updated_at on each item they touch, so a first view once offered connections hundreds of old reads as
 * new (ARCH.md §16 #40). A finish is dated by its completed_on. A rating or a review has no date of its own,
 * so it takes its book's completed_on, and one without is left out — from here on the triggers date them
 * as they're given. A progress update carries its own time, and one already in the log isn't added twice.
 *
 * It runs in the batch that inserts a view, and records only when that view is the only one. Its figures are
 * constants, not parameters, because Drizzle's batch can't take raw SQL with parameters.
 */
const recentActivity = sql.raw(
  `INSERT OR IGNORE INTO activity_log (item_id, kind, at, progress_id)
       SELECT item_id, kind, at, progress_id FROM (
         SELECT id AS item_id, 'reviewed' AS kind, min(datetime(completed_on), datetime('now')) AS at, NULL AS progress_id
           FROM items
           WHERE trim(replace(coalesce(review, ''), char(13), ''), ' ' || char(9) || char(10)) <> ''
             AND date(completed_on) > date('now', '-${VOLUME_WINDOW_DAYS} days')
         UNION ALL
         SELECT id, 'rated', min(datetime(completed_on), datetime('now')), NULL FROM items
           WHERE coalesce(rating, 0) > 0 AND date(completed_on) > date('now', '-${VOLUME_WINDOW_DAYS} days')
         UNION ALL
         SELECT id, 'finished', min(datetime(completed_on), datetime('now')), NULL FROM items
           WHERE status = 'completed' AND date(completed_on) > date('now', '-${VOLUME_WINDOW_DAYS} days')
         UNION ALL
         -- each progress update is its own entry, as migration 0015's trigger records them from here on
         SELECT item_id, 'progress', datetime(at), id FROM reading_progress
           WHERE datetime(at) > datetime('now', '-${VOLUME_WINDOW_DAYS} days')
             AND NOT EXISTS (SELECT 1 FROM activity_log WHERE progress_id = reading_progress.id)
             AND coalesce((SELECT progress_to_connections FROM site_settings WHERE id = 1), 1) = 1
         ORDER BY at DESC LIMIT ${BACKFILL_ENTRIES}
       )
       WHERE (SELECT count(*) FROM connection_views) = 1 -- in the view's own batch: it's the first
       ORDER BY at ASC`,
);

/**
 * The per-person log's opening entries for a first view (§16 #45), as recentActivity is the household's: the same
 * window and cap — a rating or review dated by its book's completed_on (nothing dates it more honestly, §16 #40), a
 * page by its own time. No starts or finishes: dated by their reads, they'd tell a connection each member's read dates;
 * those are recorded only as they happen, dated then (migration 0027). Recorded
 * whether or not names are switched on: the switch decides what is served. Migration 0027 carries the same text for
 * an instance already sharing a view.
 */
const recentMemberActivity = sql.raw(
  `INSERT INTO member_activity (item_id, kind, at, read_id, review_id, progress_id)
     SELECT item_id, kind, at, read_id, review_id, progress_id FROM (
       SELECT v.item_id, 'rated' AS kind, min(datetime(i.completed_on), datetime('now')) AS at, NULL AS read_id, v.id AS review_id, NULL AS progress_id
         FROM reviews v JOIN items i ON i.id = v.item_id
         WHERE coalesce(v.rating, 0) > 0 AND date(i.completed_on) > date('now', '-${VOLUME_WINDOW_DAYS} days')
       UNION ALL
       SELECT v.item_id, 'reviewed', min(datetime(i.completed_on), datetime('now')), NULL, v.id, NULL
         FROM reviews v JOIN items i ON i.id = v.item_id
         WHERE trim(replace(coalesce(v.review, ''), char(13), ''), ' ' || char(9) || char(10)) <> ''
           AND date(i.completed_on) > date('now', '-${VOLUME_WINDOW_DAYS} days')
       UNION ALL
       SELECT p.item_id, 'progress', datetime(p.at), NULL, NULL, p.id FROM reading_progress p
         WHERE datetime(p.at) > datetime('now', '-${VOLUME_WINDOW_DAYS} days')
           AND coalesce((SELECT progress_to_connections FROM site_settings WHERE id = 1), 1) = 1
       ORDER BY at DESC LIMIT ${BACKFILL_ENTRIES}
     )
     WHERE (SELECT count(*) FROM connection_views) = 1 -- in the view's own batch: it's the first
       AND NOT EXISTS (SELECT 1 FROM member_activity)
     ORDER BY at ASC`,
);

/**
 * With the last view gone the triggers stop recording, and the log would go stale: an edit made meanwhile
 * never replaces its row, so an old review would still look current. The log is cleared instead, and the
 * next first view starts it again under new ids. One batch, so a view can't go without the log going too:
 * a stale log left behind would come back when a view is next shared.
 */
export async function deleteConnectionView(d1: D1Database, id: number): Promise<void> {
  await d1.batch([
    d1.prepare('DELETE FROM connection_views WHERE id = ?1').bind(id),
    d1.prepare('DELETE FROM activity_log WHERE NOT EXISTS (SELECT 1 FROM connection_views)'),
    d1.prepare('DELETE FROM member_activity WHERE NOT EXISTS (SELECT 1 FROM connection_views)'),
  ]);
}

const itemsInViewQuery = (dbi: ReturnType<typeof db>, view: ConnectionView) =>
  dbi.select({ n: count() }).from(s.items).where(inView(view));

export async function countItemsInView(d1: D1Database, view: ConnectionView): Promise<number> {
  const [row] = await itemsInViewQuery(db(d1), view);
  return row?.n ?? 0;
}

/**
 * progressPage: the page that update recorded, on a progress entry; null on every other kind. readsBefore, on a
 * progress entry: how many finished reads came before the one its page belongs to (§16 #41) — the book's other
 * finished reads that ended by the day of the page, an undated one counting as earlier, as reads are listed.
 */
export type SharedActivity = {
  id: number;
  kind: ActivityKind;
  at: string;
  item: Item;
  progressPage: number | null;
  readsBefore: number;
};

/**
 * Activity in a view after a cursor, oldest first, so a busy stretch arrives over several pulls instead
 * of being cut. With no cursor — a new subscriber — the newest by date come first instead: a feed starts
 * from the present rather than replaying the past. By date, not id: an import records old reads under new
 * ids, dated when they happened (§16 #40), and by id those filled a new follower's first page and pushed
 * out what was genuinely recent. `fromStart` says which the caller got.
 */
export async function activityInView(
  d1: D1Database,
  view: ConnectionView,
  since: number,
  limit: number,
): Promise<{ fromStart: boolean; rows: SharedActivity[] }> {
  const dbi = db(d1);
  const [top] = await dbi
    .select({ latest: sql`coalesce(max(${s.activityLog.id}), 0)`.mapWith(Number) })
    .from(s.activityLog);
  // A cursor past the end came from before a restore: start again rather than wait forever.
  const from = since > (top?.latest ?? 0) ? 0 : since;
  const rows = await dbi
    .select({
      id: s.activityLog.id,
      kind: s.activityLog.kind,
      at: s.activityLog.at,
      item: s.items,
      progressPage: s.readingProgress.page,
      readsBefore: sql`CASE WHEN ${s.readingProgress.id} IS NULL THEN 0 ELSE (
        SELECT count(*) FROM reads r2 WHERE r2.item_id = ${s.readingProgress.itemId} AND r2.status = 'completed'
          AND r2.id IS NOT ${s.readingProgress.readId}
          AND (r2.ended_on IS NULL OR r2.ended_on <= date(${s.readingProgress.at}))
      ) END`.mapWith(Number),
    })
    .from(s.activityLog)
    .innerJoin(s.items, eq(s.activityLog.itemId, s.items.id))
    .leftJoin(s.readingProgress, eq(s.activityLog.progressId, s.readingProgress.id))
    .where(and(gt(s.activityLog.id, from), inView(view), readingInView(view, 'household'), stillShows))
    .orderBy(...(from === 0 ? [desc(s.activityLog.at), desc(s.activityLog.id)] : [asc(s.activityLog.id)]))
    .limit(limit);
  return { fromStart: from === 0, rows };
}

/** Which of these activity ids are still shared through this view. ids travel as one JSON parameter. */
export async function stillShared(d1: D1Database, view: ConnectionView, ids: number[]): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const rows = await db(d1)
    .select({ id: s.activityLog.id })
    .from(s.activityLog)
    .innerJoin(s.items, eq(s.activityLog.itemId, s.items.id))
    .where(
      and(
        sql`${s.activityLog.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
        inView(view),
        readingInView(view, 'household'),
        stillShows,
      ),
    );
  return new Set(rows.map((r) => r.id));
}

// ---------- the per-person feed (§16 #45), goals included (§16 #49) ----------

/**
 * A member's display name as a connection may see it: the member whose goal it is, the reader of the read, the writer
 * of the review, or the reader of the page's read. A goal comes first: a milestone also keeps the read that crossed the
 * line, but it is the goal's member's news, whoever that read belongs to now.
 */
const actorName = sql<string | null>`nullif(CASE
  WHEN ${s.memberActivity.goalId} IS NOT NULL THEN
    (SELECT u.display_name FROM reading_goals g JOIN users u ON u.id = g.user_id WHERE g.id = ${s.memberActivity.goalId})
  WHEN ${s.memberActivity.readId} IS NOT NULL THEN
    (SELECT u.display_name FROM reads r JOIN users u ON u.id = r.reader_id WHERE r.id = ${s.memberActivity.readId})
  WHEN ${s.memberActivity.reviewId} IS NOT NULL THEN
    (SELECT u.display_name FROM reviews v JOIN users u ON u.id = v.user_id WHERE v.id = ${s.memberActivity.reviewId})
  ELSE (SELECT u.display_name FROM reading_progress p JOIN reads r ON r.id = p.read_id JOIN users u ON u.id = r.reader_id
        WHERE p.id = ${s.memberActivity.progressId}) END, '')`;

/**
 * A per-person entry is shared only while what it shows still stands: a review entry its review's text, a rating
 * entry its rating, a finish a finished read, a start its read, a page its page and the household sharing progress.
 * Deleting a read, a review or a page removes its entries with it (ON DELETE CASCADE).
 *
 * A goal entry (§16 #49) only while the household shares goals (`goals`, which the caller reads from site_settings),
 * its goal still asks for the target the entry carries, and its member has a display name — a goal entry is never
 * unsigned; a milestone also only while the finish that crossed the line is still a finish. Deleting a goal removes
 * its entries.
 */
const memberStillShows = (goals: boolean) => sql`(
  (${s.memberActivity.kind} = 'reviewed' AND trim(replace(coalesce(${s.reviews.review}, ''), char(13), ''), ' ' || char(9) || char(10)) <> '')
  OR (${s.memberActivity.kind} = 'rated' AND coalesce(${s.reviews.rating}, 0) > 0)
  OR (${s.memberActivity.kind} = 'finished' AND ${s.reads.status} = 'completed')
  OR (${s.memberActivity.kind} = 'started' AND ${s.reads.id} IS NOT NULL)
  OR (${s.memberActivity.kind} = 'progress' AND ${s.readingProgress.id} IS NOT NULL
      AND coalesce((SELECT ${s.siteSettings.progressToConnections} FROM ${s.siteSettings} WHERE ${s.siteSettings.id} = 1), 1) = 1)
  OR (${sql.raw(goals ? '1' : '0')} = 1 AND ${s.memberActivity.kind} IN ('goal_set', 'goal_halfway', 'goal_reached')
      AND ${s.memberActivity.goalTarget} = ${s.readingGoals.target} AND ${actorName} IS NOT NULL
      AND (${s.memberActivity.kind} = 'goal_set' OR ${s.reads.status} = 'completed'))
)`;

/**
 * Which per-person entries a view carries: an item's, when the item is in the view — a goal milestone's item is the
 * book whose finish crossed the line, so it goes where that finish goes — and a goal set, which has no item, in every
 * view that can hold books (§16 #49): a goal is about a person, and a view of records only has no room for it.
 */
function memberInView(view: ConnectionView): SQL {
  const items = and(inView(view), readingInView(view, 'member'));
  const holdsBooks = view.mediaType === null || view.mediaType === 'book';
  return sql`((${s.memberActivity.itemId} IS NOT NULL${items ? sql` AND ${items}` : sql``})
    OR (${s.memberActivity.itemId} IS NULL AND ${sql.raw(holdsBooks ? '1' : '0')} = 1))`;
}

/**
 * A per-person entry as served: whose (a display name, or null), their own rating or review on those kinds, and their
 * own finishes — `readCount` on a finish, `readsBefore` on a page — so a first read isn't "finished again" because
 * someone else in the household read the book too. A goal entry carries `goal` — its year, and the target and count it
 * recorded — and a goal set has no item.
 */
export type MemberActivity = Omit<SharedActivity, 'kind' | 'item'> & {
  kind: FeedKind;
  item: Item | null;
  by: string | null;
  rating: number | null;
  review: string | null;
  readCount: number;
  goal: { year: number; target: number; count: number } | null;
};

/** The member an entry is about: the goal's member, the reader of its read, the writer of its review, or the reader of its page's read. */
const actorId = sql`CASE
  WHEN ${s.memberActivity.goalId} IS NOT NULL THEN (SELECT g.user_id FROM reading_goals g WHERE g.id = ${s.memberActivity.goalId})
  WHEN ${s.memberActivity.readId} IS NOT NULL THEN (SELECT r.reader_id FROM reads r WHERE r.id = ${s.memberActivity.readId})
  WHEN ${s.memberActivity.reviewId} IS NOT NULL THEN (SELECT v.user_id FROM reviews v WHERE v.id = ${s.memberActivity.reviewId})
  ELSE (SELECT r.reader_id FROM reading_progress p JOIN reads r ON r.id = p.read_id WHERE p.id = ${s.memberActivity.progressId}) END`;

const memberRows = (dbi: ReturnType<typeof db>) =>
  dbi
    .select({
      id: s.memberActivity.id,
      kind: s.memberActivity.kind,
      at: s.memberActivity.at,
      item: s.items,
      progressPage: s.readingProgress.page,
      // this member's own finished reads before the page's read (a re-read of theirs), not the household's
      readsBefore: sql`CASE WHEN ${s.readingProgress.id} IS NULL THEN 0 ELSE (
        SELECT count(*) FROM reads r2 WHERE r2.item_id = ${s.readingProgress.itemId} AND r2.status = 'completed'
          AND r2.id IS NOT ${s.readingProgress.readId} AND r2.reader_id IS (${actorId})
          AND (r2.ended_on IS NULL OR r2.ended_on <= date(${s.readingProgress.at}))
      ) END`.mapWith(Number),
      readCount: sql`(SELECT count(*) FROM reads r3 WHERE r3.item_id = ${s.memberActivity.itemId} AND r3.status = 'completed'
        AND r3.reader_id IS (${actorId}))`.mapWith(Number),
      by: actorName,
      rating: s.reviews.rating,
      review: s.reviews.review,
      goalId: s.memberActivity.goalId,
      goalYear: s.readingGoals.year,
      goalTarget: s.memberActivity.goalTarget,
      goalCount: s.memberActivity.goalCount,
    })
    .from(s.memberActivity)
    // a left join: a goal set has no item (§16 #49); every other entry's item is there, its entries cascading with it
    .leftJoin(s.items, eq(s.memberActivity.itemId, s.items.id))
    .leftJoin(s.reviews, eq(s.memberActivity.reviewId, s.reviews.id))
    .leftJoin(s.reads, eq(s.memberActivity.readId, s.reads.id))
    .leftJoin(s.readingProgress, eq(s.memberActivity.progressId, s.readingProgress.id))
    .leftJoin(s.readingGoals, eq(s.memberActivity.goalId, s.readingGoals.id));

type MemberRow = Awaited<ReturnType<ReturnType<typeof memberRows>['where']>>[number];

const asMemberActivity = (r: MemberRow): MemberActivity => ({
  id: r.id + MEMBER_ACTIVITY_BASE,
  kind: r.kind,
  at: r.at,
  item: r.item,
  progressPage: r.progressPage,
  readsBefore: r.readsBefore,
  readCount: r.readCount,
  by: r.by || null,
  rating: r.rating,
  review: r.review,
  goal:
    r.goalId !== null && r.goalYear !== null && r.goalTarget !== null && r.goalCount !== null
      ? { year: r.goalYear, target: r.goalTarget, count: r.goalCount }
      : null,
});

/**
 * The per-person stream of a view, as activityInView is the household's: after a cursor oldest first, or — with no
 * cursor in this stream (`since` below MEMBER_ACTIVITY_BASE: a new follower, or one that was pulling the household's
 * stream until names were switched on) — the newest by date. Ids come back offset by MEMBER_ACTIVITY_BASE. `goals`:
 * whether the household shares reading goals (§16 #49).
 */
export async function memberActivityInView(
  d1: D1Database,
  view: ConnectionView,
  since: number,
  limit: number,
  goals: boolean,
): Promise<{ fromStart: boolean; rows: MemberActivity[] }> {
  const dbi = db(d1);
  const [top] = await dbi.select({ latest: sql`coalesce(max(${s.memberActivity.id}), 0)`.mapWith(Number) }).from(s.memberActivity);
  const local = since - MEMBER_ACTIVITY_BASE;
  const from = local < 0 || local > (top?.latest ?? 0) ? 0 : local;
  const rows = await memberRows(dbi)
    .where(and(gt(s.memberActivity.id, from), memberInView(view), memberStillShows(goals)))
    .orderBy(...(from === 0 ? [desc(s.memberActivity.at), desc(s.memberActivity.id)] : [asc(s.memberActivity.id)]))
    .limit(limit);
  return { fromStart: from === 0, rows: rows.map(asMemberActivity) };
}

/** Which of these per-person entry ids (offset) are still shared through this view — stillShared's twin. */
export async function stillSharedMember(d1: D1Database, view: ConnectionView, ids: number[], goals: boolean): Promise<Set<number>> {
  const local = ids.filter((id) => id > MEMBER_ACTIVITY_BASE).map((id) => id - MEMBER_ACTIVITY_BASE);
  if (!local.length) return new Set();
  const rows = await memberRows(db(d1)).where(
    and(sql`${s.memberActivity.id} IN (SELECT value FROM json_each(${JSON.stringify(local)}))`, memberInView(view), memberStillShows(goals)),
  );
  return new Set(rows.map((r) => r.id + MEMBER_ACTIVITY_BASE));
}

/** Activity in a view over the last `days`, and roughly what storing it as feed entries costs. */
export async function viewVolume(
  d1: D1Database,
  view: ConnectionView,
  days: number,
): Promise<{ activities: number; bytes: number }> {
  const [row] = await volumeQuery(db(d1), view, days);
  return { activities: row?.activities ?? 0, bytes: row?.bytes ?? 0 };
}

/**
 * Every view's size and recent volume in one batch — one D1 call however many views, where asking view by view
 * cost two each: 43 calls at the 20-view cap, on a route any connection may call.
 */
export async function describeViews(
  d1: D1Database,
  views: ConnectionView[],
  days: number,
): Promise<Array<{ itemCount: number; activities: number; bytes: number }>> {
  if (!views.length) return [];
  const dbi = db(d1);
  const [first, ...rest] = views.flatMap((view) => [itemsInViewQuery(dbi, view), volumeQuery(dbi, view, days)]);
  const results = (await dbi.batch([first!, ...rest])) as unknown as Array<Array<{ n?: number; activities?: number; bytes?: number }>>;
  return views.map((_, i) => ({
    itemCount: results[2 * i]?.[0]?.n ?? 0,
    activities: results[2 * i + 1]?.[0]?.activities ?? 0,
    bytes: results[2 * i + 1]?.[0]?.bytes ?? 0,
  }));
}

function volumeQuery(dbi: ReturnType<typeof db>, view: ConnectionView, days: number) {
  return dbi
    .select({
      activities: count(),
      // an entry is its JSON: ~360 bytes of keys and short fields, plus title, creators and review
      bytes: sql`coalesce(sum(360 + length(${s.items.title}) + coalesce(length(${s.items.creators}), 0)
        + CASE WHEN ${s.activityLog.kind} = 'reviewed'
               THEN min(coalesce(length(${s.items.review}), 0), ${MAX_FEED_REVIEW_CHARS}) ELSE 0 END), 0)`.mapWith(Number),
    })
    .from(s.activityLog)
    .innerJoin(s.items, eq(s.activityLog.itemId, s.items.id))
    .where(and(sql`${s.activityLog.at} > datetime('now', ${`-${days} days`})`, inView(view), readingInView(view, 'household'), stillShows));
}

// ---------- subscriptions: what this household follows (phase 2) ----------

export type SubscriptionWithUsage = FeedSubscription & { entries: number; bytes: number };

export async function listSubscriptions(d1: D1Database, connectionId: number): Promise<SubscriptionWithUsage[]> {
  const rows = await db(d1)
    .select({
      sub: s.feedSubscriptions,
      entries: sql`count(${s.remoteActivities.id})`.mapWith(Number),
      bytes: sql`coalesce(sum(${s.remoteActivities.bytes}), 0)`.mapWith(Number),
    })
    .from(s.feedSubscriptions)
    .leftJoin(s.remoteActivities, eq(s.remoteActivities.subscriptionId, s.feedSubscriptions.id))
    .where(eq(s.feedSubscriptions.connectionId, connectionId))
    .groupBy(s.feedSubscriptions.id)
    .orderBy(asc(s.feedSubscriptions.viewName), asc(s.feedSubscriptions.id));
  return rows.map((r) => ({ ...r.sub, entries: r.entries, bytes: r.bytes }));
}

export async function countSubscriptions(d1: D1Database): Promise<number> {
  const [row] = await db(d1).select({ n: count() }).from(s.feedSubscriptions);
  return row?.n ?? 0;
}

/** Entries and bytes stored per connection, for the Connections page. */
export async function storageByConnection(d1: D1Database): Promise<Map<number, { entries: number; bytes: number }>> {
  const rows = await db(d1)
    .select({
      connectionId: s.feedSubscriptions.connectionId,
      entries: sql`count(${s.remoteActivities.id})`.mapWith(Number),
      bytes: sql`coalesce(sum(${s.remoteActivities.bytes}), 0)`.mapWith(Number),
    })
    .from(s.feedSubscriptions)
    .leftJoin(s.remoteActivities, eq(s.remoteActivities.subscriptionId, s.feedSubscriptions.id))
    .groupBy(s.feedSubscriptions.connectionId);
  return new Map(rows.map((r) => [r.connectionId, { entries: r.entries, bytes: r.bytes }]));
}

export async function getSubscription(
  d1: D1Database,
  connectionId: number,
  id: number,
): Promise<FeedSubscription | null> {
  const [row] = await db(d1)
    .select()
    .from(s.feedSubscriptions)
    .where(and(eq(s.feedSubscriptions.id, id), eq(s.feedSubscriptions.connectionId, connectionId)));
  return row ?? null;
}

export type SubscriptionSettings = { intervalMinutes: number; retentionDays: number; maxEntries: number };

/** Null when this household already follows that view. A subscription to a view they withdrew is replaced. */
export async function createSubscription(
  d1: D1Database,
  values: SubscriptionSettings & { connectionId: number; viewId: number; viewName: string },
): Promise<FeedSubscription | null> {
  const dbi = db(d1);
  await dbi
    .delete(s.feedSubscriptions)
    .where(
      and(
        eq(s.feedSubscriptions.connectionId, values.connectionId),
        eq(s.feedSubscriptions.viewId, values.viewId),
        isNotNull(s.feedSubscriptions.goneAt),
      ),
    );
  const [row] = await dbi.insert(s.feedSubscriptions).values(values).onConflictDoNothing().returning();
  return row ?? null;
}

export async function updateSubscription(d1: D1Database, id: number, values: SubscriptionSettings): Promise<void> {
  await db(d1).update(s.feedSubscriptions).set(values).where(eq(s.feedSubscriptions.id, id));
}

/** Unsubscribing deletes the subscription's entries with it (foreign key cascade). */
export async function deleteSubscription(d1: D1Database, id: number): Promise<void> {
  await db(d1).delete(s.feedSubscriptions).where(eq(s.feedSubscriptions.id, id));
}

export async function purgeSubscription(d1: D1Database, id: number): Promise<void> {
  await db(d1).delete(s.remoteActivities).where(eq(s.remoteActivities.subscriptionId, id));
}

export type DueSubscription = FeedSubscription & { connection: Connection };

/** Subscriptions past their pull interval, on active connections, least recently pulled first. */
export async function dueSubscriptions(d1: D1Database, limit: number): Promise<DueSubscription[]> {
  const rows = await db(d1)
    .select({ sub: s.feedSubscriptions, connection: s.connections })
    .from(s.feedSubscriptions)
    .innerJoin(s.connections, eq(s.feedSubscriptions.connectionId, s.connections.id))
    .where(
      and(
        eq(s.connections.status, 'active'),
        isNull(s.feedSubscriptions.goneAt),
        sql`(${s.feedSubscriptions.lastPulledAt} IS NULL
          OR ${s.feedSubscriptions.lastPulledAt} <= datetime('now', '-' || ${s.feedSubscriptions.intervalMinutes} || ' minutes'))`,
      ),
    )
    .orderBy(sql`${s.feedSubscriptions.lastPulledAt} IS NOT NULL`, asc(s.feedSubscriptions.lastPulledAt))
    .limit(limit);
  return rows.map((r) => ({ ...r.sub, connection: r.connection }));
}

/**
 * Stamps a pull as started, only if nobody else has since this subscription was read as due — so two
 * page loads at once don't both pull it. False when another request got there first.
 */
export async function claimSubscription(d1: D1Database, id: number, lastPulledAt: string | null): Promise<boolean> {
  const rows = await db(d1)
    .update(s.feedSubscriptions)
    .set({ lastPulledAt: sql`(datetime('now'))` })
    .where(
      and(
        eq(s.feedSubscriptions.id, id),
        lastPulledAt === null ? isNull(s.feedSubscriptions.lastPulledAt) : eq(s.feedSubscriptions.lastPulledAt, lastPulledAt),
      ),
    )
    .returning({ id: s.feedSubscriptions.id });
  return rows.length === 1;
}

/**
 * What a pull came to. `again`, when the owner has more waiting, makes the subscription due at once — but
 * stamped as pulled one interval ago rather than never, so it queues behind every subscription that has
 * waited longer instead of jumping ahead of them.
 */
export async function recordPull(
  d1: D1Database,
  sub: Pick<FeedSubscription, 'id' | 'intervalMinutes'>,
  result: PullResult,
): Promise<void> {
  await recordPullQuery(d1, sub, result);
}

type PullResult = { cursor?: number; error: string | null; again?: boolean };

const recordPullQuery = (d1: D1Database, sub: Pick<FeedSubscription, 'id' | 'intervalMinutes'>, result: PullResult) =>
  db(d1)
    .update(s.feedSubscriptions)
    .set({
      lastError: result.error,
      ...(result.cursor !== undefined ? { cursor: result.cursor } : {}),
      ...(result.again ? { lastPulledAt: sql`(datetime('now', ${`-${sub.intervalMinutes} minutes`}))` } : {}),
    })
    .where(eq(s.feedSubscriptions.id, sub.id));

/**
 * A pulled page of their feed: the day's allowance charged for the entries kept, the entries stored and the
 * pull recorded, in one batch. The charge went first as a call of its own, so a failed store spent up to a
 * page of the connection's daily allowance on nothing; and a record that failed after the store pulled — and
 * charged — the same page again.
 */
export async function storePulledPage(d1: D1Database, sub: DueSubscription, entries: NewRemoteActivity[], result: PullResult): Promise<void> {
  const charge = entries.length
    ? [
        d1
          .prepare(
            `INSERT INTO connection_push_counts (connection_id, day, pushes, feed_entries) VALUES (?1, date('now'), 0, ?2)
             ON CONFLICT (connection_id, day) DO UPDATE SET feed_entries = feed_entries + ?2`,
          )
          .bind(sub.connectionId, entries.length),
        storeEntriesStatement(d1, sub.id, entries),
      ]
    : [];
  await d1.batch([...charge, statement(d1, recordPullQuery(d1, sub, result))]);
}

/**
 * They stopped sharing the view: everything stored from it goes, and the Feed page says how much. Counted,
 * then deleted, in one batch: as two calls, a failure after the delete lost the count, and the next pull —
 * with nothing left to delete — marked the view gone with none of its entries ever mentioned.
 */
export async function markSubscriptionGone(d1: D1Database, id: number): Promise<void> {
  await d1.batch([
    d1
      .prepare(
        `UPDATE feed_subscriptions SET gone_at = datetime('now'), last_error = NULL,
           removed_unseen = removed_unseen + (SELECT count(*) FROM remote_activities WHERE subscription_id = ?1)
         WHERE id = ?1`,
      )
      .bind(id),
    d1.prepare('DELETE FROM remote_activities WHERE subscription_id = ?1').bind(id),
  ]);
}

// ---------- stored feed entries (phase 2) ----------

export type NewRemoteActivity = {
  remoteId: number;
  itemRemoteId: number;
  itemStamp: string;
  kind: FeedKind;
  publishedAt: string;
  item: string;
  bytes: number;
};

/**
 * One statement whatever the page size: entries travel as a single JSON parameter (D1 caps bound parameters
 * at 100). A date from the future is stored as now, so it can neither top the Feed page nor outlive retention.
 */
export async function storeEntries(d1: D1Database, subscriptionId: number, entries: NewRemoteActivity[]): Promise<void> {
  if (!entries.length) return;
  await storeEntriesStatement(d1, subscriptionId, entries).run();
}

function storeEntriesStatement(d1: D1Database, subscriptionId: number, entries: NewRemoteActivity[]): D1PreparedStatement {
  return d1
    .prepare(
      `INSERT OR IGNORE INTO remote_activities
         (subscription_id, remote_id, item_remote_id, item_stamp, kind, published_at, item, bytes)
       SELECT ?1, json_extract(value, '$.remoteId'), json_extract(value, '$.itemRemoteId'),
              json_extract(value, '$.itemStamp'), json_extract(value, '$.kind'),
              min(json_extract(value, '$.publishedAt'), datetime('now')), json_extract(value, '$.item'),
              json_extract(value, '$.bytes')
       FROM json_each(?2)`,
    )
    .bind(subscriptionId, JSON.stringify(entries));
}

/**
 * How many of `wanted` new feed entries a connection may still store today; `storePulledPage` charges them as
 * it stores them. Honest households stay far below the limit; it caps the D1 writes a flood from a modified
 * one could cause.
 */
export async function feedAllowance(d1: D1Database, connectionId: number, wanted: number, limit: number): Promise<number> {
  if (wanted <= 0) return 0;
  const today = await d1
    .prepare(`SELECT feed_entries FROM connection_push_counts WHERE connection_id = ?1 AND day = date('now')`)
    .bind(connectionId)
    .first<{ feed_entries: number }>();
  return Math.max(0, Math.min(wanted, limit - (today?.feed_entries ?? 0)));
}

export async function storedRemoteIds(d1: D1Database, subscriptionId: number): Promise<number[]> {
  const rows = await db(d1)
    .select({ remoteId: s.remoteActivities.remoteId })
    .from(s.remoteActivities)
    .where(eq(s.remoteActivities.subscriptionId, subscriptionId));
  return rows.map((r) => r.remoteId);
}

/**
 * Deletes entries their owner no longer shares, and counts them for the Feed page's notice — counted first,
 * in the same batch, so the count can't be lost to a failure after the delete.
 */
export async function removeEntries(d1: D1Database, subscriptionId: number, remoteIds: number[]): Promise<number> {
  if (!remoteIds.length) return 0;
  const withdrawn = `subscription_id = ?1 AND remote_id IN (SELECT value FROM json_each(?2))`;
  const [, removed] = await d1.batch([
    d1
      .prepare(
        `UPDATE feed_subscriptions SET removed_unseen = removed_unseen + (SELECT count(*) FROM remote_activities WHERE ${withdrawn})
         WHERE id = ?1`,
      )
      .bind(subscriptionId, JSON.stringify(remoteIds)),
    d1.prepare(`DELETE FROM remote_activities WHERE ${withdrawn} RETURNING id`).bind(subscriptionId, JSON.stringify(remoteIds)),
  ]);
  return removed?.results.length ?? 0;
}

/**
 * The receiver's own rules: entries older than the retention period go, then all but the newest
 * `maxEntries`, then all but the newest MAX_STORED_ENTRIES_PER_CONNECTION across the connection.
 */
export async function applyLifecycle(
  d1: D1Database,
  sub: Pick<FeedSubscription, 'id' | 'connectionId' | 'retentionDays' | 'maxEntries'>,
): Promise<void> {
  await d1.batch([
    d1
      .prepare(`DELETE FROM remote_activities WHERE subscription_id = ?1 AND published_at < datetime('now', ?2)`)
      .bind(sub.id, `-${sub.retentionDays} days`),
    d1
      .prepare(
        `DELETE FROM remote_activities WHERE subscription_id = ?1 AND id NOT IN (
           SELECT id FROM remote_activities WHERE subscription_id = ?1
           ORDER BY published_at DESC, id DESC LIMIT ?2)`,
      )
      .bind(sub.id, sub.maxEntries),
    d1
      .prepare(
        `DELETE FROM remote_activities
         WHERE subscription_id IN (SELECT id FROM feed_subscriptions WHERE connection_id = ?1)
           AND id NOT IN (
             SELECT ra.id FROM remote_activities ra
             JOIN feed_subscriptions fs ON fs.id = ra.subscription_id
             WHERE fs.connection_id = ?1
             ORDER BY ra.published_at DESC, ra.id DESC LIMIT ?2)`,
      )
      .bind(sub.connectionId, MAX_STORED_ENTRIES_PER_CONNECTION),
  ]);
}

export type StoredEntry = {
  id: number;
  remoteId: number;
  itemRemoteId: number;
  itemStamp: string;
  kind: FeedKind;
  publishedAt: string;
  item: string;
  bytes: number;
  connectionId: number;
  householdName: string;
  baseUrl: string;
};

export type FeedCursor = { publishedAt: string; id: number };

/**
 * A page of stored entries from active connections, newest first and within their subscriptions'
 * retention: at most `maxEntries`, and no more than `maxBytes` of entry JSON beyond the first. Sizes are
 * chosen from a narrow read before any entry JSON is fetched. `next` continues after the last one shown.
 */
export async function feedPage(
  d1: D1Database,
  opts: { before: FeedCursor | null; maxEntries: number; maxBytes: number },
): Promise<{ entries: StoredEntry[]; next: FeedCursor | null }> {
  const { results: candidates } = await d1
    .prepare(
      `SELECT ra.id, ra.bytes, ra.published_at AS publishedAt FROM remote_activities ra
       JOIN feed_subscriptions fs ON fs.id = ra.subscription_id
       JOIN connections c ON c.id = fs.connection_id
       WHERE c.status = 'active'
         AND ra.published_at >= datetime('now', '-' || fs.retention_days || ' days')
         AND (?1 IS NULL OR ra.published_at < ?1 OR (ra.published_at = ?1 AND ra.id < ?2))
       ORDER BY ra.published_at DESC, ra.id DESC
       LIMIT ?3`,
    )
    .bind(opts.before?.publishedAt ?? null, opts.before?.id ?? 0, opts.maxEntries + 1)
    .all<{ id: number; bytes: number; publishedAt: string }>();

  const chosen: typeof candidates = [];
  let bytes = 0;
  for (const row of candidates) {
    if (chosen.length === opts.maxEntries || (chosen.length > 0 && bytes + row.bytes > opts.maxBytes)) break;
    chosen.push(row);
    bytes += row.bytes;
  }
  const last = chosen[chosen.length - 1];
  if (!last) return { entries: [], next: null };
  const next = chosen.length < candidates.length ? { publishedAt: last.publishedAt, id: last.id } : null;

  const { results } = await d1
    .prepare(
      `SELECT ra.id, ra.remote_id AS remoteId, ra.item_remote_id AS itemRemoteId, ra.item_stamp AS itemStamp, ra.kind,
              ra.published_at AS publishedAt, ra.item, ra.bytes,
              c.id AS connectionId, c.household_name AS householdName, c.base_url AS baseUrl
       FROM remote_activities ra
       JOIN feed_subscriptions fs ON fs.id = ra.subscription_id
       JOIN connections c ON c.id = fs.connection_id
       WHERE ra.id IN (SELECT value FROM json_each(?1))
       ORDER BY ra.published_at DESC, ra.id DESC`,
    )
    .bind(JSON.stringify(chosen.map((r) => r.id)))
    .all<StoredEntry>();
  return { entries: results, next };
}

/**
 * Where the feed stands as a page is rendered (§16 #120): the newest entry stored (`head` — what the page's "seen"
 * POST marks up to, so an entry that arrives afterwards stays unread) and how many entries were removed since anyone
 * was told (`removed`). One statement, and it writes nothing: the Feed page is a GET.
 */
export async function feedHead(d1: D1Database): Promise<{ head: number; removed: number }> {
  const row = await d1
    .prepare(
      `SELECT (SELECT coalesce(max(id), 0) FROM remote_activities) AS head,
              (SELECT coalesce(sum(removed_unseen), 0) FROM feed_subscriptions) AS removed`,
    )
    .first<{ head: number; removed: number }>();
  return { head: row?.head ?? 0, removed: row?.removed ?? 0 };
}

// ---------- comments (phase 3) ----------

/** Does this item fall inside a connection view? The in-memory twin of inView() — the two must agree. */
export function itemMatchesView(view: ConnectionView, item: Item): boolean {
  if (view.libraryId !== null && item.libraryId !== view.libraryId) return false;
  if (view.mediaType !== null && item.mediaType !== view.mediaType) return false;
  if (view.status !== null && !matchesStatus(item, view.status)) return false;
  if (view.owned !== null && item.copies > 0 !== view.owned) return false;
  return true;
}

/** Whether connections can see this item at all: inside at least one connection view. */
export async function itemIsShared(d1: D1Database, item: Item): Promise<boolean> {
  return (await listConnectionViews(d1)).some((view) => itemMatchesView(view, item));
}

export type ThreadComment = Comment & { householdName: string; connectionStatus: ConnectionStatus };

/** The comments on one of our items, oldest first, with the household each thread is with. */
export async function commentsOnOurItem(d1: D1Database, itemId: number): Promise<ThreadComment[]> {
  const rows = await db(d1)
    .select({ comment: s.comments, householdName: s.connections.householdName, connectionStatus: s.connections.status })
    .from(s.comments)
    .innerJoin(s.connections, eq(s.comments.connectionId, s.connections.id))
    .where(and(eq(s.comments.ourItemId, itemId), isNull(s.comments.deletedAt)))
    .orderBy(asc(s.comments.createdAt), asc(s.comments.id));
  return rows.map((r) => ({ ...r.comment, householdName: r.householdName, connectionStatus: r.connectionStatus }));
}

/** Our copies of the threads on their reviews, for these [connection, their item, stamp] keys, oldest first. */
export async function commentsOnTheirItems(d1: D1Database, keys: Array<[number, number, string]>): Promise<Comment[]> {
  if (!keys.length) return [];
  return db(d1)
    .select()
    .from(s.comments)
    .where(
      and(
        isNull(s.comments.deletedAt),
        isNotNull(s.comments.theirItemId),
        sql`EXISTS (SELECT 1 FROM json_each(${JSON.stringify(keys)}) AS pair
                    WHERE json_extract(pair.value, '$[0]') = ${s.comments.connectionId}
                      AND json_extract(pair.value, '$[1]') = ${s.comments.theirItemId}
                      AND json_extract(pair.value, '$[2]') = ${s.comments.theirItemStamp})`,
      ),
    )
    .orderBy(asc(s.comments.createdAt), asc(s.comments.id));
}

export type RecentComment = {
  id: number;
  itemId: number;
  itemTitle: string;
  authorName: string;
  householdName: string;
  createdAt: string;
};

/** Comments connections left on our reviews recently, newest first — for the top of the Feed page. */
export async function recentCommentsOnOurReviews(d1: D1Database, days: number, limit: number): Promise<RecentComment[]> {
  return db(d1)
    .select({
      id: s.comments.id,
      itemId: s.items.id,
      itemTitle: s.items.title,
      authorName: s.comments.authorName,
      householdName: s.connections.householdName,
      createdAt: s.comments.createdAt,
    })
    .from(s.comments)
    .innerJoin(s.items, eq(s.comments.ourItemId, s.items.id))
    .innerJoin(s.connections, eq(s.comments.connectionId, s.connections.id))
    .where(
      and(
        eq(s.comments.fromUs, false),
        isNull(s.comments.deletedAt),
        sql`${s.comments.createdAt} > datetime('now', ${`-${days} days`})`,
      ),
    )
    .orderBy(desc(s.comments.createdAt), desc(s.comments.id))
    .limit(limit);
}

export async function getComment(d1: D1Database, id: number): Promise<Comment | null> {
  const [row] = await db(d1).select().from(s.comments).where(eq(s.comments.id, id));
  return row ?? null;
}

/** A comment in a thread with this connection, by its activity id. */
export async function commentByActivity(d1: D1Database, connectionId: number, activityId: string): Promise<Comment | null> {
  const [row] = await db(d1)
    .select()
    .from(s.comments)
    .where(and(eq(s.comments.connectionId, connectionId), eq(s.comments.activityId, activityId)));
  return row ?? null;
}

/** Whether a comment id is unknown here, present, or deleted. */
export async function commentState(d1: D1Database, activityId: string): Promise<'absent' | 'present' | 'deleted'> {
  const [row] = await db(d1)
    .select({ deletedAt: s.comments.deletedAt })
    .from(s.comments)
    .where(eq(s.comments.activityId, activityId));
  return !row ? 'absent' : row.deletedAt ? 'deleted' : 'present';
}

export type NewComment = {
  activityId: string;
  connectionId: number;
  ourItemId?: number | null;
  theirItemId?: number | null;
  theirItemStamp?: string | null;
  fromUs: boolean;
  authorName: string;
  authorId?: number | null;
  body: string;
  createdAt: string;
};

/**
 * Null when a comment with that activity id exists already — including one deleted since. A `notice` is
 * recorded with it, in the same batch, only when the comment is new.
 */
export async function insertComment(d1: D1Database, values: NewComment, notice?: NewNotification): Promise<Comment | null> {
  const dbi = db(d1);
  const insert = dbi.insert(s.comments).values(values).onConflictDoNothing().returning();
  if (!notice) return (await insert)[0] ?? null;
  const [, [row]] = await dbi.batch([
    notifyIf(dbi, notice, sql`NOT EXISTS (SELECT 1 FROM comments WHERE activity_id = ${values.activityId})`),
    insert,
  ]);
  return row ?? null;
}

/**
 * Deleting keeps the row with its body cleared, so a copy still waiting in an outbox can't bring it back. A
 * message to `send` — the deletion, for the connection — is queued in the same batch, only while the comment
 * is still there to delete.
 */
export async function softDeleteComment(
  d1: D1Database,
  id: number,
  send?: { connectionId: number; message: { id: string } },
): Promise<void> {
  const clear = (also?: SQL) =>
    db(d1)
      .update(s.comments)
      .set({ body: null, deletedAt: sql`(datetime('now'))` })
      .where(and(eq(s.comments.id, id), also));
  if (!send) {
    await clear();
    return;
  }
  const present = sql`EXISTS (SELECT 1 FROM comments WHERE id = ${id} AND deleted_at IS NULL)`;
  await queueWith(d1, send.connectionId, send.message, [statement(d1, clear(queued(send.message)))], present);
}

/** A deletion that arrived before its comment: kept as an empty, deleted row, so the comment never appears. */
export async function recordDeletionFirst(d1: D1Database, connectionId: number, activityId: string): Promise<void> {
  await db(d1)
    .insert(s.comments)
    .values({ activityId, connectionId, fromUs: false, authorName: '', body: null, deletedAt: sql`(datetime('now'))` })
    .onConflictDoNothing();
}

/** Whether this household holds a feed entry for that connection's review of this book — i.e. follows it. */
export async function holdsReviewEntry(d1: D1Database, connectionId: number, itemRemoteId: number, stamp: string): Promise<boolean> {
  const [row] = await db(d1)
    .select({ id: s.remoteActivities.id })
    .from(s.remoteActivities)
    .innerJoin(s.feedSubscriptions, eq(s.remoteActivities.subscriptionId, s.feedSubscriptions.id))
    .where(
      and(
        eq(s.feedSubscriptions.connectionId, connectionId),
        eq(s.remoteActivities.itemRemoteId, itemRemoteId),
        eq(s.remoteActivities.itemStamp, stamp),
        eq(s.remoteActivities.kind, 'reviewed'),
      ),
    )
    .limit(1);
  return !!row;
}

/** Whether this household has commented on that connection's review of this book — the thread is ours to have started. */
export async function weCommented(d1: D1Database, connectionId: number, theirItemId: number, stamp: string): Promise<boolean> {
  const [row] = await db(d1)
    .select({ id: s.comments.id })
    .from(s.comments)
    .where(
      and(
        eq(s.comments.connectionId, connectionId),
        eq(s.comments.theirItemId, theirItemId),
        eq(s.comments.theirItemStamp, stamp),
        eq(s.comments.fromUs, true),
      ),
    )
    .limit(1);
  return !!row;
}

/**
 * One of our items, only if it has a review and is inside a connection view — one query, so an unknown item, an
 * unreviewed one and an unshared one can't be told apart by how long the answer takes. The view test is the SQL
 * twin of itemMatchesView().
 */
export async function sharedReviewedItem(d1: D1Database, itemId: number): Promise<Item | null> {
  const [row] = await db(d1)
    .select()
    .from(s.items)
    .where(
      and(
        eq(s.items.id, itemId),
        hasReview,
        sql`EXISTS (SELECT 1 FROM connection_views v
                    WHERE (v.library_id IS NULL OR v.library_id = ${s.items.libraryId})
                      AND (v.media_type IS NULL OR v.media_type = ${s.items.mediaType})
                      AND (v.status IS NULL OR v.status = ${s.items.status} OR (v.status = 'in_progress' AND ${s.items.rereading} = 1))
                      AND (v.owned IS NULL OR v.owned = (${s.items.copies} > 0)))`,
      ),
    );
  return row ?? null;
}

/** Whether that household has commented on our item — replies go into threads they started. */
export async function theyStartedThread(d1: D1Database, connectionId: number, ourItemId: number): Promise<boolean> {
  const [row] = await db(d1)
    .select({ id: s.comments.id })
    .from(s.comments)
    .where(and(eq(s.comments.connectionId, connectionId), eq(s.comments.ourItemId, ourItemId), eq(s.comments.fromUs, false)))
    .limit(1);
  return !!row;
}

/**
 * Our copies of threads on their reviews go with the feed entries they hang from: once no stored `reviewed`
 * entry remains for that book — the same id and stamp — its thread is deleted here too. Callers skip this after
 * a pull that stopped partway, when an edited review's new entry may still be waiting on a later page.
 */
export async function pruneOrphanThreads(d1: D1Database): Promise<void> {
  await d1
    .prepare(
      `DELETE FROM comments WHERE their_item_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM remote_activities ra JOIN feed_subscriptions fs ON fs.id = ra.subscription_id
         WHERE fs.connection_id = comments.connection_id AND ra.item_remote_id = comments.their_item_id
           AND ra.item_stamp = comments.their_item_stamp AND ra.kind = 'reviewed')`,
    )
    .run();
}

/** Deletions remembered for comments that never arrived, dropped once no outbox could still hold those comments. */
export async function pruneTombstones(d1: D1Database): Promise<void> {
  await d1
    .prepare(
      `DELETE FROM comments WHERE our_item_id IS NULL AND their_item_id IS NULL
         AND deleted_at < datetime('now', ?1)`,
    )
    .bind(`-${OUTBOX_RETENTION_DAYS * 2} days`)
    .run();
}

/** Which of these comment ids are known here, and whether each is deleted. */
export async function commentStates(d1: D1Database, activityIds: string[]): Promise<Map<string, 'present' | 'deleted'>> {
  if (!activityIds.length) return new Map();
  const rows = await db(d1)
    .select({ activityId: s.comments.activityId, deletedAt: s.comments.deletedAt })
    .from(s.comments)
    .where(sql`${s.comments.activityId} IN (SELECT value FROM json_each(${JSON.stringify(activityIds)}))`);
  return new Map(rows.map((r) => [r.activityId, r.deletedAt ? 'deleted' : 'present']));
}

/** Messages queued for a connection since midnight UTC. */
export async function sentToday(d1: D1Database, connectionId: number): Promise<number> {
  const [row] = await db(d1)
    .select({ n: count() })
    .from(s.outbox)
    .where(and(eq(s.outbox.connectionId, connectionId), sql`${s.outbox.createdAt} >= date('now')`));
  return row?.n ?? 0;
}

// ---------- the outbox (phase 3) ----------

/**
 * The statements that queue a message for a connection under its next sequence number — the counter, then
 * the row — only while `condition` holds. Batched ahead of the change the message reports, on that change's
 * own precondition, with the change itself made only once the message is queued (`queued`), a message goes
 * out exactly when its change is made. Queued afterwards, as it was, a failure between the two left a change
 * the other household was never told about, or a comment stored here, never sent, and doubled when the
 * person pressed Send again.
 */
function queueStatements(d1: D1Database, connectionId: number, message: { id: string }, condition: SQL = sql`1`) {
  return [
    statement(d1, sql`UPDATE connections SET outbox_seq = outbox_seq + 1 WHERE id = ${connectionId} AND ${condition}`),
    statement(
      d1,
      sql`INSERT INTO outbox (connection_id, seq, activity_id, message, attempted_at)
          SELECT id, outbox_seq, ${message.id}, ${JSON.stringify(message)}, datetime('now') FROM connections
          WHERE id = ${connectionId} AND ${condition}
          RETURNING id`,
    ),
  ];
}

/** Whether `message` is in the outbox — true inside a batch only once its queue statements went through. */
const queued = (message: { id: string }) => sql`EXISTS (SELECT 1 FROM outbox WHERE activity_id = ${message.id})`;

/**
 * Queues `message`, and runs `change` in the same batch after it. Returns the results of the change's
 * statements, or null when `condition` kept the message from being queued. What has waited longer than any
 * pull would is pruned in the same batch: as a call of its own after it, a failure there answered 500 for a
 * change already made, and the person's second try made it twice.
 */
async function queueWith(
  d1: D1Database,
  connectionId: number,
  message: { id: string },
  change: D1PreparedStatement[],
  condition?: SQL,
): Promise<D1Result[] | null> {
  const prune = db(d1)
    .delete(s.outbox)
    .where(
      and(
        eq(s.outbox.connectionId, connectionId),
        sql`${s.outbox.createdAt} < datetime('now', ${`-${OUTBOX_RETENTION_DAYS} days`})`,
      ),
    );
  const results = await d1.batch([...queueStatements(d1, connectionId, message, condition), ...change, statement(d1, prune)]);
  if (!results[1]?.results.length) return null;
  return results.slice(2, 2 + change.length);
}

/** Queues a message for a connection under that connection's next sequence number. */
export async function enqueueOutbox(d1: D1Database, connectionId: number, message: { id: string }): Promise<void> {
  if (!(await queueWith(d1, connectionId, message, []))) throw new Error('no such connection to queue a message for');
}

/** A comment of ours, stored and queued for its connection in one batch. */
export async function postComment(d1: D1Database, values: NewComment, message: { id: string }): Promise<void> {
  const change = [statement(d1, db(d1).insert(s.comments).values(values))];
  if (!(await queueWith(d1, values.connectionId, message, change))) throw new Error('no such connection to queue a message for');
}

/**
 * A borrow request of ours, stored and queued for its connection in one batch — only while no request of ours
 * for that book is still waiting, decided inside the batch, so a double submit makes one request, not a second
 * they'd refuse. Returns the request's id, or null when one was already waiting.
 */
export async function requestToBorrow(
  d1: D1Database,
  values: NewBorrowRequest & { theirItemId: number; theirItemStamp: string },
  message: { id: string },
): Promise<number | null> {
  const waiting = sql`EXISTS (SELECT 1 FROM borrow_requests WHERE connection_id = ${values.connectionId} AND incoming = 0
    AND their_item_id = ${values.theirItemId} AND their_item_stamp = ${values.theirItemStamp} AND status = 'pending')`;
  const insert = sql`INSERT INTO borrow_requests (activity_id, connection_id, incoming, their_item_id, their_item_stamp,
      their_view_id, item_title, cover_key, requester_name, requester_id, note)
    SELECT ${values.activityId}, ${values.connectionId}, 0, ${values.theirItemId}, ${values.theirItemStamp},
      ${values.theirViewId ?? null}, ${values.itemTitle}, ${values.coverKey ?? null}, ${values.requesterName},
      ${values.requesterId ?? null}, ${values.note}
    WHERE ${queued(message)}
    RETURNING id`;
  const results = await queueWith(d1, values.connectionId, message, [statement(d1, insert)], sql`NOT ${waiting}`);
  const row = results?.[0]?.results[0] as { id: number } | undefined;
  return row?.id ?? null;
}

/** The last sequence number queued for a connection. */
export async function outboxHead(d1: D1Database, connectionId: number): Promise<number> {
  const [row] = await db(d1).select({ seq: s.connections.outboxSeq }).from(s.connections).where(eq(s.connections.id, connectionId));
  return row?.seq ?? 0;
}

export async function markDelivered(d1: D1Database, activityId: string): Promise<void> {
  await db(d1)
    .update(s.outbox)
    .set({ deliveredAt: sql`(datetime('now'))` })
    .where(eq(s.outbox.activityId, activityId));
}

/** A connection's queued messages after a cursor in its own sequence, oldest first. */
export async function outboxAfter(d1: D1Database, connectionId: number, since: number, limit: number): Promise<OutboxRow[]> {
  return db(d1)
    .select()
    .from(s.outbox)
    .where(and(eq(s.outbox.connectionId, connectionId), gt(s.outbox.seq, since)))
    .orderBy(asc(s.outbox.seq))
    .limit(limit);
}

/** Active connections whose outbox is due a pull, least recently pulled first. */
export async function dueOutboxes(d1: D1Database, minutes: number, limit: number): Promise<Connection[]> {
  return db(d1)
    .select()
    .from(s.connections)
    .where(
      and(
        eq(s.connections.status, 'active'),
        sql`(${s.connections.outboxPulledAt} IS NULL
          OR ${s.connections.outboxPulledAt} <= datetime('now', ${`-${minutes} minutes`}))`,
      ),
    )
    .orderBy(sql`${s.connections.outboxPulledAt} IS NOT NULL`, asc(s.connections.outboxPulledAt))
    .limit(limit);
}

/** Stamps an outbox pull as started, unless another request already did since it was read as due. */
export async function claimOutbox(d1: D1Database, connectionId: number, pulledAt: string | null): Promise<boolean> {
  const rows = await db(d1)
    .update(s.connections)
    .set({ outboxPulledAt: sql`(datetime('now'))` })
    .where(
      and(
        eq(s.connections.id, connectionId),
        pulledAt === null ? isNull(s.connections.outboxPulledAt) : eq(s.connections.outboxPulledAt, pulledAt),
      ),
    )
    .returning({ id: s.connections.id });
  return rows.length === 1;
}

/**
 * Where a pull got to. `again`, when more was waiting, makes the outbox due at once — stamped as pulled one
 * interval ago rather than never, so it queues behind outboxes that have waited longer.
 */
export async function recordOutboxPull(d1: D1Database, connectionId: number, result: { cursor: number; again?: boolean }): Promise<void> {
  await db(d1)
    .update(s.connections)
    .set({
      outboxCursor: result.cursor,
      ...(result.again ? { outboxPulledAt: sql`(datetime('now', ${`-${OUTBOX_PULL_MINUTES} minutes`}))` } : {}),
    })
    .where(eq(s.connections.id, connectionId));
}

/** A message the other household refused outright: nothing is left to deliver. */
export async function dropOutbox(d1: D1Database, activityId: string): Promise<void> {
  await db(d1).delete(s.outbox).where(eq(s.outbox.activityId, activityId));
}

/**
 * A message they refused for good leaves the outbox — and a refused request of ours is declined in the same
 * batch. Dropped first and alone, a failure before the decline left the request pending for good, since the
 * outbox row is what brings it back on a later page load.
 */
export async function dropRefused(d1: D1Database, message: { id: string; type: string }): Promise<void> {
  const dbi = db(d1);
  const drop = dbi.delete(s.outbox).where(eq(s.outbox.activityId, message.id));
  if (message.type === 'BorrowRequest') {
    await dbi.batch([declineOwn(dbi, message.id), drop]);
    return;
  }
  // a recommendation of ours they turned away shows as refused here, not as sent (§16 #58) — in the same batch, for
  // the reason a borrow request is declined in one: the outbox row is what would bring it back
  if (message.type === 'Recommend') {
    await dbi.batch([refuseOwnRecommendation(dbi, message.id), drop]);
    return;
  }
  await drop;
}

export type PendingPush = OutboxRow & { connection: Connection };

/**
 * Outbox messages whose push never landed, recent enough to be worth retrying, and not tried in the last
 * `retryMinutes` — including ones a trigger queued without pushing at all. Oldest first.
 */
export async function undeliveredOutbox(d1: D1Database, limit: number, retryMinutes: number, days: number): Promise<PendingPush[]> {
  const rows = await db(d1)
    .select({ row: s.outbox, connection: s.connections })
    .from(s.outbox)
    .innerJoin(s.connections, eq(s.outbox.connectionId, s.connections.id))
    .where(
      and(
        eq(s.connections.status, 'active'),
        isNull(s.outbox.deliveredAt),
        sql`${s.outbox.createdAt} > datetime('now', ${`-${days} days`})`,
        sql`(${s.outbox.attemptedAt} IS NULL OR ${s.outbox.attemptedAt} <= datetime('now', ${`-${retryMinutes} minutes`}))`,
      ),
    )
    .orderBy(asc(s.outbox.id))
    .limit(limit);
  return rows.map((r) => ({ ...r.row, connection: r.connection }));
}

export async function claimPushAttempt(d1: D1Database, id: number, attemptedAt: string | null): Promise<boolean> {
  const rows = await db(d1)
    .update(s.outbox)
    .set({ attemptedAt: sql`(datetime('now'))` })
    .where(and(eq(s.outbox.id, id), attemptedAt === null ? isNull(s.outbox.attemptedAt) : eq(s.outbox.attemptedAt, attemptedAt)))
    .returning({ id: s.outbox.id });
  return rows.length === 1;
}

// ---------- borrowing (phase 4) ----------

/** A copy is free to lend while the household holds more copies than are out on loan. Nothing about who has them. */
export async function availability(d1: D1Database, items: Item[]): Promise<Map<number, boolean>> {
  if (!items.length) return new Map();
  const { results } = await d1
    .prepare(
      `SELECT item_id AS itemId, count(*) AS n FROM loans
       WHERE returned_on IS NULL AND item_id IN (SELECT value FROM json_each(?1)) GROUP BY item_id`,
    )
    .bind(JSON.stringify(items.map((i) => i.id)))
    .all<{ itemId: number; n: number }>();
  const out = new Map(results.map((r) => [r.itemId, r.n]));
  return new Map(items.map((i) => [i.id, i.copies > (out.get(i.id) ?? 0)]));
}

/** One page of a connection view, in its own order — the listing its share-link twin would show. */
export function shelfPage(d1: D1Database, view: ConnectionView, page: number) {
  return listItems(d1, view.libraryId, {
    mediaTypes: view.mediaType ? [view.mediaType] : undefined,
    statuses: view.status ? [view.status] : undefined,
    owned: view.owned ?? undefined,
    sort: view.sort,
    page,
  });
}

export type NewBorrowRequest = {
  activityId: string;
  connectionId: number;
  incoming: boolean;
  ourItemId?: number | null;
  theirItemId?: number | null;
  theirItemStamp?: string | null;
  theirViewId?: number | null;
  itemTitle: string;
  coverKey?: string | null;
  requesterName: string;
  requesterId?: number | null;
  note: string | null;
};

/** Null when a request with that activity id exists already. A `notice` is recorded with a new one, in one batch. */
export async function insertBorrowRequest(
  d1: D1Database,
  values: NewBorrowRequest,
  notice?: NewNotification,
): Promise<BorrowRequestRow | null> {
  const dbi = db(d1);
  const insert = dbi.insert(s.borrowRequests).values(values).onConflictDoNothing().returning();
  if (!notice) return (await insert)[0] ?? null;
  const [, [row]] = await dbi.batch([
    notifyIf(dbi, notice, sql`NOT EXISTS (SELECT 1 FROM borrow_requests WHERE activity_id = ${values.activityId})`),
    insert,
  ]);
  return row ?? null;
}

export async function getBorrowRequest(d1: D1Database, id: number): Promise<BorrowRequestRow | null> {
  const [row] = await db(d1).select().from(s.borrowRequests).where(eq(s.borrowRequests.id, id));
  return row ?? null;
}

/** A request between this household and that connection, in one direction, by its activity id. */
export async function requestByActivity(
  d1: D1Database,
  connectionId: number,
  activityId: string,
  incoming: boolean,
): Promise<BorrowRequestRow | null> {
  const [row] = await db(d1)
    .select()
    .from(s.borrowRequests)
    .where(
      and(
        eq(s.borrowRequests.connectionId, connectionId),
        eq(s.borrowRequests.activityId, activityId),
        eq(s.borrowRequests.incoming, incoming),
      ),
    );
  return row ?? null;
}

/** The status of each of these requests known here, by activity id. One query. */
export async function requestStatuses(d1: D1Database, activityIds: string[]): Promise<Map<string, BorrowStatus>> {
  if (!activityIds.length) return new Map();
  const rows = await db(d1)
    .select({ activityId: s.borrowRequests.activityId, status: s.borrowRequests.status })
    .from(s.borrowRequests)
    .where(sql`${s.borrowRequests.activityId} IN (SELECT value FROM json_each(${JSON.stringify(activityIds)}))`);
  return new Map(rows.map((r) => [r.activityId, r.status]));
}

/** Which of these requests' borrowed books are already marked returned here. One query. */
export async function returnedRequests(d1: D1Database, requestActivityIds: string[]): Promise<Set<string>> {
  if (!requestActivityIds.length) return new Set();
  const rows = await db(d1)
    .select({ requestActivityId: s.borrowedItems.requestActivityId })
    .from(s.borrowedItems)
    .where(
      and(
        isNotNull(s.borrowedItems.returnedOn),
        sql`${s.borrowedItems.requestActivityId} IN (SELECT value FROM json_each(${JSON.stringify(requestActivityIds)}))`,
      ),
    );
  return new Set(rows.map((r) => r.requestActivityId));
}

export async function requestStatus(d1: D1Database, activityId: string): Promise<BorrowStatus | null> {
  const [row] = await db(d1)
    .select({ status: s.borrowRequests.status })
    .from(s.borrowRequests)
    .where(eq(s.borrowRequests.activityId, activityId));
  return row?.status ?? null;
}

/** Whether that connection already has a request waiting for this book of ours. */
export async function hasPendingIncoming(d1: D1Database, connectionId: number, ourItemId: number): Promise<boolean> {
  const [row] = await db(d1)
    .select({ id: s.borrowRequests.id })
    .from(s.borrowRequests)
    .where(
      and(
        eq(s.borrowRequests.connectionId, connectionId),
        eq(s.borrowRequests.ourItemId, ourItemId),
        eq(s.borrowRequests.status, 'pending'),
      ),
    )
    .limit(1);
  return !!row;
}

/** Whether this household already has a request waiting for that book of theirs. */
export async function hasPendingOutgoing(d1: D1Database, connectionId: number, theirItemId: number, stamp: string): Promise<boolean> {
  const [row] = await db(d1)
    .select({ id: s.borrowRequests.id })
    .from(s.borrowRequests)
    .where(
      and(
        eq(s.borrowRequests.connectionId, connectionId),
        eq(s.borrowRequests.incoming, false),
        eq(s.borrowRequests.theirItemId, theirItemId),
        eq(s.borrowRequests.theirItemStamp, stamp),
        eq(s.borrowRequests.status, 'pending'),
      ),
    )
    .limit(1);
  return !!row;
}

/** Declines a request of ours that they refused outright — so it doesn't sit waiting forever. */
const declineOwn = (dbi: ReturnType<typeof db>, activityId: string) =>
  dbi
    .update(s.borrowRequests)
    .set({ status: BORROW_REQUEST.moves.decline.to, respondedAt: sql`(datetime('now'))` })
    .where(
      and(
        eq(s.borrowRequests.activityId, activityId),
        eq(s.borrowRequests.incoming, false),
        inArray(s.borrowRequests.status, [...BORROW_REQUEST.moves.decline.from]),
      ),
    );

/**
 * One of our items, only if it is inside a connection view — one query, so an unknown item and an unshared one
 * can't be told apart by how long the answer takes. The SQL twin of itemMatchesView().
 */
export async function sharedItem(d1: D1Database, itemId: number): Promise<Item | null> {
  const [row] = await db(d1)
    .select()
    .from(s.items)
    .where(
      and(
        eq(s.items.id, itemId),
        sql`EXISTS (SELECT 1 FROM connection_views v
                    WHERE (v.library_id IS NULL OR v.library_id = ${s.items.libraryId})
                      AND (v.media_type IS NULL OR v.media_type = ${s.items.mediaType})
                      AND (v.status IS NULL OR v.status = ${s.items.status} OR (v.status = 'in_progress' AND ${s.items.rereading} = 1))
                      AND (v.owned IS NULL OR v.owned = (${s.items.copies} > 0)))`,
      ),
    );
  return row ?? null;
}

export async function countPendingIncoming(d1: D1Database, connectionId: number): Promise<number> {
  const [row] = await db(d1)
    .select({ n: count() })
    .from(s.borrowRequests)
    .where(
      and(
        eq(s.borrowRequests.connectionId, connectionId),
        eq(s.borrowRequests.incoming, true),
        eq(s.borrowRequests.status, 'pending'),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Makes one of BORROW_REQUEST's moves — only from the states it starts from, so a repeat or a race changes nothing. A
 * `notice` is recorded only when it moves, in the same batch; so is a message to `send` to the connection, queued only
 * when it moves. True when it moved.
 */
export async function setRequestStatus(
  d1: D1Database,
  id: number,
  event: Extract<BorrowEvent, 'withdraw' | 'decline'>,
  {
    dueOn = null,
    notice,
    send,
  }: { dueOn?: string | null; notice?: NewNotification; send?: { connectionId: number; message: { id: string } } } = {},
): Promise<boolean> {
  const dbi = db(d1);
  const move = BORROW_REQUEST.moves[event];
  const movable = and(eq(s.borrowRequests.id, id), inArray(s.borrowRequests.status, [...move.from]));
  const moveWhere = (also?: SQL) =>
    dbi
      .update(s.borrowRequests)
      .set({ status: move.to, dueOn, respondedAt: sql`(datetime('now'))` })
      .where(and(movable, also))
      .returning({ id: s.borrowRequests.id });
  if (send) {
    const change = [statement(d1, moveWhere(queued(send.message)))];
    const stillMovable = sql`EXISTS (SELECT 1 FROM borrow_requests WHERE ${movable})`;
    return (await queueWith(d1, send.connectionId, send.message, change, stillMovable)) !== null;
  }
  const update = moveWhere();
  if (!notice) return (await update).length === 1;
  const [, rows] = await dbi.batch([notifyIf(dbi, notice, sql`EXISTS (SELECT 1 FROM borrow_requests WHERE ${movable})`), update]);
  return rows.length === 1;
}

export type IncomingRequest = BorrowRequestRow & { householdName: string; item: Item };

/** Requests from active connections waiting for an answer, oldest first, with the book asked for. */
export async function pendingIncoming(d1: D1Database): Promise<IncomingRequest[]> {
  const rows = await db(d1)
    .select({ request: s.borrowRequests, householdName: s.connections.householdName, item: s.items })
    .from(s.borrowRequests)
    .innerJoin(s.connections, eq(s.borrowRequests.connectionId, s.connections.id))
    .innerJoin(s.items, eq(s.borrowRequests.ourItemId, s.items.id))
    .where(
      and(eq(s.borrowRequests.incoming, true), eq(s.borrowRequests.status, 'pending'), eq(s.connections.status, 'active')),
    )
    .orderBy(asc(s.borrowRequests.createdAt), asc(s.borrowRequests.id));
  return rows.map((r) => ({ ...r.request, householdName: r.householdName, item: r.item }));
}

/** `returned`: they lent it and it came back — or its Borrowed entry was removed, which only a returned book allows. */
export type OutgoingRequest = BorrowRequestRow & { householdName: string; returned: boolean };

export async function recentOutgoing(d1: D1Database, limit: number): Promise<OutgoingRequest[]> {
  const rows = await db(d1)
    .select({
      request: s.borrowRequests,
      householdName: s.connections.householdName,
      borrowedId: s.borrowedItems.id,
      returnedOn: s.borrowedItems.returnedOn,
    })
    .from(s.borrowRequests)
    .innerJoin(s.connections, eq(s.borrowRequests.connectionId, s.connections.id))
    .leftJoin(s.borrowedItems, eq(s.borrowedItems.requestActivityId, s.borrowRequests.activityId))
    .where(eq(s.borrowRequests.incoming, false))
    .orderBy(desc(s.borrowRequests.createdAt), desc(s.borrowRequests.id))
    .limit(limit);
  return rows.map((r) => ({
    ...r.request,
    householdName: r.householdName,
    returned: r.request.status === 'accepted' && (r.borrowedId === null || r.returnedOn !== null),
  }));
}

/**
 * Accepting a request lends the book with an ordinary loan — so the Loans page, overdue logic and return button
 * all apply unchanged — linked to the connection and the request, with their `message` queued: one batch, all
 * or nothing, and only while the request is still pending and a copy is free, decided inside it. So one request
 * is lent at most once, two members lending the last copy to different households at once make one loan, not
 * two, and the lend can't happen without the message that tells them. (It was four steps with a compensation
 * path, and a failure inside the compensation left the request accepted with no loan and nothing sent.) Null
 * when nothing was lent.
 */
export async function lendToConnection(
  d1: D1Database,
  request: BorrowRequestRow,
  borrower: string,
  loanedOn: string,
  dueOn: string | null,
  message: { id: string },
): Promise<number | null> {
  const itemId = request.ourItemId;
  if (itemId === null) return null;
  const lend = BORROW_REQUEST.moves.lend;
  const lendable = sql`EXISTS (SELECT 1 FROM borrow_requests WHERE id = ${request.id} AND incoming = 1 AND status IN ${sql.raw(fromSql(lend))})
    AND (SELECT copies FROM items WHERE id = ${itemId}) > (SELECT count(*) FROM loans WHERE item_id = ${itemId} AND returned_on IS NULL)`;
  const go = queued(message); // decided once, by the queue statements, before the loan changes what "free" means
  const results = await queueWith(
    d1,
    request.connectionId,
    message,
    [
      statement(
        d1,
        sql`INSERT INTO loans (item_id, borrower, loaned_on, due_on) SELECT ${itemId}, ${borrower}, ${loanedOn}, ${dueOn} WHERE ${go} RETURNING id`,
      ),
      // the loan just made is the newest: rowids only grow, and nothing else writes inside this batch
      statement(
        d1,
        sql`INSERT INTO connection_loans (loan_id, connection_id, request_id, request_activity_id)
            SELECT (SELECT max(id) FROM loans), ${request.connectionId}, ${request.id}, ${request.activityId} WHERE ${go}`,
      ),
      statement(
        d1,
        db(d1)
          .update(s.borrowRequests)
          .set({ status: lend.to, dueOn, respondedAt: sql`(datetime('now'))` })
          .where(and(eq(s.borrowRequests.id, request.id), go)),
      ),
    ],
    lendable,
  );
  const loan = results?.[0]?.results[0] as { id: number } | undefined;
  return loan?.id ?? null;
}

/**
 * Their yes to one of our requests: the request moves to accepted — from pending, or from withdrawn, since they
 * lent it anyway — and the book goes on the Borrowed page. One batch, so a pull that runs out of queries can't
 * keep the first without the second; the entry goes in first, and only while the request can still move — as
 * does a `notice`, ahead of both. False when nothing moved: a repeat, or an answer to a declined request.
 */
export async function acceptOwnRequest(
  d1: D1Database,
  requestId: number,
  loanedOn: string,
  dueOn: string | null,
  notice?: NewNotification,
): Promise<boolean> {
  const theyLent = BORROW_REQUEST.moves.theyLent;
  const from = fromSql(theyLent);
  const statements = [
    d1
      .prepare(
        `INSERT INTO borrowed_items (connection_id, request_activity_id, their_item_id, title, cover_key, borrowed_on, due_on)
         SELECT connection_id, activity_id, their_item_id, item_title, cover_key, ?2, ?3 FROM borrow_requests
         WHERE id = ?1 AND incoming = 0 AND their_item_id IS NOT NULL AND status IN ${from}
         ON CONFLICT (request_activity_id) DO NOTHING`,
      )
      .bind(requestId, loanedOn, dueOn),
    d1
      .prepare(
        `UPDATE borrow_requests SET status = '${theyLent.to}', due_on = ?2, responded_at = datetime('now')
         WHERE id = ?1 AND incoming = 0 AND status IN ${from}
         RETURNING id`,
      )
      .bind(requestId, dueOn),
  ];
  if (notice) {
    statements.unshift(
      notifyIfStatement(
        d1,
        notice,
        sql`EXISTS (SELECT 1 FROM borrow_requests WHERE id = ${requestId} AND incoming = 0 AND status IN ${sql.raw(from)})`,
      ),
    );
  }
  const results = await d1.batch<{ id: number }>(statements);
  return results.at(-1)?.results.length === 1;
}

/** Marks a borrowed book returned, once. A `notice` is recorded only when it's marked, in the same batch. */
export async function markBorrowedReturned(
  d1: D1Database,
  connectionId: number,
  requestActivityId: string,
  returnedOn: string,
  notice?: NewNotification,
): Promise<boolean> {
  const dbi = db(d1);
  const outstanding = and(
    eq(s.borrowedItems.connectionId, connectionId),
    eq(s.borrowedItems.requestActivityId, requestActivityId),
    isNull(s.borrowedItems.returnedOn),
  );
  const update = dbi.update(s.borrowedItems).set({ returnedOn }).where(outstanding).returning({ id: s.borrowedItems.id });
  if (!notice) return (await update).length === 1;
  const [, rows] = await dbi.batch([notifyIf(dbi, notice, sql`EXISTS (SELECT 1 FROM borrowed_items WHERE ${outstanding})`), update]);
  return rows.length === 1;
}

export async function borrowedReturned(d1: D1Database, requestActivityId: string): Promise<boolean> {
  const [row] = await db(d1)
    .select({ returnedOn: s.borrowedItems.returnedOn })
    .from(s.borrowedItems)
    .where(eq(s.borrowedItems.requestActivityId, requestActivityId));
  return !!row?.returnedOn;
}

export type BorrowedFrom = BorrowedItem & { householdName: string; baseUrl: string };

export async function listBorrowed(d1: D1Database): Promise<BorrowedFrom[]> {
  const rows = await db(d1)
    .select({ item: s.borrowedItems, householdName: s.connections.householdName, baseUrl: s.connections.baseUrl })
    .from(s.borrowedItems)
    .innerJoin(s.connections, eq(s.borrowedItems.connectionId, s.connections.id))
    .orderBy(desc(s.borrowedItems.borrowedOn), desc(s.borrowedItems.id));
  return rows.map((r) => ({ ...r.item, householdName: r.householdName, baseUrl: r.baseUrl }));
}

export async function deleteBorrowed(d1: D1Database, id: number): Promise<void> {
  // Only a book already given back: one still out stays until its return notice arrives.
  await db(d1).delete(s.borrowedItems).where(and(eq(s.borrowedItems.id, id), isNotNull(s.borrowedItems.returnedOn)));
}

/**
 * Everything about connections this household holds, as data it can take elsewhere — the catalog export
 * stays exactly as it is. No keys, and no stored copies of other households' feeds: those are theirs.
 */
export async function federationExport(d1: D1Database): Promise<Record<string, unknown>> {
  const dbi = db(d1);
  const [settings, connectionRows, views, following, commentRows, requests, lent, borrowed, recommended] = await Promise.all([
    getFederationSettings(d1),
    dbi
      .select({
        id: s.connections.id,
        householdName: s.connections.householdName,
        address: s.connections.baseUrl,
        status: s.connections.status,
        since: s.connections.createdAt,
        confirmedAt: s.connections.confirmedAt,
      })
      .from(s.connections)
      .where(eq(s.connections.status, 'active')),
    dbi.select().from(s.connectionViews),
    dbi
      .select({
        connectionId: s.feedSubscriptions.connectionId,
        view: s.feedSubscriptions.viewName,
        intervalMinutes: s.feedSubscriptions.intervalMinutes,
        retentionDays: s.feedSubscriptions.retentionDays,
        maxEntries: s.feedSubscriptions.maxEntries,
      })
      .from(s.feedSubscriptions),
    dbi
      .select({
        connectionId: s.comments.connectionId,
        onOurItem: s.comments.ourItemId,
        onTheirItem: s.comments.theirItemId,
        fromUs: s.comments.fromUs,
        author: s.comments.authorName,
        body: s.comments.body,
        createdAt: s.comments.createdAt,
      })
      .from(s.comments)
      .where(isNull(s.comments.deletedAt)),
    dbi
      .select({
        connectionId: s.borrowRequests.connectionId,
        incoming: s.borrowRequests.incoming,
        ourItemId: s.borrowRequests.ourItemId,
        theirItemId: s.borrowRequests.theirItemId,
        title: s.borrowRequests.itemTitle,
        requester: s.borrowRequests.requesterName,
        note: s.borrowRequests.note,
        status: s.borrowRequests.status,
        dueOn: s.borrowRequests.dueOn,
        createdAt: s.borrowRequests.createdAt,
      })
      .from(s.borrowRequests),
    dbi
      .select({
        connectionId: s.connectionLoans.connectionId,
        itemId: s.loans.itemId,
        borrower: s.loans.borrower,
        loanedOn: s.loans.loanedOn,
        dueOn: s.loans.dueOn,
        returnedOn: s.loans.returnedOn,
      })
      .from(s.connectionLoans)
      .innerJoin(s.loans, eq(s.connectionLoans.loanId, s.loans.id)),
    dbi
      .select({
        connectionId: s.borrowedItems.connectionId,
        theirItemId: s.borrowedItems.theirItemId,
        title: s.borrowedItems.title,
        borrowedOn: s.borrowedItems.borrowedOn,
        dueOn: s.borrowedItems.dueOn,
        returnedOn: s.borrowedItems.returnedOn,
      })
      .from(s.borrowedItems),
    // §16 #58: both ways, as comments and borrowing are — never in /export.csv, which is this household's items
    dbi
      .select({
        connectionId: s.recommendations.connectionId,
        incoming: s.recommendations.incoming,
        ourItemId: s.recommendations.ourItemId,
        theirItemId: s.recommendations.theirItemId,
        mediaType: s.recommendations.mediaType,
        title: s.recommendations.title,
        creators: s.recommendations.creators,
        recommender: s.recommendations.recommender,
        note: s.recommendations.note,
        status: s.recommendations.status,
        createdAt: s.recommendations.createdAt,
      })
      .from(s.recommendations),
  ]);
  return {
    exportedAt: new Date().toISOString(),
    library: settings ? { name: settings.householdName, address: settings.baseUrl } : null,
    connections: connectionRows,
    sharedViews: views,
    following,
    comments: commentRows,
    borrowRequests: requests,
    lentToConnections: lent,
    borrowedFromConnections: borrowed,
    recommendations: recommended,
  };
}

// ---------- notifications (§16 #36) ----------

const MAX_NOTIFICATION_TEXT = 200;

export type NewNotification = { kind: NotificationKind; householdName: string; subject?: string | null; href: string };

const clipped = (n: NewNotification) => ({
  kind: n.kind,
  householdName: n.householdName.slice(0, MAX_NOTIFICATION_TEXT),
  subject: n.subject ? n.subject.slice(0, MAX_NOTIFICATION_TEXT) : null,
  href: n.href,
});

/**
 * Records one. Callers do it only once the event has really happened — a repeat of the same message (from a
 * retry or an outbox pull) must not notify twice, so each call sits behind the check that made the change.
 */
export async function notify(d1: D1Database, n: NewNotification): Promise<void> {
  await db(d1).insert(s.notifications).values(clipped(n));
}

/**
 * `notify`, but inside the batch that makes the change it announces: recorded only while `condition` — the
 * change's own precondition — holds, and ahead of the change, so the two land together or not at all. As two
 * calls, a pull that ran out of queries between them kept the change and lost its notification for good: the
 * replay found the change already made, and notified nothing.
 */
/** `notifyIf` as a plain D1 statement, for a batch of hand-written SQL. */
function notifyIfStatement(d1: D1Database, n: NewNotification, condition: SQL): D1PreparedStatement {
  const q = notifyIf(db(d1), n, condition).toSQL();
  return d1.prepare(q.sql).bind(...q.params);
}

function notifyIf(dbi: ReturnType<typeof db>, n: NewNotification, condition: SQL) {
  const v = clipped(n);
  // An insert from a select, not raw SQL: Drizzle's D1 batch can't take a raw statement with parameters. It
  // fills every column in the table's order, so id is NULL (assigned) and `at` repeats the column default.
  return dbi
    .insert(s.notifications)
    .select(sql`SELECT NULL, ${v.kind}, ${v.householdName}, ${v.subject}, ${v.href}, datetime('now') WHERE ${condition}`);
}

/** Kinds this person is shown: connection requests and changes only reach admins, who can act on them. */
const visibleTo = (userId: number) =>
  sql`((SELECT role FROM users WHERE id = ${userId}) = 'admin'
       OR ${s.notifications.kind} NOT IN (SELECT value FROM json_each(${JSON.stringify(ADMIN_NOTIFICATIONS)})))`;

/**
 * Unread notifications and feed entries for one person, in a single query — it runs on every page an
 * instance with connections renders. Both compare ids against the person's watermarks, so each count is an
 * index range, not a scan.
 */
const unreadCountsStatement = (d1: D1Database, userId: number) =>
  d1
    .prepare(
      `SELECT
         (SELECT count(*) FROM notifications n
            WHERE n.id > coalesce((SELECT notifications_seen_id FROM users WHERE id = ?1), 0)
              AND ((SELECT role FROM users WHERE id = ?1) = 'admin'
                   OR n.kind NOT IN (SELECT value FROM json_each(?2)))) AS notifications,
         (SELECT count(*) FROM remote_activities
            WHERE id > coalesce((SELECT feed_seen_id FROM users WHERE id = ?1), 0)) AS feed`,
    )
    .bind(userId, JSON.stringify(ADMIN_NOTIFICATIONS));

export type UnreadCounts = { notifications: number; feed: number };

const unreadOf = (row: UnreadCounts | null | undefined): UnreadCounts => ({ notifications: row?.notifications ?? 0, feed: row?.feed ?? 0 });

export async function unreadCounts(d1: D1Database, userId: number): Promise<UnreadCounts> {
  return unreadOf(await unreadCountsStatement(d1, userId).first<UnreadCounts>());
}

export async function listNotifications(d1: D1Database, userId: number, limit = 100): Promise<Notification[]> {
  return db(d1).select().from(s.notifications).where(visibleTo(userId)).orderBy(desc(s.notifications.id)).limit(limit);
}

/**
 * Marks this person's notifications seen, as the Notifications page asks once it has been shown (§16 #120): up to
 * the newest one the page was rendered with (`upTo`) — not "now", so one that lands meanwhile stays unread — and
 * never past the newest there is, whatever was posted. The half-year prune rides along, and the counts the badges
 * now show come back from the same batch: one D1 call.
 */
export async function seeNotifications(d1: D1Database, userId: number, upTo: number): Promise<UnreadCounts> {
  const results = await d1.batch([
    d1
      .prepare(
        `UPDATE users SET notifications_seen_id = max(coalesce(notifications_seen_id, 0), min(?2, (SELECT coalesce(max(id), 0) FROM notifications)))
         WHERE id = ?1`,
      )
      .bind(userId, upTo),
    pruneNotificationsStatement(d1),
    unreadCountsStatement(d1, userId),
  ]);
  return unreadOf(results[2]?.results[0] as UnreadCounts | undefined);
}

/**
 * Marks the feed seen up to the entry the Feed page was rendered with (`upTo`, feedHead's — never past the newest
 * stored), as the page asks once it has been shown (§16 #120); the pull that POST then starts brings entries in
 * above the mark, and they stay unread until a visit shows them. `removed` is the count of removed entries that
 * page said: the counter is cleared only if it still says that, so removals that landed since are told next time.
 * One batch, with the badges' counts and whether anything is followed (what the pull needs to know).
 */
export async function seeFeed(d1: D1Database, userId: number, upTo: number, removed: number): Promise<{ unread: UnreadCounts; subscriptions: number }> {
  const results = await d1.batch([
    d1
      .prepare(
        `UPDATE users SET feed_seen_id = max(coalesce(feed_seen_id, 0), min(?2, (SELECT coalesce(max(id), 0) FROM remote_activities)))
         WHERE id = ?1`,
      )
      .bind(userId, upTo),
    d1
      .prepare(
        `UPDATE feed_subscriptions SET removed_unseen = 0
         WHERE removed_unseen > 0 AND ?1 > 0 AND (SELECT coalesce(sum(removed_unseen), 0) FROM feed_subscriptions) = ?1`,
      )
      .bind(removed),
    unreadCountsStatement(d1, userId),
    d1.prepare('SELECT count(*) AS n FROM feed_subscriptions'),
  ]);
  return {
    unread: unreadOf(results[2]?.results[0] as UnreadCounts | undefined),
    subscriptions: (results[3]?.results[0] as { n: number } | undefined)?.n ?? 0,
  };
}

/**
 * Where this person's notifications were read up to, so the page can tell the new ones from the rest — and, in the
 * same statement, whether any notification is past its half year, so the page can ask for the prune even when
 * nothing is unread (§16 #120): a GET prunes nothing, and a quiet household would otherwise keep them for ever.
 */
export async function notificationsWatermark(d1: D1Database, userId: number): Promise<{ readUpTo: number; stale: boolean }> {
  const row = await d1
    .prepare(`SELECT coalesce(notifications_seen_id, 0) AS id, EXISTS (SELECT 1 FROM notifications WHERE ${NOTIFICATION_STALE}) AS stale FROM users WHERE id = ?1`)
    .bind(userId)
    .first<{ id: number; stale: number }>();
  return { readUpTo: row?.id ?? 0, stale: !!row?.stale };
}

/** Kept for half a year; they're a prompt to look, not a record — the record is the connection, loan or thread. */
const NOTIFICATION_STALE = "at < datetime('now', '-180 days')";
const pruneNotificationsStatement = (d1: D1Database) => d1.prepare(`DELETE FROM notifications WHERE ${NOTIFICATION_STALE}`);

/** One of their books' titles, as last stored from their feed — what a notification about a thread names. */
export async function theirItemTitle(d1: D1Database, connectionId: number, itemRemoteId: number, stamp: string): Promise<string | null> {
  const row = await d1
    .prepare(
      `SELECT json_extract(ra.item, '$.title') AS title FROM remote_activities ra
       JOIN feed_subscriptions fs ON fs.id = ra.subscription_id
       WHERE fs.connection_id = ?1 AND ra.item_remote_id = ?2 AND ra.item_stamp = ?3
       ORDER BY ra.id DESC LIMIT 1`,
    )
    .bind(connectionId, itemRemoteId, stamp)
    .first<{ title: string | null }>();
  return row?.title ?? null;
}

// ---------- recommendations (§16 #58) ----------

/**
 * The lowest connection view that holds the item with id `?1`, or NULL when none does — the SQL twin of
 * itemMatchesView(), as sharedItem() spells it. A recommendation names one, for the receiver's link to the item.
 */
const HOLDING_VIEW = `(SELECT min(v.id) FROM items i JOIN connection_views v
    ON (v.library_id IS NULL OR v.library_id = i.library_id)
   AND (v.media_type IS NULL OR v.media_type = i.media_type)
   AND (v.status IS NULL OR v.status = i.status OR (v.status = 'in_progress' AND i.rereading = 1))
   AND (v.owned IS NULL OR v.owned = (i.copies > 0))
  WHERE i.id = ?1)`;

export type RecommendTarget = { id: number; householdName: string; lastStatus: RecommendationStatus | null; lastAt: string | null };

/**
 * For an item's page, in one query: the households it could be recommended to — every active connection — each with
 * our latest recommendation of this item to them, and whether a connection view holds the item at all. With no
 * households there is no answer about the view, and the page shows no section. The item page runs the statement in
 * its reading log's batch (itemPageLog), so the section costs no D1 call of its own.
 */
export async function recommendTargets(d1: D1Database, itemId: number): Promise<{ shared: boolean; households: RecommendTarget[] }> {
  return recommendTargetsOf(await recommendTargetsStatement(d1, itemId).all());
}

export function recommendTargetsStatement(d1: D1Database, itemId: number): D1PreparedStatement {
  const latest = (column: string) =>
    `(SELECT r.${column} FROM recommendations r WHERE r.connection_id = c.id AND r.incoming = 0 AND r.our_item_id = ?1 ORDER BY r.id DESC LIMIT 1)`;
  return d1
    .prepare(
      `SELECT c.id AS id, c.household_name AS householdName, ${latest('status')} AS lastStatus, ${latest('created_at')} AS lastAt,
              ${HOLDING_VIEW} AS viewId
       FROM connections c WHERE c.status = 'active' ORDER BY c.household_name, c.id`,
    )
    .bind(itemId);
}

export function recommendTargetsOf(result: D1Result | undefined): { shared: boolean; households: RecommendTarget[] } {
  const rows = (result?.results ?? []) as Array<RecommendTarget & { viewId: number | null }>;
  return {
    shared: rows[0]?.viewId != null,
    households: rows.map(({ id, householdName, lastStatus, lastAt }) => ({ id, householdName, lastStatus, lastAt })),
  };
}

/** One of our items with the lowest connection view that holds it — null when none does, or there's no such item. */
export async function recommendableItem(d1: D1Database, itemId: number): Promise<{ item: Item; viewId: number } | null> {
  const row = await d1.prepare(`SELECT ${HOLDING_VIEW} AS viewId`).bind(itemId).first<{ viewId: number | null }>();
  if (!row || row.viewId === null) return null;
  const [item] = await db(d1).select().from(s.items).where(eq(s.items.id, itemId));
  return item ? { item, viewId: row.viewId } : null;
}

export type NewOutgoingRecommendation = {
  activityId: string;
  connectionId: number;
  ourItemId: number;
  senderId: number;
  mediaType: MediaType;
  title: string;
  creators: string | null;
  published: string | null;
  coverKey: string | null;
  identifiers: string;
  recommender: string;
  note: string | null;
};

/**
 * A recommendation of ours, stored and queued for its connection in one batch (§16 #39) — only while the item is still
 * here and none of it to them is on record as sent, decided inside the batch, so a double submit sends one. Returns its
 * id, or null when nothing was sent.
 */
export async function recommendToConnection(d1: D1Database, values: NewOutgoingRecommendation, message: { id: string }): Promise<number | null> {
  const sendable = sql`EXISTS (SELECT 1 FROM items WHERE id = ${values.ourItemId})
    AND NOT EXISTS (SELECT 1 FROM recommendations WHERE connection_id = ${values.connectionId} AND incoming = 0
                    AND our_item_id = ${values.ourItemId} AND status = 'open')`;
  const insert = sql`INSERT INTO recommendations (activity_id, connection_id, incoming, our_item_id, sender_id, media_type, title,
      creators, published, cover_key, identifiers, recommender, note)
    SELECT ${values.activityId}, ${values.connectionId}, 0, ${values.ourItemId}, ${values.senderId}, ${values.mediaType},
      ${values.title}, ${values.creators}, ${values.published}, ${values.coverKey}, ${values.identifiers}, ${values.recommender}, ${values.note}
    WHERE ${queued(message)}
    RETURNING id`;
  const results = await queueWith(d1, values.connectionId, message, [statement(d1, insert)], sendable);
  const row = results?.[0]?.results[0] as { id: number } | undefined;
  return row?.id ?? null;
}

/** Recommendations of ours sent to a connection since midnight UTC, whatever became of them. */
export async function recommendedToday(d1: D1Database, connectionId: number): Promise<number> {
  const row = await d1
    .prepare(`SELECT count(*) AS n FROM recommendations WHERE connection_id = ?1 AND incoming = 0 AND created_at >= date('now')`)
    .bind(connectionId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Marks a recommendation of ours refused (RECOMMENDATION.moves.refuse), from open only. */
const refuseOwnRecommendation = (dbi: ReturnType<typeof db>, activityId: string) =>
  dbi
    .update(s.recommendations)
    .set({ status: RECOMMENDATION.moves.refuse.to, handledAt: sql`(datetime('now'))` })
    .where(
      and(
        eq(s.recommendations.activityId, activityId),
        eq(s.recommendations.incoming, false),
        inArray(s.recommendations.status, [...RECOMMENDATION.moves.refuse.from]),
      ),
    );

export type NewIncomingRecommendation = {
  activityId: string;
  connectionId: number;
  theirItemId: number;
  theirItemStamp: string;
  theirViewId: number;
  mediaType: MediaType;
  title: string;
  creators: string | null;
  published: string | null;
  coverKey: string | null;
  identifiers: string;
  recommender: string;
  note: string | null;
};

export type Intake = 'received' | 'already received' | 'too many waiting' | 'too many today';

/**
 * A recommendation from a connection, taken once: idempotent by activity id, and only while that connection has fewer
 * than MAX_OPEN_RECOMMENDATIONS_PER_CONNECTION waiting here and has had fewer than MAX_RECOMMENDATIONS_PER_DAY taken
 * today. The row and its notification are one batch on that same condition, so a repeat — pushed again, or pulled
 * from their outbox — neither stores nor notifies twice (§16 #36, #39). Handled ones older than
 * RECOMMENDATIONS_KEPT_DAYS are pruned in the same batch.
 */
export async function takeRecommendation(d1: D1Database, values: NewIncomingRecommendation, notice: NewNotification): Promise<Intake> {
  const openFrom = sql`(SELECT count(*) FROM recommendations WHERE connection_id = ${values.connectionId} AND incoming = 1 AND status = 'open')`;
  const todayFrom = sql`(SELECT count(*) FROM recommendations WHERE connection_id = ${values.connectionId} AND incoming = 1
    AND created_at >= date('now'))`;
  const seen = sql`EXISTS (SELECT 1 FROM recommendations WHERE activity_id = ${values.activityId})`;
  const known = await statement(d1, sql`SELECT ${seen} AS seen, ${openFrom} AS open, ${todayFrom} AS today`).first<{
    seen: number;
    open: number;
    today: number;
  }>();
  if (known?.seen) return 'already received';
  if ((known?.open ?? 0) >= MAX_OPEN_RECOMMENDATIONS_PER_CONNECTION) return 'too many waiting';
  if ((known?.today ?? 0) >= MAX_RECOMMENDATIONS_PER_DAY) return 'too many today';

  // decided again inside the batch, so two copies of one message arriving together make one row and one notice
  const room = sql`NOT ${seen} AND ${openFrom} < ${MAX_OPEN_RECOMMENDATIONS_PER_CONNECTION} AND ${todayFrom} < ${MAX_RECOMMENDATIONS_PER_DAY}`;
  const insert = sql`INSERT INTO recommendations (activity_id, connection_id, incoming, their_item_id, their_item_stamp, their_view_id,
      media_type, title, creators, published, cover_key, identifiers, recommender, note)
    SELECT ${values.activityId}, ${values.connectionId}, 1, ${values.theirItemId}, ${values.theirItemStamp}, ${values.theirViewId},
      ${values.mediaType}, ${values.title}, ${values.creators}, ${values.published}, ${values.coverKey}, ${values.identifiers},
      ${values.recommender}, ${values.note}
    WHERE ${room}
    ON CONFLICT (activity_id) DO NOTHING
    RETURNING id`;
  const prune = sql`DELETE FROM recommendations WHERE incoming = 1 AND status IN ('dismissed', 'wanted')
    AND handled_at < datetime('now', ${`-${RECOMMENDATIONS_KEPT_DAYS} days`})`;
  const results = await d1.batch([notifyIfStatement(d1, notice, room), statement(d1, insert), statement(d1, prune)]);
  if (results[1]?.results.length) return 'received';
  // nothing inserted: either a copy of this message landed first, or another recommendation took the last place
  // meanwhile — which must be refused, not answered "already received", or the sender would count it delivered
  const now = await statement(d1, sql`SELECT ${seen} AS seen, ${todayFrom} AS today`).first<{ seen: number; today: number }>();
  if (now?.seen) return 'already received';
  return (now?.today ?? 0) >= MAX_RECOMMENDATIONS_PER_DAY ? 'too many today' : 'too many waiting';
}

/** Which of these activity ids are recommendations already taken here — for an outbox pull. One query, none for none. */
export async function knownRecommendations(d1: D1Database, activityIds: string[]): Promise<Set<string>> {
  if (!activityIds.length) return new Set();
  const rows = await db(d1)
    .select({ activityId: s.recommendations.activityId })
    .from(s.recommendations)
    .where(sql`${s.recommendations.activityId} IN (SELECT value FROM json_each(${JSON.stringify(activityIds)}))`);
  return new Set(rows.map((r) => r.activityId));
}

export type ReceivedRecommendation = Recommendation & { householdName: string; baseUrl: string };

/** Recommendations from active connections still waiting for an answer here, newest first. */
export async function openRecommendations(d1: D1Database, limit: number): Promise<ReceivedRecommendation[]> {
  const rows = await db(d1)
    .select({ rec: s.recommendations, householdName: s.connections.householdName, baseUrl: s.connections.baseUrl })
    .from(s.recommendations)
    .innerJoin(s.connections, eq(s.recommendations.connectionId, s.connections.id))
    .where(and(eq(s.recommendations.incoming, true), eq(s.recommendations.status, 'open'), eq(s.connections.status, 'active')))
    .orderBy(desc(s.recommendations.id))
    .limit(limit);
  return rows.map((r) => ({ ...r.rec, householdName: r.householdName, baseUrl: r.baseUrl }));
}

export type SentRecommendation = Recommendation & { householdName: string; senderName: string | null };

/** Recommendations this household sent, newest first, with who here sent each — a username, shown only inside the app. */
export async function sentRecommendations(d1: D1Database, limit: number): Promise<SentRecommendation[]> {
  const rows = await db(d1)
    .select({ rec: s.recommendations, householdName: s.connections.householdName, senderName: s.users.username })
    .from(s.recommendations)
    .innerJoin(s.connections, eq(s.recommendations.connectionId, s.connections.id))
    .leftJoin(s.users, eq(s.recommendations.senderId, s.users.id))
    .where(eq(s.recommendations.incoming, false))
    .orderBy(desc(s.recommendations.id))
    .limit(limit);
  return rows.map((r) => ({ ...r.rec, householdName: r.householdName, senderName: r.senderName }));
}

export async function getRecommendation(d1: D1Database, id: number): Promise<Recommendation | null> {
  const [row] = await db(d1).select().from(s.recommendations).where(eq(s.recommendations.id, id));
  return row ?? null;
}

/**
 * This household's dismissal of one of theirs — only from open, so a second click or a race changes nothing. Kept here
 * only: the sender is never told. True when it moved.
 */
export async function dismissRecommendation(d1: D1Database, id: number, userId: number): Promise<boolean> {
  const rows = await db(d1)
    .update(s.recommendations)
    .set({ status: RECOMMENDATION.moves.dismiss.to, handledBy: userId, handledAt: sql`(datetime('now'))` })
    .where(
      and(
        eq(s.recommendations.id, id),
        eq(s.recommendations.incoming, true),
        inArray(s.recommendations.status, [...RECOMMENDATION.moves.dismiss.from]),
      ),
    )
    .returning({ id: s.recommendations.id });
  return rows.length === 1;
}

/**
 * The first statements of a batch that takes one of theirs onto `userId`'s want list: the move from open to wanted,
 * then a guard. The guard runs straight after the move, so `changes()` is the move's; a move that changed nothing — a
 * second click, or another member's answer first — makes the guard insert a NULL where the table allows none, which
 * fails the whole batch (a D1 batch is one transaction), so nothing after it is written: no second item, no second want.
 * `itemId`: the item it goes onto, when that is known before the batch.
 */
export function claimRecommendation(d1: D1Database, id: number, userId: number, itemId: number | null): D1PreparedStatement[] {
  const want = RECOMMENDATION.moves.want;
  return [
    d1
      .prepare(
        `UPDATE recommendations SET status = '${want.to}', handled_by = ?2, handled_at = datetime('now'), wanted_item_id = ?3
         WHERE id = ?1 AND incoming = 1 AND status IN ${fromSql(want)}`,
      )
      .bind(id, userId, itemId),
    d1.prepare(
      `INSERT INTO recommendations (activity_id, connection_id, incoming, media_type, title, recommender)
       SELECT NULL, 0, 1, 'other', '', '' WHERE changes() = 0`,
    ),
  ];
}

/** The last statement of that batch when it made the item: the recommendation remembers it (the newest item). */
export function linkWantedItem(d1: D1Database, id: number): D1PreparedStatement {
  return d1.prepare('UPDATE recommendations SET wanted_item_id = (SELECT max(id) FROM items) WHERE id = ?1').bind(id);
}

/** One of theirs onto `userId`'s want list as an item already here, claimed in the same batch. False when the claim failed. */
export async function wantRecommendedAs(d1: D1Database, id: number, userId: number, itemId: number): Promise<boolean> {
  try {
    await d1.batch([...claimRecommendation(d1, id, userId, itemId), wantStatement(d1, itemId, userId)]);
    return true;
  } catch (err) {
    if ((await getRecommendation(d1, id))?.status !== 'open') return false;
    throw err;
  }
}

/**
 * The item here that the same item of theirs — that household, that id and stamp — went onto a want list as before, if
 * it is still here. A book carries no public identifier (ISBN-13 isn't in toConnectionItem()), so this is what keeps a
 * book recommended twice from becoming two items. One query.
 */
export async function wantedBefore(d1: D1Database, rec: Pick<Recommendation, 'connectionId' | 'theirItemId' | 'theirItemStamp'>): Promise<number | null> {
  const row = await d1
    .prepare(
      `SELECT wanted_item_id AS id FROM recommendations WHERE connection_id = ?1 AND incoming = 1 AND their_item_id = ?2
         AND their_item_stamp = ?3 AND wanted_item_id IS NOT NULL ORDER BY id DESC LIMIT 1`,
    )
    .bind(rec.connectionId, rec.theirItemId, rec.theirItemStamp)
    .first<{ id: number }>();
  return row?.id ?? null;
}
