// Passkeys (ARCH.md §16 #131) — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import type { Algorithm, NewPasskey } from '../../lib/webauthn';

export const MAX_PASSKEYS = 10;

export type PasskeyRow = { id: string; name: string; createdAt: string; usedAt: number };

/** Works only in the account's key and generation, as a session does (§16 #56, #70): a new password or "Sign out other devices" ends it. */
const LIVE = 'p.session_key = u.session_key AND p.generation = u.session_generation';

export const passkeysStatement = (d1: D1Database, userId: number) =>
  d1
    .prepare(`SELECT p.id, p.name, p.created_at AS createdAt, p.used_at AS usedAt FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.user_id = ?1 AND ${LIVE} ORDER BY p.created_at, p.id`)
    .bind(userId);

export const passkeysOf = async (d1: D1Database, userId: number): Promise<PasskeyRow[]> => (await passkeysStatement(d1, userId).all<PasskeyRow>()).results;

/** Adds one, the account's dead ones cleared in the same batch. False past MAX_PASSKEYS, or for an id already here. */
export async function addPasskey(d1: D1Database, userId: number, passkey: NewPasskey & { name: string }): Promise<boolean> {
  const [, added] = await d1.batch([
    d1.prepare(`DELETE FROM passkeys AS p WHERE p.user_id = ?1 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p.user_id AND ${LIVE})`).bind(userId),
    d1
      .prepare(
        `INSERT INTO passkeys (id, user_id, session_key, generation, public_key, algorithm, name)
         SELECT ?2, id, session_key, session_generation, ?3, ?4, ?5 FROM users
         WHERE id = ?1 AND (SELECT count(*) FROM passkeys WHERE user_id = ?1) < ${MAX_PASSKEYS}
         ON CONFLICT (id) DO NOTHING`,
      )
      .bind(userId, passkey.id, passkey.publicKey, passkey.algorithm, passkey.name),
  ]);
  return added!.meta.changes > 0;
}

export async function removePasskey(d1: D1Database, userId: number, id: string): Promise<void> {
  await d1.prepare('DELETE FROM passkeys WHERE id = ?1 AND user_id = ?2').bind(id, userId).run();
}

export type PasskeyAccount = { publicKey: string; algorithm: Algorithm; id: number; sessionKey: string; sessionGeneration: number };

/** The live passkey of this id, and the account it signs in. */
export const passkeyAccount = (d1: D1Database, id: string) =>
  d1
    .prepare(
      `SELECT p.public_key AS publicKey, p.algorithm, u.id, u.session_key AS sessionKey, u.session_generation AS sessionGeneration
       FROM passkeys p JOIN users u ON u.id = p.user_id WHERE p.id = ?1 AND ${LIVE}`,
    )
    .bind(id)
    .first<PasskeyAccount>();

/** Marks it used at its challenge's time. False if one as late was used already: an answer signs in once. */
export async function usePasskey(d1: D1Database, id: string, at: number): Promise<boolean> {
  return (await d1.prepare('UPDATE passkeys SET used_at = ?2 WHERE id = ?1 AND used_at < ?2').bind(id, at).run()).meta.changes > 0;
}
