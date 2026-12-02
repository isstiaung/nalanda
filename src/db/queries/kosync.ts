// KOReader progress sync (ARCH.md §16 #116) — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
//
// A device's request is authenticated, throttled and — for a PUT — written in one batch. Every statement that
// writes carries the whole test itself (the device's username and key hash, the account still the one it was made
// for, the counters under their limits), so there is no moment between "checked" and "written".
import { KOSYNC_ADDRESS_LIMIT, KOSYNC_CEILING, KOSYNC_NAME_LIMIT, KOSYNC_WINDOW_MINUTES, MAX_KOSYNC_DEVICES, MAX_KOSYNC_DOCUMENTS, pageOf, type SyncReport } from '../../lib/kosync';
import { todayUtc } from '../../lib/reads';
import { ADDED_PROGRESS, progressStatements, refreshReadState } from './reads';

/** Who a request says it is: the sync username as counted, the hash of its key, and the address's key (`addressKey()`). */
export type SyncCaller = { username: string; keyHash: string; address: string };

// The parameters every statement here numbers alike: ?1 username, ?2 key hash, ?3 address, ?4 the window,
// ?5 the name's limit, ?6 the address's, ?7 the ceiling — then a report's own from ?8.

/** The window's failures, counted three ways in one read of a range of `idx_kosync_attempts_at`: what a failure is recorded against. */
const COUNTS = `(SELECT count(*) FILTER (WHERE username = ?1) AS by_name, count(*) FILTER (WHERE address = ?3) AS by_address, count(*) AS in_all
                 FROM kosync_attempts WHERE attempted_at > datetime('now', ?4)) w`;

/** The device a username and key name, while its account is the one it was made for (id and key, #56). */
const DEVICE = `kosync_devices d JOIN users u ON u.id = d.user_id AND u.session_key = d.session_key
                WHERE d.username = ?1 AND d.key_hash = ?2`;

/**
 * A found device's username's failures, and the address's, in the window. Each is a subquery that refers to the
 * device row (`d.id IS NOT NULL` is that reference, for the address), so SQLite runs it only for a device that was
 * found: a request whose credentials name none reads the device's index and nothing of the window here.
 */
const BY_NAME = `(SELECT count(*) FROM kosync_attempts t WHERE t.attempted_at > datetime('now', ?4) AND t.username = d.username)`;
const BY_ADDRESS = `(SELECT count(*) FROM kosync_attempts t WHERE t.attempted_at > datetime('now', ?4) AND t.address = ?3 AND d.id IS NOT NULL)`;

/** That device's id, only while neither its username nor the address is locked: what every write in a PUT's batch tests. */
const OK = `(SELECT d.id FROM ${DEVICE} AND ${BY_NAME} < ?5 AND ${BY_ADDRESS} < ?6)`;
const OK_USER = `(SELECT user_id FROM kosync_devices WHERE id = ${OK})`;

/**
 * Every statement that touches `kosync_attempts`, as text, so a test can ask SQLite for the plan of each (as
 * LOGIN_THROTTLE_SQL). None says INDEXED BY: a database the migration's index has not reached must still answer.
 */
export const KOSYNC_THROTTLE_SQL = {
  /** The device the credentials name, if any, and its username's and the address's failures. No row: no device. */
  state: `SELECT d.id AS device, d.user_id AS userId, ${BY_NAME} AS byName, ${BY_ADDRESS} AS byAddress FROM ${DEVICE}`,
  /**
   * A failure, recorded only by a PUT, only when the credentials name no device, and only while the username, the
   * address and the instance each have room — counted in the statement that records, as login's is. Its row,
   * returned, is what tells a failure answered 401 from one refused 429.
   */
  record: `INSERT INTO kosync_attempts (address, username)
           SELECT ?3, ?1 FROM ${COUNTS}
           WHERE NOT EXISTS (SELECT 1 FROM ${DEVICE}) AND w.by_name < ?5 AND w.by_address < ?6 AND w.in_all < ?7
           RETURNING rowid`,
  prune: `DELETE FROM kosync_attempts WHERE attempted_at < datetime('now', ?4)`,
} as const;

/** Binds as many of `values` as the statement's highest ?N: D1 refuses a value no parameter takes. */
function numbered(d1: D1Database, sql: string, values: unknown[]): D1PreparedStatement {
  const highest = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
  return d1.prepare(sql).bind(...values.slice(0, highest));
}

const callerBinds = (who: SyncCaller): unknown[] => [who.username, who.keyHash, who.address, `-${KOSYNC_WINDOW_MINUTES} minutes`, KOSYNC_NAME_LIMIT, KOSYNC_ADDRESS_LIMIT, KOSYNC_CEILING];

type State = { device: number; userId: number; byName: number; byAddress: number };

/**
 * 'ok' with the member; 'locked' when the request is refused for the throttle — a device's username or address at
 * its limit, whatever the key, or a failure past any of the three limits; 'no' for a failure, answered as one.
 */
export type SyncAuth = { is: 'ok'; userId: number } | { is: 'locked' } | { is: 'no' };

/**
 * What a request is, from its state row and — for a PUT — whether its failure was recorded. A GET records nothing,
 * so its failure is a plain 'no': it reads no counter for credentials that name no device, which is what keeps a
 * GET from a stranger costing D1 a read of the window (the arithmetic is in §16 #116).
 */
function authOf(row: unknown, recorded?: unknown[]): SyncAuth {
  const s = row as State | undefined;
  if (s) return s.byName >= KOSYNC_NAME_LIMIT || s.byAddress >= KOSYNC_ADDRESS_LIMIT ? { is: 'locked' } : { is: 'ok', userId: s.userId };
  if (recorded && recorded.length === 0) return { is: 'locked' };
  return { is: 'no' };
}

/** A GET's check (`/users/auth`): it reads and writes nothing — a GET never writes (#120). */
export async function kosyncCheck(d1: D1Database, who: SyncCaller): Promise<SyncAuth> {
  return authOf(await numbered(d1, KOSYNC_THROTTLE_SQL.state, callerBinds(who)).first());
}

/** A PUT that carries nothing to keep (a malformed body): the check, and the failure recorded if it was one. */
export async function kosyncCheckCounting(d1: D1Database, who: SyncCaller): Promise<SyncAuth> {
  const binds = callerBinds(who);
  const [state, recorded] = await d1.batch([numbered(d1, KOSYNC_THROTTLE_SQL.state, binds), numbered(d1, KOSYNC_THROTTLE_SQL.record, binds), numbered(d1, KOSYNC_THROTTLE_SQL.prune, binds)]);
  return authOf(state?.results?.[0], recorded?.results ?? []);
}

export type SyncedProgress = { progress: string; percentage: number; device: string; deviceId: string; syncedAt: number };

/** What the member's devices last reported for a document — theirs alone — or null. One batch, no write. */
export async function kosyncProgress(d1: D1Database, who: SyncCaller, document: string): Promise<{ auth: SyncAuth; found: SyncedProgress | null }> {
  const binds = [...callerBinds(who), document];
  const [state, doc] = await d1.batch([
    numbered(d1, KOSYNC_THROTTLE_SQL.state, binds),
    numbered(
      d1,
      `SELECT progress, percentage, device, device_id AS deviceId, synced_at AS syncedAt FROM kosync_documents
       WHERE user_id = ${OK_USER} AND document = ?8`,
      binds,
    ),
  ]);
  const auth = authOf(state?.results?.[0]);
  return { auth, found: auth.is === 'ok' ? ((doc?.results?.[0] as SyncedProgress | undefined) ?? null) : null };
}

type Linked = { id: number; itemId: number | null; length: number | null; readId: number | null; reads: number; lastPage: number | null; todays: number | null };

/**
 * A progress report (`PUT /syncs/progress`). One batch: the check; the failure recorded if it was one; the report
 * kept as the member's latest for that document — a new document taking the place of the unlinked one synced longest
 * ago once the member has MAX_KOSYNC_DOCUMENTS — the device's "last used" moved at most daily; and what the document
 * is linked to, read back.
 *
 * Then, only for a document its owner linked to an item with a page count, the fraction becomes a page on that
 * member's own open read, through addProgress()'s statements — which starts a first read, dated today in UTC (the device's day
 * is unknown), for someone who has none of the book, and records nothing for someone who finished or stopped it.
 * Never backwards: a page at or under the read's latest is kept for the other device and writes no entry. And one
 * entry a document a day: the one this document's syncing already made today is moved on instead of joined.
 * `moved` says a page was written — what a share page may show changed.
 */
export async function kosyncReport(d1: D1Database, who: SyncCaller, report: SyncReport, now: number): Promise<{ auth: SyncAuth; moved: boolean }> {
  const binds = [...callerBinds(who), report.document, report.progress, report.percentage, report.device, report.deviceId, now, MAX_KOSYNC_DOCUMENTS];
  const isNew = `NOT EXISTS (SELECT 1 FROM kosync_documents WHERE user_id = ${OK_USER} AND document = ?8)`;
  const results = await d1.batch([
    numbered(d1, KOSYNC_THROTTLE_SQL.state, binds),
    numbered(d1, KOSYNC_THROTTLE_SQL.record, binds),
    numbered(d1, KOSYNC_THROTTLE_SQL.prune, binds),
    numbered(
      d1,
      `DELETE FROM kosync_documents WHERE ${isNew} AND id IN (
         SELECT k.id FROM kosync_documents k WHERE k.user_id = ${OK_USER} AND k.item_id IS NULL ORDER BY k.synced_at, k.id
         LIMIT max(0, (SELECT count(*) FROM kosync_documents WHERE user_id = ${OK_USER}) - ?14 + 1))`,
      binds,
    ),
    numbered(
      d1,
      `INSERT INTO kosync_documents (user_id, session_key, document, progress, percentage, device, device_id, synced_at)
       SELECT d.user_id, d.session_key, ?8, ?9, ?10, ?11, ?12, ?13 FROM kosync_devices d
       WHERE d.id = ${OK}
         AND ((SELECT count(*) FROM kosync_documents WHERE user_id = d.user_id) < ?14
              OR EXISTS (SELECT 1 FROM kosync_documents WHERE user_id = d.user_id AND document = ?8))
       ON CONFLICT (user_id, document) DO UPDATE SET
         progress = excluded.progress, percentage = excluded.percentage, device = excluded.device, device_id = excluded.device_id, synced_at = excluded.synced_at`,
      binds,
    ),
    numbered(d1, `UPDATE kosync_devices SET last_seen_at = datetime('now') WHERE id = ${OK} AND (last_seen_at IS NULL OR last_seen_at < datetime('now', '-1 day'))`, binds),
    // what the document is linked to, and — `todays` — the entry this document's syncing made today, while it is still
    // the read's newest: moved on, not joined
    numbered(
      d1,
      `SELECT k.id, k.item_id AS itemId, i.length, r.id AS readId,
              (SELECT count(*) FROM reads x WHERE x.item_id = k.item_id AND x.reader_id = k.user_id) AS reads,
              (SELECT p.page FROM reading_progress p WHERE p.read_id = r.id ORDER BY p.at DESC, p.id DESC LIMIT 1) AS lastPage,
              (SELECT p.id FROM reading_progress p WHERE p.id = k.progress_id AND p.read_id = r.id AND date(p.at) = date('now')
                 AND NOT EXISTS (SELECT 1 FROM reading_progress n WHERE n.read_id = r.id AND (n.at > p.at OR (n.at = p.at AND n.id > p.id)))) AS todays
       FROM kosync_documents k
       LEFT JOIN items i ON i.id = k.item_id
       LEFT JOIN reads r ON r.item_id = k.item_id AND r.reader_id = k.user_id AND r.status = 'in_progress'
       WHERE k.user_id = ${OK_USER} AND k.document = ?8`,
      binds,
    ),
  ]);
  const auth = authOf(results[0]?.results?.[0], results[1]?.results ?? []);
  if (auth.is !== 'ok') return { auth, moved: false };
  const doc = results[6]?.results?.[0] as Linked | undefined;
  const page = doc?.itemId ? pageOf(report.percentage, doc.length) : null;
  if (!doc || !doc.itemId || page === null) return { auth, moved: false };
  // never backwards, and nothing for a book the member has finished or stopped and not opened again
  if (doc.lastPage !== null && page <= doc.lastPage) return { auth, moved: false };
  if (doc.readId === null && doc.reads > 0) return { auth, moved: false };

  if (doc.todays !== null) {
    // today's entry from this document moves on, keeping its time — so the feed entry it made stays dated when the
    // day's reading began — guarded again where it writes, so a page typed meanwhile wins
    const [moved] = await d1.batch([
      d1
        .prepare(
          `UPDATE reading_progress SET page = ?1
           WHERE id = ?2 AND page < ?1 AND read_id = (SELECT id FROM reads WHERE item_id = ?3 AND reader_id = ?4 AND status = 'in_progress')
             AND NOT EXISTS (SELECT 1 FROM reading_progress n WHERE n.read_id = reading_progress.read_id
                             AND (n.at > reading_progress.at OR (n.at = reading_progress.at AND n.id > reading_progress.id)))`,
        )
        .bind(page, doc.todays, doc.itemId, auth.userId),
      refreshReadState(d1, [doc.itemId]),
    ]);
    return { auth, moved: (moved?.meta.changes ?? 0) > 0 };
  }
  // a new entry, through the app's own progress path — and, in its batch, which entry that was, so the day's next sync
  // moves it: the newest on the member's open read at this page (no older one there holds it: the page is past them all)
  const results2 = await d1.batch([
    ...progressStatements(d1, doc.itemId, page, auth.userId, todayUtc()),
    refreshReadState(d1, [doc.itemId]),
    d1
      .prepare(
        `UPDATE kosync_documents SET progress_id = (
           SELECT p.id FROM reading_progress p JOIN reads r ON r.id = p.read_id
           WHERE r.item_id = ?2 AND r.reader_id = ?3 AND r.status = 'in_progress' AND p.page = ?4 ORDER BY p.id DESC LIMIT 1)
         WHERE id = ?1`,
      )
      .bind(doc.id, doc.itemId, auth.userId, page),
  ]);
  return { auth, moved: (results2[ADDED_PROGRESS]?.meta.changes ?? 0) > 0 };
}

// ---------- the member's side: the Account page ----------

export type KosyncDevice = { id: number; name: string; username: string; createdAt: string; lastSeenAt: string | null };
export type KosyncDocument = {
  id: number;
  itemId: number | null;
  title: string | null;
  length: number | null;
  percentage: number;
  device: string;
  firstSeenAt: string;
  syncedAt: number;
};

type Owner = { id: number; sessionKey: string };

/** Keeps a new device for the account as it is now — its id and key — at most MAX_KOSYNC_DEVICES a member. Null when full, or the username is taken. */
export async function createKosyncDevice(d1: D1Database, user: Owner, name: string, username: string, keyHash: string): Promise<number | null> {
  const row = await d1
    .prepare(
      `INSERT INTO kosync_devices (user_id, session_key, name, username, key_hash)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT count(*) FROM kosync_devices WHERE user_id = ?1) < ?6
       ON CONFLICT (username) DO NOTHING RETURNING id`,
    )
    .bind(user.id, user.sessionKey, name, username, keyHash, MAX_KOSYNC_DEVICES)
    .first<{ id: number }>();
  return row?.id ?? null;
}

/** Revokes one of the member's own devices: its username and password sign nothing in from then on. What it reported stays, the member's. */
export async function revokeKosyncDevice(d1: D1Database, userId: number, id: number): Promise<boolean> {
  const res = await d1.prepare('DELETE FROM kosync_devices WHERE id = ?1 AND user_id = ?2').bind(id, userId).run();
  return res.meta.changes > 0;
}

const DOCUMENT_COLUMNS = `k.id, k.item_id AS itemId, i.title, i.length, k.percentage, k.device, k.first_seen_at AS firstSeenAt, k.synced_at AS syncedAt`;
const MINE = `k.user_id = ?1 AND k.session_key = ?2`;

export type Koreader = { devices: KosyncDevice[]; documents: KosyncDocument[]; dismissed: number };

/**
 * What the Account page shows, as statements for its one call (`userWithTokens()`'s `more`): the member's devices,
 * the books they reported that wait to be linked or are, and how many were dismissed. `koreaderFrom()` reads them.
 */
export function koreaderStatements(d1: D1Database, user: Owner): D1PreparedStatement[] {
  return [
    d1
      .prepare('SELECT id, name, username, created_at AS createdAt, last_seen_at AS lastSeenAt FROM kosync_devices WHERE user_id = ?1 AND session_key = ?2 ORDER BY id')
      .bind(user.id, user.sessionKey),
    d1
      .prepare(
        `SELECT ${DOCUMENT_COLUMNS} FROM kosync_documents k LEFT JOIN items i ON i.id = k.item_id
         WHERE ${MINE} AND k.dismissed = 0 ORDER BY k.synced_at DESC, k.id DESC LIMIT ${MAX_KOSYNC_DOCUMENTS}`,
      )
      .bind(user.id, user.sessionKey),
    d1.prepare(`SELECT count(*) AS n FROM kosync_documents k WHERE ${MINE} AND k.dismissed = 1`).bind(user.id, user.sessionKey),
  ];
}

export function koreaderFrom([devices, documents, dismissed]: D1Result[]): Koreader {
  return {
    devices: (devices?.results ?? []) as KosyncDevice[],
    documents: (documents?.results ?? []) as KosyncDocument[],
    dismissed: ((dismissed?.results ?? [])[0] as { n: number } | undefined)?.n ?? 0,
  };
}

/** One of the member's own reported books, by its row — or null: another member's is not found. */
export async function kosyncDocument(d1: D1Database, user: Owner, id: number): Promise<KosyncDocument | null> {
  return d1
    .prepare(`SELECT ${DOCUMENT_COLUMNS} FROM kosync_documents k LEFT JOIN items i ON i.id = k.item_id WHERE k.id = ?3 AND ${MINE}`)
    .bind(user.id, user.sessionKey, id)
    .first<KosyncDocument>();
}

/** Says which book of the library a reported one is: the member's own row, and a book. The next sync records its page. */
export async function linkKosyncDocument(d1: D1Database, user: Owner, id: number, itemId: number): Promise<boolean> {
  const res = await d1
    .prepare(
      `UPDATE kosync_documents AS k SET item_id = ?4, dismissed = 0, progress_id = NULL
       WHERE k.id = ?3 AND ${MINE} AND EXISTS (SELECT 1 FROM items WHERE id = ?4 AND media_type = 'book')`,
    )
    .bind(user.id, user.sessionKey, id, itemId)
    .run();
  return res.meta.changes > 0;
}

/** Takes the link away: the pages it recorded stay, the member's; syncing writes none from then on. */
export async function unlinkKosyncDocument(d1: D1Database, user: Owner, id: number): Promise<boolean> {
  const res = await d1.prepare(`UPDATE kosync_documents AS k SET item_id = NULL, progress_id = NULL WHERE k.id = ?3 AND ${MINE}`).bind(user.id, user.sessionKey, id).run();
  return res.meta.changes > 0;
}

/** "Not in this library": an unlinked book leaves the list. Its row stays, so the member's devices still sync it with each other. */
export async function dismissKosyncDocument(d1: D1Database, user: Owner, id: number): Promise<boolean> {
  const res = await d1.prepare(`UPDATE kosync_documents AS k SET dismissed = 1 WHERE k.id = ?3 AND ${MINE} AND k.item_id IS NULL`).bind(user.id, user.sessionKey, id).run();
  return res.meta.changes > 0;
}

/** Every book the member dismissed, listed again. */
export async function restoreKosyncDocuments(d1: D1Database, user: Owner): Promise<void> {
  await d1.prepare(`UPDATE kosync_documents AS k SET dismissed = 0 WHERE ${MINE} AND k.dismissed = 1`).bind(user.id, user.sessionKey).run();
}
