// Reviews — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { reviewOrderSql, summarizeReviews, type PersonReview, type ReviewDraft } from '../../lib/reviews';
import type { NewItem } from '../schema';
import { type Actor, actorBinds, allowed } from './core';
import { rekeyMoved } from './accounts';
import type { FormReview } from './items';
import type { ReviewEntry } from './reads';
import { assertText, MAX_REVIEW } from '../../lib/limits';

// ---------- reviews (ARCH.md §16 #43) ----------

//
// `reviews` holds each member's rating and review of an item; items.rating and items.review are the household's
// summary of them — the average rating and the review written most recently — kept by refreshReviewState() in the
// same batch as every write, so share pages, connections, the activity triggers and the export read them as before.

/** Whitespace-insensitive text, as migration 0007's triggers compare reviews: a CRLF resubmitted isn't a new review. */
const normText = (x: string) => `trim(replace(coalesce(${x}, ''), char(13), ''), ' ' || char(9) || char(10))`;

/**
 * Brings items' rating and review in line with their reviews: the average of everyone's ratings, rounded to the 1–10
 * scale, and the review written most recently — the twin of summarizeReviews(). Writes only an item whose summary
 * actually changed, and stamps its updated_at then: connections see that time, and an average that didn't move is
 * no change to the book. The update fires migration 0021's trigger, which records "rated" or "reviewed" when the
 * summary moved — a second member's rating that changes the average is news, dated per §16 #40, and never inside an
 * import's marker. `ids` as refreshReadState's.
 */
export function refreshReviewState(d1: D1Database, ids: number[] | 'newest'): D1PreparedStatement {
  const source = ids === 'newest' ? '(SELECT max(id) AS id FROM items)' : '(SELECT value AS id FROM json_each(?1))';
  const stmt = d1.prepare(
    `UPDATE items SET rating = s.rating, review = s.review, updated_at = datetime('now')
     FROM (SELECT j.id,
             (SELECT CAST(round(avg(v.rating)) AS INTEGER) FROM reviews v WHERE v.item_id = j.id AND v.rating IS NOT NULL) AS rating,
             (SELECT v.review FROM reviews v WHERE v.item_id = j.id AND v.review IS NOT NULL ORDER BY ${reviewOrderSql('v')} LIMIT 1) AS review
           FROM ${source} j) AS s
     WHERE items.id = s.id AND (items.rating IS NOT s.rating OR items.review IS NOT s.review)`,
  );
  return ids === 'newest' ? stmt : stmt.bind(JSON.stringify(ids));
}

/**
 * Dates the household's "reviewed" and "rated" activity by when what they now show was given (§16 #40). When a
 * member's review or rating goes — deleted, or cleared from the edit form — the one the household shows next is
 * older, but migration 0021's trigger sees only that the item's review or rating changed, and dates its replacement
 * now: an old review would reach connections as news. This moves such an entry back to when the review now shown was
 * written (reviewed_at), or the latest remaining rating was given (rated_at — a text edit alone doesn't move it, so
 * an old rating whose review was later reworded isn't re-announced as new). Never forward, so an entry for something just written keeps its time, and
 * an import's, dated by its read, keeps that. The entry keeps its new id, so connections still learn their copy is out
 * of date. Rides in the batch of every write that can remove a review, after refreshReviewState().
 */
export function redateReviewActivity(d1: D1Database, ids: number[]): D1PreparedStatement {
  return d1
    .prepare(
      `UPDATE activity_log SET at = min(at, coalesce(CASE kind
         WHEN 'reviewed' THEN (SELECT max(v.reviewed_at) FROM reviews v WHERE v.item_id = activity_log.item_id AND v.review IS NOT NULL)
         ELSE (SELECT max(v.rated_at) FROM reviews v WHERE v.item_id = activity_log.item_id AND v.rating IS NOT NULL) END, at))
       WHERE item_id IN (SELECT value FROM json_each(?1)) AND kind IN ('reviewed', 'rated')`,
    )
    .bind(JSON.stringify(ids));
}

/** The item columns for reviews it is inserted with, so its insert trigger sees the rating and review it will have. */
export function withReviewState<T extends NewItem>(values: T, reviews: ReviewDraft[]): T {
  return { ...values, ...summarizeReviews(reviews) };
}

/** The review an item's own rating and review columns stand for — how a form, a libib or Goodreads row arrives. */
export function reviewsFromColumns(values: Pick<NewItem, 'rating' | 'review'>): ReviewDraft[] {
  const rating = values.rating ?? null;
  const review = values.review ?? null;
  return rating === null && review === null ? [] : [{ rating, review, reviewedAt: null, ratedAt: null }];
}

/**
 * Inserts reviews for an item — its id, or 'newest'. A review without a person of its own is `person`'s. One per
 * person: a second for the same person is dropped here (the unique index would refuse it), and a review with no
 * written time takes now.
 */
export function reviewInsertStatements(d1: D1Database, item: number | 'newest', reviews: PersonReview[], person: number | null): D1PreparedStatement[] {
  if (!reviews.length) return [];
  const seen = new Set<number>();
  const rows = [];
  for (const r of reviews) {
    const userId = r.userId === undefined ? person : r.userId;
    if (userId !== null) {
      if (seen.has(userId)) continue;
      seen.add(userId);
    }
    rows.push({ userId, rating: r.rating, review: r.review, reviewedAt: r.reviewedAt, ratedAt: r.ratedAt ?? null });
  }
  const itemRef = item === 'newest' ? '(SELECT max(id) FROM items)' : '?2';
  const stmt = d1.prepare(
    `INSERT INTO reviews (item_id, user_id, rating, review, reviewed_at, rated_at)
     SELECT ${itemRef}, json_extract(value, '$.userId'), json_extract(value, '$.rating'), json_extract(value, '$.review'),
       CASE WHEN json_extract(value, '$.review') IS NULL THEN NULL ELSE coalesce(json_extract(value, '$.reviewedAt'), datetime('now')) END,
       CASE WHEN json_extract(value, '$.rating') IS NULL THEN NULL ELSE coalesce(json_extract(value, '$.ratedAt'), datetime('now')) END
     FROM json_each(?1) ORDER BY key`,
  );
  const json = JSON.stringify(rows);
  return [item === 'newest' ? stmt.bind(json) : stmt.bind(json, item)];
}

/**
 * `person`'s rating and review of an item, written. `replace` (the edit form) makes them exactly what was sent —
 * both empty removes the review; `merge` (a Goodreads re-import) takes only what was sent, never blanking what is
 * there (§16 #14); `add` (a Calibre import, §16 #124) writes only for a person who has no review of the item at all. The text's written time moves only when the text really changed, so a rating changed alone, or a
 * form saved untouched, doesn't make an old review the household's latest. Update, then insert when there was none:
 * `IS` matches a person of null too, where ON CONFLICT never would.
 */
export function reviewWriteStatements(
  d1: D1Database,
  itemId: number,
  person: number | null,
  sent: FormReview,
  mode: 'replace' | 'merge' | 'add',
): D1PreparedStatement[] {
  const newRating = mode === 'merge' ? 'coalesce(?3, rating)' : '?3';
  const newReview = mode === 'merge' ? 'coalesce(?4, review)' : '?4';
  const differs =
    mode === 'merge'
      ? '((?3 IS NOT NULL AND rating IS NOT ?3) OR (?4 IS NOT NULL AND review IS NOT ?4))'
      : '(rating IS NOT ?3 OR review IS NOT ?4)';
  const binds = [itemId, person, sent.rating, sent.review] as const;
  const update = mode === 'add' ? [] : [
    d1
      .prepare(
        `UPDATE reviews SET rating = ${newRating}, review = ${newReview}, updated_at = datetime('now'),
           reviewed_at = CASE WHEN ${newReview} IS NULL THEN NULL
             WHEN review IS NOT NULL AND ${normText('review')} = ${normText(newReview)} THEN reviewed_at ELSE datetime('now') END,
           rated_at = CASE WHEN ${newRating} IS NULL THEN NULL WHEN rating IS ${newRating} THEN rated_at ELSE datetime('now') END
         WHERE item_id = ?1 AND user_id IS ?2 AND (?3 IS NOT NULL OR ?4 IS NOT NULL) AND ${differs}`,
      )
      .bind(...binds),
  ];
  return [
    ...update,
    d1
      .prepare(
        `INSERT INTO reviews (item_id, user_id, rating, review, reviewed_at, rated_at)
         SELECT ?1, ?2, ?3, ?4, CASE WHEN ?4 IS NULL THEN NULL ELSE datetime('now') END, CASE WHEN ?3 IS NULL THEN NULL ELSE datetime('now') END
         WHERE (?3 IS NOT NULL OR ?4 IS NOT NULL) AND EXISTS (SELECT 1 FROM items WHERE id = ?1)
           AND NOT EXISTS (SELECT 1 FROM reviews WHERE item_id = ?1 AND user_id IS ?2)`,
      )
      .bind(...binds),
    ...(mode === 'replace'
      ? [d1.prepare('DELETE FROM reviews WHERE item_id = ?1 AND user_id IS ?2 AND ?3 IS NULL AND ?4 IS NULL').bind(...binds)]
      : []),
  ];
}

/** One review of an item, or null — what a route checks the actor against before it says why a change was refused. */
export async function getReview(d1: D1Database, itemId: number, reviewId: number): Promise<ReviewEntry | null> {
  return d1
    .prepare(
      `SELECT id, user_id AS userId, rating, review, reviewed_at AS reviewedAt, updated_at AS updatedAt
       FROM reviews WHERE id = ?1 AND item_id = ?2`,
    )
    .bind(reviewId, itemId)
    .first<ReviewEntry>();
}

/**
 * Edits one review in place — from the book's page, by its writer or an admin. Both empty deletes it. The household's
 * summary is recomputed in the same batch. True when it changed.
 */
export async function updateReview(d1: D1Database, itemId: number, reviewId: number, sent: FormReview, by: Actor): Promise<boolean> {
  assertText('review', sent.review, MAX_REVIEW); // the last guard (§16 #123)
  const binds = [reviewId, itemId, sent.rating, sent.review, ...actorBinds(by)] as const;
  const results = await d1.batch([
    d1
      .prepare(
        `UPDATE reviews SET rating = ?3, review = ?4, updated_at = datetime('now'),
           reviewed_at = CASE WHEN ?4 IS NULL THEN NULL
             WHEN review IS NOT NULL AND ${normText('review')} = ${normText('?4')} THEN reviewed_at ELSE datetime('now') END,
           rated_at = CASE WHEN ?3 IS NULL THEN NULL WHEN rating IS ?3 THEN rated_at ELSE datetime('now') END
         WHERE id = ?1 AND item_id = ?2 AND ${allowed('user_id', '?5', '?6')}
           AND (?3 IS NOT NULL OR ?4 IS NOT NULL) AND (rating IS NOT ?3 OR review IS NOT ?4)`,
      )
      .bind(...binds),
    d1
      .prepare(`DELETE FROM reviews WHERE id = ?1 AND item_id = ?2 AND ${allowed('user_id', '?5', '?6')} AND ?3 IS NULL AND ?4 IS NULL`)
      .bind(...binds),
    refreshReviewState(d1, [itemId]),
    redateReviewActivity(d1, [itemId]),
  ]);
  return (results[0]?.meta.changes ?? 0) + (results[1]?.meta.changes ?? 0) > 0;
}

/** Deletes one review, by its writer or an admin, and recomputes the household's summary with it. True when it went. */
export async function deleteReview(d1: D1Database, itemId: number, reviewId: number, by: Actor): Promise<boolean> {
  const [deleted] = await d1.batch([
    d1.prepare(`DELETE FROM reviews WHERE id = ?1 AND item_id = ?2 AND ${allowed('user_id', '?3', '?4')}`).bind(reviewId, itemId, ...actorBinds(by)),
    refreshReviewState(d1, [itemId]),
    redateReviewActivity(d1, [itemId]),
  ]);
  return (deleted?.meta.changes ?? 0) > 0;
}

/**
 * Moves a review to another member, as moveRead does a read. Refused for anyone but an admin, for a member who
 * doesn't exist, and for one who already has a review of this item — one each, so the two would have to become one,
 * which is a person's call: they delete one first. True when it moved.
 */
export async function moveReview(d1: D1Database, itemId: number, reviewId: number, to: number, by: Actor): Promise<boolean> {
  const [moved] = await d1.batch([
    d1
      .prepare(
        `UPDATE reviews SET user_id = ?3
         WHERE id = ?1 AND item_id = ?2 AND ?4 = 1 AND user_id IS NOT ?3
           AND EXISTS (SELECT 1 FROM users WHERE id = ?3)
           AND NOT EXISTS (SELECT 1 FROM reviews o WHERE o.item_id = ?2 AND o.user_id = ?3)`,
      )
      .bind(reviewId, itemId, to, by.admin ? 1 : 0),
    ...rekeyMoved(d1, { reviewId }), // as moveRead's
    refreshReviewState(d1, [itemId]),
  ]);
  return (moved?.meta.changes ?? 0) > 0;
}

/** Reviews for every item whose id lies in [fromId, toId], oldest first, with each writer's username — as readsForIdRange. */
/** reviewsForIdRange's statement, shared with exportCellsForIdRange. */
export const reviewsRangeSql = (scoped: string) =>
  `SELECT v.item_id AS itemId, u.username AS by, v.rating, v.review, v.reviewed_at AS reviewedAt, v.rated_at AS ratedAt
   FROM reviews v LEFT JOIN users u ON u.id = v.user_id
   WHERE v.item_id BETWEEN ?1 AND ?2 ${scoped}
   ORDER BY v.item_id, v.id`;

export async function reviewsForIdRange(
  d1: D1Database,
  fromId: number,
  toId: number,
  libraryId?: number,
): Promise<Map<number, Array<ReviewDraft & { by: string | null }>>> {
  const stmt = d1.prepare(reviewsRangeSql(libraryId ? 'AND v.item_id IN (SELECT id FROM items WHERE library_id = ?3)' : ''));
  const rows = (
    await (libraryId ? stmt.bind(fromId, toId, libraryId) : stmt.bind(fromId, toId)).all<ReviewDraft & { itemId: number; by: string | null }>()
  ).results;
  const result = new Map<number, Array<ReviewDraft & { by: string | null }>>();
  for (const { itemId, ...review } of rows) {
    const list = result.get(itemId) ?? [];
    list.push(review);
    result.set(itemId, list);
  }
  return result;
}
