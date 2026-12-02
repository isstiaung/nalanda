// Share links and their feeds — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import * as s from '../schema';
import type { Item, ItemStatus, MediaType, Share } from '../schema';
import { PLAYABLE_TYPES } from '../../lib/plays';
import { db } from './core';
import { type ItemFilters, itemFilterWhere } from './items';
import { assertText, MAX_SHARE_NAME, MAX_TAG } from '../../lib/limits';

// ---------- share views ----------

// One row per published view (ARCH.md §16 #18). libraries.share_token is legacy:
// migrated into this table by 0004, no longer read or written.

export type NewShare = {
  token: string;
  name: string;
  libraryId: number | null;
  mediaType?: MediaType | null;
  status?: ItemStatus | null;
  owned?: boolean | null;
  tag?: string | null;
  sort?: 'added' | 'title' | 'author' | 'rating' | 'completed';
  wantUserId?: number | null; // a gift list: this member's want list (§16 #53)
};

export async function createShare(d1: D1Database, values: NewShare): Promise<Share> {
  // the last guard (§16 #123): a link's name is the public page's title
  assertText('name', values.name, MAX_SHARE_NAME);
  assertText('tag', values.tag, MAX_TAG);
  const [row] = await db(d1).insert(s.shares).values(values).returning();
  if (!row) throw new Error('failed to create share');
  return row;
}

export async function getShareByToken(d1: D1Database, token: string): Promise<Share | null> {
  if (!token) return null;
  const [row] = await db(d1).select().from(s.shares).where(eq(s.shares.token, token));
  return row ?? null;
}

export async function listShares(d1: D1Database, libraryId?: number): Promise<Share[]> {
  return db(d1)
    .select()
    .from(s.shares)
    .where(libraryId === undefined ? undefined : eq(s.shares.libraryId, libraryId))
    .orderBy(asc(s.shares.id));
}

/** The links published from one tag's page. */
export async function listTagShares(d1: D1Database, tag: string): Promise<Share[]> {
  return db(d1).select().from(s.shares).where(eq(s.shares.tag, tag)).orderBy(asc(s.shares.id));
}

/** The gift lists published of one member's want list (§16 #53). */
export async function listWantShares(d1: D1Database, userId: number): Promise<Share[]> {
  return db(d1).select().from(s.shares).where(eq(s.shares.wantUserId, userId)).orderBy(asc(s.shares.id));
}

export async function rotateShare(d1: D1Database, id: number, token: string): Promise<void> {
  await db(d1).update(s.shares).set({ token }).where(eq(s.shares.id, id));
}

export async function deleteShare(d1: D1Database, id: number): Promise<void> {
  await db(d1).delete(s.shares).where(eq(s.shares.id, id));
}

// ---------- share feeds (ARCH.md §16 #86) ----------

/** A share link's feed: the newest items among those it exposes, each with when it was added — never a read's date. */
export async function feedItems(d1: D1Database, libraryId: number | null, f: ItemFilters, limit: number): Promise<Array<{ item: Item; at: string }>> {
  const rows = await db(d1).select().from(s.items).where(itemFilterWhere(libraryId, f)).orderBy(desc(s.items.addedAt), desc(s.items.id)).limit(limit);
  return rows.map((item) => ({ item, at: item.addedAt }));
}

/** A gift list's feed (§16 #53): the member's newest wants among the items the list exposes, each dated by the want. */
export async function wantFeedItems(d1: D1Database, userId: number, f: ItemFilters, limit: number): Promise<Array<{ item: Item; at: string }>> {
  const rows = await db(d1)
    .select({ item: s.items, at: s.wants.createdAt })
    .from(s.wants)
    .innerJoin(s.items, eq(s.items.id, s.wants.itemId))
    .where(and(eq(s.wants.userId, userId), itemFilterWhere(null, f)))
    .orderBy(desc(s.wants.createdAt), desc(s.items.id))
    .limit(limit);
  return rows.map((r) => ({ item: r.item, at: r.at }));
}

// ---------- a share link's ratings and reviews (ARCH.md §16 #113) ----------

/**
 * One member's rating, review or both of an item inside a share link, as its Ratings and reviews page and feeds carry
 * it: the item (for toPublicItem()), the rating, the text, the day it is dated by — and its writer's display name
 * only when the caller asked for names, which it does only while names are on for share pages. Never a username.
 */
export type ShareReview = { id: number; item: Item; by: string | null; rating: number | null; review: string | null; at: string };

/**
 * A page of a share link's reviews, newest first, and how many there are — one D1 call. A row of `reviews` is an
 * entry when it has a rating or words (a rating alone is one), and only for an item the link's own filters hold
 * (itemFilterWhere(), as its listing): a review removed, or an item that left the link, is gone at the next render.
 * What dates an entry: when its text was last written (`reviewed_at`), or for a rating alone when the rating was given
 * (`rated_at`) — the review's own times, never a read's; the route publishes the day and drops the time.
 * `names` false reads no name at all.
 */
export async function shareReviews(
  d1: D1Database,
  libraryId: number | null,
  f: ItemFilters,
  opts: { names: boolean; limit: number; offset?: number },
): Promise<{ reviews: ShareReview[]; total: number }> {
  const dbi = db(d1);
  const rated = sql`(${s.reviews.rating} IS NOT NULL AND ${s.reviews.rating} > 0)`;
  const worded = sql`(${s.reviews.review} IS NOT NULL AND trim(${s.reviews.review}) <> '')`;
  const where = and(itemFilterWhere(libraryId, f), sql`(${rated} OR ${worded})`);
  const at = sql<string>`coalesce(CASE WHEN ${worded} THEN ${s.reviews.reviewedAt} END, ${s.reviews.ratedAt}, ${s.reviews.createdAt})`;
  // Each review column under a name of its own: a batch's rows come back keyed by column name, and `id`, `rating` and
  // `review` are the item's columns too — unaliased, one would overwrite the other.
  const [rows, totals] = await dbi.batch([
    dbi
      .select({
        id: sql<number>`${s.reviews.id}`.as('rv_id'),
        item: s.items,
        by: (opts.names ? sql<string | null>`${s.users.displayName}` : sql<string | null>`NULL`).as('rv_by'),
        rating: sql<number | null>`${s.reviews.rating}`.as('rv_rating'),
        review: sql<string | null>`${s.reviews.review}`.as('rv_review'),
        at: sql<string>`${at}`.as('rv_at'),
      })
      .from(s.reviews)
      .innerJoin(s.items, eq(s.items.id, s.reviews.itemId))
      .leftJoin(s.users, eq(s.users.id, s.reviews.userId))
      .where(where)
      .orderBy(desc(at), desc(s.reviews.id))
      .limit(opts.limit)
      .offset(opts.offset ?? 0),
    dbi.select({ n: count() }).from(s.reviews).innerJoin(s.items, eq(s.items.id, s.reviews.itemId)).where(where),
  ]);
  return {
    reviews: rows.map((r) => ({
      id: r.id,
      item: r.item,
      by: r.by || null,
      rating: r.rating && r.rating > 0 ? r.rating : null,
      review: r.review && r.review.trim() ? r.review : null,
      at: r.at,
    })),
    total: totals[0]?.n ?? 0,
  };
}

// ---------- a share link's Reading now page (ARCH.md §16 #114) ----------

/** How many lines the page's two lists hold: every book a household has open fits the first; the second is "lately". */
export const SHARE_NOW_READING = 100;
export const SHARE_NOW_PLAYED = 12;

/**
 * What a share link's Reading now page shows. `reading`: a line a book — or, with names, a line a reader — with the
 * page that line may show (null unless progress was asked for). `played`: the link's games and records that have
 * been played, the most recently played first — the items alone, in that order: no date, no count, nobody.
 */
export type ShareNow = { reading: Array<{ item: Item; by: string | null; page: number | null }>; played: Item[] };

/**
 * The reading still going on among a share link's items, and what was played last, in one D1 call. "Going on" is what
 * the app's own Now page means (§16 #104): a read whose own status is in progress — one per person per item — never
 * `items.status`. Only books, only inside the link (itemFilterWhere(), as its listing) — owned or not, as the app's
 * page lists them (the owner's decision of 2026-12-02): the link's own filters decide what is inside it, and the route
 * shows no page for a book the household doesn't own, as that book's share page shows none (§16 #13). Nothing here
 * reads a start date or when a page was recorded, and the order is by title, so it says nothing of when anything began.
 * `names` false: one line a book, and neither a reader nor a reader's own page is read — `page` is then the item's
 * latest, the one its share page shows. `names` true: one line per open read, with its reader's display name (null
 * for a member without one) and that read's own latest page. `progress` false reads no page at all.
 * Played: playable items inside the link with any play, ordered by their latest play. The dates order the rows and
 * are not selected.
 */
export async function shareNow(d1: D1Database, libraryId: number | null, f: ItemFilters, opts: { names: boolean; progress: boolean }): Promise<ShareNow> {
  const dbi = db(d1);
  const inLink = itemFilterWhere(libraryId, f);
  const book = and(inLink, eq(s.items.mediaType, 'book'));
  const open = sql`${s.reads.status} = 'in_progress'`;
  const played = dbi
    .select()
    .from(s.items)
    .where(and(inLink, inArray(s.items.mediaType, [...PLAYABLE_TYPES]), sql`${s.items.id} IN (SELECT ${s.plays.itemId} FROM ${s.plays})`))
    .orderBy(
      sql`(SELECT max(${s.plays.playedOn}) FROM ${s.plays} WHERE ${s.plays.itemId} = ${s.items.id}) DESC`,
      sql`(SELECT max(${s.plays.id}) FROM ${s.plays} WHERE ${s.plays.itemId} = ${s.items.id}) DESC`,
    )
    .limit(SHARE_NOW_PLAYED);
  if (!opts.names) {
    const [books, games] = await dbi.batch([
      dbi
        .select()
        .from(s.items)
        .where(and(book, sql`${s.items.id} IN (SELECT ${s.reads.itemId} FROM ${s.reads} WHERE ${open})`))
        .orderBy(asc(s.items.title), asc(s.items.id))
        .limit(SHARE_NOW_READING),
      played,
    ]);
    return { reading: books.map((item) => ({ item, by: null, page: opts.progress ? item.progressPage : null })), played: games };
  }
  // each column of the read's under a name of its own: a batch's rows come back keyed by column name
  const page = opts.progress
    ? sql<number | null>`(SELECT p.page FROM reading_progress p WHERE p.read_id = ${s.reads.id} ORDER BY p.at DESC, p.id DESC LIMIT 1)`
    : sql<number | null>`NULL`;
  const [lines, games] = await dbi.batch([
    dbi
      .select({ item: s.items, by: sql<string | null>`${s.users.displayName}`.as('rd_by'), page: page.as('rd_page') })
      .from(s.reads)
      .innerJoin(s.items, eq(s.items.id, s.reads.itemId))
      .leftJoin(s.users, eq(s.users.id, s.reads.readerId))
      .where(and(book, open))
      .orderBy(asc(s.items.title), asc(s.items.id), sql`${s.users.displayName} IS NULL`, asc(s.users.displayName), asc(s.reads.id))
      .limit(SHARE_NOW_READING),
    played,
  ]);
  return { reading: lines.map((r) => ({ item: r.item, by: r.by || null, page: r.page || null })), played: games };
}
