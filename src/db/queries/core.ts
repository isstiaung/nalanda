// The D1 handle and what every module shares — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { drizzle } from 'drizzle-orm/d1';
import { PLAYABLE_TYPES } from '../../lib/plays';

export const db = (d1: D1Database) => drizzle(d1);

// ---------- tags ----------

/**
 * Whether a batch failed on the NOT NULL constraint of `column` — the one way a statement in a batch can refuse the
 * whole of it: a guard that sets NULL where a value isn't allowed, so nothing in the batch lands (D1 rolls it back).
 * Anything else that failed is still an error.
 */
export const refusedBy = (err: unknown, column: string): boolean =>
  String(err instanceof Error ? err.message : err).includes(`NOT NULL constraint failed: ${column}`);

/**
 * D1 binds at most 100 parameters per statement, and an `IN (…)` over a long id list is a statement
 * with one parameter per id. Unchunked, the export's 500-id pages threw "too many SQL variables"
 * inside waitUntil and the download came back as a header row and nothing else.
 */
const MAX_IDS_PER_STATEMENT = 90;

export function chunked<T>(list: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += MAX_IDS_PER_STATEMENT) out.push(list.slice(i, i + MAX_IDS_PER_STATEMENT));
  return out;
}

// ---------- bulk edit (ARCH.md §16 #47) ----------

export const SELECTED = 'id IN (SELECT value FROM json_each(?1))';

// ---------- reads (ARCH.md §16 #41, #43) ----------

//
// `reads` is the source of truth for reading state, one row per time someone read an item. Every write to it carries
// refreshReadState() in the same batch (§16 #39), which recomputes the household's summary on `items` that shelves,
// filters, share views, connection views, the activity triggers and the export read. Readers are matched with `IS`,
// so reads with no reader (a member removed since) behave as one person, "nobody", rather than never matching.

/**
 * Who is changing a read, a page or a review (§16 #43): members change their own, admins anyone's. Checked inside the
 * statement that writes, so the check and the write can't come apart. `id` null only with `admin` — a caller that
 * has already decided.
 */
export type Actor = { id: number | null; admin: boolean };

/** `?admin = 1 OR <owner> = ?id`, for the two parameters an actor binds as. */
export const allowed = (owner: string, admin: string, id: string) => `(${admin} = 1 OR ${owner} = ${id})`;

export const actorBinds = (by: Actor) => [by.admin ? 1 : 0, by.id] as const;

// ---------- plays (ARCH.md §16 #54) ----------

/** The SQL list of the media types that take plays, for a statement that checks it itself. */
export const PLAYABLE_SQL = PLAYABLE_TYPES.map((t) => `'${t}'`).join(', ');
