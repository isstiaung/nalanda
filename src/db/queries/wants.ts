// Want lists, purchase links, catalogue matches and the export cells — part of src/db/queries.ts, which re-exports what the app uses (ARCH.md §13).
import { MAX_LINKS_PER_ITEM, type LinkDraft } from '../../lib/links';
import type { CustomField, MediaType } from '../schema';
import { SITE_DEFAULTS } from './settings';
import { TitleIndex } from './importexport';
import { CUSTOM_FIELD_COLUMNS, customFieldsOf } from './custom';

// ---------- want lists and purchase links (ARCH.md §16 #53) ----------

//
// `wants` is each member's want list; `purchase_links` the household's pasted links for an item. A want is its member's
// alone: only they change it (the route passes their own id; nothing here takes someone else's). A link is the item's:
// any member adds or removes one. Deleting an item takes both with it (ON DELETE CASCADE); removing a member clears
// their list and their gift lists (deleteUser).

/** A want as an import brings it: a member here, and since when (null: now). */
export type PersonWant = { userId: number; at: string | null };

/** Inserts wants for an item — its id, or 'newest' for one inserted earlier in the batch — skipping any already there, or of nobody. */
export function wantInsertStatements(d1: D1Database, item: number | 'newest', wants: PersonWant[]): D1PreparedStatement[] {
  if (!wants.length) return [];
  const itemRef = item === 'newest' ? '(SELECT max(id) FROM items)' : '?2';
  const stmt = d1.prepare(
    `INSERT INTO wants (item_id, user_id, created_at)
     SELECT ${itemRef}, json_extract(value, '$.userId'), coalesce(json_extract(value, '$.at'), datetime('now'))
     FROM json_each(?1) WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = json_extract(value, '$.userId'))
     ON CONFLICT DO NOTHING`,
  );
  const json = JSON.stringify(wants.map((w) => ({ userId: w.userId, at: w.at })));
  return [item === 'newest' ? stmt.bind(json) : stmt.bind(json, item)];
}

/** Inserts purchase links for an item — its id, or 'newest' — already checked (checkPurchaseLink), at most MAX_LINKS_PER_ITEM. */
export function linkInsertStatements(d1: D1Database, item: number | 'newest', links: LinkDraft[]): D1PreparedStatement[] {
  if (!links.length) return [];
  const itemRef = item === 'newest' ? '(SELECT max(id) FROM items)' : '?2';
  const stmt = d1.prepare(
    `INSERT INTO purchase_links (item_id, label, url)
     SELECT ${itemRef}, json_extract(value, '$.label'), json_extract(value, '$.url') FROM json_each(?1) WHERE true
     ORDER BY key ON CONFLICT DO NOTHING`,
  );
  const json = JSON.stringify(links.slice(0, MAX_LINKS_PER_ITEM).map((l) => ({ label: l.label, url: l.url })));
  return [item === 'newest' ? stmt.bind(json) : stmt.bind(json, item)];
}

/**
 * A book `person` finished leaves their want list: the statement for the edit form's Completed, which goes before the
 * form's read is written — it clears the want only while they have no finished read of the book yet, so saving the
 * form of a book they'd finished before keeps a want to read it again. Books only: a record or a game marked
 * Completed was heard or played, which isn't having it.
 */
export function finishedWantStatement(d1: D1Database, itemId: number, person: number | null): D1PreparedStatement {
  return d1
    .prepare(
      `DELETE FROM wants WHERE item_id = ?1 AND user_id IS ?2
         AND EXISTS (SELECT 1 FROM items WHERE id = ?1 AND media_type = 'book')
         AND NOT EXISTS (SELECT 1 FROM reads WHERE item_id = ?1 AND reader_id IS ?2 AND status = 'completed')`,
    )
    .bind(itemId, person);
}

/**
 * Puts an item on `userId`'s want list, or takes it off — the signed-in member's own list only. Idempotent: wanting
 * what they already want keeps the date it was first wanted; an item that isn't there is wanted by nobody.
 */
export async function setWant(d1: D1Database, itemId: number, userId: number, want: boolean): Promise<void> {
  await (want ? wantStatement(d1, itemId, userId) : d1.prepare('DELETE FROM wants WHERE item_id = ?1 AND user_id = ?2').bind(itemId, userId)).run();
}

/** setWant's want, as a statement for a caller's batch — a recommendation taken onto the want list (§16 #58). */
export function wantStatement(d1: D1Database, itemId: number, userId: number): D1PreparedStatement {
  return d1
    .prepare(
      `INSERT INTO wants (item_id, user_id) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM items WHERE id = ?1)
       ON CONFLICT DO NOTHING`,
    )
    .bind(itemId, userId);
}

/**
 * Which of these items the household wants and doesn't have (§16 #53): someone's want list holds it and `copies` is 0 —
 * the "Wanted" badge beside "Not owned". A set of ids, never whose. One query, the ids as one JSON parameter.
 */
export async function wantedAmong(d1: D1Database, itemIds: number[]): Promise<Set<number>> {
  if (!itemIds.length) return new Set();
  const rows = await d1.prepare(WANTED_AMONG).bind(JSON.stringify(itemIds)).all<{ id: number }>();
  return new Set(rows.results.map((r) => r.id));
}

const WANTED_AMONG = `SELECT i.id FROM items i WHERE i.id IN (SELECT value FROM json_each(?1)) AND i.copies = 0
  AND EXISTS (SELECT 1 FROM wants w WHERE w.item_id = i.id)`;

/** A shelf page's badges in one D1 call: which items are out on loan, and which are wanted (wantedAmong). */
export async function shelfFlags(d1: D1Database, itemIds: number[]): Promise<{ onLoan: Set<number>; wanted: Set<number>; borrowed: Set<number> }> {
  if (!itemIds.length) return { onLoan: new Set(), wanted: new Set(), borrowed: new Set() };
  const ids = JSON.stringify(itemIds);
  const [loans, wanted, borrowed] = await d1.batch([
    d1.prepare('SELECT DISTINCT item_id AS id FROM loans WHERE returned_on IS NULL AND item_id IN (SELECT value FROM json_each(?1))').bind(ids),
    d1.prepare(WANTED_AMONG).bind(ids),
    // borrowed from someone (§16 #82), in the same batch
    d1.prepare('SELECT DISTINCT item_id AS id FROM borrows WHERE returned_on IS NULL AND item_id IN (SELECT value FROM json_each(?1))').bind(ids),
  ]);
  const set = (r: D1Result | undefined) => new Set(((r?.results ?? []) as Array<{ id: number }>).map((x) => x.id));
  return { onLoan: set(loans), wanted: set(wanted), borrowed: set(borrowed) };
}

/** Who wants an item — ids and usernames, for the item's page inside the app — and its purchase links, oldest first: one D1 call. */
export async function wantsAndLinks(
  d1: D1Database,
  itemId: number,
): Promise<{ wanters: Array<{ id: number; username: string; at: string }>; links: Array<{ id: number; label: string; url: string }> }> {
  return wantsAndLinksOf(await d1.batch(wantsAndLinksStatements(d1, itemId)));
}

export function wantsAndLinksStatements(d1: D1Database, itemId: number): D1PreparedStatement[] {
  return [
    d1
      .prepare('SELECT u.id, u.username, w.created_at AS at FROM wants w JOIN users u ON u.id = w.user_id WHERE w.item_id = ?1 ORDER BY w.created_at, u.id')
      .bind(itemId),
    d1.prepare('SELECT id, label, url FROM purchase_links WHERE item_id = ?1 ORDER BY id').bind(itemId),
  ];
}

export function wantsAndLinksOf([w, l]: D1Result[]): {
  wanters: Array<{ id: number; username: string; at: string }>;
  links: Array<{ id: number; label: string; url: string }>;
} {
  return {
    wanters: (w?.results ?? []) as Array<{ id: number; username: string; at: string }>,
    links: (l?.results ?? []) as Array<{ id: number; label: string; url: string }>,
  };
}

/** When `userId` put each of these items on their want list, and the items' purchase links: one D1 call, for the want-list page. */
export async function wantListExtras(
  d1: D1Database,
  userId: number,
  itemIds: number[],
): Promise<{ since: Map<number, string>; links: Map<number, Array<{ id: number; label: string; url: string }>> }> {
  const since = new Map<number, string>();
  const links = new Map<number, Array<{ id: number; label: string; url: string }>>();
  if (!itemIds.length) return { since, links };
  const ids = JSON.stringify(itemIds);
  const [w, l] = await d1.batch([
    d1.prepare('SELECT item_id AS itemId, created_at AS at FROM wants WHERE user_id = ?1 AND item_id IN (SELECT value FROM json_each(?2))').bind(userId, ids),
    d1.prepare('SELECT item_id AS itemId, id, label, url FROM purchase_links WHERE item_id IN (SELECT value FROM json_each(?1)) ORDER BY item_id, id').bind(ids),
  ]);
  for (const r of (w?.results ?? []) as Array<{ itemId: number; at: string }>) since.set(r.itemId, r.at);
  for (const { itemId, ...link } of (l?.results ?? []) as Array<{ itemId: number; id: number; label: string; url: string }>) {
    links.set(itemId, [...(links.get(itemId) ?? []), link]);
  }
  return { since, links };
}

/**
 * What the public item route checks an item against, whatever kind of share it is (itemMatchesShare): its tags, and
 * who wants it. One D1 call, the same work for every id — an item that doesn't exist costs what one outside the view does.
 */
export async function shareGuardFacts(
  d1: D1Database,
  itemId: number,
): Promise<{ tags: string[]; wanters: number[]; quotes: Array<{ by: string | null; text: string; page: string | null }>; fields: CustomField[] }> {
  const [t, w, q, f] = await d1.batch([
    // no ORDER BY, as tagsForItems() had none: a shelf's share page lists an item's tags as it always did
    d1.prepare('SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ?1').bind(itemId),
    d1.prepare('SELECT user_id AS id FROM wants WHERE item_id = ?1').bind(itemId),
    // the quotes marked shared (§16 #77), with their writers' display names for the route to keep only while names are on
    d1
      .prepare(
        `SELECT u.display_name AS by, q.text, q.page FROM quotes q LEFT JOIN users u ON u.id = q.user_id
         WHERE q.item_id = ?1 AND q.shared = 1 ORDER BY q.at, q.id`,
      )
      .bind(itemId),
    // the custom fields whose own switch is on (§16 #95): the only ones a share page may name — toPublicItem() checks again
    d1.prepare(`SELECT ${CUSTOM_FIELD_COLUMNS} FROM custom_fields WHERE on_shares = 1 ORDER BY position, id`),
  ]);
  return {
    tags: ((t?.results ?? []) as Array<{ name: string }>).map((r) => r.name),
    wanters: ((w?.results ?? []) as Array<{ id: number }>).map((r) => r.id),
    quotes: ((q?.results ?? []) as Array<{ by: string | null; text: string; page: string | null }>).map((r) => ({ by: r.by || null, text: r.text, page: r.page })),
    fields: customFieldsOf(f),
  };
}

/**
 * A gift list's page's two facts in one D1 call: its items' purchase links, oldest first, and the name its member goes
 * by in public — their display name only while names are on for share pages (the instance's default when no admin has
 * set it, §16 #49), else null; never a username.
 */
export async function giftExtras(
  d1: D1Database,
  userId: number,
  itemIds: number[],
): Promise<{ owner: string | null; links: Map<number, Array<{ id: number; label: string; url: string }>> }> {
  const [o, l] = await d1.batch([
    d1
      .prepare(
        `SELECT u.display_name AS name, coalesce((SELECT names_on_shares FROM site_settings WHERE id = 1), ?2) AS on_
         FROM users u WHERE u.id = ?1`,
      )
      .bind(userId, SITE_DEFAULTS.namesOnShares ? 1 : 0),
    d1
      .prepare('SELECT item_id AS itemId, id, label, url FROM purchase_links WHERE item_id IN (SELECT value FROM json_each(?1)) ORDER BY item_id, id')
      .bind(JSON.stringify(itemIds)),
  ]);
  const row = (o?.results ?? [])[0] as { name: string | null; on_: number } | undefined;
  const links = new Map<number, Array<{ id: number; label: string; url: string }>>();
  for (const { itemId, ...link } of (l?.results ?? []) as Array<{ itemId: number; id: number; label: string; url: string }>) {
    links.set(itemId, [...(links.get(itemId) ?? []), link]);
  }
  return { owner: row?.on_ && row.name ? row.name : null, links };
}

export type AddLinkResult = 'added' | 'duplicate' | 'full' | 'missing';

/** Adds a checked purchase link to an item — any member may. At most MAX_LINKS_PER_ITEM, and an address once. */
export async function addPurchaseLink(d1: D1Database, itemId: number, link: LinkDraft): Promise<AddLinkResult> {
  const res = await d1
    .prepare(
      `INSERT INTO purchase_links (item_id, label, url)
       SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM items WHERE id = ?1)
         AND (SELECT count(*) FROM purchase_links WHERE item_id = ?1) < ${MAX_LINKS_PER_ITEM}
       ON CONFLICT DO NOTHING`,
    )
    .bind(itemId, link.label, link.url)
    .run();
  if (res.meta.changes > 0) return 'added';
  const row = await d1
    .prepare(`SELECT EXISTS (SELECT 1 FROM items WHERE id = ?1) AS item, EXISTS (SELECT 1 FROM purchase_links WHERE item_id = ?1 AND url = ?2) AS dup`)
    .bind(itemId, link.url)
    .first<{ item: number; dup: number }>();
  return !row?.item ? 'missing' : row.dup ? 'duplicate' : 'full';
}

/** Removes one of an item's purchase links — any member may. */
export async function deletePurchaseLink(d1: D1Database, itemId: number, linkId: number): Promise<void> {
  await d1.prepare('DELETE FROM purchase_links WHERE id = ?1 AND item_id = ?2').bind(linkId, itemId).run();
}

/**
 * The item already in the catalog that a scan or search result names, if any — "Want" on it then adds a want there
 * rather than a second copy (§16 #53). A book by its ISBN-13; a record by its barcode (in isbn13 or isbn10_upc, digits
 * only) or its Discogs release id; a board game by its BGG id. Ids in details compare as text, whatever JSON type they
 * were stored as. The oldest match, or null. One query.
 */
type CatalogProbe = { mediaType: MediaType; isbn13?: string | null; isbn10Upc?: string | null; details: Record<string, unknown> };

/**
 * The ISBN-10 a 978-prefixed EAN-13 stands for — its nine digits after the prefix and the ISBN-10 check digit (X for
 * ten) — or null: a 979 EAN has none. The inverse of isbn13Of() in src/metadata/index.ts, so a book catalogued with
 * only its ISBN-10 is found again when its barcode is scanned (§16 #94).
 */
export function isbn10OfEan(ean: string | null): string | null {
  if (!ean || !/^978\d{10}$/.test(ean)) return null;
  const nine = ean.slice(3, 12);
  const sum = [...nine].reduce((acc, digit, i) => acc + Number(digit) * (10 - i), 0);
  const check = (11 - (sum % 11)) % 11;
  return `${nine}${check === 10 ? 'X' : check}`;
}

/** What names a scan or search result in the catalog: a book's ISBN-13 (and the ISBN-10 it stands for); a record's barcode or Discogs id; a game's BGG id. */
function catalogKeys(c: CatalogProbe): { isbn: string | null; isbn10: string | null; barcode: string | null; discogs: string | null; bgg: string | null } {
  const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '') || null;
  const idOf = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) || (typeof v === 'string' && /^\d{1,15}$/.test(v)) ? String(v) : null;
  const music = c.mediaType === 'vinyl' || c.mediaType === 'music';
  const isbn = c.mediaType === 'book' ? digits(c.isbn13) : null;
  return {
    isbn,
    isbn10: isbn10OfEan(isbn),
    barcode: music ? (digits(c.isbn10Upc) ?? digits(c.isbn13)) : null,
    discogs: music ? idOf(c.details['discogs_id']) : null,
    bgg: c.mediaType === 'boardgame' ? idOf(c.details['bgg_id']) : null,
  };
}

/** An ISBN-10 as the catalog may hold it — typed with hyphens or a small x — made comparable: digits and X only. */
const plainIsbn10 = (v: string | null) => (v ?? '').replace(/[-\s]/g, '').toUpperCase();

/**
 * For each scan or search result, the item already in the catalog it names — by the same keys as existingForWant — or
 * null: the Add page's "In your catalog" pill. The oldest match. One query for the whole list, none when no result has
 * a key to match by.
 */
/**
 * Which shelf an Add result of each type starts on: the one already holding most items of that type (ties: the
 * shelf listed first). Shelves have no type of their own, so the household's own filing says where games and records
 * go — without it every result, a board game included, started on whichever shelf is listed first. A type the
 * catalog doesn't hold yet has no entry, and its results start on the first shelf. One query, whatever the results.
 */
export async function shelfForType(d1: D1Database): Promise<Partial<Record<MediaType, number>>> {
  const { results } = await d1
    .prepare(
      `SELECT i.media_type AS mediaType, i.library_id AS libraryId, count(*) AS n
       FROM items i JOIN libraries l ON l.id = i.library_id
       GROUP BY i.media_type, i.library_id
       ORDER BY n DESC, l.position, l.id`,
    )
    .all<{ mediaType: MediaType; libraryId: number; n: number }>();
  const shelf: Partial<Record<MediaType, number>> = {};
  for (const r of results) shelf[r.mediaType] ??= r.libraryId;
  return shelf;
}

export async function catalogMatches(d1: D1Database, candidates: CatalogProbe[]): Promise<Array<number | null>> {
  const keys = candidates.map(catalogKeys);
  const list = (k: 'isbn' | 'isbn10' | 'barcode' | 'discogs' | 'bgg') => JSON.stringify([...new Set(keys.map((x) => x[k]).filter((v): v is string => !!v))]);
  if (!keys.some((k) => k.isbn || k.barcode || k.discogs || k.bgg)) return candidates.map(() => null);
  // ?5: a book catalogued with only its ISBN-10 (§16 #94), as typed — hyphens and case aside
  const { results } = await d1
    .prepare(
      `SELECT id, media_type AS mediaType, isbn13, isbn10_upc AS isbn10Upc,
         CAST(json_extract(details, '$.discogs_id') AS TEXT) AS discogs, CAST(json_extract(details, '$.bgg_id') AS TEXT) AS bgg
       FROM items WHERE
         isbn13 IN (SELECT value FROM json_each(?1))
         OR (media_type = 'book' AND replace(replace(upper(isbn10_upc), '-', ''), ' ', '') IN (SELECT value FROM json_each(?5)))
         OR (media_type IN ('vinyl', 'music') AND (isbn10_upc IN (SELECT value FROM json_each(?2)) OR isbn13 IN (SELECT value FROM json_each(?2))))
         OR (media_type IN ('vinyl', 'music') AND CAST(json_extract(details, '$.discogs_id') AS TEXT) IN (SELECT value FROM json_each(?3)))
         OR (media_type = 'boardgame' AND CAST(json_extract(details, '$.bgg_id') AS TEXT) IN (SELECT value FROM json_each(?4)))
         OR id IN (SELECT item_id FROM editions WHERE isbn IN (SELECT value FROM json_each(?1)) OR isbn IN (SELECT value FROM json_each(?2)))
       ORDER BY id`,
    )
    .bind(list('isbn'), list('barcode'), list('discogs'), list('bgg'), list('isbn10'))
    .all<{ id: number; mediaType: MediaType; isbn13: string | null; isbn10Upc: string | null; discogs: string | null; bgg: string | null }>();
  // another edition's identifier finds the same item (§16 #75): one more call, only when something matched at all
  const alsoHeld = results.length
    ? (
        await d1
          .prepare(`SELECT item_id AS id, isbn FROM editions WHERE item_id IN (SELECT value FROM json_each(?1)) AND isbn IS NOT NULL`)
          .bind(JSON.stringify(results.map((r) => r.id)))
          .all<{ id: number; isbn: string }>()
      ).results
    : [];
  const heldAs = (r: { id: number }, code: string) => alsoHeld.some((e) => e.id === r.id && e.isbn === code);
  const music = (t: MediaType) => t === 'vinyl' || t === 'music';
  return keys.map(
    (k) =>
      results.find(
        (r) =>
          (k.isbn !== null && (r.isbn13 === k.isbn || heldAs(r, k.isbn))) ||
          (k.isbn10 !== null && r.mediaType === 'book' && plainIsbn10(r.isbn10Upc) === k.isbn10) ||
          (k.barcode !== null && music(r.mediaType) && (r.isbn10Upc === k.barcode || r.isbn13 === k.barcode || heldAs(r, k.barcode))) ||
          (k.discogs !== null && music(r.mediaType) && r.discogs === k.discogs) ||
          (k.bgg !== null && r.mediaType === 'boardgame' && r.bgg === k.bgg),
      )?.id ?? null,
  );
}

/** The titles of these items, by id — for a report that names what the catalog already had. One query; none for no ids. */
export async function itemTitles(d1: D1Database, ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const { results } = await d1
    .prepare('SELECT id, title FROM items WHERE id IN (SELECT value FROM json_each(?1))')
    .bind(JSON.stringify([...new Set(ids)]))
    .all<{ id: number; title: string }>();
  return new Map(results.map((r) => [r.id, r.title]));
}

/** A book the catalog holds without an ISBN, as the title index names it: for "maybe already here" (§16 #94). */
export type IsbnlessBook = { id: number; title: string; copies: number };

/**
 * The catalog's books with no ISBN at all — reading-log entries from Goodreads and the like, a fifth of a catalogue —
 * by title and author (TitleIndex, the imports' own matcher), so a run of scans can say a book found by its barcode
 * may already be here under no number (§16 #94). One query, household scale, as mergeImportItems loads its keys;
 * the caller asks only when a found book matched no ISBN.
 */
export async function isbnlessBookIndex(d1: D1Database): Promise<TitleIndex<IsbnlessBook>> {
  const { results } = await d1
    .prepare(`SELECT id, title, creators, copies FROM items WHERE media_type = 'book' AND isbn13 IS NULL AND (isbn10_upc IS NULL OR isbn10_upc = '') ORDER BY id`)
    .all<{ id: number; title: string; creators: string | null; copies: number }>();
  const index = new TitleIndex<IsbnlessBook>();
  for (const r of results) index.add(r.title, r.creators, { id: r.id, title: r.title, copies: r.copies });
  return index;
}

export async function existingForWant(d1: D1Database, c: CatalogProbe): Promise<number | null> {
  const { isbn, barcode, discogs, bgg } = catalogKeys(c);
  if (!isbn && !barcode && !discogs && !bgg) return null;
  const row = await d1
    .prepare(
      `SELECT id FROM items WHERE
         (?1 IS NOT NULL AND isbn13 = ?1)
         OR (?2 IS NOT NULL AND media_type IN ('vinyl', 'music') AND (isbn10_upc = ?2 OR isbn13 = ?2))
         OR (?3 IS NOT NULL AND media_type IN ('vinyl', 'music') AND CAST(json_extract(details, '$.discogs_id') AS TEXT) = ?3)
         OR (?4 IS NOT NULL AND media_type = 'boardgame' AND CAST(json_extract(details, '$.bgg_id') AS TEXT) = ?4)
         OR id IN (SELECT item_id FROM editions WHERE (?1 IS NOT NULL AND isbn = ?1) OR (?2 IS NOT NULL AND isbn = ?2))
       ORDER BY id LIMIT 1`,
    )
    .bind(isbn, barcode, discogs, bgg)
    .first<{ id: number }>();
  return row?.id ?? null;
}
