// Users, links, sessions, pairing, recovery, names, API tokens and login throttling — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { and, asc, count, eq, gt, sql } from 'drizzle-orm';
import { newSessionKey } from '../../lib/auth';
import { DEFAULT_LANGUAGE, isLanguageCode } from '../../lib/language';
import { displayFaceOf, type DisplayFace } from '../../lib/fonts';
import { resolveLocale, type Overrides } from '../../i18n';
import { reviewOrderSql } from '../../lib/reviews';
import * as s from '../schema';
import type { Item, User } from '../schema';
import { db, refusedBy } from './core';
import { displayFontFor, overridesOf, shippedLocales, SITE_DEFAULTS } from './settings';
import { viewsWithoutReader } from './libraries';
import { type ItemFilters, itemFilterWhere, type ReaderFilter, type StaleFilter } from './items';

// ---------- users ----------

export async function countUsers(d1: D1Database): Promise<number> {
  const [row] = await db(d1).select({ n: count() }).from(s.users);
  return row?.n ?? 0;
}

export async function getUserByUsername(d1: D1Database, username: string): Promise<User | null> {
  const [u] = await db(d1).select().from(s.users).where(eq(s.users.username, username));
  return u ?? null;
}

export async function getUserById(d1: D1Database, id: number): Promise<User | null> {
  const [u] = await db(d1).select().from(s.users).where(eq(s.users.id, id));
  return u ?? null;
}

export async function createUser(
  d1: D1Database,
  values: { username: string; passwordHash: string; role: 'admin' | 'member'; mustChangePassword: boolean },
): Promise<User> {
  // a key of its own, in the insert (§16 #56): its id may have been someone's before
  const [u] = await db(d1).insert(s.users).values({ ...values, sessionKey: newSessionKey() }).returning();
  if (!u) throw new Error('failed to create user');
  return u;
}

// ---------- one-time links to an account (ARCH.md §16 #97) ----------

/** A member's link, as Members shows it: whose, which kind, until when — and whether that has passed. */
export type PendingLink = { userId: number; purpose: 'invite' | 'reset'; expiresAt: string; expired: boolean };

/** The link a secret names, if it is still good: for the account it was made for (its id and key, #56), before it expires. */
const LIVE_LINK = `SELECT l.user_id FROM account_links l JOIN users u ON u.id = l.user_id AND u.session_key = l.session_key
  WHERE l.token_hash = ?1 AND l.expires_at > datetime('now')`;

/**
 * A new member and the invite that lets them in (§16 #97), in one batch (§16 #39): the account with a password nobody
 * knows, and a link good for `days` — so no password is ever shown to the admin, and an account is never left without
 * its way in. False, with nothing written, when the username is taken.
 */
export async function createInvitedUser(
  d1: D1Database,
  values: { username: string; role: 'admin' | 'member'; passwordHash: string },
  tokenHash: string,
  days: number,
): Promise<boolean> {
  const user = db(d1)
    .insert(s.users)
    .values({ ...values, mustChangePassword: false, sessionKey: newSessionKey() })
    .toSQL();
  try {
    await d1.batch([
      d1.prepare(user.sql).bind(...user.params),
      d1
        .prepare(
          `INSERT INTO account_links (user_id, session_key, purpose, token_hash, expires_at)
           SELECT id, session_key, 'invite', ?2, datetime('now', ?3) FROM users WHERE username = ?1`,
        )
        .bind(values.username, tokenHash, `+${days} days`),
    ]);
    return true;
  } catch (err) {
    if (String(err instanceof Error ? err.message : err).includes('UNIQUE constraint failed: users.username')) return false;
    throw err;
  }
}

/**
 * An admin's reset (§16 #97): the member's password stops working at once — replaced by one nobody knows — every
 * session and API token of theirs goes (#70, #88), and a new link lets them choose another. All one batch. The link is
 * an invite again for an account that never used its invite (it still has no password of its own) — its invite row
 * stays, expired or not, until it is used, replaced or the member removed — and a reset otherwise; any older link of
 * theirs is replaced. The new link's kind, or null when there is no such member.
 */
export async function resetWithLink(
  d1: D1Database,
  id: number,
  passwordHash: string,
  tokenHash: string,
  days: number,
): Promise<'invite' | 'reset' | null> {
  const [, , , , made] = await d1.batch([
    d1.prepare('UPDATE users SET password_hash = ?2, must_change_password = 0, session_generation = session_generation + 1 WHERE id = ?1').bind(id, passwordHash),
    d1.prepare('DELETE FROM api_tokens WHERE user_id = ?1').bind(id),
    endSessions(d1, id),
    // the kind is read before anything of theirs is deleted: an invite stays an invite, even one past its week
    d1.prepare(`DELETE FROM account_links WHERE user_id = ?1 AND purpose = 'reset'`).bind(id),
    d1
      .prepare(
        `INSERT INTO account_links (user_id, session_key, purpose, token_hash, expires_at)
         SELECT id, session_key, CASE WHEN EXISTS (SELECT 1 FROM account_links WHERE user_id = ?1) THEN 'invite' ELSE 'reset' END, ?2, datetime('now', ?3)
         FROM users WHERE id = ?1 RETURNING purpose`,
      )
      .bind(id, tokenHash, `+${days} days`),
    d1.prepare('DELETE FROM account_links WHERE user_id = ?1 AND token_hash <> ?2').bind(id, tokenHash),
    // and an admin's recovery code (§16 #100): whoever knew the old password could have made it, and it would outlive this
    d1.prepare('DELETE FROM recovery_codes WHERE user_id = ?1').bind(id),
  ]);
  const row = (made?.results ?? [])[0] as { purpose: 'invite' | 'reset' } | undefined;
  return row?.purpose ?? null;
}

/** Whose a link is, while it is good: the account's id and username, and what the link is for. Null otherwise. */
export async function accountLinkFor(d1: D1Database, tokenHash: string): Promise<{ id: number; username: string; purpose: 'invite' | 'reset' } | null> {
  return (
    (await d1
      .prepare(
        `SELECT u.id, u.username, l.purpose FROM account_links l JOIN users u ON u.id = l.user_id AND u.session_key = l.session_key
         WHERE l.token_hash = ?1 AND l.expires_at > datetime('now')`,
      )
      .bind(tokenHash)
      .first<{ id: number; username: string; purpose: 'invite' | 'reset' }>()) ?? null
  );
}

/**
 * A link used (§16 #97): its account takes the password chosen, every other session and token of theirs goes, and
 * every link of theirs with it — so it works once — in one batch, each statement finding the account through the link
 * itself. Of two uses racing, the second finds no link and changes nothing. The account to sign in, or null.
 */
export async function useAccountLink(
  d1: D1Database,
  tokenHash: string,
  passwordHash: string,
  ns?: NewSession,
): Promise<{ id: number; sessionKey: string; sessionGeneration: number } | null> {
  const [moved] = await d1.batch([
    d1
      .prepare(
        `UPDATE users SET password_hash = ?2, must_change_password = 0, session_generation = session_generation + 1
         WHERE id = (${LIVE_LINK}) RETURNING id, session_key AS sessionKey, session_generation AS sessionGeneration`,
      )
      .bind(tokenHash, passwordHash),
    d1.prepare(`DELETE FROM api_tokens WHERE user_id = (${LIVE_LINK})`).bind(tokenHash),
    d1.prepare(`DELETE FROM sessions WHERE user_id = (${LIVE_LINK})`).bind(tokenHash), // every device, as a new password ends (§16 #98)
    // this device signs in by the same write, found through the link before the link goes (§16 #39)
    ...(ns ? startSession(d1, ns, LIVE_LINK, [tokenHash]) : []),
    // a recovery code made under the old password goes with it (§16 #100) — `npm run reset-admin`'s link included
    d1.prepare(`DELETE FROM recovery_codes WHERE user_id = (${LIVE_LINK})`).bind(tokenHash),
    d1.prepare(`DELETE FROM account_links WHERE user_id = (${LIVE_LINK})`).bind(tokenHash),
  ]);
  return ((moved?.results ?? [])[0] as { id: number; sessionKey: string; sessionGeneration: number } | undefined) ?? null;
}

/**
 * First-run setup: the admin and the household's starter shelves, in one batch (ARCH.md §16 #39) — or nothing, once
 * anyone exists. Every statement carries the same guard, no user yet, decided inside it; the shelves come first, so
 * nothing in the batch touches users before the admin's insert. The batch is one transaction, so every statement sees
 * the same answer: two setups racing make one admin and one set of shelves. The admin's id and session key (§16 #56,
 * set in the same insert), or null when setup was already done.
 */
export async function createFirstAdmin(
  d1: D1Database,
  values: { username: string; passwordHash: string; recoveryHash?: string },
  shelves: readonly string[],
  ns?: NewSession,
): Promise<{ id: number; sessionKey: string } | null> {
  const noUserYet = 'WHERE NOT EXISTS (SELECT 1 FROM users)';
  const results = await d1.batch([
    ...shelves.map((name) => d1.prepare(`INSERT INTO libraries (name) SELECT ?1 ${noUserYet}`).bind(name)),
    d1
      .prepare(
        `INSERT INTO users (username, password_hash, role, must_change_password, session_key)
         SELECT ?1, ?2, 'admin', 0, ?3 ${noUserYet} RETURNING id, session_key AS sessionKey`,
      )
      .bind(values.username, values.passwordHash, newSessionKey()),
    // the admin's first session, by the same write (§16 #98, #39): found by the username and this request's own hash —
    // its salt is fresh — so a setup that lost the race starts no session on the winner's account
    ...(ns ? startSession(d1, ns, 'SELECT id FROM users WHERE username = ?1 AND password_hash = ?2', [values.username, values.passwordHash]) : []),
    // and their recovery code (§16 #100), found the same way: the one setup shows is the one that works
    ...(values.recoveryHash
      ? [
          d1
            .prepare(`INSERT INTO recovery_codes (user_id, session_key, code_hash) SELECT id, session_key, ?3 FROM users WHERE username = ?1 AND password_hash = ?2`)
            .bind(values.username, values.passwordHash, values.recoveryHash),
        ]
      : []),
  ]);
  const made = results[shelves.length]?.results[0] as { id: number; sessionKey: string } | undefined;
  return made ?? null;
}

/**
 * An account with no usable session key (§16 #56) — a row inserted by hand, or restored from a backup taken before
 * migration 0029, keeps the column's '' — gets a fresh one when its password signs in, so it can hold a session at
 * all. Only what isSessionKey() refuses is replaced (the same test, in SQL): of two logins racing, the second keeps the
 * first's. The account's id and key, or null if it's gone.
 */
export async function ensureSessionKey(
  d1: D1Database,
  id: number,
): Promise<{ id: number; sessionKey: string; sessionGeneration: number } | null> {
  const unusable = `length(session_key) NOT BETWEEN 22 AND 64 OR session_key GLOB '*[^A-Za-z0-9_-]*'`;
  const row = await d1
    .prepare(
      `UPDATE users SET session_key = CASE WHEN ${unusable} THEN ?2 ELSE session_key END
       WHERE id = ?1 RETURNING id, session_key AS sessionKey, session_generation AS sessionGeneration`,
    )
    .bind(id, newSessionKey())
    .first<{ id: number; sessionKey: string; sessionGeneration: number }>();
  return row ?? null;
}

export async function listUsers(d1: D1Database): Promise<User[]> {
  return db(d1).select().from(s.users).orderBy(asc(s.users.id));
}

/**
 * Sets a member's display name (§16 #45) — already normalized (normalizeDisplayName); null clears it. It shows only
 * where an admin has switched names on, and is never a login.
 */
export async function setDisplayName(d1: D1Database, id: number, displayName: string | null): Promise<void> {
  // their entries re-keyed first, only if the name really changes, then the name — one batch (§16 #39)
  await d1.batch([
    ...rekeyMemberActivity(d1, id, displayName),
    d1.prepare('UPDATE users SET display_name = ?2 WHERE id = ?1').bind(id, displayName),
  ]);
}

// ---------- the interface language (ARCH.md §16 #93) ----------

/**
 * The session's account with what its pages render in (§16 #93), in the one call the session middleware already
 * made for the row: the user, the household's default language, and the household's own translation for the locale
 * those two resolve to — resolved in SQL by the same rule as resolveLocale(), so the third statement names the row
 * before the first has been read. No translation for that locale, and the third statement is simply empty: reading
 * it costs no call of its own, ever.
 */
export async function sessionAccount(
  d1: D1Database,
  id: number,
  sid?: string,
): Promise<{ user: User | null; language: string; translation: Overrides | null; font: DisplayFace | null; device: LiveSession | null }> {
  const dbi = db(d1);
  const resolved = sql`(SELECT CASE WHEN u.locale IN (${shippedLocales()}) THEN u.locale WHEN st.language IN (${shippedLocales()}) THEN st.language ELSE ${'en'} END
    FROM users u LEFT JOIN site_settings st ON st.id = 1 WHERE u.id = ${id})`;
  const [users, settings, rows, fonts, ...rest] = await dbi.batch([
    dbi.select().from(s.users).where(eq(s.users.id, id)),
    dbi.select({ language: s.siteSettings.language }).from(s.siteSettings).where(eq(s.siteSettings.id, 1)),
    dbi.select({ locale: s.translations.locale, strings: s.translations.strings }).from(s.translations).where(eq(s.translations.locale, resolved)),
    // the household's display font for that locale (§16 #96), in the same call: none, and this is simply empty
    displayFontFor(dbi, resolved),
    // the device session the cookie names (§16 #98), if it is still within its sliding 30 days — and its last use
    // moved on, at most once a day, so it slides; an ordinary request writes nothing. A cookie from before names none.
    ...(sid ? sessionStatements(dbi, id, sid) : []),
  ]);
  const [found, touched] = sid ? (rest as unknown as [Array<{ sessionKey: string; generation: number }>, Array<{ id: string }>]) : [[], []];
  const language = settings[0]?.language;
  const user = users[0] ?? null;
  const translation = overridesOf(rows[0]);
  // the row is for the locale SQL resolved; the page resolves again in code, and a disagreement — none is possible
  // while the two rules match — leaves the translation (and the font) out rather than showing one for another language
  const expected = resolveLocale(user, { language: isLanguageCode(language) ? language : DEFAULT_LANGUAGE });
  return {
    user,
    language: isLanguageCode(language) ? language : DEFAULT_LANGUAGE,
    translation: rows[0]?.locale === expected ? translation : null,
    font: fonts[0]?.locale === expected ? displayFaceOf(fonts[0]) : null,
    device: found[0] ? { sessionKey: found[0].sessionKey, generation: found[0].generation, touched: touched.length > 0 } : null,
  };
}

// ---------- device sessions (ARCH.md §16 #98) ----------

/** How long a device session lives from its last use, and how often that use is written down. */
export const SESSION_DAYS = 30;

const LIVE = sql`datetime('now', ${`-${SESSION_DAYS} days`})`;

/** A device session as the middleware finds it: the key and generation it was made in, and whether this request slid it. */
export type LiveSession = { sessionKey: string; generation: number; touched: boolean };

/** A signed-in device, as Account lists it. */
export type DeviceRow = { id: string; device: string; createdAt: string; lastSeenAt: string };

/** The two statements every signed-in request with a device session adds to its batch: find it, and slide it daily. */
function sessionStatements(dbi: ReturnType<typeof db>, userId: number, sid: string) {
  return [
    dbi
      .select({ sessionKey: s.sessions.sessionKey, generation: s.sessions.generation })
      .from(s.sessions)
      .where(and(eq(s.sessions.id, sid), eq(s.sessions.userId, userId), sql`${s.sessions.lastSeenAt} > ${LIVE}`)),
    dbi
      .update(s.sessions)
      .set({ lastSeenAt: sql`datetime('now')` })
      .where(and(eq(s.sessions.id, sid), eq(s.sessions.userId, userId), sql`${s.sessions.lastSeenAt} <= datetime('now', '-1 day')`, sql`${s.sessions.lastSeenAt} > ${LIVE}`))
      .returning({ id: s.sessions.id }),
  ] as const;
}

/** The most devices an account keeps signed in: past it, the one used least recently signs out as a new one signs in. */
export const MAX_SESSIONS = 20;

/** A device session about to start (§16 #98): its id, its name, and the session this browser held until now, if any. */
export type NewSession = { sid: string; device: string; replaces?: string | null };

/**
 * The statements that start a device session for the account `userIdSql` finds (its parameters `binds`, ?1 on), placed
 * at the end of whatever batch makes the account or moves it on — so the device that asked is signed in by the same
 * write, never by a later one that could fail (§16 #39). The session this browser held before ends; the account's rows
 * that can no longer sign in (past 30 days, another key or generation) go, and the least recently used past
 * MAX_SESSIONS; then the new row takes the account's key and generation as the batch leaves them.
 */
function startSession(d1: D1Database, ns: NewSession, userIdSql: string, binds: unknown[]): D1PreparedStatement[] {
  const n = binds.length;
  const who = `(${userIdSql})`;
  return [
    // the session this browser held is left to the last statement, and kept out of the count: it is on its way out
    d1
      .prepare(
        `DELETE FROM sessions WHERE user_id = ${who} AND id <> ?${n + 2} AND (
           last_seen_at <= datetime('now', ?${n + 1})
           OR generation <> (SELECT session_generation FROM users WHERE id = ${who})
           OR session_key <> (SELECT session_key FROM users WHERE id = ${who})
           OR id NOT IN (SELECT id FROM sessions WHERE user_id = ${who} AND id <> ?${n + 2} ORDER BY last_seen_at DESC, created_at DESC LIMIT ${MAX_SESSIONS - 1}))`,
      )
      .bind(...binds, `-${SESSION_DAYS} days`, ns.replaces ?? ''),
    d1
      .prepare(`INSERT INTO sessions (id, user_id, session_key, generation, device) SELECT ?${n + 1}, id, session_key, session_generation, ?${n + 2} FROM users WHERE id = ${who}`)
      .bind(...binds, ns.sid, ns.device),
    // the session this browser held before ends — only once the new one is in: a wrong code, or a claim that finds
    // nothing, leaves whoever was signed in here signed in
    ...(ns.replaces
      ? [
          // reminders follow the same person on the same browser (§16 #130), and never whoever signs in after them
          d1.prepare('UPDATE push_devices SET session_id = ?2 WHERE session_id = ?1 AND user_id = (SELECT user_id FROM sessions WHERE id = ?2)').bind(ns.replaces, ns.sid),
          d1.prepare('DELETE FROM sessions WHERE id = ?1 AND EXISTS (SELECT 1 FROM sessions WHERE id = ?2)').bind(ns.replaces, ns.sid),
        ]
      : []),
  ];
}

/** A sign-in on a device (§16 #98): its session, in one batch with the tidying startSession() does. */
export async function createSession(d1: D1Database, account: { id: number }, ns: NewSession): Promise<void> {
  await d1.batch(startSession(d1, ns, '?1', [account.id]));
}

// ---------- an admin's recovery code (ARCH.md §16 #100) ----------

/** The account a recovery code opens: the username typed, the code's hash, and still the key the code was made under. */
const RECOVERY_USER = `SELECT u.id FROM users u JOIN recovery_codes r ON r.user_id = u.id AND r.session_key = u.session_key
  WHERE u.username = ?1 AND r.code_hash = ?2`;

/** What a page knows of the code it showed: the start of its hash — nothing that opens anything — or '' for none. */
export const recoveryTag = (codeHash: string): string => codeHash.slice(0, 16);

/**
 * Makes an account's recovery code, or a new one in place of the one the page showed (`was`, its recoveryTag(), or ''
 * for none): the old one stops working. Conditional on that, so of two clicks racing, one makes a code and the other
 * makes nothing — never a code on screen that a later write already replaced. False when nothing was made.
 */
export async function setRecoveryCode(d1: D1Database, userId: number, codeHash: string, was: string): Promise<boolean> {
  const res = await (was
    ? d1
        .prepare(
          `UPDATE recovery_codes SET code_hash = ?2, session_key = (SELECT session_key FROM users WHERE id = ?1), created_at = datetime('now'),
             used_hash = NULL, used_at = NULL
           WHERE user_id = ?1 AND substr(code_hash, 1, 16) = ?3`,
        )
        .bind(userId, codeHash, was)
    : d1
        .prepare(
          // none shown: made only if there is none — or only one bound to another key, which opens nothing
          `INSERT INTO recovery_codes (user_id, session_key, code_hash) SELECT id, session_key, ?2 FROM users WHERE id = ?1
           ON CONFLICT(user_id) DO UPDATE SET session_key = excluded.session_key, code_hash = excluded.code_hash,
             created_at = datetime('now'), used_hash = NULL, used_at = NULL
           WHERE recovery_codes.session_key <> excluded.session_key`,
        )
        .bind(userId, codeHash)
  ).run();
  return res.meta.changes > 0;
}

/** How long a used code is still recognised as just used. */
const RECOVERY_JUST_USED = '-10 minutes';

/**
 * What a username and recovery code are, looked up before anything is hashed, as a one-time link is (§16 #97): `live`,
 * `used` (it was, minutes ago: a double-click or a reload of the page that used it), or null — wrong, or nobody's.
 */
export async function recoveryCodeState(d1: D1Database, username: string, codeHash: string): Promise<'live' | 'used' | null> {
  const row = await d1
    .prepare(
      `SELECT r.code_hash = ?2 AS live FROM users u JOIN recovery_codes r ON r.user_id = u.id AND r.session_key = u.session_key
       WHERE u.username = ?1 AND (r.code_hash = ?2 OR (r.used_hash = ?2 AND r.used_at > datetime('now', ?3)))`,
    )
    .bind(username, codeHash, RECOVERY_JUST_USED)
    .first<{ live: number }>();
  return row ? (row.live ? 'live' : 'used') : null;
}

/**
 * Signs an admin back in with their recovery code (§16 #100), in one batch whose statements each find the account
 * through the code: the new password, the generation moved on (every device signs out, #70), their API tokens and
 * links deleted, this device's session (#98), the try taken back (no failure) — and, last, the code replaced by a new
 * one, so it is used once and the admin is never left without one. Of two uses racing, one sets the password and the
 * other finds nothing.
 */
export async function recoverWithCode(
  d1: D1Database,
  input: { username: string; codeHash: string; passwordHash: string; nextCodeHash: string },
  ns: NewSession,
  attempt: LoginAttempt,
): Promise<{ id: number; sessionKey: string; sessionGeneration: number } | null> {
  const { username, codeHash } = input;
  const [moved] = await d1.batch([
    d1
      .prepare(
        `UPDATE users SET password_hash = ?3, must_change_password = 0, session_generation = session_generation + 1
         WHERE id = (${RECOVERY_USER}) RETURNING id, session_key AS sessionKey, session_generation AS sessionGeneration`,
      )
      .bind(username, codeHash, input.passwordHash),
    d1.prepare(`DELETE FROM api_tokens WHERE user_id = (${RECOVERY_USER})`).bind(username, codeHash),
    d1.prepare(`DELETE FROM account_links WHERE user_id = (${RECOVERY_USER})`).bind(username, codeHash),
    d1.prepare(`DELETE FROM sessions WHERE user_id = (${RECOVERY_USER})`).bind(username, codeHash),
    ...startSession(d1, ns, RECOVERY_USER, [username, codeHash]),
    d1.prepare(LOGIN_THROTTLE_SQL.takeBack).bind(attempt.rowid, ns.sid),
    d1
      .prepare(
        `UPDATE recovery_codes SET used_hash = code_hash, used_at = datetime('now'), code_hash = ?3, created_at = datetime('now')
         WHERE user_id = (${RECOVERY_USER})`,
      )
      .bind(username, codeHash, input.nextCodeHash),
  ]);
  return ((moved?.results ?? [])[0] as { id: number; sessionKey: string; sessionGeneration: number } | undefined) ?? null;
}

// ---------- signing in a device from another (ARCH.md §16 #99) ----------

/** The account a live code names: still in the key and generation it was made in, and within its minutes. */
const PAIR_CODE_USER = `SELECT p.user_id FROM device_pairings p JOIN users u ON u.id = p.user_id AND u.session_key = p.session_key AND u.session_generation = p.generation
  WHERE p.kind = 'code' AND p.code_hash = ?1 AND p.expires_at > datetime('now')`;

/** The account a phone approved for a new device's request: approved, still in that key and generation, within its minutes. */
const PAIR_SCAN_USER = `SELECT p.user_id FROM device_pairings p JOIN users u ON u.id = p.user_id AND u.session_key = p.session_key AND u.session_generation = p.generation
  WHERE p.kind = 'scan' AND p.poll_hash = ?1 AND p.approved_at IS NOT NULL AND p.expires_at > datetime('now')`;

/** Pairings past their minutes, anyone's: let go whenever one is made. */
const expiredPairings = (d1: D1Database) => d1.prepare(`DELETE FROM device_pairings WHERE expires_at <= datetime('now')`);

/** A code for another device to sign in with (§16 #99): the account's only one — a new one replaces it — for `minutes`. */
export async function createPairCode(d1: D1Database, user: { id: number; sessionKey: string; sessionGeneration: number }, codeHash: string, minutes: number): Promise<void> {
  await d1.batch([
    expiredPairings(d1),
    d1.prepare(`DELETE FROM device_pairings WHERE user_id = ?1 AND kind = 'code'`).bind(user.id),
    d1
      .prepare(`INSERT INTO device_pairings (kind, user_id, session_key, generation, code_hash, expires_at) VALUES ('code', ?1, ?2, ?3, ?4, datetime('now', ?5))`)
      .bind(user.id, user.sessionKey, user.sessionGeneration, codeHash, `+${minutes} minutes`),
  ]);
}

/**
 * A pairing used (§16 #99): the new device's session starts for the account it names, and the pairing goes, in one
 * batch — so it works once, and of two devices racing for it, one is signed in. The account to sign in, or null.
 */
async function usePairing(d1: D1Database, userSql: string, secretHash: string, column: 'code_hash' | 'poll_hash', ns: NewSession, attempt?: LoginAttempt) {
  const statements = [
    ...startSession(d1, ns, userSql, [secretHash]),
    d1.prepare(`DELETE FROM device_pairings WHERE ${column} = ?1`).bind(secretHash),
    // a code that worked was no failure (as a login takes its row back) — in the batch, so nothing after it can fail
    ...(attempt ? [d1.prepare(LOGIN_THROTTLE_SQL.takeBack).bind(attempt.rowid, ns.sid)] : []),
    d1.prepare('SELECT id, session_key AS sessionKey, session_generation AS sessionGeneration FROM users WHERE id = (SELECT user_id FROM sessions WHERE id = ?1)').bind(ns.sid),
  ];
  const results = await d1.batch(statements);
  const row = (results[statements.length - 1]?.results ?? [])[0] as { id: number; sessionKey: string; sessionGeneration: number } | undefined;
  return row ?? null;
}

/** A code entered on a new device (§16 #99): its session, or null for a code that is wrong, used or past its minutes. */
export const redeemPairCode = (d1: D1Database, codeHash: string, ns: NewSession, attempt: LoginAttempt) =>
  usePairing(d1, PAIR_CODE_USER, codeHash, 'code_hash', ns, attempt);

/** A new device asking to be signed in by a phone (§16 #99): its poll secret, the QR's secret and the digits, for `minutes`. */
export async function createPairScan(
  d1: D1Database,
  values: { pollHash: string; approveHash: string; matchDigits: string; device: string; place: string | null; country: string | null },
  minutes: number,
): Promise<void> {
  await d1.batch([
    expiredPairings(d1),
    d1
      .prepare(
        `INSERT INTO device_pairings (kind, poll_hash, approve_hash, match_digits, device, place, country, expires_at)
         VALUES ('scan', ?1, ?2, ?3, ?4, ?5, ?6, datetime('now', ?7))`,
      )
      .bind(values.pollHash, values.approveHash, values.matchDigits, values.device, values.place, values.country, `+${minutes} minutes`),
  ]);
}

/** What the phone is shown of a request it scanned (§16 #122): the asking device, roughly where it was, and how long ago it asked. */
export type PairScanAsking = { device: string; place: string | null; country: string | null; askedSeconds: number };

/** A request the phone scanned, while it waits: which device is asking — never its digits, which the phone must type. Null once approved, used or expired. */
export async function pairScanFor(d1: D1Database, approveHash: string): Promise<PairScanAsking | null> {
  return (
    (await d1
      .prepare(
        `SELECT device, place, country, CAST(strftime('%s', 'now') AS INTEGER) - CAST(strftime('%s', created_at) AS INTEGER) AS askedSeconds
         FROM device_pairings WHERE kind = 'scan' AND approve_hash = ?1 AND approved_at IS NULL AND expires_at > datetime('now')`,
      )
      .bind(approveHash)
      .first<PairScanAsking>()) ?? null
  );
}

/**
 * The phone's answer (§16 #99): the digits typed match, and the request now names this account — or they don't, or the
 * member declined, and the request is gone, so one wrong answer ends it and the new device starts again. One batch: the
 * delete finds nothing once the update has approved it. True only when approved.
 */
export async function answerPairScan(d1: D1Database, approveHash: string, user: { id: number; sessionKey: string; sessionGeneration: number }, typed: string | null): Promise<boolean> {
  const [approved] = await d1.batch([
    d1
      .prepare(
        `UPDATE device_pairings SET user_id = ?2, session_key = ?3, generation = ?4, approved_at = datetime('now')
         WHERE kind = 'scan' AND approve_hash = ?1 AND approved_at IS NULL AND expires_at > datetime('now') AND match_digits = ?5
         RETURNING id`,
      )
      .bind(approveHash, user.id, user.sessionKey, user.sessionGeneration, typed ?? ''),
    d1.prepare(`DELETE FROM device_pairings WHERE kind = 'scan' AND approve_hash = ?1 AND approved_at IS NULL`).bind(approveHash),
  ]);
  return (approved?.results ?? []).length > 0;
}

/** Where a new device's request stands, by its poll secret: waiting (with its digits), approved, or gone. */
export async function pairScanStatus(d1: D1Database, pollHash: string): Promise<{ state: 'waiting'; matchDigits: string } | { state: 'approved' } | { state: 'gone' }> {
  const row = await d1
    .prepare(`SELECT match_digits AS matchDigits, approved_at IS NOT NULL AS approved FROM device_pairings WHERE kind = 'scan' AND poll_hash = ?1 AND expires_at > datetime('now')`)
    .bind(pollHash)
    .first<{ matchDigits: string; approved: number }>();
  if (!row) return { state: 'gone' };
  return row.approved ? { state: 'approved' } : { state: 'waiting', matchDigits: row.matchDigits };
}

/** The new device claims what the phone approved (§16 #99): its session, or null. */
export const claimPairScan = (d1: D1Database, pollHash: string, ns: NewSession) => usePairing(d1, PAIR_SCAN_USER, pollHash, 'poll_hash', ns);

/** Signs one device out (§16 #98): the member's own session, by its id. False when there was none of theirs. */
export async function deleteSession(d1: D1Database, userId: number, sid: string): Promise<boolean> {
  const res = await d1.prepare('DELETE FROM sessions WHERE id = ?1 AND user_id = ?2').bind(sid, userId).run();
  return res.meta.changes > 0;
}

/** The statement that ends every device session of an account: in the batch of whatever moves its generation on. */
const endSessions = (d1: D1Database, userId: number) => d1.prepare('DELETE FROM sessions WHERE user_id = ?1').bind(userId);

// ---------- the household's display fonts (ARCH.md §16 #96) ----------

/**
 * The name a comment or a borrow request carries to a connection (§16 #45): the member's display name while names
 * are switched on for connections, else "A member". Never a username — those never leave the app.
 */
export async function outwardName(d1: D1Database, userId: number): Promise<string> {
  return outwardNameOf(await outwardNameStatement(d1, userId).first());
}

/** outwardName's query, for a caller's batch — the item page's (§16 #58); read its first row with outwardNameOf. */
export function outwardNameStatement(d1: D1Database, userId: number): D1PreparedStatement {
  return d1
    .prepare(
      `SELECT u.display_name AS name, coalesce((SELECT names_to_connections FROM site_settings WHERE id = 1), ?2) AS on_
       FROM users u WHERE u.id = ?1`,
    )
    .bind(userId, SITE_DEFAULTS.namesToConnections ? 1 : 0);
}

export function outwardNameOf(row: unknown): string {
  const r = row as { name: string | null; on_: number } | null | undefined;
  return r?.on_ && r.name ? r.name : 'A member';
}

/**
 * Everyone's rating and review of an item, each with its writer's display name — null for a member who has none, or
 * was removed — the household's latest review first. For share pages and connections with names switched on (§16
 * #45): never a username.
 */
export async function namedReviews(
  d1: D1Database,
  itemId: number,
): Promise<Array<{ by: string | null; rating: number | null; review: string | null }>> {
  const rows = await d1
    .prepare(
      `SELECT u.display_name AS by, v.rating, v.review FROM reviews v LEFT JOIN users u ON u.id = v.user_id
       WHERE v.item_id = ?1 ORDER BY ${reviewOrderSql('v')}`,
    )
    .bind(itemId)
    .all<{ by: string | null; rating: number | null; review: string | null }>();
  // a rating of 0 isn't one (as the household's triggers hold), and a review with neither isn't shown
  return rows.results
    .map((r) => ({ by: r.by || null, rating: r.rating && r.rating > 0 ? r.rating : null, review: r.review }))
    .filter((r) => r.rating !== null || r.review !== null);
}

/** Every member's id and name, and no more — what a page needs to say whose read or review something is (§16 #43). */
export async function listPeople(d1: D1Database): Promise<Array<{ id: number; username: string }>> {
  return db(d1).select({ id: s.users.id, username: s.users.username }).from(s.users).orderBy(asc(s.users.username), asc(s.users.id));
}

/** Every column of a member_activity row but its id: what re-keying copies, so an entry keeps all it said (§16 #49). */
export const MEMBER_ACTIVITY_COLUMNS = 'item_id, kind, at, read_id, review_id, progress_id, goal_id, goal_target, goal_count';

/**
 * A member's per-person feed entries (§16 #45) given new ids — the same entries, dated as before — so a connection
 * holding the old ones learns from the removal check that they're gone and pulls the new ones: a rename, or a member
 * removed (then unnamed), reaches what connections already hold, not only what they pull next. INSERT OR REPLACE re-keys a read's or a review's entries in place (their unique
 * index); a page's entries are copied, then the older copy goes. Their goal entries too (§16 #49): a goal is only ever
 * shared under a display name, so a name set, changed or cleared re-keys them — withdrawn, then pulled again or not.
 */
function rekeyMemberActivity(d1: D1Database, userId: number, newName?: string | null): D1PreparedStatement[] {
  // with a new name: only when it differs from the one stored — nothing to re-key for a form saved unchanged
  const guard = newName === undefined ? '1' : '(SELECT display_name FROM users WHERE id = ?1) IS NOT ?2';
  const theirs = `(read_id IN (SELECT id FROM reads WHERE reader_id = ?1)
    OR review_id IN (SELECT id FROM reviews WHERE user_id = ?1)
    OR progress_id IN (SELECT p.id FROM reading_progress p JOIN reads r ON r.id = p.read_id WHERE r.reader_id = ?1)
    OR goal_id IN (SELECT id FROM reading_goals WHERE user_id = ?1))`;
  return [
    d1
      .prepare(
        `INSERT OR REPLACE INTO member_activity (${MEMBER_ACTIVITY_COLUMNS})
         SELECT ${MEMBER_ACTIVITY_COLUMNS} FROM member_activity WHERE ${theirs} AND ${guard} ORDER BY id`,
      )
      .bind(...(newName === undefined ? [userId] : [userId, newName])),
    d1
      .prepare(
        `DELETE FROM member_activity WHERE kind = 'progress' AND ${theirs}
           AND EXISTS (SELECT 1 FROM member_activity n WHERE n.progress_id = member_activity.progress_id AND n.id > member_activity.id)`,
      )
      .bind(userId),
  ];
}

/**
 * One read's or one review's per-person entries (§16 #45) given new ids, dated as before, when an admin moves it to
 * another member: a connection holding them under the old name learns from the removal check that they're gone and
 * pulls them again under the new one. Only that read or review — the rest of both members' entries still say who did
 * them. Goes straight after the move's UPDATE in its batch: `changes()` is that statement's, so a move refused (or to
 * the member it already belongs to) re-keys nothing. A read's pages go with it: copied, then the older copy goes. A
 * goal milestone the read crossed stays as it is: it is the goal's member's news, and signed with their name (§16 #49).
 */
export function rekeyMoved(d1: D1Database, moved: { readId: number } | { reviewId: number }): D1PreparedStatement[] {
  if ('reviewId' in moved) {
    return [
      d1
        .prepare(
          `INSERT OR REPLACE INTO member_activity (${MEMBER_ACTIVITY_COLUMNS})
           SELECT ${MEMBER_ACTIVITY_COLUMNS} FROM member_activity WHERE review_id = ?1 AND goal_id IS NULL AND changes() > 0 ORDER BY id`,
        )
        .bind(moved.reviewId),
    ];
  }
  const its = `(read_id = ?1 OR progress_id IN (SELECT id FROM reading_progress WHERE read_id = ?1)) AND goal_id IS NULL`;
  return [
    d1
      .prepare(
        `INSERT OR REPLACE INTO member_activity (${MEMBER_ACTIVITY_COLUMNS})
         SELECT ${MEMBER_ACTIVITY_COLUMNS} FROM member_activity WHERE ${its} AND changes() > 0 ORDER BY id`,
      )
      .bind(moved.readId),
    d1
      .prepare(
        `DELETE FROM member_activity WHERE kind = 'progress' AND ${its}
           AND EXISTS (SELECT 1 FROM member_activity n WHERE n.progress_id = member_activity.progress_id AND n.id > member_activity.id)`,
      )
      .bind(moved.readId),
  ];
}

/**
 * Removes a member — by `by`, an admin — never the last admin: the batch's first statement re-sets the leaving row's
 * role to itself only while `by` is still an admin here other than them (so an admin remains); else to NULL, which
 * the column's NOT NULL refuses, and D1 rolls the whole batch back, so nothing of theirs is cleared either. Two
 * admins removing each other at once would otherwise leave nobody, and /setup open to the next visitor. Without
 * `by` — a call from outside the app — an admin still goes only while another remains. False when refused.
 */
export async function deleteUser(d1: D1Database, id: number, by?: number): Promise<boolean> {
  const remains =
    by === undefined
      ? `role <> 'admin' OR EXISTS (SELECT 1 FROM users u WHERE u.role = 'admin' AND u.id <> ?1)`
      : `EXISTS (SELECT 1 FROM users u WHERE u.id = ?2 AND u.role = 'admin' AND u.id <> ?1)`;
  const guard = d1.prepare(`UPDATE users SET role = CASE WHEN ${remains} THEN role ELSE NULL END WHERE id = ?1`).bind(...(by === undefined ? [id] : [id, by]));
  // Three references to users have no ON DELETE action (migrations 0000, 0012 and 0024, all applied — drizzle-kit
  // drops the clause on ALTER TABLE): items.added_by, reading_progress.added_by and reads.reader_id. Any of them
  // would stop a member being removed, so all are cleared in the same batch, and reviews.user_id too, which its
  // table would set null on its own. Their items, reads, pages and reviews stay, unattributed (§16 #43): the
  // household's summary on each item — status, read count, average rating — is everyone's, theirs included, so it
  // doesn't change.
  // the saved views naming them in "Read by" (§16 #81) lose that filter: ids are reused (#56), so a view saved as
  // "Read by ravi" must not list a newcomer's reads under the old name once ravi is gone
  const views = await viewsWithoutReader(d1, id);
  try {
    await d1.batch([
      guard,
      ...views,
      // first, while their reads still say whose: their named entries get new ids, so connections drop the named copies
      ...rekeyMemberActivity(d1, id),
      d1.prepare('UPDATE items SET added_by = NULL WHERE added_by = ?1').bind(id),
      d1.prepare('UPDATE reading_progress SET added_by = NULL WHERE added_by = ?1').bind(id),
      d1.prepare('UPDATE reads SET reader_id = NULL WHERE reader_id = ?1').bind(id),
      d1.prepare('UPDATE reviews SET user_id = NULL WHERE user_id = ?1').bind(id),
      d1.prepare('UPDATE quotes SET user_id = NULL WHERE user_id = ?1').bind(id), // their quotes stay, a former member's (§16 #77)
      // their plays are the household's and stay; only who logged them goes (its table would set null on its own too)
      d1.prepare('UPDATE plays SET logged_by = NULL WHERE logged_by = ?1').bind(id),
      // and where they sat down to one, the seat stays — unnamed, its win kept — so the game's count of players and
      // of wins doesn't change with the household (§16 #108); no name is copied anywhere
      d1.prepare('UPDATE play_players SET user_id = NULL, name = NULL WHERE user_id = ?1').bind(id),
      // Their want list goes with them, and every gift list published of it (§16 #53): a want is a wish for later, not
      // history, and nobody's wish is nothing to keep — a link to it must not outlive them. shares.want_user_id has no
      // ON DELETE action (drizzle-kit drops it on ALTER TABLE), so it is cleared here, before the user row; wants would
      // go with it by cascade, and are cleared here too, so the batch says everything that leaves with them.
      d1.prepare('DELETE FROM shares WHERE want_user_id = ?1').bind(id),
      d1.prepare('DELETE FROM wants WHERE user_id = ?1').bind(id),
      // their KOReader devices and what those reported (§16 #116): a device's password must sign nothing in for whoever
      // is given this id next, and a list of the files on someone's e-reader is nobody's to keep. Both would go by
      // cascade; said here, so the batch says everything that leaves with them.
      d1.prepare('DELETE FROM kosync_documents WHERE user_id = ?1').bind(id),
      d1.prepare('DELETE FROM kosync_devices WHERE user_id = ?1').bind(id),
      d1.prepare('DELETE FROM users WHERE id = ?1').bind(id),
    ]);
  } catch (err) {
    if (refusedBy(err, 'users.role')) return false;
    throw err;
  }
  return true;
}

/**
 * A new password, and the account's other sessions signed out with it (§16 #70): the generation moves on in the same
 * statement, so there is no moment with the new password and the old sessions both good. The device that changed its
 * own password re-issues its cookie from the row this returns; an admin's reset leaves the member to log in again.
 */
export async function setPassword(
  d1: D1Database,
  id: number,
  passwordHash: string,
  mustChangePassword: boolean,
  ns?: NewSession,
): Promise<{ id: number; sessionKey: string; sessionGeneration: number } | null> {
  // their API tokens go too (§16 #88), as with "Sign out other devices": the generation would refuse them anyway, and
  // a dead token must not sit in the list or count towards the cap — one batch, both or neither
  const [moved] = await d1.batch([
    d1
      .prepare(
        `UPDATE users SET password_hash = ?2, must_change_password = ?3, session_generation = session_generation + 1
         WHERE id = ?1 RETURNING id, session_key AS sessionKey, session_generation AS sessionGeneration`,
      )
      .bind(id, passwordHash, mustChangePassword ? 1 : 0),
    d1.prepare('DELETE FROM api_tokens WHERE user_id = ?1').bind(id),
    endSessions(d1, id), // their rows too (§16 #98): the generation already refuses them; this keeps Devices honest
    // and a recovery code (§16 #100): whoever knew the old password could have made one, and it would outlive the change
    d1.prepare('DELETE FROM recovery_codes WHERE user_id = ?1').bind(id),
    // and the device that asked signs in again, in the new generation, by the same write (§16 #39)
    ...(ns ? startSession(d1, ns, '?1', [id]) : []),
  ]);
  const row = moved?.results?.[0] as { id: number; sessionKey: string; sessionGeneration: number } | undefined;
  return row ?? null;
}

/**
 * Signs an account out everywhere but the device asking (§16 #70): its sessions' generation moves on, and the caller
 * re-issues this device's cookie from the row returned. An admin's remedy for a member's lost phone is a reset, which
 * does the same and hands out a temporary password besides.
 */
export async function signOutOtherDevices(
  d1: D1Database,
  id: number,
  ns?: NewSession,
): Promise<{ id: number; sessionKey: string; sessionGeneration: number } | null> {
  // their API tokens go with the other devices (§16 #88): the generation check would refuse them anyway, this keeps
  // the Account page's list honest — one batch, both or neither
  const [moved] = await d1.batch([
    d1
      .prepare(
        `UPDATE users SET session_generation = session_generation + 1
         WHERE id = ?1 RETURNING id, session_key AS sessionKey, session_generation AS sessionGeneration`,
      )
      .bind(id),
    d1.prepare('DELETE FROM api_tokens WHERE user_id = ?1').bind(id),
    endSessions(d1, id), // their rows too (§16 #98): the generation already refuses them; this keeps Devices honest
    // and the device that asked signs in again, in the new generation, by the same write (§16 #39)
    ...(ns ? startSession(d1, ns, '?1', [id]) : []),
  ]);
  const row = moved?.results?.[0] as { id: number; sessionKey: string; sessionGeneration: number } | undefined;
  return row ?? null;
}

// ---------- read-only API tokens (ARCH.md §16 #88) ----------

export const MAX_API_TOKENS = 10;

export const MAX_TOKEN_NAME = 60;

/** The API's page: items a request, by id, as the export pages (§16 #38). */
export const API_PAGE = 250;

/** Keeps a new token's hash for the account as it is now — its key and generation — at most MAX_API_TOKENS a member. The id, or null when the member has as many as allowed. */
export async function createApiToken(d1: D1Database, user: { id: number; sessionKey: string; sessionGeneration: number }, name: string, tokenHash: string): Promise<number | null> {
  const row = await d1
    .prepare(
      `INSERT INTO api_tokens (user_id, session_key, generation, name, token_hash)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT count(*) FROM api_tokens WHERE user_id = ?1) < ?6 RETURNING id`,
    )
    .bind(user.id, user.sessionKey, user.sessionGeneration, name, tokenHash, MAX_API_TOKENS)
    .first<{ id: number }>();
  return row?.id ?? null;
}

/** A member's tokens, oldest first. Every path that moves the account's generation on deletes them, so each listed one works. */
export async function listApiTokens(d1: D1Database, userId: number): Promise<Array<{ id: number; name: string; createdAt: string }>> {
  return (await d1.prepare('SELECT id, name, created_at AS createdAt FROM api_tokens WHERE user_id = ?1 ORDER BY id').bind(userId).all<{ id: number; name: string; createdAt: string }>()).results;
}

/**
 * What the Account page shows of the member beside their tokens (§16 #88): the display name, and every token, in one
 * call — the two statements as one batch, as getUserById was one. Columns are aliased to their names in code: a raw
 * row keeps SQL's names (display_name), which the page would read past.
 */
export async function userWithTokens(
  d1: D1Database,
  userId: number,
  more: D1PreparedStatement[] = [], // another panel's statements, in the same call: what they read comes back as `more`
): Promise<{
  displayName: string | null;
  locale: string | null;
  tokens: Array<{ id: number; name: string; createdAt: string }>;
  devices: DeviceRow[];
  recoveryMade: string | null;
  recoveryTag: string;
  more: D1Result[];
}> {
  const [u, t, sd, rc, ...rest] = await d1.batch([
    d1.prepare('SELECT display_name AS displayName, locale FROM users WHERE id = ?1').bind(userId),
    d1.prepare('SELECT id, name, created_at AS createdAt FROM api_tokens WHERE user_id = ?1 ORDER BY id').bind(userId),
    // the devices signed in (§16 #98), in the same call: only those still in the account's key and generation and
    // within their 30 days — the rest sign nobody in — most recently used first
    d1
      .prepare(
        `SELECT s.id, s.device, s.created_at AS createdAt, s.last_seen_at AS lastSeenAt FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.user_id = ?1 AND s.session_key = u.session_key AND s.generation = u.session_generation AND s.last_seen_at > datetime('now', ?2)
         ORDER BY s.last_seen_at DESC, s.created_at DESC LIMIT ${MAX_SESSIONS}`,
      )
      .bind(userId, `-${SESSION_DAYS} days`),
    // when the recovery code was made (§16 #100) — never the code, which is only a hash here
    d1
      .prepare(
        'SELECT r.created_at AS createdAt, substr(r.code_hash, 1, 16) AS tag FROM recovery_codes r JOIN users u ON u.id = r.user_id AND u.session_key = r.session_key WHERE r.user_id = ?1',
      )
      .bind(userId),
    ...more,
  ]);
  const row = (u?.results ?? [])[0] as { displayName: string | null; locale: string | null } | undefined;
  return {
    displayName: row?.displayName ?? null,
    locale: row?.locale ?? null, // the interface language chosen here (§16 #93), in the same call
    tokens: (t?.results ?? []) as Array<{ id: number; name: string; createdAt: string }>,
    devices: (sd?.results ?? []) as DeviceRow[],
    recoveryMade: ((rc?.results ?? [])[0] as { createdAt: string } | undefined)?.createdAt ?? null,
    recoveryTag: ((rc?.results ?? [])[0] as { tag: string } | undefined)?.tag ?? '',
    more: rest,
  };
}

/** Revokes one of the member's own tokens. */
export async function revokeApiToken(d1: D1Database, userId: number, id: number): Promise<boolean> {
  const res = await d1.prepare('DELETE FROM api_tokens WHERE id = ?1 AND user_id = ?2').bind(id, userId).run();
  return res.meta.changes > 0;
}

/**
 * The account a token signs in, or null: the token's hash, then the user row it names — still the same key and the
 * same generation, as a session must be (sessionMatches) — in one call.
 */
export type TokenUser = Pick<User, 'id' | 'username' | 'role' | 'mustChangePassword' | 'sessionKey' | 'sessionGeneration'>;

export async function apiTokenUser(d1: D1Database, tokenHash: string): Promise<TokenUser | null> {
  const row = await d1
    .prepare(
      `SELECT u.id, u.username, u.role, u.must_change_password AS mustChangePassword, u.session_key AS sessionKey,
              u.session_generation AS sessionGeneration
       FROM api_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?1 AND u.session_key = t.session_key AND u.session_generation = t.generation`,
    )
    .bind(tokenHash)
    .first<Omit<TokenUser, 'mustChangePassword'> & { mustChangePassword: number }>();
  return row ? { ...row, mustChangePassword: !!row.mustChangePassword } : null;
}

/**
 * The API's items (§16 #88): the shelf's filters — a token sees what its member sees, "Read by" and the decluttering
 * filters included — paged by id after `afterId`, API_PAGE + 1 rows so the caller knows whether a page follows.
 */
export async function apiItems(
  d1: D1Database,
  libraryId: number | null,
  f: ItemFilters,
  reader: ReaderFilter | undefined,
  stale: StaleFilter | undefined,
  afterId: number,
): Promise<Item[]> {
  return db(d1)
    .select()
    .from(s.items)
    .where(and(itemFilterWhere(libraryId, f, reader, stale), gt(s.items.id, afterId)))
    .orderBy(asc(s.items.id))
    .limit(API_PAGE + 1);
}

// ---------- login throttling (ARCH.md §8, §16 #121) ----------

/** Failed password checks an address, or an account, may make in `LOGIN_ATTEMPT_WINDOW_MINUTES` before it is refused. */
export const LOGIN_ATTEMPT_LIMIT = 10;

export const LOGIN_ATTEMPT_WINDOW_MINUTES = 10;

/**
 * Failed checks the whole instance may hold in one window, whatever addresses and names they came from, before every
 * new one is refused (§16 #121): three keys' full allowance. A household never has thirty failures in ten minutes;
 * someone with addresses and made-up names to spare has no other limit. It is what bounds the table — thirty rows a
 * window, 180 an hour — and so what a check reads, the PBKDF2s a window can cost, and the rows a day can write.
 */
export const LOGIN_ATTEMPT_CEILING = 30;

/** A recorded attempt, to take back when the password turns out right (`forgetLoginAttempt()`). */
export type LoginAttempt = { rowid: number };

/**
 * What passes the ceiling (never the address's ten or the account's): a check made by someone already signed in — the
 * current password, under Account — whose rows only a session's holder can add, ten an account; or a recovery code
 * that is right (its hash; §16 #100), whose row is taken back by the batch that uses it. Neither is something a
 * stranger filling the table can reach, so neither can be shut out by one.
 */
export type PastCeiling = { signedIn: true } | { recoveryHash: string };

/**
 * Every statement that touches `login_attempts`, as text — so a test can ask SQLite for the plan of each and hold that
 * none of them reads the table through (test/login-throttle-scale.spec.ts).
 */
export const LOGIN_THROTTLE_SQL = {
  record: `INSERT INTO login_attempts (ip, username)
         SELECT ?1, ?2
         FROM (SELECT count(*) FILTER (WHERE ip = ?1) AS by_ip, count(*) FILTER (WHERE username = ?2) AS by_name, count(*) AS in_all
               FROM login_attempts WHERE attempted_at > datetime('now', ?4)) w
         WHERE w.by_ip < ?3
           AND (?5 = 0 OR w.by_name < ?3)
           AND (w.in_all < ?6 OR ?7 = 1 OR EXISTS (
                 SELECT 1 FROM users u JOIN recovery_codes r ON r.user_id = u.id AND r.session_key = u.session_key
                 WHERE u.username = ?2 AND r.code_hash = ?8))
         RETURNING rowid`,
  prune: `DELETE FROM login_attempts WHERE attempted_at < datetime('now', '-1 hour')`,
  forget: 'DELETE FROM login_attempts WHERE rowid = ?1',
  /** In the batch that signs someone in: the try taken back only if that batch's session was made. */
  takeBack: 'DELETE FROM login_attempts WHERE rowid = ?1 AND EXISTS (SELECT 1 FROM sessions WHERE id = ?2)',
} as const;

/**
 * Records a password check *before* it is made — or refuses it. One statement inserts the row only while the address,
 * the account named and the instance as a whole are each under their limit, and returns nothing once any is over:
 * counting first, in the statement that counts, is what makes a burst of guesses in parallel stop at ten, where a
 * count followed by a check and a record let every one of them through. `username` is as typed, cut to a length — an
 * account's guesses from many addresses count together, and a household's shared address locks out only the accounts
 * guessed at. The hour-old rows are pruned in the same batch, so the table stays tiny without a cron. A right password
 * takes its row back with `forgetLoginAttempt()`: only failures count.
 *
 * The three counts are one read of the window's rows — a range of `idx_login_attempts_at`, which carries the address
 * and the name — and the prune is the range before it: nothing here reads the table, and since the ceiling keeps the
 * window to `LOGIN_ATTEMPT_CEILING` rows (and ten for each signed-in account, `PastCeiling`), a check reads the same
 * few rows however many addresses are trying (§16 #121).
 *
 * `username: null` counts by the address alone (a pairing code, §16 #99, names no account): the row's username is '',
 * which no account has, and nothing a login types can add to the address's count from anywhere else — the address
 * column is only ever the caller's own (`clientIp()`), never what someone typed.
 */
export async function recordLoginAttempt(d1: D1Database, ip: string, username: string | null, past?: PastCeiling): Promise<LoginAttempt | null> {
  const window = `-${LOGIN_ATTEMPT_WINDOW_MINUTES} minutes`;
  const signedIn = past && 'signedIn' in past ? 1 : 0;
  const recoveryHash = past && 'recoveryHash' in past ? past.recoveryHash : null;
  const [inserted] = await d1.batch([
    d1
      .prepare(LOGIN_THROTTLE_SQL.record)
      .bind(ip, (username ?? '').slice(0, 200), LOGIN_ATTEMPT_LIMIT, window, username === null ? 0 : 1, LOGIN_ATTEMPT_CEILING, signedIn, recoveryHash),
    d1.prepare(LOGIN_THROTTLE_SQL.prune),
  ]);
  const row = inserted?.results?.[0] as LoginAttempt | undefined;
  return row ?? null;
}

/** The password was right: the attempt recorded for it was no failure, and counts towards nobody's limit. */
export async function forgetLoginAttempt(d1: D1Database, attempt: LoginAttempt): Promise<void> {
  await d1.prepare(LOGIN_THROTTLE_SQL.forget).bind(attempt.rowid).run();
}
