// Loans, and borrowing from someone not on Nalanda — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { todayUtc } from '../../lib/reads';
import { MAX_LOANS_PER_CELL, type LoanDraft } from '../../lib/loans';
import * as s from '../schema';
import type { Borrow, Loan } from '../schema';
import { chunked, db } from './core';
import { asWriter, type Writer } from './items';
import { assertText, MAX_LOAN_CONTACT, MAX_LOAN_NAME, MAX_LOAN_NOTE } from '../../lib/limits';

// ---------- loans ----------

/** The last guard for a loan's or a borrow's free text (§16 #123): who, how to reach them, a note. */
function assertLoanText(name: string, contact?: string | null, note?: string | null): void {
  assertText('name', name, MAX_LOAN_NAME);
  assertText('contact', contact, MAX_LOAN_CONTACT);
  assertText('note', note, MAX_LOAN_NOTE);
}

export async function createLoan(
  d1: D1Database,
  values: { itemId: number; borrower: string; contact?: string | null; dueOn?: string | null; note?: string | null },
): Promise<void> {
  assertLoanText(values.borrower, values.contact, values.note);
  await db(d1).insert(s.loans).values(values);
}

/** Marks a loan returned on `today`, the device's day (§16 #69) — once; a loan already back keeps its date. */
export async function returnLoan(d1: D1Database, id: number, today: string = todayUtc()): Promise<void> {
  await db(d1)
    .update(s.loans)
    .set({ returnedOn: today })
    .where(and(eq(s.loans.id, id), isNull(s.loans.returnedOn)));
}

export type LoanWithItem = Loan & { itemTitle: string; itemCoverKey: string | null };

async function loansJoined(d1: D1Database, where: SQL, limit: number): Promise<LoanWithItem[]> {
  const rows = await db(d1)
    .select({ loan: s.loans, itemTitle: s.items.title, itemCoverKey: s.items.coverKey })
    .from(s.loans)
    .innerJoin(s.items, eq(s.loans.itemId, s.items.id))
    .where(where)
    .orderBy(desc(s.loans.id))
    .limit(limit);
  return rows.map((r) => ({ ...r.loan, itemTitle: r.itemTitle, itemCoverKey: r.itemCoverKey }));
}

/** How many open loans activeLoans() lists, newest first; the counts past it are loanCounts()'s. */
export const ACTIVE_LOANS_SHOWN = 200;

export async function activeLoans(d1: D1Database): Promise<LoanWithItem[]> {
  return loansJoined(d1, isNull(s.loans.returnedOn), ACTIVE_LOANS_SHOWN);
}

export async function loanHistory(d1: D1Database, limit = 100): Promise<LoanWithItem[]> {
  return loansJoined(d1, sql`${s.loans.returnedOn} IS NOT NULL`, limit);
}

/** Every open loan of an item, oldest first — an item held in two copies can be out twice. */
export async function activeLoansForItem(d1: D1Database, itemId: number): Promise<Loan[]> {
  return db(d1)
    .select()
    .from(s.loans)
    .where(and(eq(s.loans.itemId, itemId), isNull(s.loans.returnedOn)))
    .orderBy(asc(s.loans.loanedOn), asc(s.loans.id));
}

/** How many past loans an item's page lists; older ones are counted, not shown. */
export const LENDING_HISTORY_LIMIT = 20;

/**
 * One returned loan, as the item page's "Lent before" lists it. A loan made to a connected household is an
 * ordinary loan linked through connection_loans (lendToConnection), so its return is kept here too; `household`
 * and `member` name them while that link, the connection and the request it answered still exist. Removing a
 * connection drops the link, and the loan keeps the borrower it was lent under — "member (household)".
 */
export type PastLoan = {
  id: number;
  borrower: string;
  loanedOn: string;
  returnedOn: string;
  household: string | null;
  member: string | null;
};

/**
 * An item's returned loans, newest first, at most `limit` of them, and how many there are in all. Loans still
 * out aren't here: the Circulation box shows those. One query however long the history, the total counted by a
 * window over the whole match before the limit applies. In-app only — loans and borrowers never reach share
 * pages or connections.
 */
export async function pastLoansForItem(
  d1: D1Database,
  itemId: number,
  limit = LENDING_HISTORY_LIMIT,
): Promise<{ loans: PastLoan[]; total: number }> {
  const { results } = await d1
    .prepare(
      `SELECT l.id, l.borrower, l.loaned_on, l.returned_on, c.household_name, br.requester_name,
              count(*) OVER () AS total
       FROM loans l
       LEFT JOIN connection_loans cl ON cl.loan_id = l.id
       LEFT JOIN connections c ON c.id = cl.connection_id
       LEFT JOIN borrow_requests br ON br.id = cl.request_id
       WHERE l.item_id = ?1 AND l.returned_on IS NOT NULL
       ORDER BY l.loaned_on DESC, l.id DESC
       LIMIT ?2`,
    )
    .bind(itemId, limit)
    .all<{
      id: number;
      borrower: string;
      loaned_on: string;
      returned_on: string;
      household_name: string | null;
      requester_name: string | null;
      total: number;
    }>();
  return {
    loans: results.map((r) => ({
      id: r.id,
      borrower: r.borrower,
      loanedOn: r.loaned_on,
      returnedOn: r.returned_on,
      household: r.household_name,
      member: r.requester_name,
    })),
    total: results[0]?.total ?? 0,
  };
}

/**
 * Lends a copy only while one is free — copies held above copies out, the rule connections' borrowing
 * already uses (availability() in src/db/federation.ts). One conditional insert, so two quick submits
 * can't both take the last copy. False when every copy is out.
 */
export async function lendIfFree(
  d1: D1Database,
  values: { itemId: number; borrower: string; loanedOn?: string; contact: string | null; dueOn: string | null; edition?: string | null },
): Promise<boolean> {
  assertLoanText(values.borrower, values.contact);
  const row = await d1
    .prepare(
      `INSERT INTO loans (item_id, borrower, loaned_on, contact, due_on, edition)
       SELECT ?1, ?2, ?5, ?3, ?4, ?6
       WHERE (SELECT copies FROM items WHERE id = ?1)
           > (SELECT count(*) FROM loans WHERE item_id = ?1 AND returned_on IS NULL)
       RETURNING id`,
    )
    .bind(values.itemId, values.borrower, values.contact, values.dueOn, values.loanedOn ?? todayUtc(), values.edition ?? null)
    .first<{ id: number }>();
  return !!row;
}

/**
 * Every loan, open and returned, of every item whose id lies in [fromId, toId], each item's in the order they were
 * made — the export's `loans` cell (§16 #57). One query a page, as tagsForIdRange. A loan made to a connected
 * household is an ordinary loan with the borrower it was lent under; the link to that household stays behind.
 * With `limit`, at most that many rows: `cutAt` is then the item the last row belongs to, whose loans may be
 * incomplete, while every item before it has all of its own; null when nothing was cut.
 */
export async function loansForIdRange(
  d1: D1Database,
  fromId: number,
  toId: number,
  libraryId?: number,
  limit?: number,
): Promise<{ loans: Map<number, LoanDraft[]>; cutAt: number | null }> {
  const rows = (await loansRangeStatement(d1, fromId, toId, libraryId, limit).all<LoanDraft & { itemId: number }>()).results;
  return groupLoans(rows, limit);
}

/** loansForIdRange's statement — shared with exportCellsForIdRange, so the page cap can't drift between them. */
export function loansRangeStatement(d1: D1Database, fromId: number, toId: number, libraryId?: number, limit?: number): D1PreparedStatement {
  const scoped = libraryId ? 'AND l.item_id IN (SELECT id FROM items WHERE library_id = ?3)' : '';
  return d1
    .prepare(
      `SELECT l.item_id AS itemId, l.borrower, l.loaned_on AS loanedOn, l.due_on AS dueOn, l.returned_on AS returnedOn,
              l.contact, l.note, l.edition
       FROM loans l
       WHERE l.item_id BETWEEN ?1 AND ?2 ${scoped}
       ORDER BY l.item_id, l.id
       LIMIT ?4`,
    )
    .bind(fromId, toId, libraryId ?? null, limit ?? -1);
}

/** Loan rows by item, and where a `limit` cut them off: the item the last row read belongs to, which may be missing some. */
export function groupLoans(rows: Array<LoanDraft & { itemId: number }>, limit?: number): { loans: Map<number, LoanDraft[]>; cutAt: number | null } {
  const loans = new Map<number, LoanDraft[]>();
  for (const { itemId, ...loan } of rows) {
    const list = loans.get(itemId);
    if (list) list.push(loan);
    else loans.set(itemId, [loan]);
  }
  return { loans, cutAt: limit !== undefined && rows.length >= limit ? rows.at(-1)!.itemId : null };
}

/**
 * A row's loans, for the item inserted just before in the same batch ('newest', as readInsertStatements): one
 * statement, the loans as one JSON parameter, inserted in the order given so their ids keep it. Always local loans
 * — connection_loans can't be rebuilt from a file (§16 #57).
 */
export function loanInsertStatements(d1: D1Database, loans: LoanDraft[]): D1PreparedStatement[] {
  if (!loans.length) return [];
  const json = JSON.stringify(loans.slice(0, MAX_LOANS_PER_CELL));
  return [
    d1
      .prepare(
        `INSERT INTO loans (item_id, borrower, loaned_on, due_on, returned_on, contact, note, edition)
         SELECT (SELECT max(id) FROM items), json_extract(value, '$.borrower'), json_extract(value, '$.loanedOn'),
                json_extract(value, '$.dueOn'), json_extract(value, '$.returnedOn'), json_extract(value, '$.contact'),
                json_extract(value, '$.note'), json_extract(value, '$.edition')
         FROM json_each(?1) ORDER BY key`,
      )
      .bind(json),
  ];
}

export async function activeLoanItemIds(d1: D1Database, itemIds: number[]): Promise<Set<number>> {
  if (!itemIds.length) return new Set();
  const rows = (
    await Promise.all(
      chunked(itemIds).map((ids) =>
        db(d1)
          .select({ itemId: s.loans.itemId })
          .from(s.loans)
          .where(and(inArray(s.loans.itemId, ids), isNull(s.loans.returnedOn))),
      ),
    )
  ).flat();
  return new Set(rows.map((r) => r.itemId));
}

// ---------- borrowed from someone not on Nalanda (ARCH.md §16 #82) ----------

export const BORROW_COLUMNS = 'id, item_id AS itemId, lender, contact, borrowed_on AS borrowedOn, due_on AS dueOn, returned_on AS returnedOn, note';

/**
 * Records a borrow — only on an item not owned (copies = 0), only one open at a time, and never while a copy of it is
 * out on loan (an item is never lent and borrowed at once), all checked in the statement. True when recorded.
 */
export async function borrowIfNotOwned(
  d1: D1Database,
  values: { itemId: number; lender: string; borrowedOn: string; contact: string | null; dueOn: string | null; note: string | null },
): Promise<boolean> {
  assertLoanText(values.lender, values.contact, values.note);
  const row = await d1
    .prepare(
      `INSERT INTO borrows (item_id, lender, contact, borrowed_on, due_on, note)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE (SELECT copies FROM items WHERE id = ?1) = 0
         AND NOT EXISTS (SELECT 1 FROM borrows WHERE item_id = ?1 AND returned_on IS NULL)
         AND NOT EXISTS (SELECT 1 FROM loans WHERE item_id = ?1 AND returned_on IS NULL)
       RETURNING id`,
    )
    .bind(values.itemId, values.lender, values.contact, values.borrowedOn, values.dueOn, values.note)
    .first<{ id: number }>();
  return !!row;
}

/** The lender of an item's open borrow, or null — what refuses counting a copy as yours (the Holding toggle, the edit form). */
export async function openBorrowLender(d1: D1Database, itemId: number): Promise<string | null> {
  const row = await d1.prepare('SELECT lender FROM borrows WHERE item_id = ?1 AND returned_on IS NULL LIMIT 1').bind(itemId).first<{ lender: string }>();
  return row?.lender ?? null;
}

/**
 * The Holding toggle's owning half: copies 0 → 1, unless a borrow is open — a borrowed book is theirs until it is marked
 * returned, so it is never owned and borrowed at once (checked in the statement). True when it changed.
 */
export async function markOwnedUnlessBorrowed(d1: D1Database, id: number, who?: Writer): Promise<boolean> {
  const stmt = d1
    .prepare(
      `UPDATE items SET copies = 1, updated_at = datetime('now') WHERE id = ?1 AND copies = 0 AND NOT EXISTS (SELECT 1 FROM borrows WHERE item_id = ?1 AND returned_on IS NULL)`,
    )
    .bind(id);
  const results = await d1.batch(asWriter(d1, who, [stmt]));
  return (results[who ? 1 : 0]?.meta.changes ?? 0) > 0;
}

/**
 * The Holding toggle's other half: copies 1 → 0, unless the copy is out on loan — a lent copy is still ours, and Not
 * owned means not lendable (§16 #13) — and only the single copy the toggle knows (§16 #27), both checked in the
 * statement, so a count saved on the form meanwhile is never zeroed. True when it changed.
 */
export async function markNotOwnedUnlessLent(d1: D1Database, id: number, who?: Writer): Promise<boolean> {
  const stmt = d1
    .prepare(
      `UPDATE items SET copies = 0, updated_at = datetime('now') WHERE id = ?1 AND copies = 1 AND NOT EXISTS (SELECT 1 FROM loans WHERE item_id = ?1 AND returned_on IS NULL)`,
    )
    .bind(id);
  const results = await d1.batch(asWriter(d1, who, [stmt]));
  return (results[who ? 1 : 0]?.meta.changes ?? 0) > 0;
}

/** Marks a borrow returned on `today`, the device's day (§16 #69) — once; one already back keeps its date. */
export async function returnBorrow(d1: D1Database, id: number, today: string): Promise<void> {
  await d1.prepare('UPDATE borrows SET returned_on = ?2 WHERE id = ?1 AND returned_on IS NULL').bind(id, today).run();
}

export type BorrowWithItem = Borrow & { itemTitle: string; itemCoverKey: string | null };

async function borrowsJoined(d1: D1Database, where: string, limit: number): Promise<BorrowWithItem[]> {
  return (
    await d1
      .prepare(
        `SELECT b.id, b.item_id AS itemId, b.lender, b.contact, b.borrowed_on AS borrowedOn, b.due_on AS dueOn, b.returned_on AS returnedOn, b.note,
                i.title AS itemTitle, i.cover_key AS itemCoverKey
         FROM borrows b JOIN items i ON i.id = b.item_id WHERE ${where} ORDER BY b.id DESC LIMIT ?1`,
      )
      .bind(limit)
      .all<BorrowWithItem>()
  ).results;
}

/** Everything borrowed from people and not yet returned, newest first. */
export async function activeBorrows(d1: D1Database): Promise<BorrowWithItem[]> {
  return borrowsJoined(d1, 'b.returned_on IS NULL', 200);
}

/** Borrows given back, newest first. */
export async function borrowHistory(d1: D1Database, limit = 100): Promise<BorrowWithItem[]> {
  return borrowsJoined(d1, 'b.returned_on IS NOT NULL', limit);
}

/** An item's borrows, newest first: the open one, if any, then the past ones. */
export async function borrowsForItem(d1: D1Database, itemId: number): Promise<Borrow[]> {
  return (await d1.prepare(`SELECT ${BORROW_COLUMNS} FROM borrows WHERE item_id = ?1 ORDER BY id DESC`).bind(itemId).all<Borrow>()).results;
}

/** A row's borrows onto the item inserted earlier in the batch — the export's `borrowed` cell, read as the loans cell is (§16 #57). */
export function borrowInsertStatements(d1: D1Database, borrows: LoanDraft[]): D1PreparedStatement[] {
  if (!borrows.length) return [];
  const json = JSON.stringify(borrows.slice(0, MAX_LOANS_PER_CELL));
  return [
    d1
      .prepare(
        `INSERT INTO borrows (item_id, lender, borrowed_on, due_on, returned_on, contact, note)
         SELECT (SELECT max(id) FROM items), json_extract(value, '$.borrower'), json_extract(value, '$.loanedOn'),
                json_extract(value, '$.dueOn'), json_extract(value, '$.returnedOn'), json_extract(value, '$.contact'),
                json_extract(value, '$.note')
         FROM json_each(?1) ORDER BY key`,
      )
      .bind(json),
  ];
}
