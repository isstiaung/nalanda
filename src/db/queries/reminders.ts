// Reminders of due dates (ARCH.md §16 #130): the devices that asked for them, and what is due on a day — part of
// src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { type NewSession, SESSION_DAYS } from './accounts';

export type PushDevice = { endpoint: string; origin: string; zone: string; checkedOn: string | null };

export type DueThing = { kind: 'loan' | 'borrow'; title: string; name: string; dueOn: string };

/** A device's row works only while its session does: signed out, timed out or a new password, and it is told nothing. */
const LIVE_DEVICE = `EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.id = p.session_id AND s.user_id = p.user_id AND s.session_key = u.session_key AND s.generation = u.session_generation
    AND s.last_seen_at > datetime('now', '-${SESSION_DAYS} days'))`;

/** Turns reminders on for a signed-in device: one address a session, and an address belongs to whoever set it last. */
export async function savePushDevice(
  d1: D1Database,
  device: { endpoint: string; userId: number; sessionId: string; zone: string; origin: string },
): Promise<void> {
  await d1.batch([
    d1.prepare('DELETE FROM push_devices WHERE session_id = ?1 OR endpoint = ?2').bind(device.sessionId, device.endpoint),
    d1
      .prepare('INSERT INTO push_devices (endpoint, user_id, session_id, zone, origin) VALUES (?1, ?2, ?3, ?4, ?5)')
      .bind(device.endpoint, device.userId, device.sessionId, device.zone, device.origin),
  ]);
}

export async function removePushDevice(d1: D1Database, sessionId: string): Promise<void> {
  await d1.prepare('DELETE FROM push_devices WHERE session_id = ?1').bind(sessionId).run();
}

/**
 * After a device's session is replaced — its member signed in again, or chose a new password there — its reminders go on
 * under the new one, and never to someone else who signs in on the same browser. Never part of the batch that signs
 * someone in, and never fails: a database without this table (an older backup) must still let people in.
 */
export async function carryPushDevice(d1: D1Database, ns: NewSession): Promise<void> {
  if (!ns.replaces) return;
  await d1
    .prepare('UPDATE push_devices SET session_id = ?2 WHERE session_id = ?1 AND user_id = (SELECT user_id FROM sessions WHERE id = ?2)')
    .bind(ns.replaces, ns.sid)
    .run()
    .catch(() => undefined);
}

/** Whether this session's device has reminders on, as a statement for the Account page's one batch. */
export const pushDeviceStatement = (d1: D1Database, sessionId: string | null) =>
  d1.prepare('SELECT endpoint, origin, zone, checked_on AS checkedOn FROM push_devices WHERE session_id = ?1').bind(sessionId ?? '');

export const pushDevice = (d1: D1Database, sessionId: string) => pushDeviceStatement(d1, sessionId).first<PushDevice>();

/** Every device to look after, dead rows cleared first. One call. */
export async function livePushDevices(d1: D1Database): Promise<PushDevice[]> {
  const [, live] = await d1.batch<PushDevice>([
    d1.prepare(`DELETE FROM push_devices AS p WHERE NOT ${LIVE_DEVICE}`),
    d1.prepare('SELECT endpoint, origin, zone, checked_on AS checkedOn FROM push_devices ORDER BY checked_on, created_at LIMIT 500'),
  ]);
  return live!.results;
}

/** After a run: the devices seen to for their own day, and those whose browser dropped the subscription. One call. */
export async function settlePushDevices(d1: D1Database, done: Array<{ endpoint: string; day: string }>, gone: string[]): Promise<void> {
  if (!done.length && !gone.length) return;
  await d1.batch([
    d1
      .prepare(
        `UPDATE push_devices SET checked_on = (SELECT json_extract(value, '$.day') FROM json_each(?1) WHERE json_extract(value, '$.endpoint') = push_devices.endpoint)
         WHERE endpoint IN (SELECT json_extract(value, '$.endpoint') FROM json_each(?1))`,
      )
      .bind(JSON.stringify(done)),
    d1.prepare('DELETE FROM push_devices WHERE endpoint IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(gone)),
  ]);
}

/** Two days before, on the day, the day after, then weekly: often enough to act on, never every morning. */
const REMIND = '(days IN (2, 0, -1) OR (days < 0 AND days % 7 = 0))';

/**
 * What to remind of on `day`: loans out and things borrowed, from anyone or from a connected household, whose due date
 * falls on a reminding day. The household's, as the Loans and Borrowed pages are.
 */
export const dueStatement = (d1: D1Database, day: string) =>
  d1
    .prepare(
      `SELECT kind, title, name, due_on AS dueOn FROM (
         SELECT *, CAST(julianday(due_on) - julianday(?1) AS INTEGER) AS days FROM (
           SELECT 'loan' AS kind, i.title, l.borrower AS name, l.due_on FROM loans l JOIN items i ON i.id = l.item_id WHERE l.returned_on IS NULL
           UNION ALL
           SELECT 'borrow', i.title, b.lender, b.due_on FROM borrows b JOIN items i ON i.id = b.item_id WHERE b.returned_on IS NULL
           UNION ALL
           SELECT 'borrow', b.title, c.household_name, b.due_on FROM borrowed_items b JOIN connections c ON c.id = b.connection_id WHERE b.returned_on IS NULL
         ) WHERE due_on IS NOT NULL
       ) WHERE ${REMIND} ORDER BY due_on, title LIMIT 100`,
    )
    .bind(day);

export const dueOn = async (d1: D1Database, day: string): Promise<DueThing[]> => (await dueStatement(d1, day).all<DueThing>()).results;

/** The days on which something is due, of those asked about. One call. */
export async function daysWithDue(d1: D1Database, days: string[]): Promise<Set<string>> {
  if (!days.length) return new Set();
  const results = await d1.batch<DueThing>(days.map((day) => dueStatement(d1, day)));
  return new Set(days.filter((_, i) => results[i]!.results.length > 0));
}
