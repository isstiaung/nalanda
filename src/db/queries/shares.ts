// Share links and their feeds — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { and, asc, desc, eq } from 'drizzle-orm';
import * as s from '../schema';
import type { Item, ItemStatus, MediaType, Share } from '../schema';
import { db } from './core';
import { type ItemFilters, itemFilterWhere } from './items';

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
